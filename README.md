# FrameDrop

Cut, compress and send match footage. Live at https://framedrop-production.up.railway.app

## How it works (v3)
- **Everything is compressed in your browser** (Chrome or Edge, desktop). Your video never goes through the FrameDrop server; it streams straight to your Google Drive *while* it compresses, so there is no separate upload wait.
- Keep the tab open until the export window says **Ready to share**. A laptop on power and Wi-Fi/cable is best for full games.
- **Fit to a size**: type the final size (e.g. 3 GB for a whole 150 GB drone game) and FrameDrop picks the best bitrate. **Pick a quality**: High / Balanced / Small.
- Resolutions up to **6K** (3456p). 4K and 6K use H.265 and need a computer with hardware H.265 encoding (most recent NVIDIA/AMD/Intel GPUs and Apple Silicon). The panel tells you if your computer can't do it.
- The share link opens a page where people **watch the video first**, then download.
- Google Drive free storage is 15 GB, roughly 5 full games at 3 GB.

## Editor shortcuts
Space play/pause · S split at playhead · Del delete clip · Ctrl+Z undo · Ctrl+Shift+Z / Ctrl+Y redo · ←/→ step · Home go to start · [ ] nudge clip. Drag a clip's edges to trim, drag a clip to reorder.

## Notes
- Exports are fragmented MP4 (so they can upload while compressing). They play in browsers, VLC, Drive, Premiere/Resolve; a few very old players may not open them.
- Settings → Logo is the image burned into videos (e.g. a club badge). FrameDrop's own brand files are in `app/static/assets/brand/`.
- Railway variables: PUBLIC_URL, DATA_DIR=/data, APP_PASSWORD, SECRET_KEY, GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET.
- Compression engine: Mediabunny (MPL-2.0), vendored in `app/static/assets/`.

---

## Older notes (v2)


Web app that joins, converts and brands match videos with a logo and running clock, then shares them by download link or email through Google Drive.

**What it does, in one step:** you open a web page, drop in a video, and press **Process and send**. The app then:

1. **Joins clips** into one video if you want (for example first half + second half).
2. **Converts** the video to 1080p (Full HD, plays everywhere).
3. **Puts your logo** in a corner and **draws a running clock** on it (for example 45:00 → 90:00 for a second half).
4. **Names the file** in your house style, for example `Home FC vs City - 06 Dec 2026.mp4`.
5. **Uploads** the finished video to your **Google Drive** and makes a "anyone with the link can view" link.
6. Makes a **download page** for the send (a clean page with a video preview, a Download button, file size and expiry date) and gives you its **link to copy and paste**.
7. **Emails** that link to everyone on your list, one personal email each ("Hi Thabo, …"), or skips the email if you only want the link.
8. Shows you **who received it and who didn't**, with a button to retry the failed ones.

No more converting in one app, editing in another and sending through a transfer service.
It works from any computer or phone browser, and you can drop in several videos at once.

---

## Part 1: Where the app lives (hosting) and what it costs

Video conversion needs a real server, so the app has to be hosted somewhere. Three good choices
(prices checked December 2026, before tax):

| Option | Monthly cost | Good for | Effort |
|---|---|---|---|
| **Railway** (recommended) | **$5 plan**, includes $5 of usage. A few videos a week usually stays within it or adds a dollar or two. | Easiest and cheapest. You only pay for the minutes the server is actually busy. | Easy, about 20 minutes |
| **Render** | **$25** for the "1 CPU / 2 GB" server, plus **$0.25 per GB** of disk (20 GB = $5). About **$30** total. | A fixed, predictable bill. | Easy, about 20 minutes |
| **Your own server (VPS)**, e.g. Hetzner | From about **€6.50** for 2 CPUs and 4 GB memory. | Most power for the money. | Needs someone comfortable with a command line |

