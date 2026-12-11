"""One-step video sender: upload -> 1080p + logo + clock -> Google Drive -> email everyone."""
from __future__ import annotations

import hashlib
import html
import json
import os
import queue
import re
import secrets
import shutil
import threading
import time
import traceback
import uuid
from datetime import datetime, timezone
from pathlib import Path

from fastapi import FastAPI, Form, HTTPException, Request, UploadFile
from fastapi.responses import FileResponse, HTMLResponse, RedirectResponse
from fastapi.staticfiles import StaticFiles
from starlette.middleware.sessions import SessionMiddleware

from . import pipeline, storage

os.environ.setdefault("OAUTHLIB_RELAX_TOKEN_SCOPE", "1")

DATA = Path(os.environ.get("DATA_DIR", "./data")).resolve()
# Big video files can live somewhere other than the small settings folder
WORK = Path(os.environ.get("WORK_DIR", str(DATA))).resolve()
UPLOADS, OUTPUTS, JOBS = WORK / "uploads", WORK / "outputs", DATA / "jobs"
for d in (UPLOADS, OUTPUTS, JOBS):
    d.mkdir(parents=True, exist_ok=True)
# files from before accounts existed; they move to the first account that signs up
OLD_TOKEN, OLD_SETTINGS, OLD_LOGO = DATA / "google_token.json", DATA / "settings.json", DATA / "logo.png"
USERS_FILE = DATA / "users.json"
USER_DIR = DATA / "users"
STATIC = Path(__file__).parent / "static"

APP_PASSWORD = os.environ.get("APP_PASSWORD", "")
SECRET_KEY = os.environ.get("SECRET_KEY") or secrets.token_hex(32)
PUBLIC_URL = os.environ.get("PUBLIC_URL", "http://localhost:8000").rstrip("/")
KEEP_DAYS = float(os.environ.get("KEEP_DAYS", "3"))
EMAIL_DELAY = float(os.environ.get("EMAIL_DELAY_SECONDS", "1"))
EMAIL_METHOD = os.environ.get("EMAIL_METHOD", "gmail_api")  # or "smtp"

DEFAULTS = {
    "subject": "New video: {title}",
    "body": ("Hi {first_name},\n\nHere is the latest video:\n\n{links}\n\n"
             "Click the link to watch or download it.\n\nRegards"),
    "recipients": "",
    "show_clock": True,
    "clock_format": "mm:ss",
    "clock_start": "",
    "clock_position": "top-left",
    "clock_size": 48,
    "logo_position": "top-right",
    "logo_width": 220,
    "drive_folder": "Processed videos",
    "sender_name": "",
    # file naming: the analyst fills in project + date per send, the format stays the same
    "name_template": "{project} - {date}",
    "date_format": "YYYY-MM-DD",
    "project_name": "",
    # where {links} in the email points: "share" = your download page, "drive" = Google Drive
    "link_target": "share",
    # look of the app and of the download page people receive
    "brand_name": "FrameDrop",
    "brand_tagline": "Big videos, made easy to send",
    "accent_color": "#1aa3ff",
    # export choices remembered between sends (the compressing happens in the browser)
    "resolution": "1080",
    "size_mode": "target",
    "target_gb": 3.0,
    "quality": "balanced",
    "fps": "original",
    "codec": "auto",
}

app = FastAPI(title="FrameDrop")
app.mount("/assets", StaticFiles(directory=Path(__file__).parent / "static" / "assets"), name="assets")
app.add_middleware(SessionMiddleware, secret_key=SECRET_KEY, max_age=60 * 60 * 24 * 30,
                   https_only=PUBLIC_URL.startswith("https"))

# ---------------------------------------------------------------- helpers

def now() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="seconds")


def udir(uid: str) -> Path:
    d = USER_DIR / uid
    d.mkdir(parents=True, exist_ok=True)
    return d


def token_path(uid: str) -> Path:
    return udir(uid) / "google_token.json"


def logo_path(uid: str) -> Path:
    return udir(uid) / "logo.png"


def load_settings(uid: str) -> dict:
    s = dict(DEFAULTS)
    f = udir(uid) / "settings.json"
    if f.is_file():
        s.update(json.loads(f.read_text()))
    return s


def save_settings(uid: str, s: dict) -> None:
    (udir(uid) / "settings.json").write_text(json.dumps({k: s[k] for k in DEFAULTS if k in s}, indent=2))


def clean_settings(s: dict) -> None:
    """Keep values that end up in page styles or choices to known-safe shapes."""
    if not re.fullmatch(r"#[0-9a-fA-F]{6}", s.get("accent_color", "")):
        s["accent_color"] = DEFAULTS["accent_color"]
    if s.get("link_target") not in ("share", "drive"):
        s["link_target"] = "share"
    if s.get("date_format") not in pipeline.DATE_FORMATS:
        s["date_format"] = DEFAULTS["date_format"]
    s["brand_name"] = (s.get("brand_name") or DEFAULTS["brand_name"])[:60]
    s["brand_tagline"] = (s.get("brand_tagline") or "")[:120]
    s["name_template"] = (s.get("name_template") or DEFAULTS["name_template"])[:120]
    if s.get("resolution") not in ("original", "480", "720", "1080", "1440", "2160", "3456"):
        s["resolution"] = "1080"
    if s.get("size_mode") not in ("target", "quality"):
        s["size_mode"] = "target"
    if s.get("quality") not in ("high", "balanced", "small"):
        s["quality"] = "balanced"
    if s.get("fps") not in ("original", "60", "50", "30", "25", "24"):
        s["fps"] = "original"
    if s.get("codec") not in ("auto", "avc", "hevc"):
        s["codec"] = "auto"
    try:
        s["target_gb"] = min(max(float(s.get("target_gb") or 3), 0.001), 200.0)
    except (TypeError, ValueError):
        s["target_gb"] = 3.0


