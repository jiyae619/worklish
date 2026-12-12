const DEFAULT_BACKEND = "http://localhost:5001";
const DECK_KEY = "flashcards";
const WP_EXPORTED_KEY = "wallpaper_exported";
const NOTES_KEY = "notes";
const NOTES_SENT_KEY = "notes_sent"; // note ids already handed to Notes-Clipper
const CACHE_KEY = "analysis_cache"; // last analysis per video, so reopening the panel restores it
const CACHE_MAX = 30;

const el = (id) => document.getElementById(id);
let currentVideoId = null;
let currentVideo = null; // {id, title, url, ...} from the most recent analysis
let shownVideoId = null; // video whose results are on screen
let analyzing = false;

/* ───────────────────────── deck storage (persists across sessions) ───────────────────────── */
async function getDeck() {
  const data = await chrome.storage.local.get(DECK_KEY);
  return Array.isArray(data[DECK_KEY]) ? data[DECK_KEY] : [];
}
async function setDeck(deck) {
  await chrome.storage.local.set({ [DECK_KEY]: deck });
}
// Tracks which card ids have already been saved as wallpapers, so we never re-download the same image.
async function getExported() {
  const data = await chrome.storage.local.get(WP_EXPORTED_KEY);
  return new Set(Array.isArray(data[WP_EXPORTED_KEY]) ? data[WP_EXPORTED_KEY] : []);
}
async function setExported(set) {
  await chrome.storage.local.set({ [WP_EXPORTED_KEY]: [...set] });
}
function cardId(videoId, phrase) {
  return `${videoId || "?"}::${String(phrase || "").trim().toLowerCase()}`;
}
async function addCard(card) {
  const deck = await getDeck();
  const id = cardId(card.video_id, card.phrase);
  if (deck.some((c) => c.id === id)) return false; // dedupe: same phrase from same video
  deck.push({ id, ...card, added_at: new Date().toISOString() });
  await setDeck(deck);
  return true;
}
async function removeCard(id) {
  const deck = (await getDeck()).filter((c) => c.id !== id);
  await setDeck(deck);
  return deck;
}

/* ───────────────────────── notes storage (summary / insight / question points) ───────────────────────── */
async function getNotes() {
  const data = await chrome.storage.local.get(NOTES_KEY);
  return Array.isArray(data[NOTES_KEY]) ? data[NOTES_KEY] : [];
}
async function setNotes(notes) {
  await chrome.storage.local.set({ [NOTES_KEY]: notes });
}
function noteId(videoId, kind, text) {
  return `${videoId || "?"}::${kind}::${String(text || "").trim().toLowerCase()}`;
}
async function addNote(note) {
  const notes = await getNotes();
  const id = noteId(note.video_id, note.kind, note.title || note.text);
  if (notes.some((n) => n.id === id)) return false;
  notes.push({ id, ...note, added_at: new Date().toISOString() });
  await setNotes(notes);
  return true;
}
async function getSent() {
  const data = await chrome.storage.local.get(NOTES_SENT_KEY);
  return new Set(Array.isArray(data[NOTES_SENT_KEY]) ? data[NOTES_SENT_KEY] : []);
}
async function setSent(set) {
  await chrome.storage.local.set({ [NOTES_SENT_KEY]: [...set] });
}
async function removeNote(id) {
  const notes = (await getNotes()).filter((n) => n.id !== id);
  await setNotes(notes);
  return notes;
}

/* ───────────────────────── analysis cache (survives closing the panel) ───────────────────────── */
async function getCache() {
  const data = await chrome.storage.local.get(CACHE_KEY);
  return data[CACHE_KEY] && typeof data[CACHE_KEY] === "object" ? data[CACHE_KEY] : {};
}
async function cacheAnalysis(videoId, data) {
  if (!videoId) return;
  const cache = await getCache();
  cache[videoId] = { data, saved_at: Date.now() };
  // keep only the most recent CACHE_MAX videos
  const ids = Object.keys(cache).sort((a, b) => cache[b].saved_at - cache[a].saved_at);
  ids.slice(CACHE_MAX).forEach((id) => delete cache[id]);
  await chrome.storage.local.set({ [CACHE_KEY]: cache });
}
async function getCachedAnalysis(videoId) {
  if (!videoId) return null;
  const entry = (await getCache())[videoId];
  return entry ? entry.data : null;
}

