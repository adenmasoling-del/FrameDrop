"""The three jobs the app does for every video:

1. process_video()  - FFmpeg: convert to 1080p, put the logo on, draw the clock
2. upload_to_drive() - put the finished file on Google Drive, "anyone with the link"
3. send_email()      - email the link(s) to each person, one email per person
"""
from __future__ import annotations

import base64
import json
import os
import re
import shutil
import subprocess
import tempfile
from email.message import EmailMessage
from pathlib import Path
from typing import Callable, Optional

# ---------------------------------------------------------------------------
# 1. FFmpeg
# ---------------------------------------------------------------------------

FONT_CANDIDATES = [
    os.environ.get("FONT_FILE", ""),
    "/usr/share/fonts/truetype/dejavu/DejaVuSansMono-Bold.ttf",
    "/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf",
    "/System/Library/Fonts/Supplemental/Arial Bold.ttf",
    "C:/Windows/Fonts/arialbd.ttf",
]

CORNERS = {
    # name: (x expression, y expression) for overlay (w/h = logo size, W/H = video)
    "top-right": ("W-w-{m}", "{m}"),
    "top-left": ("{m}", "{m}"),
    "bottom-right": ("W-w-{m}", "H-h-{m}"),
    "bottom-left": ("{m}", "H-h-{m}"),
}
TEXT_CORNERS = {
    "top-left": ("{m}", "{m}"),
    "top-right": ("w-tw-{m}", "{m}"),
    "bottom-left": ("{m}", "h-th-{m}"),
    "bottom-right": ("w-tw-{m}", "h-th-{m}"),
    "top-center": ("(w-tw)/2", "{m}"),
    "bottom-center": ("(w-tw)/2", "h-th-{m}"),
}


def find_font() -> str:
    for f in FONT_CANDIDATES:
        if f and Path(f).is_file():
            return f
    raise RuntimeError("No font found for the clock. Set FONT_FILE to a .ttf file.")


def parse_clock_start(text: str) -> int:
    """'45:00' -> 2700, '1:02:03' -> 3723, '' -> 0."""
    text = (text or "").strip()
    if not text:
        return 0
    if not re.fullmatch(r"\d+(:\d{1,2}){0,2}", text):
        raise ValueError(f"Clock start '{text}' should look like 45:00 or 1:30:00")
    total = 0
    for part in text.split(":"):
        total = total * 60 + int(part)
    return total


def clock_text(fmt: str, offset: int) -> str:
    """drawtext expansion text. Written to a file, so no filtergraph escaping."""
    t = f"(t+{offset})" if offset else "t"
    two = lambda e: "%{eif:" + e + ":d:2}"
    if fmt == "hh:mm:ss":
        return (two(f"trunc({t}/3600)") + ":" + two(f"mod(trunc({t}/60),60)")
                + ":" + two(f"mod(trunc({t}),60)"))
    # default "mm:ss" - minutes keep counting past 60 (90:00 for a match)
    return two(f"trunc({t}/60)") + ":" + two(f"mod(trunc({t}),60)")


def probe_duration(path: str) -> float:
    try:
        out = subprocess.run(
            ["ffprobe", "-v", "error", "-show_entries", "format=duration",
             "-of", "default=nw=1:nk=1", path],
            capture_output=True, text=True, timeout=60,
        ).stdout.strip()
        return float(out)
    except Exception:
        return 0.0