def safe_name(name: str) -> str:
    stem = re.sub(r"[^A-Za-z0-9._ -]+", "_", Path(name).stem).strip() or "video"
    return stem[:80]


# ---------------------------------------------------------------- accounts

_ulock = threading.Lock()
EMAIL_RE = re.compile(r"[^@\s]{1,64}@[^@\s]{1,190}\.[^@\s]{2,}")


def load_users() -> dict:
    return json.loads(USERS_FILE.read_text()) if USERS_FILE.is_file() else {}


def save_users(users: dict) -> None:
    tmp = USERS_FILE.with_suffix(".tmp")
    tmp.write_text(json.dumps(users, indent=1))
    tmp.replace(USERS_FILE)


def hash_password(pw: str, salt: bytes | None = None) -> str:
    salt = salt or secrets.token_bytes(16)
    h = hashlib.scrypt(pw.encode(), salt=salt, n=2 ** 14, r=8, p=1, dklen=32)
    return f"scrypt${salt.hex()}${h.hex()}"


def check_password(pw: str, stored: str) -> bool:
    try:
        _, salt, _h = stored.split("$")
        return secrets.compare_digest(hash_password(pw, bytes.fromhex(salt)), stored)
    except ValueError:
        return False


def find_user(email: str):
    email = email.strip().lower()
    for uid, u in load_users().items():
        if u["email"] == email:
            return uid, u
    return None, None


def logged_in(request: Request) -> str | None:
    uid = request.session.get("uid")
    if uid and re.fullmatch(r"[a-f0-9]{32}", uid) and uid in load_users():
        return uid
    return None


def require_login(request: Request) -> str:
    uid = logged_in(request)
    if not uid:
        raise HTTPException(401, "Please log in again.")
    return uid


def adopt_old_files(uid: str) -> None:
    """The first account takes over the Google link, settings, logo and sends from before accounts."""
    for old, new in ((OLD_TOKEN, token_path(uid)), (OLD_SETTINGS, udir(uid) / "settings.json"),
                     (OLD_LOGO, logo_path(uid))):
        if old.is_file() and not new.exists():
            shutil.move(str(old), str(new))
    with _lock:
        for j in _jobs.values():
            if not j.get("owner"):
                j["owner"] = uid
                (JOBS / f"{j['id']}.json").write_text(json.dumps(j, indent=1))


_attempts: dict[str, list[float]] = {}


def too_many_tries(request: Request) -> bool:
    ip = request.headers.get("x-forwarded-for", "").split(",")[0].strip() or (request.client.host if request.client else "?")
    t = time.time()
    tries = [x for x in _attempts.get(ip, []) if x > t - 600]
    tries.append(t)
    _attempts[ip] = tries
    return len(tries) > 12


# what each plan gets from FrameDrop storage (compressing and editing are free and unlimited for everyone)
PLANS = {"free": {"keep_days": 4, "max_link_gb": 6}, "plus": {"keep_days": 30, "max_link_gb": 0},
         "pro": {"keep_days": 365, "max_link_gb": 0}, "team": {"keep_days": 365, "max_link_gb": 0}}


def plan_of(uid: str) -> dict:
    u = load_users().get(uid, {})
    return PLANS["pro"] if u.get("admin") else PLANS.get(u.get("plan", "free"), PLANS["free"])


def cleanup_storage() -> None:
    """Delete FrameDrop-stored videos whose link has expired."""
    if not storage.configured():
        return
    t = now()
    with _lock:
        jobs = list(_jobs.values())
    for j in jobs:
        if not j.get("expires_at") or j["expires_at"] > t:
            continue
        changed = False
        for v in j["videos"]:
            if v.get("r2_key") and not v.get("r2_deleted"):
                try:
                    storage.delete(v["r2_key"])
                    v["r2_deleted"] = True
                    changed = True
                except Exception:
                    traceback.print_exc()
        if changed:
            save_job(j)


def cleanup_old_files() -> None:
    try:
        cleanup_storage()
    except Exception:
        traceback.print_exc()
    cutoff = time.time() - KEEP_DAYS * 86400
    for folder in (UPLOADS, OUTPUTS):
        for f in folder.iterdir():
            try:
                if f.stat().st_mtime < cutoff:
                    shutil.rmtree(f) if f.is_dir() else f.unlink()
            except OSError:
                pass

# ---------------------------------------------------------------- jobs

_jobs: dict[str, dict] = {}
_lock = threading.Lock()
_queue: "queue.Queue[str]" = queue.Queue()


def save_job(job: dict) -> None:
    with _lock:
        _jobs[job["id"]] = job
        (JOBS / f"{job['id']}.json").write_text(json.dumps(job, indent=1))


def get_job(job_id: str) -> dict | None:
    if not re.fullmatch(r"[a-f0-9]{32}", job_id):
        return None
    with _lock:
        if job_id in _jobs:
            return _jobs[job_id]
    f = JOBS / f"{job_id}.json"
    return json.loads(f.read_text()) if f.is_file() else None


def job_by_token(token: str) -> dict | None:
    if not re.fullmatch(r"[A-Za-z0-9_-]{10,64}", token or ""):
        return None
    with _lock:
        for j in _jobs.values():
            if j.get("share") and secrets.compare_digest(j["share"], token):
                return j
    return None


def get_my_job(job_id: str, uid: str) -> dict:
    job = get_job(job_id)
    if not job or job.get("owner") != uid:
        raise HTTPException(404, "Send not found")
    return job


def share_url(job: dict) -> str:
    return f"{PUBLIC_URL}/s/{job['share']}" if job.get("share") else ""


def log(job: dict, text: str) -> None:
    job["log"].append(f"{datetime.now().strftime('%H:%M:%S')}  {text}")
    save_job(job)