/* ───────────────────────── small helpers ───────────────────────── */
function extractVideoId(url) {
  if (!url) return null;
  const m =
    url.match(/[?&]v=([a-zA-Z0-9_-]{11})/) ||
    url.match(/youtu\.be\/([a-zA-Z0-9_-]{11})/);
  return m ? m[1] : null;
}
async function getActiveTab() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  return tab;
}
async function refreshVideo() {
  const tab = await getActiveTab();
  currentVideoId = extractVideoId(tab && tab.url);
  if (analyzing) return; // don't swap results out from under a running analysis
  if (currentVideoId) {
    el("video-info").textContent = "Ready to analyze the current video.";
    el("analyze-btn").disabled = false;
  } else {
    el("video-info").textContent = "Open a YouTube video, then analyze it.";
    el("analyze-btn").disabled = true;
  }
  if (currentVideoId === shownVideoId) return;
  const cached = await getCachedAnalysis(currentVideoId);
  if (cached) {
    await render(cached);
    el("video-info").textContent = "Showing your earlier analysis of this video.";
    el("analyze-btn").textContent = "Re-analyze this video";
    const warnings = cached.warnings || [];
    setStatus(warnings.length ? "⚠ " + warnings.join(" | ") + " — click Re-analyze to retry the missing part." : "");
  } else {
    el("results").hidden = true;
    shownVideoId = null;
    el("analyze-btn").textContent = "Analyze this video";
    setStatus("");
  }
}
function setStatus(msg, isError) {
  const s = el("status");
  if (!msg) { s.hidden = true; return; }
  s.hidden = false;
  s.textContent = msg;
  s.classList.toggle("error", !!isError);
}
function fmtTime(sec) {
  const m = Math.floor(sec / 60);
  const s = Math.floor(sec % 60);
  return `${m}:${String(s).padStart(2, "0")}`;
}
function seekTo(url) {
  getActiveTab().then((tab) => {
    if (tab) chrome.tabs.update(tab.id, { url });
  });
}
function clear(node) {
  while (node.firstChild) node.removeChild(node.firstChild);
}
function div(cls, text) {
  const d = document.createElement("div");
  d.className = cls;
  if (text != null) d.textContent = text;
  return d;
}
async function refreshBadge() {
  const n = (await getDeck()).length;
  const b = el("fc-badge");
  b.textContent = String(n);
  b.hidden = n === 0;
  const nn = (await getNotes()).length;
  const nb = el("notes-badge");
  nb.textContent = String(nn);
  nb.hidden = nn === 0;
}

// A ★ Save / ✓ Saved toggle. isSaved() and toggle() are async; toggle returns the new saved state.
function saveButton(initiallySaved, toggle) {
  const btn = document.createElement("button");
  btn.className = "save-btn";
  const setLabel = (saved) => {
    btn.textContent = saved ? "✓ Saved" : "★ Save";
    btn.classList.toggle("saved", saved);
  };
  setLabel(initiallySaved);
  btn.addEventListener("click", async () => {
    setLabel(await toggle());
    await refreshBadge();
  });
  return btn;
}

function splitSentences(text) {
  const t = String(text || "").trim();
  if (!t) return [];
  if (typeof Intl !== "undefined" && Intl.Segmenter) {
    return [...new Intl.Segmenter("en", { granularity: "sentence" }).segment(t)]
      .map((x) => x.segment.trim())
      .filter(Boolean);
  }
  return [t];
}

/* ───────────────────────── analyze render ───────────────────────── */
async function render(data) {
  currentVideo = data.video || { id: currentVideoId };
  const vid = currentVideo.id || currentVideoId;
  shownVideoId = vid;
  const savedNotes = new Set((await getNotes()).map((n) => n.id));
  const videoMeta = {
    video_id: vid,
    video_title: currentVideo.title || "",
    video_url: currentVideo.url || `https://www.youtube.com/watch?v=${vid}`,
  };
  const noteToggle = (note) => {
    const id = noteId(vid, note.kind, note.title || note.text);
    return saveButton(savedNotes.has(id), async () => {
      if ((await getNotes()).some((n) => n.id === id)) {
        await removeNote(id);
        return false;
      }
      await addNote({ ...note, ...videoMeta });
      return true;
    });
  };

  // Summary — one savable point per sentence
  const sumList = el("summary");
  clear(sumList);
  const points = splitSentences(data.summary);
  points.forEach((p) => {
    const li = document.createElement("li");
    li.className = "point";
    li.appendChild(div("point-text", p));
    li.appendChild(noteToggle({ kind: "summary", text: p }));
    sumList.appendChild(li);
  });
  el("summary-sec").hidden = points.length === 0;

  // Insights
  const ins = el("insights");
  clear(ins);
  (data.pm_insights || []).forEach((it) => {
    const card = document.createElement("div");
    card.className = "card";
    const title = div("title", it.title || "");
    const desc = div("desc", it.description || "");
    card.appendChild(title);
    card.appendChild(desc);
    if (it.source_quote) card.appendChild(div("quote", `"${it.source_quote}"`));
    card.appendChild(noteToggle({
      kind: "insight",
      title: it.title || "",
      text: it.description || "",
      quote: it.source_quote || "",
    }));
    ins.appendChild(card);
  });

  // Questions
  const ql = el("questions");
  clear(ql);
  const questions = data.pm_questions || [];
  el("q-head").hidden = questions.length === 0;
  questions.forEach((q) => {
    const li = document.createElement("li");
    li.className = "point";
    li.appendChild(div("point-text", q));
    li.appendChild(noteToggle({ kind: "question", text: q }));
    ql.appendChild(li);
  });
  el("insights-sec").hidden = (data.pm_insights || []).length === 0;

  // Expressions (with Save-to-flashcards)
  const savedIds = new Set((await getDeck()).map((c) => c.id));
  const ex = el("expressions");
  clear(ex);
  (data.english_expressions || []).forEach((e) => {
    const card = document.createElement("div");
    card.className = "card expr";

    if (e.timestamp != null && e.timestamp_url) {
      const ts = document.createElement("span");
      ts.className = "ts";
      ts.textContent = "▶ " + fmtTime(e.timestamp);
      ts.addEventListener("click", () => seekTo(e.timestamp_url));
      card.appendChild(ts);
    }

    card.appendChild(Object.assign(div("phrase"), { textContent: `"${e.phrase || ""}"` }));
    if (e.meaning) card.appendChild(div("meaning", e.meaning));
    if (e.example) card.appendChild(div("ctx", e.example));
    if (e.usage_tip) {
      const t = div("tip");
      const b = document.createElement("b");
      b.textContent = "Try it";
      t.appendChild(b);
      t.appendChild(document.createTextNode(e.usage_tip));
      card.appendChild(t);
    }

    // Save button
    const id = cardId(vid, e.phrase);
    const save = saveButton(savedIds.has(id), async () => {
      if ((await getDeck()).some((c) => c.id === id)) {
        await removeCard(id);
        return false;
      }
      await addCard({
        phrase: e.phrase,
        meaning: e.meaning || "",
        example: e.example || "",
        usage_tip: e.usage_tip || "",
        timestamp: e.timestamp ?? null,
        timestamp_url: e.timestamp_url || null,
        ...videoMeta,
      });
      return true;
    });
    card.appendChild(save);

    ex.appendChild(card);
  });
  el("expr-sec").hidden = (data.english_expressions || []).length === 0;

  el("results").hidden = false;
}