def build_ffmpeg_cmd(src: str, dst: str, logo: Optional[str], opts: dict,
                     workdir: str) -> list[str]:
    """Build the FFmpeg command. Font and clock text live in workdir (FFmpeg runs
    there), so no Windows/odd path ever has to be escaped inside the filter."""
    height = int(opts.get("height", 1080))
    margin = int(opts.get("margin", 30))
    cmd = ["ffmpeg", "-hide_banner", "-y", "-i", src]
    use_logo = bool(logo) and Path(logo).is_file()
    if use_logo:
        cmd += ["-i", logo]

    chain = [f"[0:v]scale=-2:{height}:flags=lanczos,setsar=1[base]"]
    last = "base"
    if use_logo:
        lw = int(opts.get("logo_width", 220))
        x, y = CORNERS.get(opts.get("logo_position", "top-right"), CORNERS["top-right"])
        chain.append(f"[1:v]scale={lw}:-1[logo]")
        chain.append(f"[{last}][logo]overlay={x.format(m=margin)}:{y.format(m=margin)}"
                     f":format=auto[withlogo]")
        last = "withlogo"
    if opts.get("show_clock", True):
        Path(workdir, "clock.txt").write_text(
            clock_text(opts.get("clock_format", "mm:ss"),
                       parse_clock_start(opts.get("clock_start", ""))),
            encoding="utf-8")
        shutil.copyfile(find_font(), Path(workdir, "font.ttf"))
        x, y = TEXT_CORNERS.get(opts.get("clock_position", "top-left"), TEXT_CORNERS["top-left"])
        size = int(opts.get("clock_size", 48))
        chain.append(
            f"[{last}]drawtext=fontfile=font.ttf:textfile=clock.txt:expansion=normal"
            f":fontsize={size}:fontcolor=white:box=1:boxcolor=black@0.5:boxborderw=12"
            f":x={x.format(m=margin)}:y={y.format(m=margin)}[withclock]")
        last = "withclock"
    chain.append(f"[{last}]format=yuv420p[out]")

    cmd += [
        "-filter_complex", ";".join(chain),
        "-map", "[out]", "-map", "0:a?",
        "-c:v", "libx264", "-preset", opts.get("preset", os.environ.get("FFMPEG_PRESET", "medium")),
        "-crf", str(opts.get("crf", os.environ.get("FFMPEG_CRF", "20"))),
        "-c:a", "aac", "-b:a", "192k",
        "-movflags", "+faststart",
        "-progress", "pipe:1", "-nostats", "-loglevel", "error",
        dst,
    ]
    return cmd


def probe_stream_info(path: str) -> dict:
    """Frame rate and whether the file has sound, needed to join clips cleanly."""
    info = {"fps": "", "has_audio": False}
    try:
        out = subprocess.run(
            ["ffprobe", "-v", "error", "-show_entries", "stream=codec_type,avg_frame_rate",
             "-of", "json", path], capture_output=True, text=True, timeout=60).stdout
        for s in json.loads(out or "{}").get("streams", []):
            if s.get("codec_type") == "audio":
                info["has_audio"] = True
            elif s.get("codec_type") == "video" and not info["fps"]:
                num, _, den = s.get("avg_frame_rate", "0/0").partition("/")
                if num.isdigit() and den.isdigit() and int(den) and 0 < int(num) / int(den) <= 120:
                    info["fps"] = f"{num}/{den}"
    except Exception:
        pass
    info["fps"] = info["fps"] or "25"
    return info


def clip_offsets(durations: list[float], starts: list[str], first_start: str) -> list[int]:
    """Clock start (seconds) for each joined clip. A clip with its own start
    (e.g. '45:00' for a second half) uses it; otherwise its clock carries on
    from where the previous clip ended."""
    offsets, running = [], parse_clock_start(first_start)
    for i, d in enumerate(durations):
        own = (starts[i] if i < len(starts) else "") or ""
        if i > 0 and own.strip():
            running = parse_clock_start(own)
        offsets.append(running)
        running += int(round(d))
    return offsets