def load_old_jobs() -> None:
    for f in JOBS.glob("*.json"):
        try:
            job = json.loads(f.read_text())
        except Exception:
            continue
        if job.get("status") in ("queued", "working"):
            job["status"] = "failed"
            job["log"].append("The server restarted while this was running. Please start it again.")
        _jobs[job["id"]] = job


def send_all(job: dict, creds, people: list[dict]) -> None:
    """Email every person in `people`; records results on the job."""
    s = job["settings"]
    links = [v for v in job["videos"] if v.get("link")]
    drive_text = "\n".join(f"{v['title']}: {v['link']}" if len(links) > 1 else v["link"]
                           for v in links)
    page = share_url(job)
    links_text = page if (s.get("link_target") == "share" and page) else drive_text
    titles = ", ".join(v["title"] for v in links)
    sender = ""
    if s.get("sender_name") and job.get("sender_email"):
        sender = f'{s["sender_name"]} <{job["sender_email"]}>'
    total = len(people)
    for i, p in enumerate(people, 1):
        try:
            msg = pipeline.build_message(
                sender, p["email"],
                pipeline.fill_template(s["subject"], p["name"], links_text, titles, page, drive_text),
                pipeline.fill_template(s["body"], p["name"], links_text, titles, page, drive_text))
            if EMAIL_METHOD == "smtp":
                pipeline.send_email_smtp(msg)
            else:
                pipeline.send_email_gmail_api(creds, msg)
            job["sent"].append(p)
            job["failed"] = [f for f in job["failed"] if f["email"] != p["email"]]
            log(job, f"Sent to {p['name'] or p['email']} ({i}/{total})")
        except Exception as e:  # keep going, report at the end
            reason = str(e).splitlines()[0][:200]
            job["failed"] = [f for f in job["failed"] if f["email"] != p["email"]]
            job["failed"].append({**p, "reason": reason})
            log(job, f"FAILED to send to {p['email']}: {reason}")
        job["step_progress"] = i / total
        save_job(job)
        if i < total:
            time.sleep(EMAIL_DELAY)


def run_job(job: dict) -> None:
    s = job["settings"]
    uid = job.get("owner", "")
    job["status"] = "working"
    log(job, "Started.")
    creds = pipeline.load_credentials(token_path(uid)) if uid else None
    if job.get("kind") == "direct":
        return run_direct_job(job, creds)
    if creds is None:
        raise RuntimeError("Google is not connected. Open Settings and click 'Connect Google'.")

    folder_id = os.environ.get("DRIVE_FOLDER_ID") or None
    if not folder_id and s.get("drive_folder"):
        folder_id = pipeline.get_or_create_folder(creds, s["drive_folder"])

    n = len(job["videos"])
    for i, v in enumerate(job["videos"], 1):
        label = f"video {i} of {n}" if n > 1 else "the video"
        # 1. convert + logo + clock
        job["step"] = f"Converting {label} to 1080p with logo and clock"
        job["step_progress"] = 0
        log(job, f"Converting '{v['original']}'...")
        last = [0.0]

        def prog(p, last=last):
            job["step_progress"] = p
            if p - last[0] >= 0.02 or p >= 1:
                last[0] = p
                save_job(job)

        job_dir = OUTPUTS / job["id"]
        job_dir.mkdir(exist_ok=True)
        stem = v.get("file_name") or safe_name(v["original"])
        out = job_dir / f"{stem}.mp4"
        if out.exists():
            out = job_dir / f"{stem} ({i}).mp4"
        logo = str(logo_path(uid)) if logo_path(uid).is_file() else None
        if v.get("inputs"):
            job["step"] = f"Joining {len(v['inputs'])} clips into one 1080p video with logo and clock"
            pipeline.merge_videos(v["inputs"], str(out), logo, {**s, "clip_starts": v.get("clip_starts", [])}, prog)
        else:
            pipeline.process_video(v["path"], str(out), logo, s, prog)
        v["output"] = str(out)
        v["size_mb"] = round(out.stat().st_size / 1e6, 1)
        log(job, f"{'Joined and converted' if v.get('inputs') else 'Converted'}: {out.name} ({v['size_mb']} MB).")
        for raw in v.get("inputs") or [v.get("path")]:
            try:
                os.remove(raw)  # raw upload no longer needed
            except (OSError, TypeError):
                pass

        # 2. Google Drive
        job["step"] = f"Uploading {label} to Google Drive"
        job["step_progress"] = 0
        last[0] = 0.0
        v["link"] = pipeline.upload_to_drive(creds, str(out), folder_id, prog)
        log(job, f"On Google Drive: {v['link']}")

    job["expires_at"] = datetime.fromtimestamp(time.time() + KEEP_DAYS * 86400,
                                               timezone.utc).isoformat(timespec="seconds")
    finish_and_email(job, creds)


def finish_and_email(job: dict, creds) -> None:
    """Last part of every send: link-only stops here, otherwise email everyone."""
    if job.get("link_only"):
        job["step"] = "Finished"
        job["status"] = "done"
        log(job, f"Done. Your download link: {share_url(job)}")
        return
    if creds is None:
        raise RuntimeError("Emailing people needs Google connected (Settings). Your link is ready on the Sends page.")
    people = job["recipients"]
    if job.get("test_only"):
        if not job.get("sender_email"):
            raise RuntimeError("Could not read your Google email address for the test send.")
        people = [{"name": "Test", "email": job["sender_email"]}]
        log(job, "Test mode: sending only to you.")
    job["step"] = f"Emailing {len(people)} people"
    job["step_progress"] = 0
    send_all(job, creds, people)
    job["step"] = "Finished"
    job["status"] = "done" if not job["failed"] else "done_with_errors"
    log(job, f"Done. Sent: {len(job['sent'])}. Failed: {len(job['failed'])}.")