/* ───────────────────────── analyze flow ───────────────────────── */
async function postAnalyze(backend, youtubeUrl) {
  const resp = await fetch(`${backend}/api/analyze`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ youtube_url: youtubeUrl }),
  });
  return resp.json();
}

// Poll until the backend answers, after asking for a wake. A fixed wait won't do:
// starting from an idle exit measured 6-11s locally (launchd + Python imports).
async function waitForBackend(backend, timeoutMs = 20000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      if ((await fetch(`${backend}/api/health`, { cache: "no-store" })).ok) return true;
    } catch {
      // still down — keep polling until the deadline
    }
    await new Promise((r) => setTimeout(r, 500));
  }
  return false;
}

async function analyze() {
  if (!currentVideoId) return;
  const backend = (el("backend-url").value.trim() || DEFAULT_BACKEND).replace(/\/$/, "");
  await chrome.storage.local.set({ backend });

  analyzing = true;
  const analyzedId = currentVideoId;
  el("analyze-btn").disabled = true;
  el("results").hidden = true;
  setStatus("Analyzing… fetching transcript + AI (~15s).");

  const youtubeUrl = `https://www.youtube.com/watch?v=${currentVideoId}`;
  try {
    let data;
    try {
      data = await postAnalyze(backend, youtubeUrl);
    } catch (netErr) {
      // The backend sleeps when idle and only wakes on a YouTube navigation, so
      // it can be down with nothing about to start it — sitting on one watch page
      // past the idle timeout is enough. Ask for a wake, then retry once.
      if (/Failed to fetch|NetworkError/i.test(String(netErr))) {
        setStatus("Starting the backend… (first request after idle)");
        await chrome.runtime.sendMessage({ type: "wake-backend" }).catch(() => {});
        if (!(await waitForBackend(backend))) throw netErr; // report the original connection error
        data = await postAnalyze(backend, youtubeUrl);
      } else {
        throw netErr;
      }
    }
    if (!data.success) throw new Error(data.error || "Analysis failed");
    await cacheAnalysis((data.video && data.video.id) || extractVideoId(youtubeUrl), data);
    await render(data);
    el("video-info").textContent = "Ready to analyze the current video.";
    el("analyze-btn").textContent = "Re-analyze this video";
    // A partial result: one half came back, the other errored (usually a transient 503).
    // Show what we got and say what's missing rather than discarding the lot.
    const warnings = data.warnings || [];
    setStatus(warnings.length ? "⚠ " + warnings.join(" | ") + " — click Analyze to retry the missing part." : "");
  } catch (err) {
    const msg = String(err.message || err);
    const hint = /high demand|503|UNAVAILABLE/i.test(msg) ? " — Gemini is busy, click Analyze again." : "";
    const conn = /Failed to fetch|NetworkError/i.test(msg) ? ` — can't reach the backend at ${backend}. Is it running? If it's on a different port, set its URL in ⚙ Settings → Backend.` : "";
    setStatus("⚠ " + msg + hint + conn, true);
  } finally {
    analyzing = false;
    el("analyze-btn").disabled = false;
    // the user switched videos mid-analysis: show the right one now
    if (currentVideoId !== analyzedId) refreshVideo();
  }
}