def build_merge_cmd(srcs: list[str], dst: str, logo: Optional[str], opts: dict,
                    workdir: str, durations: list[float], infos: list[dict]) -> list[str]:
    """Join several clips into one 1080p video, in order. Each clip is fitted
    into 1920x1080 (black bars if its shape differs) at the first clip's frame
    rate and gets its own clock; then the clips are joined and the logo added."""
    H = int(opts.get("height", 1080))
    W = int(round(H * 16 / 9 / 2) * 2)
    margin = int(opts.get("margin", 30))
    fps = infos[0]["fps"] if infos else "25"
    n = len(srcs)
    cmd = ["ffmpeg", "-hide_banner", "-y"]
    for s in srcs:
        cmd += ["-i", s]
    silent = {}  # clip index -> input index of a silent track, for clips with no sound
    for i, info in enumerate(infos):
        if not info["has_audio"]:
            silent[i] = n + len(silent)
            cmd += ["-f", "lavfi", "-t", f"{max(durations[i], 0.1):.3f}",
                    "-i", "anullsrc=r=48000:cl=stereo"]
    use_logo = bool(logo) and Path(logo).is_file()
    logo_idx = n + len(silent)
    if use_logo:
        cmd += ["-i", logo]

    show_clock = opts.get("show_clock", True)
    offsets = [0] * n
    if show_clock:
        shutil.copyfile(find_font(), Path(workdir, "font.ttf"))
        offsets = clip_offsets(durations, opts.get("clip_starts") or [], opts.get("clock_start", ""))
    chain, pairs = [], []
    for i in range(n):
        v = (f"[{i}:v]scale={W}:{H}:force_original_aspect_ratio=decrease:flags=lanczos,"
             f"pad={W}:{H}:(ow-iw)/2:(oh-ih)/2,setsar=1,fps={fps}")
        if show_clock:
            Path(workdir, f"clock{i}.txt").write_text(
                clock_text(opts.get("clock_format", "mm:ss"), offsets[i]), encoding="utf-8")
            x, y = TEXT_CORNERS.get(opts.get("clock_position", "top-left"), TEXT_CORNERS["top-left"])
            v += (f",drawtext=fontfile=font.ttf:textfile=clock{i}.txt:expansion=normal"
                  f":fontsize={int(opts.get('clock_size', 48))}:fontcolor=white:box=1"
                  f":boxcolor=black@0.5:boxborderw=12:x={x.format(m=margin)}:y={y.format(m=margin)}")
        chain.append(v + f"[v{i}]")
        a_src = f"{silent[i]}:a" if i in silent else f"{i}:a:0"
        chain.append(f"[{a_src}]aresample=48000,aformat=sample_rates=48000:channel_layouts=stereo[a{i}]")
        pairs.append(f"[v{i}][a{i}]")
    chain.append("".join(pairs) + f"concat=n={n}:v=1:a=1[joined][aout]")
    last = "joined"
    if use_logo:
        lw = int(opts.get("logo_width", 220))
        x, y = CORNERS.get(opts.get("logo_position", "top-right"), CORNERS["top-right"])
        chain.append(f"[{logo_idx}:v]scale={lw}:-1[logo]")
        chain.append(f"[{last}][logo]overlay={x.format(m=margin)}:{y.format(m=margin)}"
                     f":format=auto[withlogo]")
        last = "withlogo"
    chain.append(f"[{last}]format=yuv420p[out]")
    cmd += [
        "-filter_complex", ";".join(chain),
        "-map", "[out]", "-map", "[aout]",
        "-c:v", "libx264", "-preset", opts.get("preset", os.environ.get("FFMPEG_PRESET", "medium")),
        "-crf", str(opts.get("crf", os.environ.get("FFMPEG_CRF", "20"))),
        "-c:a", "aac", "-b:a", "192k",
        "-movflags", "+faststart",
        "-progress", "pipe:1", "-nostats", "-loglevel", "error",
        dst,
    ]
    return cmd


def merge_videos(srcs: list[str], dst: str, logo: Optional[str], opts: dict,
                 on_progress: Callable[[float], None] = lambda p: None) -> None:
    """Join clips (e.g. first and second half) into one finished video."""
    durations = [probe_duration(s) for s in srcs]
    infos = [probe_stream_info(s) for s in srcs]
    with tempfile.TemporaryDirectory() as work:
        cmd = build_merge_cmd([os.path.abspath(s) for s in srcs], os.path.abspath(dst),
                              os.path.abspath(logo) if logo else None, opts, work,
                              durations, infos)
        _run_ffmpeg(cmd, work, sum(durations), on_progress)
    on_progress(1.0)


def _run_ffmpeg(cmd: list[str], work: str, duration: float,
                on_progress: Callable[[float], None]) -> None:
    proc = subprocess.Popen(cmd, cwd=work, stdout=subprocess.PIPE,
                            stderr=subprocess.PIPE, text=True)
    for line in proc.stdout:  # type: ignore[union-attr]
        if line.startswith("out_time_us=") and duration > 0:
            try:
                secs = int(line.split("=", 1)[1]) / 1_000_000
                on_progress(max(0.0, min(1.0, secs / duration)))
            except ValueError:
                pass
    err = proc.stderr.read() if proc.stderr else ""
    if proc.wait() != 0:
        raise RuntimeError("FFmpeg could not process this video: "
                           + (err.strip().splitlines() or ["unknown error"])[-1])


def process_video(src: str, dst: str, logo: Optional[str], opts: dict,
                  on_progress: Callable[[float], None] = lambda p: None) -> None:
    duration = probe_duration(src)
    with tempfile.TemporaryDirectory() as work:
        cmd = build_ffmpeg_cmd(os.path.abspath(src), os.path.abspath(dst),
                               os.path.abspath(logo) if logo else None, opts, work)
        proc = subprocess.Popen(cmd, cwd=work, stdout=subprocess.PIPE,
                                stderr=subprocess.PIPE, text=True)
        for line in proc.stdout:  # type: ignore[union-attr]
            if line.startswith("out_time_us=") and duration > 0:
                try:
                    secs = int(line.split("=", 1)[1]) / 1_000_000
                    on_progress(max(0.0, min(1.0, secs / duration)))
                except ValueError:
                    pass
        err = proc.stderr.read() if proc.stderr else ""
        if proc.wait() != 0:
            raise RuntimeError("FFmpeg could not process this video: "
                               + (err.strip().splitlines() or ["unknown error"])[-1])
    on_progress(1.0)