def run_direct_job(job: dict, creds) -> None:
    """The browser already compressed the video and put it on Google Drive.
    Share it, then email (or just make the link)."""
    job["step"] = "Making your link"
    for v in job["videos"]:
        if v.get("r2_key"):
            log(job, f"On FrameDrop storage: {v['title']} ({v.get('size_mb')} MB)")
            continue
        if creds is None:
            raise RuntimeError("Google is not connected. Open Settings and click 'Connect Google'.")
        info = pipeline.finish_drive_file(creds, v["drive_id"])
        v["link"] = info.get("webViewLink", "")
        if info.get("size"):
            v["size_mb"] = round(int(info["size"]) / 1e6, 1)
        log(job, f"On Google Drive: {v['title']} ({v.get('size_mb')} MB)")
    finish_and_email(job, creds)


def worker() -> None:
    while True:
        job_id = _queue.get()
        job = get_job(job_id)
        if not job:
            continue
        try:
            if job.get("retry_only"):
                job["retry_only"] = False
                job["status"] = "working"
                people = [{"name": f["name"], "email": f["email"]} for f in job["failed"]]
                job["step"] = f"Retrying {len(people)} failed emails"
                send_all(job, pipeline.load_credentials(token_path(job.get("owner", ""))), people)
                job["step"] = "Finished"
                job["status"] = "done" if not job["failed"] else "done_with_errors"
                log(job, f"Retry done. Still failed: {len(job['failed'])}.")
            else:
                run_job(job)
        except Exception as e:
            traceback.print_exc()
            job["status"] = "failed"
            job["error"] = str(e)
            log(job, f"STOPPED: {e}")
        finally:
            job["finished_at"] = now()
            save_job(job)
            cleanup_old_files()


@app.on_event("startup")
def _start() -> None:
    load_old_jobs()
    cleanup_old_files()
    threading.Thread(target=worker, daemon=True).start()

    def hourly():
        while True:
            time.sleep(3600)
            cleanup_old_files()
    threading.Thread(target=hourly, daemon=True).start()

# ---------------------------------------------------------------- pages

@app.get("/", response_class=HTMLResponse)
def index(request: Request):
    if not logged_in(request):
        return HTMLResponse(render_public(STATIC / "landing.html"))
    return HTMLResponse((STATIC / "index.html").read_text(encoding="utf-8"))


def business() -> dict:
    """Business details shown on public pages (required by ECTA section 43). Set them in Railway variables."""
    reg = os.environ.get("BUSINESS_REG", "").strip()
    vat = os.environ.get("VAT_NUMBER", "").strip()
    return {
        "BUSINESS_NAME": os.environ.get("BUSINESS_NAME", "FrameDrop").strip(),
        "BUSINESS_EMAIL": os.environ.get("BUSINESS_EMAIL", "contact email coming soon").strip(),
        "BUSINESS_ADDRESS": os.environ.get("BUSINESS_ADDRESS", "South Africa").strip(),
        "BUSINESS_REG": (f" · Reg. {reg}" if reg else "") + (f" · VAT {vat}" if vat else ""),
        "VAT_NOTE": "VAT or sales tax for your country is added at checkout where it applies.",
        "PUBLIC_URL": PUBLIC_URL,
    }


def render_public(path: Path, extra: dict | None = None) -> str:
    text = path.read_text(encoding="utf-8")
    vals = {k: html.escape(v) for k, v in business().items()} | (extra or {})
    for k, v in vals.items():
        text = text.replace("{{" + k + "}}", v)
    return text


LEGAL = {"terms": ("Terms of Use", "10 December 2026"), "privacy": ("Privacy Policy", "10 December 2026"),
         "refunds": ("Cancellations & refunds", "10 December 2026"), "about": ("About FrameDrop", "10 December 2026")}


@app.get("/terms", response_class=HTMLResponse)
@app.get("/privacy", response_class=HTMLResponse)
@app.get("/refunds", response_class=HTMLResponse)
@app.get("/about", response_class=HTMLResponse)
def legal_page(request: Request):
    key = request.url.path.strip("/")
    title, updated = LEGAL[key]
    body = render_public(STATIC / "legal" / f"{key}.html")
    return HTMLResponse(render_public(STATIC / "legal" / "_page.html",
                                      {"TITLE": html.escape(title), "UPDATED": "" if key == "about" else f"Last updated {updated}", "BODY": body}))


def new_ref_code(users: dict) -> str:
    taken = {u.get("ref") for u in users.values()}
    while True:
        code = "".join(secrets.choice("abcdefghjkmnpqrstuvwxyz23456789") for _ in range(7))
        if code not in taken:
            return code


@app.get("/login", response_class=HTMLResponse)
def login_page():
    return HTMLResponse((STATIC / "login.html").read_text(encoding="utf-8"))


@app.get("/api/signup_info")
def signup_info():
    """The very first account needs the old app password, so a stranger can't take over the app."""
    return {"needs_code": not load_users() and bool(APP_PASSWORD)}


@app.post("/login")
def login(request: Request, email: str = Form(""), password: str = Form(...)):
    if too_many_tries(request):
        return RedirectResponse("/login?slow=1", status_code=303)
    uid, u = find_user(email)
    if u and check_password(password, u["pw"]):
        request.session.clear()
        request.session["uid"] = uid
        return RedirectResponse("/", status_code=303)
    time.sleep(1)
    return RedirectResponse("/login?wrong=1", status_code=303)