Notes:
- Don't use Render's $7 "0.5 CPU" server or any free tier. They are far too slow for Full HD video.
- **How long it takes:** on a 1 to 2 CPU server, expect roughly **the length of the video, or a bit less**, to convert (a 10-minute clip takes about 5 to 10 minutes). A full 90-minute match can take over an hour. You don't need to keep the page open after the upload finishes.
- Sources: [Railway pricing](https://docs.railway.com/pricing/plans), [Render pricing](https://render.com/pricing), [Hetzner Cloud](https://www.hetzner.com/cloud/).

---

## Part 2: One-time setup (about 1 hour)

You'll do four things once: **(A)** put the app files on GitHub, **(B)** get keys from Google, **(C)** start the app on Railway, **(D)** connect your Google account inside the app.

### A. Put the app files on GitHub (free)

1. Create a free account at [github.com](https://github.com) if you don't have one.
2. Click **+** (top right) → **New repository**. Name it `video-sender`, choose **Private**, click **Create repository**.
3. On the next page click **uploading an existing file**. Unzip `video-sender.zip` on your computer, open the `video-sender` folder, select **everything inside it** (including the `app` folder) and drag it onto the page. Click **Commit changes**.

### B. Get your Google keys (free)

This lets the app save to your Google Drive and send emails from your Gmail. It uses the Google account you'll sign in with later.

1. Go to [console.cloud.google.com](https://console.cloud.google.com) and sign in with the Google account that should **store the videos and send the emails**.
2. At the top, click the project picker → **New project** → name it `Video Sender` → **Create**. Make sure it's selected.
3. Turn on the two services: open [Google Drive API](https://console.cloud.google.com/apis/library/drive.googleapis.com) → **Enable**. Then open [Gmail API](https://console.cloud.google.com/apis/library/gmail.googleapis.com) → **Enable**.
4. Open [Google Auth Platform](https://console.cloud.google.com/auth/overview) → **Get started**:
   - App name: `Video Sender`. Support email: your email.
   - Audience: **External**.
   - Contact email: your email. Agree and **Create**.
5. In the left menu click **Audience** → under *Publishing status* click **Publish app** → **Confirm**.
   *(This matters. If you skip it, Google disconnects the app every 7 days.)*
6. In the left menu click **Clients** → **Create client**:
   - Application type: **Web application**. Name: `Video Sender`.
   - Leave **Authorized redirect URIs** for now. You'll add it in step C6 once you know your app's web address.
   - Click **Create**. Copy the **Client ID** and **Client secret** into a note. You need them in step C.

### C. Start the app on Railway

1. Go to [railway.com](https://railway.com), click **Login** → **GitHub**, and allow access.
2. Choose the **Hobby** plan ($5/month) and add a card.
3. Click **New Project** → **Deploy from GitHub repo** → pick `video-sender`. Railway finds the setup by itself and starts building (2 to 4 minutes).
4. Click the new service → **Settings** → **Networking** → **Generate Domain**. You get an address like `video-sender-production.up.railway.app`. Copy it.
5. Click **Variables** → **Raw Editor** and paste this, filling in your own values:

   ```
   APP_PASSWORD=choose-a-long-password-you-will-type-to-open-the-app
   SECRET_KEY=type-any-long-random-letters-and-numbers-here-at-least-40
   PUBLIC_URL=https://video-sender-production.up.railway.app
   GOOGLE_CLIENT_ID=paste-from-step-B6
   GOOGLE_CLIENT_SECRET=paste-from-step-B6
   DATA_DIR=/data
   WORK_DIR=/tmp/work
   FFMPEG_PRESET=veryfast
   ```
   Use your real address from step 4 in `PUBLIC_URL`, starting with `https://` and with no `/` at the end. Click **Update**.
6. Back in Google ([Clients](https://console.cloud.google.com/auth/clients)), open your `Video Sender` client. Under **Authorized redirect URIs** click **Add URI** and enter your address followed by `/google/callback`, for example:
   `https://video-sender-production.up.railway.app/google/callback`
   Click **Save**.
7. In Railway, right-click on the empty canvas (or press **Ctrl/Cmd + K**) → **Volume** → attach it to the video-sender service with mount path **`/data`**. This keeps your settings, logo and Google connection safe when the app restarts.
8. Railway redeploys. When it shows **Active**, open your address in the browser.

<details>
<summary><b>Using Render instead of Railway</b></summary>

1. At [render.com](https://render.com), sign in with GitHub → **New** → **Blueprint** → pick `video-sender`. Render reads the included `render.yaml` (1 CPU / 2 GB server with a 20 GB disk at `/data`).
2. When it asks for values, fill in `APP_PASSWORD`, `PUBLIC_URL` (your `https://….onrender.com` address, which you can fix later under **Environment**), `GOOGLE_CLIENT_ID` and `GOOGLE_CLIENT_SECRET`.
3. Do step C6 above with your `onrender.com` address.
</details>

<details>
<summary><b>Using your own server (for a technical helper)</b></summary>

On an Ubuntu server with Docker installed and a domain pointing at it:
```
git clone <your repo> video-sender && cd video-sender
cp .env.example .env        # fill in the values, PUBLIC_URL=https://your.domain
DOMAIN=your.domain docker compose up -d --build
```
Caddy (included) gets the HTTPS certificate automatically. Data is kept in `./data`.
</details>

### D. First time in the app

1. Open your app's address and type your `APP_PASSWORD`.
2. Click **Connect Google** and sign in with the same Google account as in step B.
   Google will show **"Google hasn't verified this app"**. That's expected, because it's your own private app. Click **Advanced** → **Go to Video Sender (unsafe)** → tick all the boxes → **Continue**.
3. Scroll to **Settings** → **Choose logo** → pick your logo (a PNG with a see-through background looks best). Click **Save settings**.
4. Do a test: drop in a short video, tick **Test run: send the email only to me**, and press **Process and send**. Check your inbox.

Setup is done.

---

## Part 3: Everyday use

1. Open the app's address (bookmark it, it works on a phone too).
2. **Drag the video(s)** onto the **+** box, or click it to choose.
3. **Several clips?** Turn on **Join these clips into one video** to get one finished video. Use the ↑ ↓ arrows to put them in order. See *Joining clips* below.
4. **Name:** type the **Project / teams** (e.g. `Home FC vs City U19`) and pick the **Date** (today is filled in). The line underneath shows the exact file name you'll get.
5. **How do you want to share it?**
   - **Email it to people:** the list from last time is already there. Add or remove people: one per line, `Name, email` or just `email`. To bring in a list from Excel, save it as CSV (columns `name,email`) and click **Load from a CSV file**.
   - **Just make a link:** no emails are sent. You get a link to paste into WhatsApp, Teams or your own email.
6. (Optional) Open **Email message** to change the subject or text, or **Clock and logo** to change the clock. For a second half on its own, put `45:00` in **Clock starts at**.
7. Press **Process and send** (or **Process and make link**).
8. Wait for the upload bar to finish. After that you can close the page; the server carries on.
9. At the end you see the **download link** with a **Copy link** button, the Google Drive link(s), the list of people it was **sent to**, and anyone it **failed** for, with a **Try these again** button and a **send report** you can download.

Past sends are listed under **Recent sends**, each with **Copy link** and **Open**.

### Joining clips (merge)

- Add all the clips, turn on **Join these clips into one video, in this order**, and sort them with the arrows.
- The clock on clip 1 starts at **Clock starts at** (under *Clock and logo*). Each later clip has a small **clock** box:
  - leave it **empty** and the clock carries on from where the previous clip ended (good for a recording that was split into pieces);
  - type **`45:00`** to restart the clock for the second half (and e.g. `90:00` for extra time).
- Clips of different sizes or frame rates are fine. Anything that isn't 16:9 gets black bars instead of being stretched. Clips with no sound get silence.
- Joining takes about as long as converting all the clips one after the other.

### File names

- Every finished file is named from a **format** plus what the analyst types on each send. The default format is `{project} - {date}`, giving `Home FC vs City - 06 Dec 2026.mp4`.
- Change the format once under **Settings → File name format**. You can use `{project}`, `{date}`, `{original}` (the uploaded file's own name) and `{part}`. Pick the **Date style** there too (`2026-12-06`, `06-12-2026`, `06.12.2026`, `06 Dec 2026` or `20261206`).
- If you send several videos *without* joining them, each gets ` - Part 1`, ` - Part 2`, … at the end (or wherever you put `{part}`).
- The same name is used on Google Drive, on the download page and as `{title}` in the email.

### The download link and page

- Each send gets **one private link** like `https://your-app/s/Xy7…`. Anyone with the link can open it; nobody else can find it. Nobody needs the app password.
- The page shows your logo and name, the file name and size, a **video preview**, a big **Download** button, a **Google Drive** button and the **expiry date**.
- The direct download is served by your app for **`KEEP_DAYS`** days (default 3). After that the page still opens and points to the Google Drive copy, which never expires.
- To stop a link working, open the send and click **Turn off this download link**. The Google Drive link keeps working.
- In emails, `{links}` is the download page by default. To send the Google Drive link instead, change **Settings → Links in emails open**. You can also put `{share_link}` or `{drive_links}` in the message yourself.
- **Cost to keep in mind:** direct downloads come from your server, so each download uses its internet traffic. On Railway that's **$0.05 per GB** ([Railway pricing](https://docs.railway.com/pricing/plans)): a 2 GB match video downloaded by 20 people is 40 GB, about $2. Watching or downloading through the Google Drive button costs you nothing. If that adds up, set **Links in emails open → Google Drive directly**, or lower `KEEP_DAYS`.

### The look

Under **Settings → Links and look** you can set the **name** shown at the top of every page, the **headline** on the home page, and the **main colour** (buttons, background glow). Your logo from Settings is shown on the login page and the download page too.

### What the clock options mean

| Option | Example |
|---|---|
| Minutes:seconds | `67:30`. Minutes keep counting past 60, like a match clock. |
| Hours:minutes:seconds | `01:07:30` |
| Clock starts at | Empty or `0:00` starts at zero. `45:00` starts the second half. `1:30:00` also works. |

### In the email text you can use

`{first_name}` → Thabo · `{name}` → Thabo Mokoena · `{links}` → the download page link (or Google Drive, see Settings) · `{share_link}` → always the download page · `{drive_links}` → always the Google Drive link(s) · `{title}` → the video's file name.
If a person has no name in the list, it says "there" ("Hi there").

---

## Good to know

- **Sending limits:** Gmail lets a normal account email about **500 people per day** (about 2,000 for Google Workspace). The app sends one email per person, about one per second.
- **Where videos go:** a Google Drive folder called **Processed videos** (you can rename it in Settings). Anyone with the link can watch. Nobody else can find them.
- **Copies on the server** are deleted after 3 days (`KEEP_DAYS`) to save space. They stay on Google Drive, and the download page then sends people there.
- **Speed vs. quality:** `FFMPEG_PRESET=veryfast` is quick with a slightly bigger file. `medium` gives smaller files but is about twice as slow. `FFMPEG_CRF=20` is the quality (18 is better and bigger, 23 is smaller).
- **Security:** only people who know `APP_PASSWORD` can use the app. Don't share it, because the app sends email as you.

## If something goes wrong

| You see | What to do |
|---|---|
| "Google: not connected" or "connection expired" | Settings → **Connect Google** again. If it keeps happening every week, do step B5 (**Publish app**). |
| Google says **redirect_uri_mismatch** | The address in step C6 must exactly match `PUBLIC_URL` + `/google/callback` (https, no extra `/`). |
| Google says **access blocked / API not enabled** | Do step B3 again (turn on both Drive API and Gmail API). |
| Some emails **failed** | Check the address for typos, then click **Try these again**. If many fail at once, you may have hit Gmail's daily limit. Try again tomorrow. |
| Upload stops on a big file | Check your internet connection and try again. Large files are sent in small pieces, so a short drop is retried by itself. |
| "The server restarted while this was running" | Press send again. This happens if the host restarts the app during a job. |
| Page asks for the password all the time | Make sure `SECRET_KEY` is set to a fixed value in the host's variables. |
| Download links start with `http://localhost` | Set `PUBLIC_URL` to your app's real address (step C5). Links are built from it. |
| The download page says "This link isn't available" | The link was turned off, mistyped, or the send didn't finish. Copy it again from **Recent sends**. |
| Joining clips fails | Check each clip plays on its own. A clip that is only sound, or a damaged file, can't be joined. |

## For a technical helper

- Python FastAPI app in `app/`. `pipeline.py` has the FFmpeg, Drive and Gmail code. `main.py` has the web routes and a single background worker, so jobs run one at a time in order.
- Pages: `static/index.html` (app), `static/login.html`, `static/share.html` (public download page). Shared styles in `static/theme.css`, served at `/theme.css`; `--accent` comes from the `accent_color` setting.
- Merge: `pipeline.merge_videos()` builds one `filter_complex`: each input → `scale` to fit 1920x1080 + `pad` + `setsar=1` + `fps` (first clip's rate) + its own `drawtext` clock (offset per clip, see `clip_offsets()`), audio → 48 kHz stereo (`anullsrc` for silent clips) → `concat` → logo `overlay` → `libx264`.
- File names: `pipeline.make_file_name()`; settings `name_template`, `date_format`, `project_name`.
- Download page: each job has a random `share` token (`secrets.token_urlsafe(16)`). Public routes, no login: `/s/{token}`, `/s/{token}/info`, `/s/{token}/download/{n}`, `/s/{token}/watch/{n}` (range requests, for the preview), `/brand`, `/brand/logo`. Direct files are served only until the job's `expires_at` (finish + `KEEP_DAYS`). `POST /api/jobs/{id}/unshare` clears the token. Pages send `noindex` and `no-referrer`.
- Jobs created before this update have no share token, so they show no download link. New sends do.
- The FFmpeg filter is `scale=-2:1080:flags=lanczos` → logo `overlay` (scaled to `logo_width`, margin 30 px) → `drawtext` clock from a text file (no escaping trouble) → `libx264 -crf 20`, `yuv420p`, AAC 192k, `+faststart`. Videos without sound work too.
- Google sign-in is one OAuth "Web application" client with scopes `drive.file`, `gmail.send` and `userinfo.email`. The token is stored in `DATA_DIR/google_token.json`.
- Email goes through the **Gmail API over HTTPS**, so it works on hosts that block email ports. To send with a Gmail app password over SMTP instead, set `EMAIL_METHOD=smtp`, `SMTP_USER` and `SMTP_PASSWORD`. That only works where outbound SMTP is allowed (not on Render's free tier).
- Run it locally: `pip install -r requirements.txt`, have `ffmpeg` installed, then `APP_PASSWORD=test uvicorn app.main:app --reload` and open http://localhost:8000. Google allows `http://localhost:8000/google/callback` as a redirect URI.
- All settings are in `.env.example`.