# ---------------------------------------------------------------------------
# Google sign-in (one connection is used for both Drive and Gmail)
# ---------------------------------------------------------------------------

SCOPES = [
    "openid",
    "https://www.googleapis.com/auth/userinfo.email",
    "https://www.googleapis.com/auth/drive.file",
    "https://www.googleapis.com/auth/gmail.send",
]


def load_credentials(token_path: Path):
    """Return valid Google credentials or None if Google isn't connected."""
    from google.oauth2.credentials import Credentials
    from google.auth.transport.requests import Request

    info = None
    if token_path.is_file():
        info = json.loads(token_path.read_text())
    elif os.environ.get("GOOGLE_TOKEN_JSON"):
        info = json.loads(os.environ["GOOGLE_TOKEN_JSON"])
    if not info:
        return None
    creds = Credentials.from_authorized_user_info(info, SCOPES)
    if not creds.valid and creds.refresh_token:
        creds.refresh(Request())
        token_path.write_text(creds.to_json())
    return creds


# ---------------------------------------------------------------------------
# 2. Google Drive
# ---------------------------------------------------------------------------

def get_or_create_folder(creds, name: str) -> str:
    from googleapiclient.discovery import build
    drive = build("drive", "v3", credentials=creds, cache_discovery=False)
    safe = name.replace("'", "\\'")
    found = drive.files().list(
        q=f"name='{safe}' and mimeType='application/vnd.google-apps.folder' and trashed=false",
        fields="files(id)", spaces="drive").execute().get("files", [])
    if found:
        return found[0]["id"]
    folder = drive.files().create(
        body={"name": name, "mimeType": "application/vnd.google-apps.folder"},
        fields="id").execute()
    return folder["id"]


def upload_to_drive(creds, path: str, folder_id: Optional[str],
                    on_progress: Callable[[float], None] = lambda p: None) -> str:
    from googleapiclient.discovery import build
    from googleapiclient.http import MediaFileUpload

    drive = build("drive", "v3", credentials=creds, cache_discovery=False)
    meta = {"name": Path(path).name}
    if folder_id:
        meta["parents"] = [folder_id]
    media = MediaFileUpload(path, mimetype="video/mp4", resumable=True,
                            chunksize=16 * 1024 * 1024)
    request = drive.files().create(body=meta, media_body=media,
                                   fields="id, webViewLink", supportsAllDrives=True)
    response = None
    while response is None:
        status, response = request.next_chunk(num_retries=5)
        if status:
            on_progress(status.progress())
    on_progress(1.0)
    drive.permissions().create(
        fileId=response["id"], body={"type": "anyone", "role": "reader"},
        supportsAllDrives=True).execute()
    return response["webViewLink"]


def start_resumable_upload(creds, name: str, folder_id: Optional[str], origin: str) -> str:
    """Open a Google Drive resumable upload session that the browser then fills
    directly (video never passes through this server). Sending the browser's
    Origin makes Google allow the browser's upload requests (CORS)."""
    from google.auth.transport.requests import AuthorizedSession
    meta = {"name": name, "mimeType": "video/mp4"}
    if folder_id:
        meta["parents"] = [folder_id]
    r = AuthorizedSession(creds).post(
        "https://www.googleapis.com/upload/drive/v3/files"
        "?uploadType=resumable&supportsAllDrives=true&fields=id,name,size",
        json=meta, timeout=30,
        headers={"X-Upload-Content-Type": "video/mp4", "Origin": origin})
    if r.status_code != 200 or not r.headers.get("Location"):
        raise RuntimeError(f"Google Drive would not start the upload ({r.status_code}): {r.text[:200]}")
    return r.headers["Location"]


def finish_drive_file(creds, file_id: str) -> dict:
    """Make an uploaded file viewable by anyone with the link; return its details."""
    from googleapiclient.discovery import build
    drive = build("drive", "v3", credentials=creds, cache_discovery=False)
    drive.permissions().create(fileId=file_id, body={"type": "anyone", "role": "reader"},
                               supportsAllDrives=True).execute()
    return drive.files().get(fileId=file_id, fields="id,name,size,webViewLink",
                             supportsAllDrives=True).execute()