@app.post("/signup")
def signup(request: Request, email: str = Form(...), password: str = Form(...), code: str = Form(""),
           ref: str = Form("")):
    if too_many_tries(request):
        return RedirectResponse("/login?slow=1&new=1", status_code=303)
    email = email.strip().lower()
    if not EMAIL_RE.fullmatch(email):
        return RedirectResponse("/login?bademail=1&new=1", status_code=303)
    if len(password) < 8:
        return RedirectResponse("/login?short=1&new=1", status_code=303)
    with _ulock:
        users = load_users()
        first = not users
        if first and APP_PASSWORD and not secrets.compare_digest(code, APP_PASSWORD):
            time.sleep(1)
            return RedirectResponse("/login?badcode=1&new=1", status_code=303)
        if any(u["email"] == email for u in users.values()):
            return RedirectResponse("/login?taken=1&new=1", status_code=303)
        uid = uuid.uuid4().hex
        users[uid] = {"email": email, "pw": hash_password(password), "created_at": now(),
                      "admin": first, "plan": "free", "ref": new_ref_code(users),
                      "referred_by": next((k for k, x in users.items() if ref and x.get("ref") == ref), "")}
        save_users(users)
    if first:
        adopt_old_files(uid)
    request.session.clear()
    request.session["uid"] = uid
    return RedirectResponse("/", status_code=303)


@app.get("/logout")
def logout(request: Request):
    request.session.clear()
    return RedirectResponse("/login")


@app.get("/theme.css")
def theme_css():
    return FileResponse(STATIC / "theme.css", media_type="text/css")


@app.get("/healthz")
def health():
    return {"ok": True}

# ---------------------------------------------------------------- Google connect

def _flow(state=None, code_verifier=None):
    from google_auth_oauthlib.flow import Flow
    cid, csec = os.environ.get("GOOGLE_CLIENT_ID"), os.environ.get("GOOGLE_CLIENT_SECRET")
    if not cid or not csec:
        raise HTTPException(500, "GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET are not set on the server.")
    cfg = {"web": {"client_id": cid, "client_secret": csec,
                   "auth_uri": "https://accounts.google.com/o/oauth2/auth",
                   "token_uri": "https://oauth2.googleapis.com/token"}}
    return Flow.from_client_config(cfg, scopes=pipeline.SCOPES, state=state,
                                   code_verifier=code_verifier,
                                   redirect_uri=f"{PUBLIC_URL}/google/callback")


@app.get("/google/connect")
def google_connect(request: Request):
    uid = require_login(request)
    flow = _flow()
    url, state = flow.authorization_url(access_type="offline", prompt="consent",
                                        include_granted_scopes="true")
    request.session["oauth_state"] = state
    request.session["oauth_verifier"] = flow.code_verifier
    return RedirectResponse(url)


@app.get("/google/callback")
def google_callback(request: Request):
    uid = require_login(request)
    if request.query_params.get("error"):
        return RedirectResponse("/?google=cancelled")
    flow = _flow(request.session.get("oauth_state"), request.session.get("oauth_verifier"))
    flow.fetch_token(authorization_response=f"{PUBLIC_URL}/google/callback?{request.url.query}")
    token_path(uid).write_text(flow.credentials.to_json())
    return RedirectResponse("/?google=connected")


def google_email(creds) -> str:
    from google.auth.transport.requests import AuthorizedSession
    r = AuthorizedSession(creds).get("https://openidconnect.googleapis.com/v1/userinfo", timeout=20)
    return r.json().get("email", "") if r.ok else ""


@app.post("/google/disconnect")
def google_disconnect(request: Request):
    uid = require_login(request)
    token_path(uid).unlink(missing_ok=True)
    return {"ok": True}

# ---------------------------------------------------------------- API

@app.get("/api/status")
def status(request: Request):
    uid = require_login(request)
    g = {"connected": False, "email": ""}
    try:
        creds = pipeline.load_credentials(token_path(uid))
        if creds:
            g = {"connected": True, "email": google_email(creds)}
    except Exception as e:
        g = {"connected": False, "email": "", "error": f"Google connection expired: {e}"}
    with _ulock:
        users = load_users()
        u = users.get(uid, {})
        if u and not u.get("ref"):
            u["ref"] = new_ref_code(users)
            save_users(users)
    return {"google": g, "settings": load_settings(uid), "has_logo": logo_path(uid).is_file(),
            "user": {"email": u.get("email", ""), "admin": u.get("admin", False), "plan": u.get("plan", "free"),
                     "invite_link": f"{PUBLIC_URL}/?ref={u.get('ref', '')}" if u.get("ref") else "",
                     "invited": sum(1 for x in load_users().values() if x.get("referred_by") == uid)},
            "google_configured": bool(os.environ.get("GOOGLE_CLIENT_ID")),
            "storage": {"ready": storage.configured(), "keep_days": plan_of(uid)["keep_days"],
                        "max_link_gb": plan_of(uid)["max_link_gb"]},
            "email_method": EMAIL_METHOD, "date_formats": list(pipeline.DATE_FORMATS),
            "keep_days": KEEP_DAYS}


@app.post("/api/settings")
async def update_settings(request: Request):
    uid = require_login(request)
    body = await request.json()
    s = load_settings(uid)
    for k, default in DEFAULTS.items():
        if k in body:
            s[k] = type(default)(body[k]) if not isinstance(default, bool) else bool(body[k])
    clean_settings(s)
    save_settings(uid, s)
    return {"ok": True}


@app.post("/api/logo")
async def upload_logo(request: Request, file: UploadFile):
    uid = require_login(request)
    data = await file.read()
    if not data.startswith(b"\x89PNG") and not data[:3] == b"\xff\xd8\xff":
        raise HTTPException(400, "The logo must be a PNG (best, keeps see-through background) or JPG.")
    logo_path(uid).write_bytes(data)
    return {"ok": True}


@app.delete("/api/logo")
def delete_logo(request: Request):
    uid = require_login(request)
    logo_path(uid).unlink(missing_ok=True)
    return {"ok": True}


@app.get("/api/logo")
def get_logo(request: Request):
    uid = require_login(request)
    if not logo_path(uid).is_file():
        raise HTTPException(404)
    return FileResponse(logo_path(uid))