/* ───────────────────────── flashcards: study session ───────────────────────── */
let session = []; // cards queued for this study run
let sessionPos = 0;

function shuffle(a) {
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

async function openFlashcards() {
  const deck = await getDeck();
  el("fc-count").textContent = `${deck.length} card${deck.length === 1 ? "" : "s"}`;
  el("fc-wallpaper").hidden = true;
  if (deck.length === 0) {
    el("fc-empty").hidden = false;
    el("fc-study").hidden = true;
    el("fc-done").hidden = true;
    el("fc-wallpaper-open").hidden = true;
    return;
  }
  el("fc-empty").hidden = true;
  el("fc-wallpaper-open").hidden = false;
  session = shuffle(deck.slice());
  sessionPos = 0;
  el("fc-done").hidden = true;
  el("fc-study").hidden = false;
  showCard();
}

function showCard() {
  if (sessionPos >= session.length) return finishSession();
  const c = session[sessionPos];
  el("fc-progress").textContent = `${sessionPos + 1} / ${session.length}`;
  el("fc-front").textContent = `"${c.phrase}"`;
  el("fc-front").hidden = false;
  el("fc-hint").hidden = false;

  const back = el("fc-back");
  clear(back);
  if (c.meaning) back.appendChild(div("fc-b-meaning", c.meaning));
  if (c.example) back.appendChild(div("fc-b-ex", c.example));
  if (c.usage_tip) {
    const t = div("fc-b-tip");
    const b = document.createElement("b");
    b.textContent = "Try it";
    t.appendChild(b);
    t.appendChild(document.createTextNode(" " + c.usage_tip));
    back.appendChild(t);
  }
  back.hidden = true;

  // Source clip title stays visible (not just on flip) so you know what "Play moment" refers to.
  const src = el("fc-source");
  src.textContent = c.video_title ? `▶ from “${c.video_title}”` : "";
  src.hidden = !c.video_title;
  el("fc-play").style.display = c.timestamp_url ? "" : "none";
}

function flip() {
  const back = el("fc-back");
  const showBack = back.hidden;
  back.hidden = !showBack;
  el("fc-front").hidden = showBack;
  el("fc-hint").hidden = showBack;
}

function gotIt() {
  sessionPos++;
  showCard();
}
function again() {
  // requeue the current card to the end of this session
  const c = session.splice(sessionPos, 1)[0];
  if (c) session.push(c);
  showCard();
}
async function finishSession() {
  const deck = await getDeck();
  el("fc-study").hidden = true;
  el("fc-done").hidden = false;
  el("fc-done-n").textContent = String(deck.length);
}
function playMoment() {
  const c = session[sessionPos];
  if (c && c.timestamp_url) chrome.tabs.create({ url: c.timestamp_url });
}
async function deleteCurrent() {
  const c = session[sessionPos];
  if (!c) return;
  await removeCard(c.id);
  session.splice(sessionPos, 1);
  await refreshBadge();
  const deck = await getDeck();
  el("fc-count").textContent = `${deck.length} card${deck.length === 1 ? "" : "s"}`;
  if (deck.length === 0) {
    el("fc-study").hidden = true;
    el("fc-empty").hidden = false;
  } else if (sessionPos >= session.length) {
    finishSession();
  } else {
    showCard();
  }
}

/* ───────────────────────── flashcards: export / import / clear ───────────────────────── */
function download(filename, text, type) {
  const blob = new Blob([text], { type });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1500);
}
function dateStamp() {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}
async function exportCsv() {
  const deck = await getDeck();
  if (!deck.length) return;
  const cols = ["phrase", "meaning", "example", "usage_tip", "timestamp", "video_title", "video_url", "added_at"];
  const esc = (v) => `"${String(v ?? "").replace(/"/g, '""')}"`;
  const lines = [cols.join(","), ...deck.map((c) => cols.map((k) => esc(c[k])).join(","))];
  download(`worklish-flashcards-${dateStamp()}.csv`, lines.join("\n"), "text/csv");
}
async function exportJson() {
  const deck = await getDeck();
  if (!deck.length) return;
  download(`worklish-flashcards-${dateStamp()}.json`, JSON.stringify(deck, null, 2), "application/json");
}
// Parses the CSV this panel exports (RFC 4180: quoted fields, "" escapes, newlines inside quotes).
function parseCsv(text) {
  const rows = [];
  let row = [], field = "", q = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (q) {
      if (ch === '"' && text[i + 1] === '"') { field += '"'; i++; }
      else if (ch === '"') q = false;
      else field += ch;
    } else if (ch === '"') q = true;
    else if (ch === ",") { row.push(field); field = ""; }
    else if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && text[i + 1] === "\n") i++;
      row.push(field); rows.push(row); row = []; field = "";
    } else field += ch;
  }
  if (field || row.length) { row.push(field); rows.push(row); }
  const [head, ...body] = rows.filter((r) => r.some((c) => c.trim()));
  if (!head) return [];
  const cols = head.map((h) => h.trim().toLowerCase());
  return body.map((r) => Object.fromEntries(cols.map((c, i) => [c, r[i] ?? ""])));
}
function videoIdFromUrl(url) {
  return extractVideoId(url || "");
}
// Turns one imported row (JSON export, CSV export, or a hand-made sheet) into a deck card.
function normalizeCard(raw) {
  const phrase = String(raw.phrase || "").trim();
  if (!phrase) return null;
  const video_id = raw.video_id || videoIdFromUrl(raw.video_url) || videoIdFromUrl(raw.timestamp_url) || "imported";
  const ts = raw.timestamp === "" || raw.timestamp == null ? null : Number(raw.timestamp);
  return {
    id: cardId(video_id, phrase),
    phrase,
    meaning: String(raw.meaning || ""),
    example: String(raw.example || ""),
    usage_tip: String(raw.usage_tip || ""),
    timestamp: Number.isFinite(ts) ? ts : null,
    // CSV exports carry no timestamp_url; rebuild it so "Play moment" still works
    timestamp_url: raw.timestamp_url ||
      (Number.isFinite(ts) && /^[\w-]{11}$/.test(video_id) ? `https://www.youtube.com/watch?v=${video_id}&t=${Math.floor(ts)}s` : null),
    video_id,
    video_title: String(raw.video_title || ""),
    video_url: raw.video_url || "",
    added_at: raw.added_at || new Date().toISOString(),
  };
}
async function importDeck(file) {
  const status = el("fc-import-status");
  const say = (msg, isError) => {
    status.hidden = false;
    status.textContent = msg;
    status.classList.toggle("error", !!isError);
  };
  try {
    const text = await file.text();
    let rows;
    if (/\.json$/i.test(file.name) || /^\s*[\[{]/.test(text)) {
      const parsed = JSON.parse(text);
      rows = Array.isArray(parsed) ? parsed : parsed.flashcards || parsed.cards || [];
    } else {
      rows = parseCsv(text);
    }
    const cards = rows.map(normalizeCard).filter(Boolean);
    if (!cards.length) throw new Error("no cards found (each needs a \"phrase\")");
    const deck = await getDeck();
    const have = new Set(deck.map((c) => c.id));
    let added = 0;
    for (const c of cards) {
      if (have.has(c.id)) continue; // same phrase from the same video is already in the deck
      deck.push(c);
      have.add(c.id);
      added++;
    }
    await setDeck(deck);
    await refreshBadge();
    await openFlashcards();
    const skipped = cards.length - added;
    say(`✓ Imported ${added} card${added === 1 ? "" : "s"}` + (skipped ? ` · ${skipped} already in your deck, skipped` : "") + ".");
  } catch (e) {
    say("⚠ Import failed: " + (e?.message || e), true);
  }
}

async function clearDeck() {
  const deck = await getDeck();
  if (!deck.length) return;
  if (!confirm(`Delete all ${deck.length} flashcards? This can't be undone.`)) return;
  await setDeck([]);
  await refreshBadge();
  await openFlashcards();
}

/* ───────────────────────── flashcards: iPhone wallpapers ───────────────────────── */
const WP_W = 1290, WP_H = 2796; // iPhone-class portrait; scales down on any phone

function wrapLines(ctx, text, maxWidth) {
  const words = String(text || "").split(/\s+/).filter(Boolean);
  const lines = [];
  let line = "";
  for (const w of words) {
    const t = line ? line + " " + w : w;
    if (line && ctx.measureText(t).width > maxWidth) { lines.push(line); line = w; }
    else line = t;
  }
  if (line) lines.push(line);
  return lines;
}
function drawBlock(ctx, text, o) {
  ctx.font = o.font;
  ctx.fillStyle = o.color;
  ctx.textAlign = "center";
  let y = o.y;
  for (const ln of wrapLines(ctx, text, o.maxWidth)) { ctx.fillText(ln, o.x, y); y += o.lineHeight; }
  return y;
}
function renderWallpaper(card) {
  const c = document.createElement("canvas");
  c.width = WP_W; c.height = WP_H;
  const ctx = c.getContext("2d");
  const g = ctx.createLinearGradient(0, 0, 0, WP_H);
  g.addColorStop(0, "#0c1a13"); g.addColorStop(1, "#0a130e");
  ctx.fillStyle = g; ctx.fillRect(0, 0, WP_W, WP_H);
  const cx = WP_W / 2, maxW = WP_W - 240;
  ctx.textAlign = "center";
  // phrase — dim gray on a dark field, legible to you up close but not to onlookers
  let y = 1380;
  y = drawBlock(ctx, `“${card.phrase}”`, { x: cx, y, maxWidth: maxW, font: "600 72px Georgia, serif", color: "#626e67", lineHeight: 90 });
  if (card.meaning) {
    y += 28;
    y = drawBlock(ctx, card.meaning, { x: cx, y, maxWidth: maxW, font: "400 46px -apple-system, system-ui, sans-serif", color: "#7e8b82", lineHeight: 64 });
  }
  y += 44;
  ctx.strokeStyle = "#1c8043"; ctx.lineWidth = 4;
  ctx.beginPath(); ctx.moveTo(cx - 70, y); ctx.lineTo(cx + 70, y); ctx.stroke();
  y += 60;
  if (card.example) {
    y = drawBlock(ctx, card.example, { x: cx, y, maxWidth: maxW, font: "italic 400 38px Georgia, serif", color: "#63706a", lineHeight: 54 });
  }
  return c;
}
function canvasToBlobUrl(canvas) {
  return new Promise((resolve) => canvas.toBlob((b) => resolve(URL.createObjectURL(b)), "image/png"));
}
function slugify(s) {
  return String(s || "card").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40) || "card";
}

let wpDeck = [];
async function openWallpaper() {
  wpDeck = await getDeck();
  if (!wpDeck.length) return;
  el("fc-empty").hidden = true;
  el("fc-study").hidden = true;
  el("fc-done").hidden = true;
  el("fc-wallpaper-open").hidden = true;
  el("fc-wallpaper").hidden = false;
  const exported = await getExported();
  const fresh = wpDeck.filter((c) => !exported.has(c.id)).length;
  el("wp-status").textContent = `${wpDeck.length} card${wpDeck.length === 1 ? "" : "s"} in your deck · ${fresh} not yet saved`;
  el("wp-reset").hidden = exported.size === 0;
  wpPreview();
}
function wpPreview() {
  if (!wpDeck.length) return;
  const card = wpDeck[Math.floor(Math.random() * wpDeck.length)];
  el("wp-preview").src = renderWallpaper(card).toDataURL("image/png");
}
async function wpDownloadAll() {
  if (!wpDeck.length) return;
  const MAX = 25;
  const exported = await getExported();
  const fresh = wpDeck.filter((c) => !exported.has(c.id)); // only cards never saved before
  if (!fresh.length) {
    el("wp-status").textContent = `All caught up — every card is already saved. Nothing new to download.`;
    return;
  }
  const pick = shuffle(fresh.slice()).slice(0, MAX);
  el("wp-download").disabled = true;
  el("wp-status").textContent = `Generating ${pick.length} new wallpaper${pick.length === 1 ? "" : "s"}…`;
  let done = 0;
  for (let i = 0; i < pick.length; i++) {
    const url = await canvasToBlobUrl(renderWallpaper(pick[i]));
    await new Promise((resolve) => {
      chrome.downloads.download(
        {
          url,
          filename: `worklish-wallpapers/${String(i + 1).padStart(2, "0")}-${slugify(pick[i].phrase)}.png`,
          saveAs: false,
          conflictAction: "uniquify",
        },
        (downloadId) => {
          if (downloadId !== undefined) { done++; exported.add(pick[i].id); } // only mark saved on success
          setTimeout(() => URL.revokeObjectURL(url), 8000);
          resolve();
        }
      );
    });
  }
  await setExported(exported);
  el("wp-reset").hidden = exported.size === 0;
  el("wp-download").disabled = false;
  const remaining = fresh.length - done;
  el("wp-status").textContent =
    `Saved ${done} new → Downloads/worklish-wallpapers/.` +
    (remaining > 0 ? ` ${remaining} more not yet saved — click again for the next batch.` : "");
}
async function wpResetExported() {
  await setExported(new Set());
  await openWallpaper();
}

/* ───────────────────────── notes view ───────────────────────── */
const KIND_LABEL = { summary: "Summary", insight: "Insight", question: "Question" };

async function openNotes() {
  const notes = await getNotes();
  const sent = await getSent();
  const unsent = notes.filter((n) => !sent.has(n.id)).length;
  el("notes-count").textContent = `${notes.length} note${notes.length === 1 ? "" : "s"}`;
  el("notes-send").disabled = unsent === 0;
  el("notes-send").textContent = unsent ? `→ Send ${unsent} to Notes-Clipper` : "✓ All sent to Notes-Clipper";
  const list = el("notes-list");
  clear(list);
  el("notes-empty").hidden = notes.length > 0;

  // group by video, newest video first, notes in the order they were saved
  const groups = new Map();
  notes.forEach((n) => {
    if (!groups.has(n.video_id)) groups.set(n.video_id, []);
    groups.get(n.video_id).push(n);
  });
  [...groups.values()].reverse().forEach((items) => {
    const g = div("note-group");
    const head = document.createElement("a");
    head.className = "note-video";
    head.textContent = items[0].video_title || items[0].video_url || "Untitled video";
    head.href = items[0].video_url || "#";
    head.addEventListener("click", (ev) => {
      ev.preventDefault();
      if (items[0].video_url) chrome.tabs.create({ url: items[0].video_url });
    });
    g.appendChild(head);
    items.forEach((n) => {
      const row = div("note");
      const kind = div("note-kind", KIND_LABEL[n.kind] || n.kind);
      if (sent.has(n.id)) kind.appendChild(Object.assign(document.createElement("span"), { className: "note-sent", textContent: "✓ in Notes-Clipper" }));
      row.appendChild(kind);
      if (n.title) row.appendChild(div("note-title", n.title));
      if (n.text) row.appendChild(div("note-text", n.text));
      if (n.quote) row.appendChild(div("quote", `"${n.quote}"`));
      const del = document.createElement("button");
      del.className = "note-del";
      del.title = "Delete note";
      del.textContent = "✕";
      del.addEventListener("click", async () => {
        await removeNote(n.id);
        await refreshBadge();
        await openNotes();
      });
      row.appendChild(del);
      g.appendChild(row);
    });
    list.appendChild(g);
  });
}

function notesMarkdown(notes) {
  const groups = new Map();
  notes.forEach((n) => {
    if (!groups.has(n.video_id)) groups.set(n.video_id, []);
    groups.get(n.video_id).push(n);
  });
  const out = [];
  groups.forEach((items) => {
    out.push(`## ${items[0].video_title || "Untitled video"}`, items[0].video_url || "", "");
    items.forEach((n) => {
      const body = n.title ? `**${n.title}** — ${n.text}` : n.text;
      out.push(`- ${body}`);
      if (n.quote) out.push(`  > "${n.quote}"`);
    });
    out.push("");
  });
  return out.join("\n");
}
async function exportNotesMd() {
  const notes = await getNotes();
  if (!notes.length) return;
  download(`worklish-notes-${dateStamp()}.md`, notesMarkdown(notes), "text/markdown");
}
async function copyNotes() {
  const notes = await getNotes();
  if (!notes.length) return;
  await navigator.clipboard.writeText(notesMarkdown(notes));
  const b = el("notes-copy");
  b.textContent = "Copied";
  setTimeout(() => (b.textContent = "Copy"), 1200);
}
async function clearNotes() {
  const notes = await getNotes();
  if (!notes.length) return;
  if (!confirm(`Delete all ${notes.length} notes? This can't be undone.`)) return;
  await setNotes([]);
  await setSent(new Set());
  await refreshBadge();
  await openNotes();
}

/* ───────────────────────── send to Notes-Clipper ─────────────────────────
   Notes-Clipper's watcher files any capture record (format capture/1, see
   notes-clipper/docs/capture-record.md) that lands in ~/Downloads/notes-inbox/.
   One record per video; each saved point is one clip. */
function pad2(n) {
  return String(n).padStart(2, "0");
}
function clipperSlug(title) {
  return (
    String(title || "")
      .normalize("NFKD").replace(/[\u0300-\u036f]/g, "").normalize("NFC")
      .toLowerCase()
      .replace(/[^\p{L}\p{N}]+/gu, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 50) || "worklish"
  );
}
function buildCaptureRecord(items, now) {
  const first = items[0];
  const url = first.video_url || `https://www.youtube.com/watch?v=${first.video_id}`;
  const title = first.video_title || "YouTube video";
  const stamp = `${now.getFullYear()}-${pad2(now.getMonth() + 1)}-${pad2(now.getDate())} ${pad2(now.getHours())}:${pad2(now.getMinutes())}`;
  const lines = [
    "---",
    "record: capture/1",
    "source_type: web",
    `title: ${JSON.stringify(title)}`, // a JSON string is a valid YAML double-quoted string
    `source: ${JSON.stringify(url)}`,
    `captured: ${stamp}`,
    "language: en",
    "---",
    "",
    `# ${title}`,
    "",
    `Source: [youtube.com](${url})`,
    "",
  ];
  items.forEach((n, i) => {
    lines.push(`## Clip ${i + 1} — ${KIND_LABEL[n.kind] || n.kind}`, "");
    const body = n.title ? `**${n.title}** — ${n.text}` : n.text;
    String(body).split("\n").forEach((l) => lines.push("> " + l));
    if (n.quote) lines.push(">", `> Quote from the video: "${n.quote}"`);
    lines.push("");
  });
  lines.push(
    "## My note",
    "",
    "Saved from Worklish. Each clip is a point Worklish's AI wrote about this video " +
      "(a summary sentence, an insight or a reflection question), kept as I saved it. " +
      "Lines marked \"Quote from the video\" are from its transcript.",
    ""
  );
  return lines.join("\n");
}
// Resolves once the file is fully on disk: the watcher routes any *.md it sees.
function downloadAndWait(options, timeoutMs = 15000) {
  return new Promise((resolve, reject) => {
    chrome.downloads.download(options, (id) => {
      if (chrome.runtime.lastError || id == null) {
        reject(new Error(chrome.runtime.lastError?.message || "download rejected"));
        return;
      }
      let timer = null;
      const finish = (err) => {
        clearTimeout(timer);
        chrome.downloads.onChanged.removeListener(onChanged);
        err ? reject(err) : resolve(id);
      };
      const onChanged = (d) => {
        if (d.id !== id) return;
        if (d.state?.current === "complete") finish(null);
        else if (d.state?.current === "interrupted") finish(new Error(d.error?.current || "interrupted"));
      };
      timer = setTimeout(() => finish(new Error("download timed out")), timeoutMs);
      chrome.downloads.onChanged.addListener(onChanged);
      chrome.downloads.search({ id }, (found) => {
        const it = found?.[0];
        if (it?.state === "complete") finish(null);
        else if (it?.state === "interrupted") finish(new Error(it.error || "interrupted"));
      });
    });
  });
}
let sending = false;
async function sendToClipper() {
  if (sending) return;
  sending = true;
  el("notes-send").disabled = true;
  const status = el("notes-status");
  try {
    const sent = await getSent();
    const fresh = (await getNotes()).filter((n) => !sent.has(n.id));
    if (!fresh.length) return;
    const groups = new Map();
    fresh.forEach((n) => {
      if (!groups.has(n.video_id)) groups.set(n.video_id, []);
      groups.get(n.video_id).push(n);
    });
    const now = new Date();
    const hms = `${pad2(now.getHours())}${pad2(now.getMinutes())}${pad2(now.getSeconds())}`;
    let files = 0;
    for (const items of groups.values()) {
      const stem = `${now.getFullYear()}-${pad2(now.getMonth() + 1)}-${pad2(now.getDate())}-worklish-${clipperSlug(items[0].video_title)}-${hms}`;
      const blobUrl = URL.createObjectURL(new Blob([buildCaptureRecord(items, now)], { type: "text/markdown;charset=utf-8" }));
      try {
        await downloadAndWait({ url: blobUrl, filename: `notes-inbox/${stem}.md`, saveAs: false, conflictAction: "uniquify" });
      } finally {
        URL.revokeObjectURL(blobUrl);
      }
      items.forEach((n) => sent.add(n.id)); // mark only what actually landed
      await setSent(sent);
      files++;
    }
    status.hidden = false;
    status.classList.remove("error");
    status.textContent = `✓ Sent ${fresh.length} note${fresh.length === 1 ? "" : "s"} (${files} capture${files === 1 ? "" : "s"}) to ~/Downloads/notes-inbox/. Notes-Clipper files them into your notes in the background.`;
  } catch (e) {
    status.hidden = false;
    status.classList.add("error");
    status.textContent = "⚠ Send failed: " + (e?.message || e) + ". Unsent notes stay marked as unsent.";
  } finally {
    sending = false;
    await openNotes();
  }
}

/* ───────────────────────── view switching ───────────────────────── */
function showView(which) {
  ["analyze", "flashcards", "notes"].forEach((v) => {
    el(`view-${v}`).hidden = v !== which;
    el(`tab-${v}`).classList.toggle("active", v === which);
  });
  if (which === "flashcards") openFlashcards();
  if (which === "notes") openNotes();
  if (which === "analyze" && !analyzing) {
    shownVideoId = null; // re-render so ★ buttons reflect deletes made in other tabs
    refreshVideo();
  }
}

/* ───────────────────────── init ───────────────────────── */
(async function init() {
  const { backend } = await chrome.storage.local.get("backend");
  el("backend-url").value = backend || DEFAULT_BACKEND;

  el("analyze-btn").addEventListener("click", analyze);
  el("backend-url").addEventListener("change", async () => {
    const v = el("backend-url").value.trim().replace(/\/$/, "");
    await chrome.storage.local.set({ backend: v || DEFAULT_BACKEND });
  });
  el("tab-analyze").addEventListener("click", () => showView("analyze"));
  el("tab-flashcards").addEventListener("click", () => showView("flashcards"));
  el("tab-notes").addEventListener("click", () => showView("notes"));
  el("notes-md").addEventListener("click", exportNotesMd);
  el("notes-send").addEventListener("click", sendToClipper);
  el("notes-copy").addEventListener("click", copyNotes);
  el("notes-clear").addEventListener("click", clearNotes);

  el("fc-card").addEventListener("click", flip);
  el("fc-again").addEventListener("click", again);
  el("fc-got").addEventListener("click", gotIt);
  el("fc-play").addEventListener("click", playMoment);
  el("fc-delete").addEventListener("click", deleteCurrent);
  el("fc-restart").addEventListener("click", openFlashcards);
  el("fc-csv").addEventListener("click", exportCsv);
  el("fc-json").addEventListener("click", exportJson);
  el("fc-clear").addEventListener("click", clearDeck);
  el("fc-import").addEventListener("click", () => el("fc-import-file").click());
  el("fc-import-file").addEventListener("change", async (ev) => {
    const f = ev.target.files && ev.target.files[0];
    ev.target.value = ""; // allow picking the same file again
    if (f) await importDeck(f);
  });
  el("fc-wallpaper-open").addEventListener("click", openWallpaper);
  el("wp-shuffle").addEventListener("click", wpPreview);
  el("wp-download").addEventListener("click", wpDownloadAll);
  el("wp-reset").addEventListener("click", wpResetExported);
  el("wp-back").addEventListener("click", openFlashcards);

  await refreshBadge();
  await refreshVideo();
  chrome.tabs.onActivated.addListener(refreshVideo);
  chrome.tabs.onUpdated.addListener((_id, info) => {
    if (info.url) refreshVideo();
  });
})();