def drive_download_url(file_id: str) -> str:
    return f"https://drive.google.com/uc?export=download&id={file_id}"


def drive_preview_url(file_id: str) -> str:
    return f"https://drive.google.com/file/d/{file_id}/preview"


# ---------------------------------------------------------------------------
# 3. Email (Gmail API over HTTPS - works on hosts that block email ports)
# ---------------------------------------------------------------------------

def parse_recipients(text: str) -> list[dict]:
    """Accepts lines like 'Thabo, thabo@x.com', 'thabo@x.com', or a pasted CSV
    with a header row 'name,email'. Duplicates are dropped."""
    people, seen = [], set()
    for raw in (text or "").splitlines():
        line = raw.strip().strip("\ufeff")
        if not line:
            continue
        parts = [p.strip().strip('"') for p in re.split(r"[,;\t]", line)]
        email = next((p for p in parts if re.fullmatch(r"[^@\s]+@[^@\s]+\.[^@\s]+", p)), None)
        if not email:
            continue  # header row or junk
        name = next((p for p in parts if p and p != email), "")
        key = email.lower()
        if key in seen:
            continue
        seen.add(key)
        people.append({"name": name, "email": email})
    return people


def fill_template(template: str, name: str, links_text: str, titles: str,
                  share_link: str = "", drive_links: str = "") -> str:
    first = (name or "").split(" ")[0] if name else ""
    return (template.replace("{name}", name or "there")
            .replace("{first_name}", first or "there")
            .replace("{links}", links_text)
            .replace("{share_link}", share_link)
            .replace("{drive_links}", drive_links)
            .replace("{title}", titles))


# ---------------------------------------------------------------------------
# File naming
# ---------------------------------------------------------------------------

DATE_FORMATS = {
    "YYYY-MM-DD": "%Y-%m-%d",
    "DD-MM-YYYY": "%d-%m-%Y",
    "DD.MM.YYYY": "%d.%m.%Y",
    "DD Mon YYYY": "%d %b %Y",
    "YYYYMMDD": "%Y%m%d",
}


def make_file_name(template: str, project: str, date_iso: str, date_format: str,
                   original: str = "", part: int = 0) -> str:
    """'{project} - {date}' + 'Home FC vs City' + '2026-12-10' -> 'Home FC vs City - 2026-12-10'.
    When several separate videos go in one send, each gets ' - Part N' (or {part})."""
    from datetime import date as _date
    try:
        d = _date.fromisoformat((date_iso or "").strip())
    except ValueError:
        d = _date.today()
    date_txt = d.strftime(DATE_FORMATS.get(date_format, "%Y-%m-%d"))
    tpl = template or "{project} - {date}"
    name = (tpl.replace("{project}", (project or "").strip() or "Video")
               .replace("{date}", date_txt)
               .replace("{original}", Path(original or "video").stem)
               .replace("{part}", f"Part {part}" if part else ""))
    if part and "{part}" not in tpl:
        name += f" - Part {part}"
    name = re.sub(r"[^\w .,()&+'-]+", "_", name)
    name = re.sub(r"\s+", " ", name).strip(" -_.") or "video"
    return name[:120]


def build_message(sender: str, to: str, subject: str, body: str) -> EmailMessage:
    msg = EmailMessage()
    if sender:
        msg["From"] = sender
    msg["To"] = to
    msg["Subject"] = subject
    msg.set_content(body)
    return msg


def send_email_gmail_api(creds, msg: EmailMessage) -> None:
    from googleapiclient.discovery import build
    gmail = build("gmail", "v1", credentials=creds, cache_discovery=False)
    raw = base64.urlsafe_b64encode(msg.as_bytes()).decode()
    gmail.users().messages().send(userId="me", body={"raw": raw}).execute()


def send_email_smtp(msg: EmailMessage) -> None:
    """Optional fallback: Gmail app password over SMTP (SMTP_USER/SMTP_PASSWORD)."""
    import smtplib
    host = os.environ.get("SMTP_HOST", "smtp.gmail.com")
    port = int(os.environ.get("SMTP_PORT", "465"))
    with smtplib.SMTP_SSL(host, port, timeout=60) as s:
        s.login(os.environ["SMTP_USER"], os.environ["SMTP_PASSWORD"])
        s.send_message(msg)