@app.post("/api/upload_chunk")
async def upload_chunk(request: Request, upload_id: str = Form(...), index: int = Form(...),
                       chunk: UploadFile = Form(...)):
    """Videos arrive in small pieces so big files survive slow connections and host limits."""
    uid = require_login(request)
    if not re.fullmatch(r"[a-f0-9]{32}", upload_id):
        raise HTTPException(400, "bad upload id")
    part = UPLOADS / f"{upload_id}.part"
    meta = UPLOADS / f"{upload_id}.next"
    expected = int(meta.read_text()) if meta.is_file() else 0
    if index != expected:
        if index < expected:
            return {"ok": True, "next": expected}  # repeat of a piece we already have
        raise HTTPException(409, f"expected piece {expected}")
    with open(part, "ab") as f:
        while data := await chunk.read(1024 * 1024):
            f.write(data)
    meta.write_text(str(index + 1))
    return {"ok": True, "next": index + 1}


@app.post("/api/uploads/new")
def new_upload(request: Request):
    uid = require_login(request)
    return {"upload_id": uuid.uuid4().hex}


@app.post("/api/jobs")
async def create_job(request: Request):
    uid = require_login(request)
    body = await request.json()
    creds = pipeline.load_credentials(token_path(uid))
    if creds is None:
        raise HTTPException(400, "Connect Google first (Settings, then 'Connect Google').")
    people = pipeline.parse_recipients(body.get("recipients", ""))
    link_only = bool(body.get("link_only"))
    test_only = bool(body.get("test_only")) and not link_only
    if not people and not test_only and not link_only:
        raise HTTPException(400, "Add at least one email address, or choose 'Just make a link'.")
    if link_only:
        people = []
    videos = []
    for v in body.get("videos", []):
        upid = v.get("upload_id", "")
        part = UPLOADS / f"{upid}.part"
        if not re.fullmatch(r"[a-f0-9]{32}", upid) or not part.is_file():
            raise HTTPException(400, f"The upload of {v.get('name')} did not finish. Please try again.")
        final = UPLOADS / f"{upid}{Path(v.get('name', 'video.mp4')).suffix[:8] or '.mp4'}"
        part.rename(final)
        (UPLOADS / f"{upid}.next").unlink(missing_ok=True)
        videos.append({"original": v.get("name", "video"), "path": str(final),
                       "clip_start": str(v.get("clip_start", ""))[:12]})
    if not videos:
        raise HTTPException(400, "Add at least one video.")

    s = load_settings(uid)
    for k, default in DEFAULTS.items():  # this send's choices override saved defaults
        if k in body:
            s[k] = type(default)(body[k]) if not isinstance(default, bool) else bool(body[k])
    clean_settings(s)
    try:
        pipeline.parse_clock_start(s.get("clock_start", ""))
        for v in videos:
            pipeline.parse_clock_start(v["clip_start"])
    except ValueError as e:
        raise HTTPException(400, str(e))

    # name the finished file(s) from the format, e.g. "Home FC vs City - 2026-12-10"
    date_iso = str(body.get("date", ""))[:10]
    merge = bool(body.get("merge")) and len(videos) > 1
    if merge:
        videos = [{"original": " + ".join(v["original"] for v in videos),
                   "inputs": [v["path"] for v in videos],
                   "clip_starts": [v["clip_start"] for v in videos]}]
    for i, v in enumerate(videos, 1):
        v["file_name"] = pipeline.make_file_name(
            s["name_template"], s["project_name"], date_iso, s["date_format"],
            v["original"].split(" + ")[0], part=i if len(videos) > 1 else 0)
        v["title"] = v["file_name"]
    if body.get("remember"):
        save_settings(uid, s)

    job = {"id": uuid.uuid4().hex, "owner": uid, "created_at": now(), "status": "queued",
           "step": "Waiting for the previous job to finish", "step_progress": 0,
           "videos": videos, "recipients": people, "settings": s, "test_only": test_only,
           "link_only": link_only, "merge": merge, "share": secrets.token_urlsafe(16),
           "sender_email": google_email(creds), "sent": [], "failed": [], "log": []}
    what = f"{len(job['videos'][0]['inputs'])} clips joined into one video" if merge else f"{len(videos)} video(s)"
    log(job, f"Queued: {what}, " + ("link only, no emails." if link_only else f"{len(people)} people."))
    _queue.put(job["id"])
    return {"job_id": job["id"]}


@app.post("/api/drive/start")
async def drive_start(request: Request):
    """Start a Google Drive upload that the browser fills directly while it compresses."""
    uid = require_login(request)
    body = await request.json()
    creds = pipeline.load_credentials(token_path(uid))
    if creds is None:
        raise HTTPException(400, "Connect Google first (Settings, then 'Connect Google').")
    name = safe_file_name(str(body.get("name", "video.mp4")))
    s = load_settings(uid)
    folder_id = os.environ.get("DRIVE_FOLDER_ID") or None
    if not folder_id and s.get("drive_folder"):
        folder_id = pipeline.get_or_create_folder(creds, s["drive_folder"])
    origin = request.headers.get("origin") or PUBLIC_URL
    try:
        url = pipeline.start_resumable_upload(creds, name, folder_id, origin)
    except RuntimeError as e:
        raise HTTPException(502, str(e))
    return {"upload_url": url, "name": name}


def safe_file_name(name: str) -> str:
    stem = re.sub(r"[^\w .,()&+'-]+", "_", Path(name).stem).strip(" ._-") or "video"
    return stem[:120] + ".mp4"


