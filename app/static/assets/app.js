// FrameDrop editor: import footage, cut it on a timeline, then compress it in the
// browser (graphics chip via WebCodecs) and stream the result straight to Google Drive.
import {
  Input, BlobSource, ALL_FORMATS, Output, Mp4OutputFormat, StreamTarget, BufferTarget,
  CanvasSource, AudioSampleSource, AudioSample, VideoSampleSink, AudioSampleSink, CanvasSink,
  Quality, canEncodeVideo, canEncodeAudio,
} from "./mediabunny.min.mjs";

const $ = id => document.getElementById(id);
const esc = s => String(s ?? "").replace(/[&<>"']/g, c => ({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]));
const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
const uid = () => Math.random().toString(36).slice(2, 10);

// ------------------------------------------------------------------ server
async function api(url, opts = {}) {
  const r = await fetch(url, opts);
  if (r.status === 401) { location.href = "/login"; throw new Error("Please log in"); }
  const isJson = (r.headers.get("content-type") || "").includes("json");
  const data = isJson ? await r.json() : await r.text();
  if (!r.ok) throw new Error((data && data.detail) || data || ("Error " + r.status));
  return data;
}
const postJSON = (url, body) => api(url, {method: "POST", headers: {"Content-Type": "application/json"}, body: JSON.stringify(body)});

function toast(t) { const el = $("toast"); el.textContent = t; el.classList.add("show"); clearTimeout(toast.t); toast.t = setTimeout(() => el.classList.remove("show"), 2200); }
async function copy(text) {
  try { await navigator.clipboard.writeText(text); }
  catch { const t = document.createElement("textarea"); t.value = text; document.body.appendChild(t); t.select(); document.execCommand("copy"); t.remove(); }
  toast("Link copied. Paste it anywhere.");
}
document.addEventListener("click", e => { const b = e.target.closest("[data-copy]"); if (b) copy(b.dataset.copy); });

// ------------------------------------------------------------------ formatting
function fmtTime(t, frac = true) {
  t = Math.max(0, t || 0);
  const h = Math.floor(t / 3600), m = Math.floor(t / 60) % 60, s = Math.floor(t) % 60, cs = Math.floor((t % 1) * 100);
  const mm = String(m).padStart(2, "0"), ss = String(s).padStart(2, "0");
  return (h ? h + ":" : "") + mm + ":" + ss + (frac ? "." + String(cs).padStart(2, "0") : "");
}
function fmtBytes(b) { if (!b) return "0 MB"; return b >= 1e9 ? (b / 1e9).toFixed(2) + " GB" : (b / 1e6).toFixed(b > 1e8 ? 0 : 1) + " MB"; }
function fmtDur(s) {
  if (!isFinite(s) || s < 0) return "–";
  if (s < 60) return Math.ceil(s) + " s";
  if (s < 3600) return Math.floor(s / 60) + " min " + String(Math.floor(s % 60)).padStart(2, "0") + " s";
  return Math.floor(s / 3600) + " h " + Math.floor((s % 3600) / 60) + " min";
}
function parseClock(text) {
  text = String(text || "").trim();
  if (!text) return null;
  if (!/^\d+(:\d{1,2}){0,2}$/.test(text)) return NaN;
  return text.split(":").reduce((a, p) => a * 60 + Number(p), 0);
}
function clockText(fmt, secs) {
  secs = Math.max(0, Math.floor(secs));
  const two = n => String(n).padStart(2, "0");
  if (fmt === "hh:mm:ss") return `${two(Math.floor(secs / 3600))}:${two(Math.floor(secs / 60) % 60)}:${two(secs % 60)}`;
  return `${two(Math.floor(secs / 60))}:${two(secs % 60)}`;
}

// ------------------------------------------------------------------ state
let status = null;          // /api/status
let logoImg = null;         // HTMLImageElement of the saved logo
const media = [];           // imported files
let segs = [];              // timeline: [{id, mediaId, in, out}]
let selected = null;        // selected segment id
let playhead = 0;           // seconds on the timeline
let pps = 8;                // timeline pixels per second
const undoStack = [], redoStack = [];

const mediaById = id => media.find(m => m.id === id);
const total = () => segs.reduce((a, s) => a + (s.out - s.in), 0);
function segAt(t) {
  let acc = 0;
  for (let i = 0; i < segs.length; i++) {
    const d = segs[i].out - segs[i].in;
    if (t < acc + d || i === segs.length - 1) return {i, seg: segs[i], start: acc, local: clamp(t - acc, 0, d)};
    acc += d;
  }
  return null;
}
const segStart = i => segs.slice(0, i).reduce((a, s) => a + (s.out - s.in), 0);

// clock: each file's clock starts at its own value (e.g. 45:00), or carries on from the file before it
function clockBases() {
  const out = {}; let running = null;
  for (const m of media) {
    const own = parseClock(m.clockStart);
    if (own != null && !isNaN(own)) running = own;
    else if (running == null) { const g = parseClock($("clock_start").value); running = g != null && !isNaN(g) ? g : 0; }
    out[m.id] = running;
    running += m.duration;
  }
  return out;
}

// ------------------------------------------------------------------ undo / redo
const snapshot = () => JSON.stringify({segs, clocks: media.map(m => [m.id, m.clockStart])});
function restore(snap) {
  const s = JSON.parse(snap);
  segs = s.segs;
  for (const [id, c] of s.clocks) { const m = mediaById(id); if (m) m.clockStart = c; }
  if (!segs.some(s => s.id === selected)) selected = null;
  playhead = clamp(playhead, 0, total());
  renderAll(); seek(playhead);
}
function commit(before) {
  undoStack.push(before ?? snapshot()); if (undoStack.length > 300) undoStack.shift();
  redoStack.length = 0; updateButtons();
}
function undo() { if (!undoStack.length) return; redoStack.push(snapshot()); restore(undoStack.pop()); updateButtons(); }
function redo() { if (!redoStack.length) return; undoStack.push(snapshot()); restore(redoStack.pop()); updateButtons(); }

// ------------------------------------------------------------------ status + settings
const SETTING_FIELDS = ["subject", "body", "sender_name", "show_clock", "clock_format", "clock_start", "clock_position",
  "clock_size", "logo_position", "logo_width", "drive_folder", "recipients", "name_template", "date_format",
  "project_name", "link_target", "brand_name", "brand_tagline", "accent_color",
  "resolution", "size_mode", "target_gb", "quality", "fps", "codec"];

function setVal(k, v) {
  const radios = document.querySelectorAll(`input[name=${k}]`);
  if (radios.length) { radios.forEach(r => r.checked = r.value === v); return; }
  const el = $(k); if (!el) return;
  if (el.type === "checkbox") el.checked = !!v;
  else if (el.tagName === "SELECT" && v != null && ![...el.options].some(o => o.value === String(v))) el.dataset.want = v;
  else el.value = v ?? "";
}
function getVal(k) {
  const r = document.querySelector(`input[name=${k}]:checked`); if (r) return r.value;
  const el = $(k); if (!el) return undefined;
  return el.type === "checkbox" ? el.checked : el.type === "number" ? Number(el.value) : el.value;
}
const collect = () => Object.fromEntries(SETTING_FIELDS.map(k => [k, getVal(k)]).filter(([, v]) => v !== undefined));

function applyBrand(s) {
  document.documentElement.style.setProperty("--accent", s.accent_color || "#1aa3ff");
  document.title = s.brand_name || "FrameDrop";
}

async function loadStatus() {
  status = await api("/api/status");
  const s = status.settings;
  $("date_format").innerHTML = (status.date_formats || []).map(f => `<option>${esc(f)}</option>`).join("");
  for (const k of SETTING_FIELDS) setVal(k, s[k]);
  applyBrand(s);
  const g = status.google;
  $("gpill").textContent = g.connected ? "Google: " + (g.email || "connected") : "Google: not connected";
  $("gpill").className = "pill" + (g.connected ? " ok" : "");
  $("uEmail").textContent = status.user?.email || "";
  const st = status.storage || {}, keep = $("store").value;
  $("store").innerHTML = (st.ready ? `<option value="r2">FrameDrop storage</option>` : "")
    + (g.connected ? `<option value="drive">My Google Drive</option>` : "")
    + (!st.ready && !g.connected ? `<option value="">Nothing set up yet</option>` : "");
  if ([...$("store").options].some(o => o.value === keep)) $("store").value = keep;
  const showHint = () => $("storeHint").textContent = $("store").value === "r2"
    ? `Kept ${st.keep_days >= 365 ? "for a year" : st.keep_days + " days"}${st.max_link_gb ? `, up to ${st.max_link_gb} GB per link` : ""}. No Google account needed.`
    : $("store").value === "drive" ? "Stays in your Google Drive until you delete it." : "Connect Google in Settings, or choose Save to computer.";
  $("store").onchange = showHint; showHint();
  const u = status.user || {};
  $("acctLine").textContent = `${u.email || ""} · ${(u.plan || "free").replace(/^./, c => c.toUpperCase())} plan${u.admin ? " · admin" : ""}`;
  $("inviteLink").value = u.invite_link || "";
  $("inviteCount").textContent = u.invited ? `${u.invited} ${u.invited === 1 ? "person has" : "people have"} joined with your link.` : "Nobody has joined with your link yet.";
  $("gBox").innerHTML = g.connected
    ? `Connected as <b>${esc(g.email)}</b>. <button class="link-btn" id="gDisc">Disconnect</button>`
    : `<a class="btn primary" href="/google/connect">Connect Google</a><div class="hint" style="margin-top:6px">Sign in with the Google account that should store the videos and send the emails.</div>`;
  if ($("gDisc")) $("gDisc").onclick = async () => {
    if (!confirm("Disconnect Google? Exports will stop working until you connect again.")) return;
    await api("/google/disconnect", {method: "POST"}); loadStatus();
  };
  const warn = !status.google_configured ? "The server has no Google keys yet (GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET)."
    : !g.connected ? `To make share links, <a href="/google/connect">connect Google</a>. No Google account? Choose <b>Save to computer</b> under Share.` + (g.error ? `<div class="err">${esc(g.error)}</div>` : "") : "";
  $("setupWarn").innerHTML = warn; $("setupWarn").classList.toggle("hidden", !warn);
  if (status.has_logo) {
    const u = "/api/logo?" + Date.now();
    logoImg = new Image(); logoImg.src = u; await logoImg.decode().catch(() => {});
    $("logoPrev").src = u; $("ovLogo").src = u;
  } else logoImg = null;
  for (const id of ["logoPrev", "logoDel"]) $(id).classList.toggle("hidden", !status.has_logo);
  // size picked in the calculator on the home page: use it once
  try {
    const want = Number(localStorage.getItem("fd_target"));
    if (want > 0) {
      localStorage.removeItem("fd_target");
      const gb = Math.max(0.1, Math.round(want * 10) / 10);
      setVal("size_mode", "target"); setVal("target_gb", gb);
      setTimeout(() => toast(`Your size from the home page is set: ${gb} GB. Drop in your video.`), 400);
    }
  } catch {}
  showRecord();
  updateMode(); countRecipients(); updateName(); updateExportOptions(); updateOverlay();
}

// ------------------------------------------------------------------ your record: how much FrameDrop has saved you
const recKey = () => "fd_stats_" + (status?.user?.email || "me");
function getRecord() { try { return JSON.parse(localStorage.getItem(recKey())) || {}; } catch { return {}; } }
function fmtHours(sec) { return sec < 3600 ? Math.max(1, Math.round(sec / 60)) + " min" : (sec / 3600).toFixed(sec < 36000 ? 1 : 0) + " hours"; }
const upSec = bytes => bytes * 8 / 10e6;   // on a 10 Mbit/s connection
function showRecord() {
  const r = getRecord(), el = $("myRecord"); if (!el) return;
  if (!r.videos) { el.classList.add("hidden"); return; }
  const saved = Math.max(0, (r.inB || 0) - (r.outB || 0));
  el.textContent = `🏆 ${fmtBytes(saved)} saved`;
  el.title = `${r.videos} video${r.videos > 1 ? "s" : ""} made smaller with FrameDrop. That's about ${fmtHours(upSec(saved))} of uploading you didn't have to wait for (on a 10 Mbit/s connection).`;
  el.classList.remove("hidden");
}
function usedSourceBytes() {
  return segs.reduce((a, s) => { const m = mediaById(s.mediaId); return a + (m && m.duration ? (s.out - s.in) / m.duration * m.size : 0); }, 0);
}
function recordWin(inB, outB) {
  try {
    const r = getRecord(); r.videos = (r.videos || 0) + 1; r.inB = (r.inB || 0) + inB; r.outB = (r.outB || 0) + outB;
    localStorage.setItem(recKey(), JSON.stringify(r)); showRecord();
    const cut = inB - outB;
    return cut > 0 ? `${fmtBytes(cut)} lighter, about ${fmtHours(upSec(cut))} less uploading. In total FrameDrop has saved you ${fmtBytes(r.inB - r.outB)} over ${r.videos} video${r.videos > 1 ? "s" : ""}.` : "";
  } catch { return ""; }
}

// ------------------------------------------------------------------ views
document.querySelectorAll(".tabs button").forEach(b => b.onclick = () => showView(b.dataset.view));
function showView(v) {
  document.querySelectorAll(".tabs button").forEach(b => b.classList.toggle("on", b.dataset.view === v));
  for (const id of ["editor", "sends", "settings"]) $("view-" + id).classList.toggle("hidden", id !== v);
  if (v === "sends") loadHistory();
  if (v === "editor") renderTimeline();
}

// ------------------------------------------------------------------ browser support
const support = {webcodecs: "VideoEncoder" in window && "VideoDecoder" in window};
if (!support.webcodecs) {
  $("browserWarn").innerHTML = "This browser can't compress video. Please open FrameDrop in <b>Chrome</b> or <b>Edge</b> on a computer.";
  $("browserWarn").classList.remove("hidden");
}

// ------------------------------------------------------------------ import
const drop = $("drop");
drop.onclick = () => $("fileInput").click();
$("fileInput").onchange = e => { importFiles([...e.target.files]); e.target.value = ""; };
["dragenter", "dragover"].forEach(ev => drop.addEventListener(ev, e => { e.preventDefault(); drop.classList.add("over"); }));
["dragleave", "drop"].forEach(ev => drop.addEventListener(ev, e => { e.preventDefault(); drop.classList.remove("over"); }));
drop.addEventListener("drop", e => importFiles([...e.dataTransfer.files]));
window.addEventListener("dragover", e => e.preventDefault());
window.addEventListener("drop", e => { e.preventDefault(); if (e.dataTransfer?.files?.length && !e.target.closest("#drop")) importFiles([...e.dataTransfer.files]); });

async function importFiles(files) {
  files = files.filter(f => /^video\//.test(f.type) || /\.(mp4|mov|mkv|m4v|mts|webm)$/i.test(f.name));
  for (const file of files) {
    if (media.some(m => m.file.name === file.name && m.file.size === file.size)) continue;
    const m = {id: uid(), file, name: file.name, size: file.size, loading: true, clockStart: "", thumbs: []};
    media.push(m); renderMedia();
    try {
      m.input = new Input({source: new BlobSource(file), formats: ALL_FORMATS});
      m.vt = await m.input.getPrimaryVideoTrack();
      if (!m.vt) throw new Error("No video in this file.");
      m.duration = await m.input.computeDuration();
      m.width = m.vt.displayWidth; m.height = m.vt.displayHeight;
      m.codec = m.vt.codec;
      m.canDecode = await m.vt.canDecode();
      const stats = await m.vt.computePacketStats(120).catch(() => null);
      m.fps = stats && stats.averagePacketRate ? Math.round(stats.averagePacketRate * 100) / 100 : 30;
      const at = await m.input.getPrimaryAudioTrack();
      m.at = at && await at.canDecode() ? at : null;
      m.hasAudioTrack = !!at;
      m.url = URL.createObjectURL(file);
      m.loading = false;
      const before = snapshot();
      segs.push({id: uid(), mediaId: m.id, in: 0, out: m.duration});
      commit(before);
      if (segs.length === 1) seek(0);
      requestAnimationFrame(zoomFit);
      makeThumbs(m);
    } catch (err) {
      m.loading = false; m.error = "Can't read this file: " + (err.message || err);
    }
    renderAll();
  }
}

async function makeThumbs(m) {
  if (!m.canDecode) return;
  try {
    const n = clamp(Math.round(m.duration / 8), 6, 90);
    const times = Array.from({length: n}, (_, k) => (k + 0.5) * m.duration / n);
    const sink = new CanvasSink(m.vt, {width: 160, height: 90, fit: "cover", poolSize: 2});
    for await (const wc of sink.canvasesAtTimestamps(times)) {
      if (!wc) continue;
      const c = wc.canvas;
      const blob = c.convertToBlob ? await c.convertToBlob({type: "image/jpeg", quality: .7})
                                   : await new Promise(r => c.toBlob(r, "image/jpeg", .7));
      m.thumbs.push({t: wc.timestamp, url: URL.createObjectURL(blob)});
      if (m.thumbs.length === 1 || m.thumbs.length % 10 === 0) { renderMedia(); renderTimeline(); }
    }
  } catch (e) { console.warn("thumbnails", e); }
  renderMedia(); renderTimeline();
}
function thumbNear(m, t) {
  let best = null, bd = Infinity;
  for (const th of m.thumbs) { const d = Math.abs(th.t - t); if (d < bd) { bd = d; best = th; } }
  return best && best.url;
}

function renderMedia() {
  const bases = clockBases();
  $("mediaList").innerHTML = media.map(m => {
    const meta = m.loading ? "" : `${fmtTime(m.duration, false)} · ${m.width}×${m.height} · ${Math.round(m.fps)} fps · ${fmtBytes(m.size)}`;
    const th = m.thumbs[0]?.url;
    return `<li data-id="${m.id}">
      <div class="mthumb" style="${th ? `background-image:url(${th})` : ""}">${m.duration ? `<span>${fmtTime(m.duration, false)}</span>` : ""}</div>
      <div><div class="mname" title="${esc(m.name)}">${esc(m.name)}</div><div class="mmeta">${meta}</div></div>
      ${m.loading ? `<div class="loading">Reading file…</div>` : ""}
      ${m.error ? `<div class="warn">${esc(m.error)}</div>` : ""}
      ${!m.loading && !m.error ? `
        ${!m.canDecode ? `<div class="warn">This browser can't decode ${esc(m.codec || "this format")}. Try Chrome or Edge, or a different file.</div>` : ""}
        ${m.hasAudioTrack && !m.at ? `<div class="warn">Sound can't be read in this browser, so it will be silent.</div>` : ""}
        <div class="mclock">Clock starts <input data-clock="${m.id}" value="${esc(m.clockStart)}" placeholder="${fmtClockPlaceholder(bases[m.id])}"> </div>
        <div class="mactions"><button class="btn small" data-add="${m.id}">Add to timeline again</button><button class="btn small ghost" data-remove="${m.id}">Remove</button></div>` : ""}
    </li>`;
  }).join("");
  const tot = media.reduce((a, m) => a + m.size, 0);
  $("binTotal").textContent = media.length ? `${media.length} file${media.length > 1 ? "s" : ""} · ${fmtBytes(tot)}` : "";
}
const fmtClockPlaceholder = s => clockText($("clock_format").value, s || 0);
$("mediaList").addEventListener("change", e => {
  const id = e.target.dataset.clock; if (!id) return;
  const v = e.target.value.trim();
  if (v && isNaN(parseClock(v))) { toast("Use a time like 45:00"); e.target.value = mediaById(id).clockStart; return; }
  const before = snapshot(); mediaById(id).clockStart = v; commit(before); renderMedia(); updateOverlay();
});
$("mediaList").addEventListener("click", e => {
  const add = e.target.dataset.add, rem = e.target.dataset.remove;
  if (add) { const m = mediaById(add), before = snapshot(); segs.push({id: uid(), mediaId: m.id, in: 0, out: m.duration}); commit(before); renderAll(); }
  if (rem) {
    if (!confirm("Remove this file and its clips from the timeline?")) return;
    const before = snapshot();
    segs = segs.filter(s => s.mediaId !== rem);
    commit(before);
    const i = media.findIndex(m => m.id === rem); if (i >= 0) { URL.revokeObjectURL(media[i].url); media.splice(i, 1); }
    playhead = clamp(playhead, 0, total()); renderAll(); seek(playhead);
  }
});

// ------------------------------------------------------------------ timeline
const tlScroll = $("tlScroll"), tlInner = $("tlInner"), track = $("track");
function setZoomFromSlider() {
  const v = Number($("zoom").value) / 100;            // 0..1 → 0.05 .. 200 px per second (log scale)
  pps = Math.exp(Math.log(0.05) + v * (Math.log(200) - Math.log(0.05)));
  renderTimeline(); scrollToPlayhead();
}
function zoomFit() {
  const t = total(); if (!t) return;
  const want = (tlScroll.clientWidth - 60) / t;
  $("zoom").value = clamp(100 * (Math.log(want) - Math.log(0.05)) / (Math.log(200) - Math.log(0.05)), 0, 100);
  setZoomFromSlider();
}
$("zoom").oninput = setZoomFromSlider;
$("zoomFit").onclick = zoomFit;
tlScroll.addEventListener("wheel", e => {
  if (e.ctrlKey || e.metaKey) { e.preventDefault(); $("zoom").value = clamp(Number($("zoom").value) - Math.sign(e.deltaY) * 4, 0, 100); setZoomFromSlider(); }
  else if (Math.abs(e.deltaY) > Math.abs(e.deltaX)) { tlScroll.scrollLeft += e.deltaY; e.preventDefault(); }
}, {passive: false});

const X0 = 16; // left padding of the track
function renderTimeline() {
  const t = total();
  tlInner.style.width = (X0 + t * pps + 400) + "px";
  $("tlEmpty").classList.toggle("hidden", segs.length > 0);
  // ruler
  const steps = [0.04, 0.1, 0.2, 0.5, 1, 2, 5, 10, 15, 30, 60, 120, 300, 600, 900, 1800, 3600];
  const step = steps.find(s => s * pps >= 90) || 3600;
  const minor = steps.filter(s => s < step).reverse().find(s => step / s <= 5 && s * pps >= 12);
  const end = t + 400 / pps; let html = "";
  for (let x = 0; x <= end; x += step) html += `<div class="tick" style="left:${X0 + x * pps}px">${fmtTime(x, step < 1)}</div>`;
  if (minor) for (let x = 0; x <= end; x += minor) if (Math.abs(x / step - Math.round(x / step)) > 1e-6) html += `<div class="tick minor" style="left:${X0 + x * pps}px"></div>`;
  $("ruler").innerHTML = html;
  // clips
  let acc = 0;
  track.innerHTML = segs.map(s => {
    const m = mediaById(s.mediaId), d = s.out - s.in, w = Math.max(6, d * pps - 2);
    const slots = Math.max(1, Math.min(60, Math.floor(w / 80)));
    const strip = m && m.thumbs.length ? Array.from({length: slots}, (_, k) => {
      const u = thumbNear(m, s.in + (k + 0.5) * d / slots); return `<div style="${u ? `background-image:url(${u})` : ""}"></div>`;
    }).join("") : "";
    const el = `<div class="clip${s.id === selected ? " sel" : ""}" data-seg="${s.id}" style="left:${X0 + acc * pps}px;width:${w}px">
      <div class="strip">${strip}</div>
      <div class="cap">${esc(m ? m.name : "?")} <span>${fmtTime(d, false)}</span></div>
      <div class="h l" data-trim="l"></div><div class="h r" data-trim="r"></div></div>`;
    acc += d; return el;
  }).join("");
  drawPlayhead();
}
function drawPlayhead() { $("playhead").style.left = (X0 + playhead * pps - 1) + "px"; updateTimeLabel(); }
function scrollToPlayhead() {
  const x = X0 + playhead * pps, l = tlScroll.scrollLeft, w = tlScroll.clientWidth;
  if (x < l + 40 || x > l + w - 60) tlScroll.scrollLeft = x - w / 3;
}
function updateTimeLabel() { $("timeLabel").innerHTML = `${fmtTime(playhead)} <span>/ ${fmtTime(total())}</span>`; }
const timeFromX = clientX => clamp((clientX - tlInner.getBoundingClientRect().left - X0) / pps, 0, total());

// scrub on ruler / empty area
function scrubStart(e) {
  if (e.button !== 0) return;
  const move = ev => { pause(); playhead = timeFromX(ev.clientX); drawPlayhead(); seek(playhead, true); };
  move(e);
  const up = () => { window.removeEventListener("pointermove", move); window.removeEventListener("pointerup", up); seek(playhead); };
  window.addEventListener("pointermove", move); window.addEventListener("pointerup", up);
}
$("ruler").addEventListener("pointerdown", scrubStart);
tlInner.addEventListener("pointerdown", e => { if (e.target === tlInner || e.target === track || e.target.id === "tlEmpty") scrubStart(e); });

// clips: select, trim, reorder
track.addEventListener("pointerdown", e => {
  const clipEl = e.target.closest(".clip"); if (!clipEl || e.button !== 0) return;
  e.preventDefault();
  const id = clipEl.dataset.seg, idx = segs.findIndex(s => s.id === id), seg = segs[idx];
  selected = id;
  const trim = e.target.dataset.trim, startX = e.clientX, before = snapshot(), orig = {...seg};
  const m = mediaById(seg.mediaId);
  let moved = false, dropIdx = null, mark = null;
  pause();
  if (!trim) { playhead = timeFromX(e.clientX); seek(playhead); }
  renderTimeline();
  const el = () => track.querySelector(`[data-seg="${id}"]`);
  const move = ev => {
    const dx = ev.clientX - startX;
    if (!moved && Math.abs(dx) < 4) return;
    moved = true;
    if (trim === "l") {
      seg.in = clamp(orig.in + dx / pps, 0, orig.out - 0.1);
      playhead = segStart(idx); renderTimeline(); seek(playhead, true);
    } else if (trim === "r") {
      seg.out = clamp(orig.out + dx / pps, orig.in + 0.1, m.duration);
      playhead = segStart(idx) + (seg.out - seg.in) - 0.001; renderTimeline(); seek(playhead, true);
    } else {
      el()?.classList.add("dragging");
      const t = timeFromX(ev.clientX); let acc = 0; dropIdx = segs.length;
      for (let i = 0; i < segs.length; i++) { const d = segs[i].out - segs[i].in; if (t < acc + d / 2) { dropIdx = i; break; } acc += d; }
      const x = X0 + segStart(Math.min(dropIdx, segs.length)) * pps;
      if (!mark) { mark = document.createElement("div"); mark.className = "drop-mark"; tlInner.appendChild(mark); }
      mark.style.left = (x - 2) + "px";
    }
  };
  const up = () => {
    window.removeEventListener("pointermove", move); window.removeEventListener("pointerup", up);
    mark?.remove();
    if (!moved) { renderTimeline(); return; }
    if (!trim && dropIdx != null) {
      const [s] = segs.splice(idx, 1);
      segs.splice(dropIdx > idx ? dropIdx - 1 : dropIdx, 0, s);
      playhead = segStart(segs.indexOf(s));
    }
    if (snapshot() !== before) commit(before);
    renderTimeline(); seek(playhead);
  };
  window.addEventListener("pointermove", move); window.addEventListener("pointerup", up);
});

// ------------------------------------------------------------------ edit actions
function split() {
  const at = segAt(playhead); if (!at) return;
  const {seg, local, i} = at, d = seg.out - seg.in;
  if (local < 0.05 || local > d - 0.05) return toast("Move the playhead inside a clip to split it.");
  const before = snapshot(), cut = seg.in + local;
  const right = {id: uid(), mediaId: seg.mediaId, in: cut, out: seg.out};
  seg.out = cut; segs.splice(i + 1, 0, right);
  selected = right.id; commit(before); renderTimeline();
}
function del() {
  const i = segs.findIndex(s => s.id === selected);
  if (i < 0) return toast("Click a clip first to select it.");
  const before = snapshot(); segs.splice(i, 1);
  selected = segs[i]?.id || segs[i - 1]?.id || null;
  commit(before); playhead = clamp(segStart(Math.min(i, segs.length)), 0, total()); renderTimeline(); seek(playhead);
}
function nudge(dir) {
  const i = segs.findIndex(s => s.id === selected); if (i < 0) return toast("Click a clip first to select it.");
  const j = i + dir; if (j < 0 || j >= segs.length) return;
  const before = snapshot(); [segs[i], segs[j]] = [segs[j], segs[i]]; commit(before);
  playhead = segStart(j); renderTimeline(); seek(playhead);
}
function updateButtons() {
  $("bUndo").disabled = !undoStack.length; $("bRedo").disabled = !redoStack.length;
  const has = segs.length > 0;
  for (const id of ["bSplit", "bDelete", "bLeft", "bRight", "bPlay", "bBack", "bFwd", "bStart"]) $(id).disabled = !has;
  $("goBtn").disabled = !has || exporting;
}
$("bSplit").onclick = split; $("bDelete").onclick = del; $("bUndo").onclick = undo; $("bRedo").onclick = redo;
$("bLeft").onclick = () => nudge(-1); $("bRight").onclick = () => nudge(1);
$("bStart").onclick = () => { pause(); playhead = 0; seek(0); drawPlayhead(); scrollToPlayhead(); };
const frameStep = () => 1 / (mediaById(segAt(playhead)?.seg.mediaId)?.fps || 30);
$("bBack").onclick = () => step(-frameStep()); $("bFwd").onclick = () => step(frameStep());
function step(dt) { pause(); playhead = clamp(playhead + dt, 0, Math.max(0, total() - 0.001)); seek(playhead); drawPlayhead(); scrollToPlayhead(); }

document.addEventListener("keydown", e => {
  if ($("view-editor").classList.contains("hidden") || exporting) return;
  if (e.target.closest("input, textarea, select")) return;
  const k = e.key.toLowerCase(), mod = e.ctrlKey || e.metaKey;
  if (mod && k === "z" && !e.shiftKey) { e.preventDefault(); undo(); }
  else if ((mod && k === "z" && e.shiftKey) || (mod && k === "y")) { e.preventDefault(); redo(); }
  else if (k === " ") { e.preventDefault(); togglePlay(); }
  else if (k === "s" && !mod) { e.preventDefault(); split(); }
  else if (k === "delete" || k === "backspace") { e.preventDefault(); del(); }
  else if (k === "arrowleft") { e.preventDefault(); step(e.shiftKey ? -1 : -frameStep()); }
  else if (k === "arrowright") { e.preventDefault(); step(e.shiftKey ? 1 : frameStep()); }
  else if (k === "home") { e.preventDefault(); $("bStart").onclick(); }
  else if (k === "[") nudge(-1); else if (k === "]") nudge(1);
});

// ------------------------------------------------------------------ preview player
const video = $("video"), frameCanvas = $("frameCanvas");
let playing = false, curMedia = null, rafId = 0, frameSinks = {}, frameReq = 0;
video.muted = true;
$("bMute").onclick = () => { video.muted = !video.muted; $("muteX").style.display = video.muted ? "" : "none"; };
$("bPlay").onclick = togglePlay;
function togglePlay() { playing ? pause() : play(); }
function setPlayIcon() { $("playIcon").innerHTML = playing ? '<path d="M7 5h4v14H7zM13 5h4v14h-4z"/>' : '<path d="M8 5v14l11-7z"/>'; }

async function loadMedia(m) {
  if (curMedia === m) return true;
  curMedia = m;
  if (m.previewBroken) return false;
  video.src = m.url;
  try {
    await new Promise((res, rej) => { video.onloadeddata = res; video.onerror = () => rej(new Error("can't play")); });
    return true;
  } catch { m.previewBroken = true; return false; }
}
// seek the preview to timeline time t (fast = while dragging)
async function seek(t, fast = false) {
  updateOverlay(); drawPlayhead();
  $("screenEmpty").classList.toggle("hidden", segs.length > 0);
  const at = segAt(t); if (!at) { video.removeAttribute("src"); curMedia = null; return; }
  const m = mediaById(at.seg.mediaId), src = at.seg.in + at.local;
  const ok = await loadMedia(m);
  video.classList.toggle("hidden", !ok); frameCanvas.classList.toggle("hidden", ok);
  if (ok) { if (fast && "fastSeek" in video) video.fastSeek(src); else video.currentTime = src; }
  else drawFrame(m, src);
}
async function drawFrame(m, src) {
  if (!m.canDecode) return;
  const req = ++frameReq;
  const sink = frameSinks[m.id] ||= new CanvasSink(m.vt, {width: 960, height: 540, fit: "contain", poolSize: 2});
  const wc = await sink.getCanvas(src).catch(() => null);
  if (!wc || req !== frameReq) return;
  frameCanvas.width = wc.canvas.width; frameCanvas.height = wc.canvas.height;
  frameCanvas.getContext("2d").drawImage(wc.canvas, 0, 0);
}
async function play() {
  if (!segs.length) return;
  if (playhead >= total() - 0.05) playhead = 0;
  const at = segAt(playhead), m = mediaById(at.seg.mediaId);
  if (!(await loadMedia(m))) return toast("This file can't play in the browser preview. You can still scrub, cut and export it.");
  video.currentTime = at.seg.in + at.local;
  playing = true; setPlayIcon();
  try { await video.play(); } catch {}
  cancelAnimationFrame(rafId); rafId = requestAnimationFrame(tick);
}
function pause() { if (!playing) return; playing = false; setPlayIcon(); video.pause(); cancelAnimationFrame(rafId); }
async function tick() {
  if (!playing) return;
  const at = segAt(playhead);
  if (at) {
    const seg = at.seg, i = at.i, ct = video.currentTime;
    if (ct >= seg.out - 0.02 || video.ended) {
      const next = segs[i + 1];
      if (!next) { playhead = total(); pause(); drawPlayhead(); return; }
      playhead = segStart(i + 1);
      const nm = mediaById(next.mediaId);
      if (nm === curMedia && Math.abs(next.in - ct) < 0.05) { /* continuous: keep playing */ }
      else {
        if (!(await loadMedia(nm))) { pause(); toast("Next clip can't play in the preview."); return; }
        video.currentTime = next.in; try { await video.play(); } catch {}
      }
    } else playhead = segStart(i) + (ct - seg.in);
    drawPlayhead(); updateOverlay(); scrollToPlayhead();
  }
  rafId = requestAnimationFrame(tick);
}

// logo + clock preview drawn over the player, same rules as the export
function overlayLayout(W, H) {
  const sc = H / 1080, margin = 30 * sc, out = {};
  if (getVal("use_logo") && logoImg && logoImg.naturalWidth) {
    const lw = getVal("logo_width") * sc, lh = lw * logoImg.naturalHeight / logoImg.naturalWidth;
    const pos = getVal("logo_position") || "top-right";
    out.logo = {w: lw, h: lh, x: pos.includes("right") ? W - lw - margin : margin, y: pos.includes("bottom") ? H - lh - margin : margin};
  }
  if (getVal("show_clock")) {
    const size = (getVal("clock_size") || 48) * sc, pad = 12 * sc, pos = getVal("clock_position") || "top-left";
    out.clock = {size, pad, pos, margin};
  }
  return out;
}
function clockAt(t) {
  const at = segAt(t); if (!at) return 0;
  return clockBases()[at.seg.mediaId] + at.seg.in + at.local;
}
function updateOverlay() {
  const scr = $("screen"), W = scr.clientWidth, H = scr.clientHeight;
  const L = overlayLayout(W, H), lo = $("ovLogo"), cl = $("ovClock");
  lo.classList.toggle("hidden", !L.logo || !segs.length);
  if (L.logo) Object.assign(lo.style, {left: L.logo.x + "px", top: L.logo.y + "px", width: L.logo.w + "px", height: L.logo.h + "px"});
  cl.classList.toggle("hidden", !L.clock || !segs.length);
  if (L.clock) {
    cl.textContent = clockText(getVal("clock_format"), clockAt(playhead));
    Object.assign(cl.style, {fontSize: L.clock.size + "px", padding: L.clock.pad + "px", left: "", right: "", top: "", bottom: "", transform: ""});
    const p = L.clock.pos, m = L.clock.margin + "px";
    if (p.includes("left")) cl.style.left = m; else if (p.includes("right")) cl.style.right = m; else { cl.style.left = "50%"; cl.style.transform = "translateX(-50%)"; }
    if (p.includes("top")) cl.style.top = m; else cl.style.bottom = m;
  }
}
new ResizeObserver(updateOverlay).observe($("screen"));
for (const id of ["use_logo", "show_clock", "clock_format", "clock_start", "clock_position", "clock_size", "logo_position", "logo_width"])
  $(id).addEventListener("input", () => { updateOverlay(); renderMedia(); });

// ------------------------------------------------------------------ export settings
function sourceInfo() {
  const used = [...new Set(segs.map(s => s.mediaId))].map(mediaById).filter(Boolean);
  if (!used.length) return null;
  const first = mediaById(segs[0].mediaId);
  return {aspect: first.width / first.height, maxH: Math.max(...used.map(m => m.height)), maxW: Math.max(...used.map(m => m.width)),
          maxFps: Math.max(...used.map(m => m.fps || 30)), hasAudio: used.some(m => m.at), used};
}
const RES = [["480", 480, "480p (WhatsApp, small)"], ["720", 720, "720p HD"], ["1080", 1080, "1080p Full HD"], ["1440", 1440, "1440p 2K"], ["2160", 2160, "2160p 4K"], ["3456", 3456, "6K"]];
function outDims() {
  const si = sourceInfo(); if (!si) return null;
  const r = getVal("resolution");
  let H = r === "original" ? si.maxH : Number(r);
  H = Math.min(H, Math.max(si.maxH, 720));
  let W = Math.round(H * si.aspect / 2) * 2; H = Math.round(H / 2) * 2;
  let fps = getVal("fps") === "original" ? Math.min(Math.round(si.maxFps), 60) : Number(getVal("fps"));
  fps = Math.min(fps, Math.max(Math.round(si.maxFps), 24));
  return {W, H, fps, si};
}
const BPP = {high: 0.11, balanced: 0.065, small: 0.035};
function pickCodec(W, H) {
  const c = getVal("codec");
  if (c !== "auto") return c;
  return W * H > 4096 * 2304 ? "hevc" : "avc";
}
function plan() {
  const d = outDims(); if (!d) return null;
  const {W, H, fps, si} = d, dur = total(), codec = pickCodec(W, H), eff = codec === "hevc" ? 0.62 : 1;
  const audio = si.hasAudio ? 128e3 : 0;
  let vbr;
  if (getVal("size_mode") === "target") vbr = (Number(getVal("target_gb")) || 3) * 8e9 * 0.97 / Math.max(dur, 1) - audio;
  else vbr = BPP[getVal("quality")] * eff * W * H * fps;
  const ceiling = 0.16 * eff * W * H * fps;           // above this, extra size buys no visible quality
  const capped = vbr > ceiling;
  vbr = Math.round(clamp(Math.min(vbr, ceiling), 250e3, codec === "hevc" ? 160e6 : 240e6));
  const bpp = vbr / (W * H * fps) / eff;
  const q = bpp >= 0.09 ? ["Excellent", "q-good", 1] : bpp >= 0.055 ? ["Very good", "q-good", .8] : bpp >= 0.035 ? ["Good", "q-good", .6]
          : bpp >= 0.02 ? ["OK", "q-ok", .4] : bpp >= 0.011 ? ["Soft", "q-ok", .25] : ["Blocky", "q-bad", .1];
  return {W, H, fps, codec, vbr, audio, dur, size: (vbr + audio) * dur / 8, q, bpp, si, capped};
}
// "How small can it go?": the sizes this video can reach at each quality level, from the original down
const LEVELS = [["Excellent", 0.09], ["Very good", 0.055], ["Good", 0.035], ["OK for phones", 0.02]];
function sizeAt(p, bpp, W = p.W, H = p.H) {
  const eff = pickCodec(W, H) === "hevc" ? 0.62 : 1;
  return (bpp * eff * W * H * p.fps + p.audio) * p.dur / 8;
}
// the drag slider (same as on the home page): logarithmic, from the smallest sensible file to the original
let dsDragging = false, dsLo = 1e6, dsHi = 1e9;
const dsToBytes = v => dsLo * Math.pow(dsHi / dsLo, v / 1000);
const dsFromBytes = b => Math.round(clamp(Math.log(b / dsLo) / Math.log(dsHi / dsLo), 0, 1) * 1000);
function drawDrag(p, src, smallest) {
  const box = $("dragSize"); if (!box) return;
  box.classList.toggle("hidden", !(src > 0));
  if (!(src > 0)) return;
  const top = Math.max(src, sizeAt(p, 0.09));
  if (!dsDragging) { dsLo = Math.max(2e5, smallest * 0.8); dsHi = Math.max(top, dsLo * 2); $("dsRange").value = dsFromBytes(p.size); }
  $("dsFrom").textContent = fmtBytes(src); $("dsTo").textContent = fmtBytes(p.size);
  $("dsBar").style.width = Math.max(1.5, Math.min(100, p.size / src * 100)) + "%";
  $("dsX").textContent = src > p.size * 1.2 ? Math.round(src / p.size) + "× smaller · " + p.q[0] : p.q[0];
  $("dsVal").textContent = fmtBytes(p.size); $("dsLo").textContent = fmtBytes(dsLo); $("dsHi").textContent = fmtBytes(dsHi);
}
$("dsRange").addEventListener("pointerdown", () => dsDragging = true);
window.addEventListener("pointerup", () => { if (dsDragging) { dsDragging = false; updateExportOptions(); } });
$("dsRange").addEventListener("input", () => {
  const b = dsToBytes(Number($("dsRange").value));
  const gb = b >= 1e9 ? Math.round(b / 1e8) / 10 : Math.max(0.001, Math.round(b / 1e6) / 1000);
  setVal("size_mode", "target"); setVal("target_gb", gb); updateExportOptions();
});
function drawLadder(p) {
  const src = usedSourceBytes(), el = $("ladder"); if (!el) return;
  const rows = LEVELS.map(([label, bpp]) => ({label, res: null, size: sizeAt(p, bpp)}));
  if (p.H > 720) { const W7 = Math.round(720 * p.si.aspect / 2) * 2; rows.push({label: "Smaller: 720p, good", res: "720", size: sizeAt(p, 0.035, W7, 720)}); }
  if (p.H > 480) { const W4 = Math.round(480 * p.si.aspect / 2) * 2; rows.push({label: "Smallest: 480p, OK", res: "480", size: sizeAt(p, 0.02, W4, 480)}); }
  const cur = p.size, max = Math.max(src, ...rows.map(r => r.size), cur);
  drawDrag(p, src, Math.min(...rows.map(r => r.size)));
  const bar = b => `<span class="lbar"><i style="width:${Math.max(1.5, b / max * 100)}%"></i></span>`;
  const x = b => src > b * 1.2 ? `${Math.round(src / b)}× smaller` : "about the same";
  el.innerHTML = `<div class="lh"><b>How small can it go?</b><span>Tap a size to use it</span></div>
    <div class="lrow src"><span>Your video now</span>${bar(src)}<b>${fmtBytes(src)}</b><em></em></div>
    ${rows.map(r => { const gb = r.size >= 1e9 ? Math.ceil(r.size / 1e8) / 10 : Math.max(0.001, Math.ceil(r.size / 1e6) / 1000);
      const on = !r.res && Math.abs(cur - r.size) / r.size < 0.12;
      return `<button type="button" class="lrow${on ? " on" : ""}" data-gb="${gb}" data-res="${r.res || ""}"><span>${r.label}${r.res ? "" : ` · ${p.H}p`}</span>${bar(r.size)}<b>${fmtBytes(r.size)}</b><em>${x(r.size)}</em></button>`; }).join("")}
    <div class="lrow you"><span>Your choice</span>${bar(cur)}<b>${fmtBytes(cur)}</b><em>${x(cur)}</em></div>`;
  el.querySelectorAll("button.lrow").forEach(b => b.onclick = () => {
    if (b.dataset.res) setVal("resolution", b.dataset.res);
    setVal("size_mode", "target"); setVal("target_gb", b.dataset.gb); updateExportOptions();
  });
}
let lastPlanKey = "";
async function updateExportOptions() {
  const si = sourceInfo(), sel = $("resolution"), want = sel.dataset.want || sel.value || (status && status.settings.resolution) || "1080";
  const opts = [];
  if (si) {
    for (const [v, h, label] of RES) if (h <= si.maxH) opts.push([v, label]);
    if (!RES.some(([, h]) => h === si.maxH)) opts.push(["original", `Original ${si.maxW}×${si.maxH}`]);
    else opts.push(["original", `Original ${si.maxW}×${si.maxH}`]);
  } else opts.push(["1080", "1080p Full HD"]);
  sel.innerHTML = opts.map(([v, l]) => `<option value="${v}">${l}</option>`).join("");
  sel.value = opts.some(o => o[0] === want) ? want : (opts.find(o => o[0] === "1080") || opts[opts.length - 1])[0];
  if (opts.some(o => o[0] === want)) delete sel.dataset.want;
  $("targetBox").classList.toggle("hidden", getVal("size_mode") !== "target");
  $("qualityBox").classList.toggle("hidden", getVal("size_mode") !== "quality");
  const p = plan();
  if (!p) { $("ladder").innerHTML = ""; $("dragSize").classList.add("hidden"); }
  if (!p) { $("estSize").querySelector("b").textContent = "–"; $("estQual").querySelector("b").textContent = "–"; $("estNote").textContent = ""; updateButtons(); return; }
  $("estSize").querySelector("b").textContent = "≈ " + fmtBytes(p.size);
  const eq = $("estQual"); eq.className = p.q[1]; eq.querySelector("b").textContent = p.q[0]; eq.querySelector("i").style.width = (p.q[2] * 100) + "%";
  let note = `${p.W}×${p.H} · ${p.fps} fps · ${p.codec === "hevc" ? "H.265" : "H.264"} · ${(p.vbr / 1e6).toFixed(1)} Mbit/s · ${fmtTime(p.dur, false)} long`;
  if (p.q[1] !== "q-good") note += ". Tip: a lower resolution or a bigger file size looks better at this length.";
  if (p.capped && getVal("size_mode") === "target") note += ". Already top quality, so the file comes out smaller than your size.";
  $("estNote").textContent = note;
  drawLadder(p);
  // check the computer can actually encode this
  const key = `${p.codec}${p.W}x${p.H}@${p.fps}`;
  if (key !== lastPlanKey && support.webcodecs) {
    lastPlanKey = key;
    const ok = await canEncodeVideo(p.codec, {width: p.W, height: p.H, bitrate: p.vbr, frameRate: p.fps}).catch(() => false);
    if (!ok && key === lastPlanKey) $("estNote").textContent = `This computer can't make ${p.W}×${p.H} ${p.codec === "hevc" ? "H.265" : "H.264"} video in this browser. Pick a lower resolution or the other format.`;
    p.encodable = ok; plan.encodable = {key, ok};
  }
  updateButtons();
}
for (const id of ["resolution", "fps", "target_gb", "quality", "codec"]) $(id).addEventListener("input", updateExportOptions);
document.querySelectorAll("#sizeChips button").forEach(b => b.onclick = () => {
  setVal("size_mode", "target"); setVal("target_gb", b.dataset.gb);
  $("target_gb").dispatchEvent(new Event("input")); document.querySelector("input[name=size_mode]:checked")?.dispatchEvent(new Event("change", {bubbles: true}));
  updateExportOptions();
});
document.querySelectorAll("input[name=size_mode]").forEach(r => r.onchange = updateExportOptions);

// naming (same rules as the server)
const MON = ["Jan","Feb","Mar","Apr","May","Jun","Jul","Aug","Sep","Oct","Nov","Dec"];
function fmtDate(iso, f) {
  const [y, m, d] = (iso || new Date().toISOString().slice(0, 10)).split("-");
  return ({"YYYY-MM-DD": `${y}-${m}-${d}`, "DD-MM-YYYY": `${d}-${m}-${y}`, "DD.MM.YYYY": `${d}.${m}.${y}`,
           "DD Mon YYYY": `${d} ${MON[+m - 1]} ${y}`, "YYYYMMDD": `${y}${m}${d}`})[f] || `${y}-${m}-${d}`;
}
function fileName() {
  const tpl = $("name_template").value || "{project} - {date}";
  const first = segs[0] && mediaById(segs[0].mediaId);
  const n = tpl.replaceAll("{project}", $("project_name").value.trim() || "Video")
    .replaceAll("{date}", fmtDate($("matchDate").value, $("date_format").value))
    .replaceAll("{original}", first ? first.name.replace(/\.[^.]+$/, "") : "video").replaceAll("{part}", "");
  return (n.replace(/[^\w .,()&+'-]+/g, "_").replace(/\s+/g, " ").replace(/^[ \-_.]+|[ \-_.]+$/g, "") || "video") + ".mp4";
}
function updateName() { $("namePreview").textContent = fileName(); }
for (const id of ["project_name", "matchDate", "name_template", "date_format"]) $(id).addEventListener("input", updateName);
$("matchDate").value = new Date(Date.now() - new Date().getTimezoneOffset() * 6e4).toISOString().slice(0, 10);

// share mode + recipients
function mode() { return getVal("mode"); }
function updateMode() {
  const m = mode(), email = m === "email", save = m === "save";
  $("emailPart").classList.toggle("hidden", !email); $("linkPart").classList.toggle("hidden", m !== "link");
  $("savePart").classList.toggle("hidden", !save);
  $("storePart").classList.toggle("hidden", save);
  $("goBtn").textContent = email ? "Export & email" : save ? "Export & save" : "Export & make link";
}
document.querySelectorAll("input[name=mode]").forEach(r => r.onchange = updateMode);
function countRecipients() {
  const n = new Set(($("recipients").value.match(/[^@\s,;"<>]+@[^@\s,;"<>]+\.[^@\s,;"<>]+/g) || []).map(s => s.toLowerCase())).size;
  $("recCount").textContent = n + (n === 1 ? " person" : " people");
}
$("recipients").oninput = countRecipients;
$("csvBtn").onclick = () => $("csvInput").click();
$("csvInput").onchange = async e => {
  const f = e.target.files[0]; if (!f) return;
  const cur = $("recipients").value.trim(); $("recipients").value = (cur ? cur + "\n" : "") + (await f.text()).trim();
  countRecipients(); e.target.value = "";
};

// ------------------------------------------------------------------ settings page
$("copyInvite").onclick = () => { navigator.clipboard.writeText($("inviteLink").value).then(() => toast("Invite link copied.")); };
$("logoBtn").onclick = () => $("logoInput").click();
$("logoInput").onchange = async e => {
  const f = e.target.files[0]; if (!f) return;
  const fd = new FormData(); fd.append("file", f);
  try { await api("/api/logo", {method: "POST", body: fd}); await loadStatus(); toast("Logo saved."); } catch (err) { alert(err.message); }
  e.target.value = "";
};
$("logoDel").onclick = async () => { await api("/api/logo", {method: "DELETE"}); loadStatus(); };
$("accent_color").oninput = e => document.documentElement.style.setProperty("--accent", e.target.value);
$("saveSettings").onclick = async () => {
  await postJSON("/api/settings", collect());
  $("savedMsg").textContent = "Saved."; setTimeout(() => $("savedMsg").textContent = "", 2500);
  loadStatus();
};

// ------------------------------------------------------------------ upload straight to Google Drive
// Google's resumable upload: pieces must be sent in order, in multiples of 256 KiB (except the last).
const PIECE = 16 * 1024 * 1024, MAX_QUEUED = 24;   // 16 MiB pieces, at most ~384 MiB waiting in memory
class DriveUploader {
  constructor(url) {
    this.url = url; this.pieces = []; this.cur = new Uint8Array(PIECE); this.curLen = 0; this.pos = 0;
    this.offset = 0; this.closed = false; this.error = null; this.wake = null; this.spaceWaiters = [];
    this.result = this.run();
    this.result.catch(() => {});
  }
  writable() {
    return new WritableStream({
      write: chunk => this.write(chunk),
      close: () => { if (this.error) return; this.flush(); this.closed = true; this.notify(); },
      abort: e => { this.error ||= e || new Error("aborted"); this.notify(); },
    });
  }
  async write({data, position}) {
    if (this.error) throw this.error;
    if (position !== this.pos) throw new Error(`Output was not written in order (${position} vs ${this.pos})`);
    this.pos += data.byteLength;
    let i = 0;
    while (i < data.byteLength) {
      const n = Math.min(PIECE - this.curLen, data.byteLength - i);
      this.cur.set(data.subarray(i, i + n), this.curLen); this.curLen += n; i += n;
      if (this.curLen === PIECE) { this.pieces.push(this.cur); this.cur = new Uint8Array(PIECE); this.curLen = 0; this.notify(); }
    }
    while (this.pieces.length > MAX_QUEUED && !this.error) await new Promise(r => this.spaceWaiters.push(r));
    if (this.error) throw this.error;
  }
  flush() { if (this.curLen) { this.pieces.push(this.cur.subarray(0, this.curLen)); this.curLen = 0; } }
  notify() { const w = this.wake; this.wake = null; w && w(); }
  async run() {
    for (;;) {
      while (!this.error && !(this.pieces.length >= 2 || (this.closed && this.pieces.length >= 1))) await new Promise(r => this.wake = r);
      if (this.error) throw this.error;
      const piece = this.pieces.shift();
      this.spaceWaiters.splice(0).forEach(r => r());
      const last = this.closed && this.pieces.length === 0;
      const res = await this.send(piece, last);
      this.offset += piece.byteLength;
      if (last) return res;
    }
  }
  async send(piece, last) {
    const start = this.offset, end = start + piece.byteLength - 1;
    const range = `bytes ${start}-${end}/${last ? end + 1 : "*"}`;
    for (let attempt = 1; ; attempt++) {
      if (this.error) throw this.error;
      let r;
      try { r = await fetch(this.url, {method: "PUT", headers: {"Content-Range": range}, body: piece}); }
      catch (e) { r = null; }
      if (r && (r.status === 200 || r.status === 201)) return r.json();
      if (r && r.status === 308 && !last) { this.sentBytes = end + 1; return null; }
      if (r && r.status >= 400 && r.status < 500 && r.status !== 408 && r.status !== 429)
        throw new Error(`Google Drive refused the upload (${r.status}). ${(await r.text().catch(() => "")).slice(0, 160)}`);
      if (attempt >= 8) throw new Error("Lost the connection to Google Drive. Please check your internet and export again.");
      await new Promise(res => setTimeout(res, Math.min(30000, 1000 * 2 ** attempt)));
    }
  }
  get uploaded() { return this.offset; }
  get written() { return this.pos; }
  fail(e) { this.error ||= e; this.notify(); this.spaceWaiters.splice(0).forEach(r => r()); }
}

// Same streaming as DriveUploader, but each 16 MiB piece goes to FrameDrop storage (R2) as one part.
class R2Uploader extends DriveUploader {
  constructor(key, uploadId, maxBytes) {
    super(null); this.key = key; this.uploadId = uploadId; this.maxBytes = maxBytes; this.parts = [];
  }
  async send(piece, last) {
    const n = this.parts.length + 1;
    if (this.maxBytes && this.offset + piece.byteLength > this.maxBytes)
      throw new Error(`Free links hold up to ${this.maxBytes / 1e9} GB. Pick a smaller size, save to your computer, or use Google Drive.`);
    for (let attempt = 1; ; attempt++) {
      if (this.error) throw this.error;
      let r = null;
      try {
        const {url} = await postJSON("/api/r2/part", {key: this.key, upload_id: this.uploadId, n});
        r = await fetch(url, {method: "PUT", body: piece});
      } catch (e) { r = null; }
      if (r && r.ok) {
        const etag = r.headers.get("ETag");
        if (!etag) throw new Error("FrameDrop storage did not confirm a piece (no ETag). The storage needs its upload settings refreshed.");
        this.parts.push({n, etag});
        break;
      }
      if (r && r.status >= 400 && r.status < 500 && r.status !== 408 && r.status !== 429)
        throw new Error(`FrameDrop storage refused the upload (${r.status}).`);
      if (attempt >= 8) throw new Error("Lost the connection to FrameDrop storage. Please check your internet and export again.");
      await new Promise(res => setTimeout(res, Math.min(30000, 1000 * 2 ** attempt)));
    }
    if (!last) return null;
    return postJSON("/api/r2/complete", {key: this.key, upload_id: this.uploadId, parts: this.parts});
  }
  fail(e) {
    if (!this.error) postJSON("/api/r2/abort", {key: this.key, upload_id: this.uploadId}).catch(() => {});
    super.fail(e);
  }
}

// streaming linear resampler to 48 kHz (keeps continuity between chunks)
class Resampler {
  constructor(inRate) { this.ratio = inRate / 48000; this.t = 0; this.prev = null; }
  push([L, R]) {
    const n = L.length;
    if (this.ratio === 1) return [L.slice(), R.slice()];
    if (!this.prev) this.prev = [L[0], R[0]];
    const outN = Math.max(0, Math.floor((n - 1 - this.t) / this.ratio) + 1);
    const oL = new Float32Array(outN), oR = new Float32Array(outN);
    let t = this.t;
    for (let j = 0; j < outN; j++, t += this.ratio) {
      const i = Math.floor(t), f = t - i;
      const aL = i < 0 ? this.prev[0] : L[i], aR = i < 0 ? this.prev[1] : R[i];
      const bL = L[Math.min(i + 1, n - 1)], bR = R[Math.min(i + 1, n - 1)];
      oL[j] = aL + (bL - aL) * f; oR[j] = aR + (bR - aR) * f;
    }
    this.t = t - n; this.prev = [L[n - 1], R[n - 1]];
    return [oL, oR];
  }
}

// ------------------------------------------------------------------ export: decode → draw → encode → upload
let exporting = false, cancelRequested = false, current = null, wakeLock = null, exportError = null;

function drawOverlays(ctx, W, H, clockSecs) {
  const L = overlayLayout(W, H);
  if (L.logo) ctx.drawImage(logoImg, L.logo.x, L.logo.y, L.logo.w, L.logo.h);
  if (L.clock) {
    const txt = clockText(getVal("clock_format"), clockSecs), {size, pad, pos, margin} = L.clock;
    ctx.font = `bold ${size}px "DejaVu Sans Mono", "SF Mono", Menlo, Consolas, monospace`;
    ctx.textBaseline = "top";
    const tw = ctx.measureText(txt).width, bw = tw + pad * 2, bh = size + pad * 2;
    const x = pos.includes("left") ? margin : pos.includes("right") ? W - bw - margin : (W - bw) / 2;
    const y = pos.includes("top") ? margin : H - bh - margin;
    ctx.fillStyle = "rgba(0,0,0,0.5)"; ctx.fillRect(x, y, bw, bh);
    ctx.fillStyle = "#fff"; ctx.fillText(txt, x + pad, y + pad + size * 0.08);
  }
}

async function runExport() {
  const p = plan(); if (!p) return;
  $("formErr").textContent = "";
  if (!support.webcodecs) return $("formErr").textContent = "Open FrameDrop in Chrome or Edge to export.";
  const saving = mode() === "save";
  const store = $("store").value;
  if (!saving && !store) return $("formErr").textContent = "Choose Save to computer, or connect Google in Settings.";
  if (!saving && (store === "drive" || mode() === "email") && !status?.google?.connected) return $("formErr").textContent = "Connect Google first (Settings).";
  if (mode() === "email" && !$("test_only").checked && !/@/.test($("recipients").value)) return $("formErr").textContent = "Add at least one email address, tick 'Test run', or choose 'Just make a link'.";
  for (const m of p.si.used) if (!m.canDecode) return $("formErr").textContent = `This browser can't decode ${m.name}. Remove it or use Chrome/Edge.`;
  if (!(await canEncodeVideo(p.codec, {width: p.W, height: p.H, bitrate: p.vbr, frameRate: p.fps}).catch(() => false)))
    return $("formErr").textContent = `This computer can't make ${p.W}×${p.H} ${p.codec === "hevc" ? "H.265" : "H.264"} video. Pick a lower resolution or the other format.`;
  const hwOk = await canEncodeVideo(p.codec, {width: p.W, height: p.H, bitrate: p.vbr, frameRate: p.fps, hardwareAcceleration: "prefer-hardware"}).catch(() => false);
  let audioCodec = null, saveHandle = null;
  if (saving && window.showSaveFilePicker) {
    try { saveHandle = await showSaveFilePicker({suggestedName: fileName(), types: [{description: "MP4 video", accept: {"video/mp4": [".mp4"]}}]}); }
    catch (e) { if (e.name === "AbortError") return; throw e; }
  }
  if (p.si.hasAudio) {
    for (const c of ["aac", "opus"]) if (await canEncodeAudio(c, {numberOfChannels: 2, sampleRate: 48000, bitrate: 128e3}).catch(() => false)) { audioCodec = c; break; }
  }

  pause(); exporting = true; cancelRequested = false; exportError = null; updateButtons();
  openModal();
  wakeLock = null;                       // keep the computer awake, without ever waiting on it
  navigator.wakeLock?.request("screen").then(l => { if (exporting) wakeLock = l; else l.release(); }).catch(() => {});
  window.onbeforeunload = () => "Your export is still running.";
  const name = fileName(), segList = segs.map(s => ({...s})), bases = clockBases();
  let output = null, uploader = null;
  const t0 = performance.now(); let vDone = 0, frames = 0;
  try {
    let target;
    if (saving) {
      setStep("Getting ready to save to your computer…");
      uploader = new LocalSaver(saveHandle ? await saveHandle.createWritable() : null);
      target = uploader.target();
    } else if (store === "r2") {
      setStep("Starting the upload to FrameDrop storage…");
      const st = await postJSON("/api/r2/start", {name});
      uploader = new R2Uploader(st.key, st.upload_id, st.max_bytes);
      target = new StreamTarget(uploader.writable(), {chunked: true, chunkSize: 4 * 1024 * 1024});
    } else {
      setStep("Starting the upload to your Google Drive…");
      const {upload_url} = await postJSON("/api/drive/start", {name});
      uploader = new DriveUploader(upload_url);
      target = new StreamTarget(uploader.writable(), {chunked: true, chunkSize: 4 * 1024 * 1024});
    }
    output = new Output({format: new Mp4OutputFormat({fastStart: "fragmented", minimumFragmentDuration: 2}), target});
    const canvas = new OffscreenCanvas(p.W, p.H);
    const ctx = canvas.getContext("2d", {alpha: false});
    const vsrc = new CanvasSource(canvas, {codec: p.codec, bitrate: Math.round(p.vbr), keyFrameInterval: 2,
                                           hardwareAcceleration: hwOk ? "prefer-hardware" : "no-preference", latencyMode: "quality"});
    output.addVideoTrack(vsrc, {frameRate: p.fps});
    let asrc = null;
    if (audioCodec) {
      asrc = new AudioSampleSource({codec: audioCodec, bitrate: 128e3, transform: {numberOfChannels: 2, sampleRate: 48000}});
      output.addAudioTrack(asrc);
    }
    await output.start();
    current = {output, uploader};
    setStep(saving ? `Compressing to ${p.W}×${p.H} and saving to this computer` : `Compressing to ${p.W}×${p.H} and uploading at the same time`);
    const stats = setInterval(() => showStats(p, vDone, frames, t0, uploader), 500);

    // audio runs alongside the video but never more than a few seconds ahead of it.
    // Every clip is converted to 48 kHz stereo and padded/cut to the clip's exact length, so sound stays in sync.
    const audioJob = asrc ? (async () => {
      let off = 0, produced = 0;                     // produced = frames written so far (48 kHz)
      const emit = async (L, R) => {
        const n = L.length; if (!n) return;
        const data = new Float32Array(n * 2); data.set(L, 0); data.set(R, n);
        const sample = new AudioSample({data, format: "f32-planar", numberOfChannels: 2, sampleRate: 48000, timestamp: produced / 48000});
        while (produced / 48000 > vDone + 4 && !cancelRequested) await new Promise(r => setTimeout(r, 30));
        await asrc.add(sample); sample.close(); produced += n;
      };
      for (const s of segList) {
        const m = mediaById(s.mediaId), d = s.out - s.in;
        const target = Math.round((off + d) * 48000);  // where this clip must end, in frames
        if (m.at) {
          const sink = new AudioSampleSink(m.at);
          let rs = null;
          for await (const a of sink.samples(s.in, s.out)) {
            if (cancelRequested) { a.close(); return; }
            const sr = a.sampleRate, f0 = Math.max(0, Math.round((s.in - a.timestamp) * sr)),
                  f1 = Math.min(a.numberOfFrames, Math.round((s.out - a.timestamp) * sr));
            if (f1 <= f0) { a.close(); continue; }
            const chs = [];
            for (let c = 0; c < Math.min(2, a.numberOfChannels); c++) {
              const buf = new Float32Array(a.numberOfFrames);
              a.copyTo(buf, {planeIndex: c, format: "f32-planar"});
              chs.push(buf.subarray(f0, f1));
            }
            a.close();
            if (chs.length === 1) chs.push(chs[0]);
            rs ||= new Resampler(sr);
            let [L, R] = rs.push(chs);
            const room = target - produced;
            if (room <= 0) break;
            if (L.length > room) { L = L.subarray(0, room); R = R.subarray(0, room); }
            await emit(L, R);
          }
        }
        while (produced < target && !cancelRequested) {     // silence: clips without sound, or a short tail
          const n = Math.min(48000, target - produced);
          await emit(new Float32Array(n), new Float32Array(n));
        }
        off += d;
      }
    })() : Promise.resolve();
    audioJob.catch(e => { if (!cancelRequested) { exportError = e; cancelRequested = true; } });

    // video: a steady frame rate (constant frame timing) so the result plays smoothly everywhere.
    // Each output frame slot k sits at exactly k / fps; a source frame fills every slot it covers
    // (repeated when going up in fps, skipped evenly when going down), gaps reuse the last picture.
    const frameDur = 1 / p.fps;
    let off = 0, slot = 0, drewAny = false;
    const slotT = k => k / p.fps;
    const emit = async keyFrame => {
      await vsrc.add(slotT(slot), frameDur, keyFrame ? {keyFrame: true} : undefined);
      vDone = slotT(slot); slot++; frames++;
    };
    for (const s of segList) {
      const m = mediaById(s.mediaId), d = s.out - s.in, segEnd = off + d;
      const sink = new VideoSampleSink(m.vt);
      let first = true;
      for await (const sample of sink.samples(s.in, s.out)) {
        if (cancelRequested) { sample.close(); break; }
        const sStart = off + (sample.timestamp - s.in);
        const sEnd = Math.min(sStart + (sample.duration > 0 ? sample.duration : frameDur), segEnd);
        if (slotT(slot) >= sEnd - 1e-6) { sample.close(); continue; }   // no slot needs this frame (fps going down)
        ctx.fillStyle = "#000"; ctx.fillRect(0, 0, p.W, p.H);
        const sw = sample.displayWidth, sh = sample.displayHeight, k = Math.min(p.W / sw, p.H / sh);
        const dw = sw * k, dh = sh * k;
        sample.draw(ctx, (p.W - dw) / 2, (p.H - dh) / 2, dw, dh);
        drawOverlays(ctx, p.W, p.H, bases[m.id] + sample.timestamp);
        sample.close(); drewAny = true;
        while (slotT(slot) < sEnd - 1e-6) { await emit(first); first = false; if (cancelRequested) break; }
      }
      while (drewAny && !cancelRequested && slotT(slot) < segEnd - 1e-6) { await emit(first); first = false; }
      off = segEnd;
      if (cancelRequested) break;
    }
    if (exportError) throw exportError;
    if (cancelRequested) throw new Error("cancelled");
    vsrc.close();
    await audioJob; asrc?.close();
    vDone = p.dur;
    const srcB = usedSourceBytes();
    setStep(saving ? "Finishing the file…" : "Finishing the upload…");
    await output.finalize();
    if (saving) {
      const size = await uploader.finish(name, output.target);
      clearInterval(stats); showStats(p, p.dur, frames, t0, uploader);
      $("mTitle").textContent = "Saved ✓"; setStep(`${name} · ${fmtBytes(size)}`);
      $("mResult").innerHTML = `<div class="notice ok">${saveHandle ? "Saved to the place you picked on this computer." : "Your browser downloaded the file (check your Downloads folder)."} You can send it any way you like.</div>`;
      const win = recordWin(srcB, size); if (win) $("mResult").insertAdjacentHTML("beforeend", `<div class="hint" style="margin-top:8px">🏆 ${esc(win)}</div>`);
      $("mHint").classList.add("hidden"); $("mCancel").classList.add("hidden"); $("mClose").classList.remove("hidden");
      current = null; return;
    }
    const file = await uploader.result;
    clearInterval(stats); showStats(p, p.dur, frames, t0, uploader);
    if (!file || !(file.id || file.key)) throw new Error("The upload was not confirmed. Please try again.");
    const win = recordWin(srcB, Number(file.size) || uploader.uploaded); if (win) setTimeout(() => toast("🏆 " + win.split(". ")[0]), 1500);

    setStep(mode() === "email" ? "Uploaded. Sharing and emailing…" : "Uploaded. Making your link…");
    const job = await postJSON("/api/sends", {
      ...collect(), files: [{...(file.key ? {r2_key: file.key} : {drive_id: file.id}), name, size: Number(file.size) || uploader.uploaded, duration: p.dur, resolution: `${p.W}x${p.H}`}],
      link_only: mode() !== "email", test_only: $("test_only").checked, recipients: $("recipients").value, remember: true});
    await watchJob(job.job_id);
  } catch (err) {
    current = null;
    uploader?.fail(err);                       // first, so the half-made file is never finished on Drive
    try { await output?.cancel(); } catch {}
    if (cancelRequested && !exportError) { closeModal(); toast("Export cancelled."); }
    else showError((exportError || err).message || String(exportError || err));
  } finally {
    exporting = false; cancelRequested = false; updateButtons();
    window.onbeforeunload = null; wakeLock?.release().catch(() => {}); wakeLock = null;
  }
}
$("goBtn").onclick = () => {
  $("formErr").textContent = "";
  const lim = status?.storage?.max_link_gb;
  if (mode() !== "save" && $("store").value === "r2" && lim && plan().size > lim * 1e9 * 1.02) {
    $("formErr").innerHTML = `Free links go up to ${lim} GB and this export would be about ${fmtBytes(plan().size)}. Set the size to ${lim} GB or less, choose Save to computer, or <a href="/#pricing" target="_blank">upgrade to Plus</a> for links of any size.`;
    return;
  }
  return runExport().catch(e => { $("formErr").textContent = e.message || String(e); });
};

// Saves the export on this computer: streams to the chosen file (Chrome/Edge), or builds it in memory and downloads it.
class LocalSaver {
  constructor(fileStream) { this.fs = fileStream; this.written = 0; this.uploaded = 0; this.failed = false; }
  target() {
    if (!this.fs) return new BufferTarget();
    const self = this;
    return new StreamTarget(new WritableStream({
      async write(chunk) {
        await self.fs.write({type: "write", position: chunk.position, data: chunk.data});
        self.written = self.uploaded = Math.max(self.written, chunk.position + chunk.data.byteLength);
      },
      async close() { if (!self.failed) await self.fs.close(); },
    }), {chunked: true, chunkSize: 8 * 1024 * 1024});
  }
  async finish(name, target) {
    if (this.fs) return this.written;
    const blob = new Blob([target.buffer], {type: "video/mp4"});
    const a = document.createElement("a"); a.href = URL.createObjectURL(blob); a.download = name;
    document.body.appendChild(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(a.href), 60000);
    return blob.size;
  }
  fail() { this.failed = true; this.fs?.abort?.().catch(() => {}); }
}

// ------------------------------------------------------------------ export modal
function openModal() {
  $("modal").classList.remove("hidden"); $("mResult").innerHTML = ""; $("mStats").classList.remove("hidden");
  $("mTitle").textContent = "Exporting…"; $("mBar").style.width = "0"; $("mHint").classList.remove("hidden");
  $("mCancel").classList.remove("hidden"); $("mClose").classList.add("hidden");
  for (const id of ["sDone", "sSpeed", "sEta", "sSize", "sUp", "sUpSpeed"]) $(id).textContent = "–";
}
function closeModal() { $("modal").classList.add("hidden"); }
function setStep(t) { $("mStep").textContent = t; }
$("mCancel").onclick = async () => {
  if (!exporting) return closeModal();
  if (!confirm("Stop this export? The part uploaded so far is thrown away.")) return;
  cancelRequested = true; setStep("Stopping…");
};
$("mClose").onclick = () => { closeModal(); };
let upHist = [];
function showStats(p, vDone, frames, t0, up) {
  const el = (performance.now() - t0) / 1000, frac = clamp(vDone / p.dur, 0, 1);
  $("mBar").style.width = (frac * 100).toFixed(1) + "%";
  $("sDone").textContent = (frac * 100).toFixed(1) + "%";
  const rt = vDone / el;
  $("sSpeed").textContent = el > 2 ? `${rt.toFixed(1)}× · ${Math.round(frames / el)} fps` : "–";
  $("sEta").textContent = el > 5 && rt > 0 ? fmtDur((p.dur - vDone) / rt) : "–";
  $("sSize").textContent = fmtBytes(up.written);
  $("sUp").textContent = fmtBytes(up.uploaded);
  upHist.push([el, up.uploaded]); upHist = upHist.filter(([t]) => t > el - 10);
  const [ta, ba] = upHist[0];
  $("sUpSpeed").textContent = el - ta > 1 ? ((up.uploaded - ba) * 8 / 1e6 / (el - ta)).toFixed(1) + " Mbit/s" : "–";
}
function showError(msg) {
  $("mTitle").textContent = "The export stopped";
  $("mResult").innerHTML = `<div class="notice bad">${esc(msg)}</div>`;
  $("mHint").classList.add("hidden"); $("mCancel").classList.add("hidden"); $("mClose").classList.remove("hidden");
}
async function watchJob(id, fromHistory = false) {
  if (fromHistory) { openModal(); $("mStats").classList.add("hidden"); $("mHint").classList.add("hidden"); $("mCancel").classList.add("hidden"); }
  for (;;) {
    const j = await api("/api/jobs/" + id);
    const running = j.status === "queued" || j.status === "working";
    if (running) { setStep(j.step || "Working…"); await new Promise(r => setTimeout(r, 1200)); continue; }
    showResult(j); return;
  }
}
function showResult(j) {
  $("mHint").classList.add("hidden"); $("mCancel").classList.add("hidden"); $("mClose").classList.remove("hidden");
  $("mBar").style.width = "100%";
  $("mTitle").textContent = j.status === "failed" ? "Something went wrong" : j.failed.length ? "Done, but some emails failed" : "Ready to share ⚡";
  setStep(j.videos.map(v => `${v.title}${v.size_mb ? " · " + v.size_mb + " MB" : ""}`).join(", "));
  let html = "";
  if (j.status === "failed") html += `<div class="notice bad">${esc(j.error)}</div>`;
  if (j.status !== "failed" && j.share_url) html += `<div class="linkbox"><div class="lb-label">Link to send to people</div>
      <div class="lb-row"><input readonly value="${esc(j.share_url)}" onclick="this.select()"><button class="btn primary" data-copy="${esc(j.share_url)}">Copy link</button></div></div>
      <div class="actions" style="margin-top:10px"><a class="btn small" href="${esc(j.share_url)}" target="_blank">Open share page</a>
      ${j.videos.map(v => v.link ? `<button class="btn small" data-copy="${esc(v.link)}">Copy Google Drive link</button>` : "").join("")}</div>`;
  if (j.sent.length) html += `<div class="notice good"><b>Emailed ${j.sent.length} ${j.sent.length === 1 ? "person" : "people"}${j.test_only ? " (test, only you)" : ""}</b></div>`;
  if (j.failed.length) html += `<div class="notice bad"><b>Not sent to ${j.failed.length}:</b><ul>${j.failed.map(p => `<li>${esc(p.email)}: ${esc(p.reason)}</li>`).join("")}</ul>
      <button class="btn small" id="retryBtn">Try these again</button></div>`;
  $("mResult").innerHTML = html;
  if ($("retryBtn")) $("retryBtn").onclick = async () => { await api(`/api/jobs/${j.id}/retry`, {method: "POST"}); $("mResult").innerHTML = ""; watchJob(j.id); };
}

// ------------------------------------------------------------------ sends page
async function loadHistory() {
  const rows = await api("/api/jobs");
  const label = {queued: "Waiting", working: "Working", done: "Done", done_with_errors: "Some emails failed", failed: "Stopped"};
  $("historyTable").innerHTML = rows.length ? `<tr><th>When</th><th>Video</th><th>Status</th><th>Shared</th><th></th></tr>` + rows.map(r => `<tr>
     <td>${new Date(r.created_at).toLocaleString()}</td><td>${esc(r.videos.join(", "))}</td>
     <td>${label[r.status] || r.status}</td><td>${r.link_only ? "Link" : `${r.sent} emailed${r.failed ? `, ${r.failed} failed` : ""}`}</td>
     <td class="actions">${r.share_url ? `<button class="link-btn" data-copy="${esc(r.share_url)}">Copy link</button><a class="link-btn" href="${esc(r.share_url)}" target="_blank">View</a>` : ""}
     <button class="link-btn" data-open="${r.id}">Details</button></td></tr>`).join("")
    : `<tr><td class="hint">Nothing yet. Exports show up here.</td></tr>`;
}
$("historyTable").addEventListener("click", e => { const id = e.target.dataset.open; if (id) watchJob(id, true); });

// ------------------------------------------------------------------ start
function renderAll() { renderMedia(); renderTimeline(); updateButtons(); updateExportOptions(); updateName(); updateOverlay(); updateTimeLabel(); }
const qp = new URLSearchParams(location.search);
if (qp.get("google")) history.replaceState(null, "", "/");
setZoomFromSlider();
renderAll();
loadStatus().catch(e => alert(e.message));
window.FrameDrop = {media, get segs() { return segs; }, importFiles, plan, runExport};   // handy for support