@app.post("/api/sends")
async def create_send(request: Request):
    """Record a send whose video(s) the browser already compressed and uploaded to Drive."""
    uid = require_login(request)
    body = await request.json()
    creds = pipeline.load_credentials(token_path(uid))
    link_only = bool(body.get("link_only"))
    test_only = bool(body.get("test_only")) and not link_only
    if creds is None and (not link_only or any(f.get("drive_id") for f in body.get("files", []))):
        raise HTTPException(400, "Connect Google first (Settings, then 'Connect Google').")
    people = [] if link_only else pipeline.parse_recipients(body.get("recipients", ""))
    if not people and not test_only and not link_only:
        raise HTTPException(400, "Add at least one email address, or choose 'Just make a link'.")
    videos = []
    for f in body.get("files", [])[:20]:
        name = safe_file_name(str(f.get("name", "video.mp4")))
        where = {}
        if f.get("r2_key"):
            key = str(f["r2_key"])
            if not key.startswith(uid + "/") or ".." in key or key not in _r2_done:
                raise HTTPException(400, "The upload to FrameDrop storage did not finish. Please try again.")
            where = {"r2_key": key}
            f["size"] = _r2_done.pop(key)
        else:
            fid = str(f.get("drive_id", ""))
            if not re.fullmatch(r"[A-Za-z0-9_-]{10,200}", fid):
                raise HTTPException(400, "The upload to Google Drive did not finish. Please try again.")
            where = {"drive_id": fid}
        videos.append({"original": name, "title": Path(name).stem, **where,
                       "size_mb": round(float(f.get("size", 0) or 0) / 1e6, 1),
                       "duration": float(f.get("duration", 0) or 0),
                       "resolution": str(f.get("resolution", ""))[:20]})
    if not videos:
        raise HTTPException(400, "No video was uploaded.")
    s = load_settings(uid)
    for k, default in DEFAULTS.items():
        if k in body:
            try:
                s[k] = type(default)(body[k]) if not isinstance(default, bool) else bool(body[k])
            except (TypeError, ValueError):
                pass
    clean_settings(s)
    if body.get("remember"):
        save_settings(uid, s)
    job = {"id": uuid.uuid4().hex, "owner": uid, "created_at": now(), "status": "queued", "kind": "direct",
           "step": "Sharing", "step_progress": 0, "videos": videos, "recipients": people,
           "settings": s, "test_only": test_only, "link_only": link_only,
           "share": secrets.token_urlsafe(16),
           "sender_email": google_email(creds) if creds else load_users().get(uid, {}).get("email", ""),
           "sent": [], "failed": [], "log": []}
    if any(v.get("r2_key") for v in videos):
        job["expires_at"] = datetime.fromtimestamp(time.time() + plan_of(uid)["keep_days"] * 86400,
                                                   timezone.utc).isoformat(timespec="seconds")
    log(job, f"Uploaded from the browser: {', '.join(v['title'] for v in videos)}. "
             + ("Link only." if link_only else f"{len(people)} people."))
    _queue.put(job["id"])
    return {"job_id": job["id"]}


# ---------------------------------------------------------------- FrameDrop storage (R2)

_r2_done: dict[str, int] = {}   # finished uploads waiting to be turned into a send: key -> bytes


def _r2_key_ok(uid: str, key: str) -> str:
    key = str(key)
    if not key.startswith(uid + "/") or ".." in key or len(key) > 300:
        raise HTTPException(400, "bad upload")
    return key


@app.post("/api/r2/start")
async def r2_start(request: Request):
    uid = require_login(request)
    if not storage.configured():
        raise HTTPException(400, "FrameDrop storage is not set up yet. Use Google Drive or Save to computer.")
    problem = storage.ensure_ready([PUBLIC_URL, request.headers.get("origin") or PUBLIC_URL])
    if problem:
        raise HTTPException(502, problem)
    body = await request.json()
    name = safe_file_name(str(body.get("name", "video.mp4")))
    key = f"{uid}/{uuid.uuid4().hex[:12]}/{name}"
    return {"key": key, "upload_id": storage.start(key), "name": name,
            "max_bytes": int(plan_of(uid)["max_link_gb"] * 1e9)}


@app.post("/api/r2/part")
async def r2_part(request: Request):
    uid = require_login(request)
    body = await request.json()
    n = int(body.get("n", 0))
    if not 1 <= n <= 10000:
        raise HTTPException(400, "bad part")
    return {"url": storage.part_url(_r2_key_ok(uid, body.get("key")), str(body.get("upload_id")), n)}


@app.post("/api/r2/complete")
async def r2_complete(request: Request):
    uid = require_login(request)
    body = await request.json()
    key = _r2_key_ok(uid, body.get("key"))
    size = storage.complete(key, str(body.get("upload_id")), list(body.get("parts", []))[:10000])
    limit = plan_of(uid)["max_link_gb"]
    if limit and size > limit * 1e9:
        storage.delete(key)
        raise HTTPException(400, f"Free links hold up to {limit:g} GB. Pick a smaller size, save to your computer, "
                                 "use your Google Drive, or upgrade.")
    _r2_done[key] = size
    return {"key": key, "size": size}


@app.post("/api/r2/abort")
async def r2_abort(request: Request):
    uid = require_login(request)
    body = await request.json()
    storage.abort(_r2_key_ok(uid, body.get("key")), str(body.get("upload_id")))
    return {"ok": True}


@app.get("/api/jobs")
def list_jobs(request: Request):
    uid = require_login(request)
    with _lock:
        jobs = sorted((j for j in _jobs.values() if j.get("owner") == uid), key=lambda j: j["created_at"], reverse=True)[:20]
    return [{"id": j["id"], "created_at": j["created_at"], "status": j["status"],
             "videos": [v["title"] for v in j["videos"]], "link_only": j.get("link_only", False),
             "share_url": share_url(j) if j["status"] in ("done", "done_with_errors") else "",
             "sent": len(j["sent"]), "failed": len(j["failed"])} for j in jobs]


@app.get("/api/jobs/{job_id}")
def job_status(request: Request, job_id: str):
    uid = require_login(request)
    job = get_my_job(job_id, uid)
    out = {k: job[k] for k in ("id", "status", "step", "step_progress", "sent", "failed",
                               "log", "created_at", "test_only", "link_only", "merge",
                               "expires_at") if k in job}
    out["share_url"] = share_url(job)
    out["error"] = job.get("error", "")
    out["videos"] = [{"title": v["title"], "link": v.get("link", ""),
                      "size_mb": v.get("size_mb"),
                      "drive_download": pipeline.drive_download_url(v["drive_id"]) if v.get("drive_id") else "",
                      "download": bool(v.get("output") and Path(v["output"]).is_file())}
                     for v in job["videos"]]
    out["total_recipients"] = len(job["recipients"])
    return out


@app.post("/api/jobs/{job_id}/retry")
def retry_failed(request: Request, job_id: str):
    uid = require_login(request)
    job = get_my_job(job_id, uid)
    if not job["failed"] or job["status"] in ("queued", "working"):
        raise HTTPException(400, "Nothing to retry.")
    job["retry_only"] = True
    job["status"] = "queued"
    log(job, "Retry requested.")
    _queue.put(job_id)
    return {"ok": True}


@app.get("/api/jobs/{job_id}/video/{n}")
def download(request: Request, job_id: str, n: int):
    uid = require_login(request)
    job = get_my_job(job_id, uid)
    if not (0 <= n < len(job["videos"])):
        raise HTTPException(404)
    p = job["videos"][n].get("output")
    if not p or not Path(p).is_file():
        raise HTTPException(404, "This file was cleaned up. It is still on Google Drive.")
    return FileResponse(p, filename=Path(p).name, media_type="video/mp4")


@app.post("/api/jobs/{job_id}/unshare")
def unshare(request: Request, job_id: str):
    """Turn off a download page (the Google Drive link keeps working)."""
    uid = require_login(request)
    job = get_my_job(job_id, uid)
    job["share"] = ""
    log(job, "Download page turned off.")
    return {"ok": True}

# ---------------------------------------------------------------- public download page

def _share_files(job: dict) -> list[dict]:
    live = bool(job.get("expires_at")) and job["expires_at"] > now()
    files = []
    for i, v in enumerate(job["videos"]):
        has_file = live and ((bool(v.get("output")) and Path(v["output"]).is_file())
                             or (bool(v.get("r2_key")) and not v.get("r2_deleted")))
        if not (v.get("link") or has_file):
            continue
        fid = v.get("drive_id", "")
        files.append({"n": i, "name": Path(v["output"]).name if v.get("output") else v["title"] + ".mp4",
                      "size_mb": v.get("size_mb"), "drive": v.get("link", ""), "direct": has_file,
                      "duration": v.get("duration"), "resolution": v.get("resolution", ""),
                      "preview": pipeline.drive_preview_url(fid) if fid else "",
                      "download": pipeline.drive_download_url(fid) if fid else ""})
    return files


def _public_job(token: str) -> dict:
    job = job_by_token(token)
    if not job or job["status"] not in ("done", "done_with_errors"):
        raise HTTPException(404, "This link does not exist or has been turned off.")
    return job


def _public_brand(job: dict | None = None) -> dict:
    s = job["settings"] if job else DEFAULTS
    return {k: s.get(k, DEFAULTS[k]) for k in ("brand_name", "brand_tagline", "accent_color")}


@app.get("/s/{token}", response_class=HTMLResponse)
def share_page(token: str):
    if not job_by_token(token):
        return HTMLResponse((STATIC / "share.html").read_text(encoding="utf-8"), status_code=404)
    return HTMLResponse((STATIC / "share.html").read_text(encoding="utf-8"))


@app.get("/s/{token}/info")
def share_info(token: str):
    job = _public_job(token)
    files = _share_files(job)
    return {"brand": _public_brand(job), "files": files, "created_at": job["created_at"],
            "expires_at": job.get("expires_at", ""), "sender": job["settings"].get("sender_name", ""),
            "total_mb": round(sum(f["size_mb"] or 0 for f in files), 1), "promo": _promo(job)}


def _promo(job: dict) -> dict:
    """Free-plan share pages invite the people who receive them to try FrameDrop (and credit the sender)."""
    u = load_users().get(job.get("owner", ""), {})
    if u.get("plan", "free") != "free":
        return {}
    return {"url": f"/?ref={u['ref']}" if u.get("ref") else "/"}


def _share_file(token: str, n: int) -> dict:
    job = _public_job(token)
    f = next((f for f in _share_files(job) if f["n"] == n), None)
    if not f or not f["direct"]:
        raise HTTPException(404, "This download has expired. Ask the sender for a new link.")
    return job["videos"][n]


@app.get("/s/{token}/download/{n}")
def share_download(token: str, n: int):
    v = _share_file(token, n)
    if v.get("r2_key"):
        return RedirectResponse(storage.get_url(v["r2_key"], v["title"] + ".mp4", True))
    return FileResponse(v["output"], filename=Path(v["output"]).name, media_type="video/mp4")


@app.get("/s/{token}/watch/{n}")
def share_watch(token: str, n: int):
    v = _share_file(token, n)
    if v.get("r2_key"):
        return RedirectResponse(storage.get_url(v["r2_key"], v["title"] + ".mp4", False))
    return FileResponse(v["output"], media_type="video/mp4", content_disposition_type="inline")


@app.get("/brand")
def brand():
    return _public_brand()


@app.get("/api/jobs/{job_id}/report.csv")
def report(request: Request, job_id: str):
    uid = require_login(request)
    job = get_my_job(job_id, uid)
    lines = ["name,email,result,reason"]
    q = lambda t: '"' + str(t).replace('"', '""') + '"'
    lines += [",".join(map(q, [p["name"], p["email"], "sent", ""])) for p in job["sent"]]
    lines += [",".join(map(q, [p["name"], p["email"], "FAILED", p.get("reason", "")]))
              for p in job["failed"]]
    return HTMLResponse("\n".join(lines), media_type="text/csv",
                        headers={"Content-Disposition": f'attachment; filename="send-report-{job_id[:8]}.csv"'})
