import "./style.css";
import { marked } from "marked";
import DOMPurify from "dompurify";
import qrcode from "qrcode-generator";
import { connected, takeKeyFromLink, personalLink, saveKey, forgetKey, loadAll, call } from "./sheet.js";

// ---------- state ----------
// topics: id -> { id, name, createdAt, questions: [{ id, q, a, status, order, updatedAt }] }
const state = { topics: new Map(), activeId: null, filter: "all", mode: "edit", query: "", revealed: new Set(), ansTab: {}, loaded: false };
const LS_PREF = "prepdesk.pref.v1";
const LS_DATA = "prepdesk.data.v1";       // this browser's copy of everything (works offline, loads instantly)
const LS_PENDING = "prepdesk.pending.v1"; // set while there are changes the Sheet hasn't received yet
const CELL_LIMIT = 49000; // Google Sheets allows 50,000 characters per cell

const $ = (s, el = document) => el.querySelector(s);
const esc = s => String(s ?? "").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const uid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 8);

const SPARK = `<svg class="spark" viewBox="0 0 24 24" aria-hidden="true"><path d="M12 2c.6 4.6 2.4 7.4 7 8-4.6.6-6.4 3.4-7 8-.6-4.6-2.4-7.4-7-8 4.6-.6 6.4-3.4 7-8Z"/><circle cx="19" cy="19" r="1.6"/><circle cx="5" cy="4.5" r="1.2"/></svg>`;

function md(text) {
  if (!text || !text.trim()) return '<p class="empty-ans">No answer written yet.</p>';
  return DOMPurify.sanitize(marked.parse(text, { gfm: true, breaks: true }));
}
function toast(msg) {
  const t = $("#toast"); t.textContent = msg; t.hidden = false;
  clearTimeout(toast._t); toast._t = setTimeout(() => (t.hidden = true), 3200);
}
function loadPrefs() {
  try { const p = JSON.parse(localStorage.getItem(LS_PREF) || "{}"); state.activeId = p.activeId || null; state.mode = p.mode === "practice" ? "practice" : "edit"; } catch {}
}
function savePrefs() { try { localStorage.setItem(LS_PREF, JSON.stringify({ activeId: state.activeId, mode: state.mode })); } catch {} }

const sortedTopics = () => [...state.topics.values()].sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0));
const counts = qs => ({ total: qs.length, done: qs.filter(q => q.status === "done").length, revise: qs.filter(q => q.status === "revise").length, fresh: qs.filter(q => !q.status || q.status === "new").length });
const active = () => state.topics.get(state.activeId);

// ---------- data shapes ----------
function topicsFromRows({ topics, questions }) {
  const map = new Map();
  for (const r of topics) map.set(String(r.id), { id: String(r.id), name: String(r.name ?? ""), createdAt: Number(r.createdAt) || 0, questions: [] });
  for (const r of questions) {
    const t = map.get(String(r.topicId)); if (!t) continue;
    t.questions.push({ id: String(r.id), q: String(r.question ?? ""), a: String(r.answer ?? ""), status: String(r.status || "new"), order: Number(r.order) || 0, updatedAt: Number(r.updatedAt) || 0 });
  }
  for (const t of map.values()) t.questions.sort((a, b) => a.order - b.order);
  return map;
}
const topicRow = t => ({ id: t.id, name: t.name, createdAt: t.createdAt });
const questionRow = (t, q) => ({ id: q.id, topicId: t.id, order: q.order, question: q.q, answer: q.a, status: q.status || "new", updatedAt: q.updatedAt });
// What the Sheet holds, as id -> row JSON, so a save only sends what changed.
function snapshot(topics) {
  const t = new Map(), q = new Map();
  for (const x of topics.values()) {
    t.set(x.id, JSON.stringify(topicRow(x)));
    for (const y of x.questions) q.set(y.id, JSON.stringify(questionRow(x, y)));
  }
  return { t, q };
}
function topicsFromCache(list) {
  const map = new Map();
  for (const t of Array.isArray(list) ? list : []) if (t && t.id) map.set(String(t.id), { id: String(t.id), name: String(t.name ?? ""), createdAt: Number(t.createdAt) || 0, questions: Array.isArray(t.questions) ? t.questions : [] });
  return map;
}
// Union of two copies: every topic and question from both; for the same question the newer edit wins.
function merge(base, extra) {
  const out = new Map([...base].map(([id, t]) => [id, { ...t, questions: [...t.questions] }]));
  for (const [id, t] of extra) {
    const mine = out.get(id);
    if (!mine) { out.set(id, { ...t, questions: [...t.questions] }); continue; }
    mine.name = t.name || mine.name;
    for (const q of t.questions) {
      const i = mine.questions.findIndex(x => x.id === q.id);
      if (i < 0) mine.questions.push(q);
      else if ((q.updatedAt || 0) > (mine.questions[i].updatedAt || 0)) mine.questions[i] = q;
    }
    mine.questions.sort((a, b) => (a.order || 0) - (b.order || 0));
  }
  return out;
}

// ---------- saving: always to this browser, and to the Google Sheet when this device is connected ----------
let synced = null, syncTimer = null, syncing = false, dirty = false, syncError = null;

function readCache() { try { return JSON.parse(localStorage.getItem(LS_DATA) || "[]"); } catch { return []; } }
function saveLocal() {
  try { localStorage.setItem(LS_DATA, JSON.stringify(sortedTopics())); }
  catch { toast("Couldn't save in this browser. Download a backup to be safe."); }
}
function setPending(on) { try { on ? localStorage.setItem(LS_PENDING, "1") : localStorage.removeItem(LS_PENDING); } catch {} }
const hasPending = () => { try { return localStorage.getItem(LS_PENDING) === "1"; } catch { return false; } };

function persist(delay = 900) {
  saveLocal(); setPending(true);
  if (!synced) { setSaveState(); return; }
  dirty = true;
  clearTimeout(syncTimer); syncTimer = setTimeout(sync, delay);
  setSaveState();
}
async function sync() {
  syncTimer = null;
  if (syncing || !dirty || !synced) return;
  syncing = true; dirty = false; syncError = null; setSaveState();
  const now = snapshot(state.topics);
  const ops = [];
  for (const [id, j] of now.t) if (synced.t.get(id) !== j) ops.push(["upsertTopic", { topic: JSON.parse(j) }]);
  const changed = [...now.q].filter(([id, j]) => synced.q.get(id) !== j).map(([, j]) => JSON.parse(j));
  for (let i = 0; i < changed.length; i += 50) ops.push(["upsertQuestions", { questions: changed.slice(i, i + 50) }]);
  for (const id of synced.t.keys()) if (!now.t.has(id)) ops.push(["deleteTopic", { id }]);
  for (const [id, j] of synced.q) if (!now.q.has(id) && now.t.has(JSON.parse(j).topicId)) ops.push(["deleteQuestion", { id }]);
  try {
    for (const [action, payload] of ops) await call(action, payload);
    synced = now;
    if (!dirty) setPending(false);
  } catch (err) {
    dirty = true; syncError = err;
    toast(`Couldn't save to Google Sheet: ${err.message}`);
  } finally {
    syncing = false; setSaveState();
    if (dirty && !syncError) syncTimer = setTimeout(sync, 300);
  }
}

function setSaveState() {
  const el = $("#saveState"), on = Boolean(synced);
  el.className = "save-state" + (!on ? " local" : syncError ? " err" : "");
  if (!state.loaded) el.textContent = "";
  else if (!on) el.textContent = connected() ? "Connecting to Google Sheet…" : "Saved in this browser only";
  else if (syncError) el.textContent = "Not saved · retry";
  else if (syncTimer || syncing) el.textContent = "Saving…";
  else el.textContent = "Saved to Google Sheet ✓";
  el.title = syncError?.message || "";
  renderAccountCard();
}

// Sidebar card on a device that has no key yet (e.g. the first time on your phone).
function renderAccountCard() {
  const box = $("#account"); if (!box) return;
  if (!state.loaded || connected()) { box.hidden = true; return; }
  box.hidden = false;
  box.innerHTML = `<p><b>Not connected to your Google Sheet.</b> Open your personal link on this device once, or scan the QR code from Prep Desk on your laptop.</p>
    <button class="btn sm" data-act="setup" type="button">More options</button>`;
}

$("#saveState").addEventListener("click", () => {
  if (!state.loaded) return;
  if (syncError) { syncError = null; dirty = true; sync(); }
  else { $("#saveState").closest("details").open = false; renderSetup(); }
});
window.addEventListener("beforeunload", e => { if (syncTimer || syncing || (dirty && synced)) { e.preventDefault(); e.returnValue = ""; } });
// Coming back to the tab: pick up changes made on another device, if nothing is waiting to be saved here.
document.addEventListener("visibilitychange", async () => {
  if (document.hidden || !synced || dirty || syncing) return;
  try {
    const fresh = topicsFromRows(await loadAll());
    if (dirty || syncing) return;
    synced = snapshot(fresh);
    if (JSON.stringify([...fresh.values()]) === JSON.stringify(sortedTopics())) return;
    state.topics = fresh; saveLocal(); pickActive(); renderAll();
  } catch {}
});

function saveTopic(_t, delay) { persist(delay); }
function saveQuestion(_t, q, delay) {
  if ((q.a || "").length > CELL_LIMIT) toast("This answer is longer than a Google Sheets cell can hold (50,000 characters). Shorten it to save.");
  persist(delay);
}

// ---------- load ----------
async function boot() {
  loadPrefs();
  const fromLink = takeKeyFromLink();
  state.topics = topicsFromCache(readCache());
  state.loaded = true;
  pickActive(); renderAll(); setSaveState();
  await connectSheet(fromLink);
}
// Loads the Sheet. Edits made on this device while offline or not yet connected are merged in, not lost.
async function connectSheet(announce) {
  if (!connected()) return;
  try {
    const remote = topicsFromRows(await loadAll());
    synced = snapshot(remote);
    if (hasPending() && state.topics.size) {
      state.topics = merge(remote, state.topics);
      dirty = true;
    } else {
      state.topics = remote; setPending(false); saveLocal();
    }
    syncError = null;
    pickActive(); renderAll(); setSaveState();
    if (dirty) sync();
    if (announce) toast("This device is now connected to your Google Sheet");
  } catch (err) {
    syncError = err; setSaveState();
    toast(err.message);
  }
}
function pickActive() {
  if (!state.topics.has(state.activeId)) state.activeId = sortedTopics()[0]?.id || null;
}

function qrSvg(text) {
  const qr = qrcode(0, "M"); qr.addData(text); qr.make();
  return qr.createSvgTag({ cellSize: 5, margin: 2, scalable: true });
}
function renderSetup() {
  const on = connected();
  $("#desk").innerHTML = `<div class="setup">
    ${on ? `
    <h2>Open Prep Desk on your phone</h2>
    <p>Scan this with your phone's camera. It opens Prep Desk already connected to your Google Sheet, so there's nothing to type. You only need to do this once per device.</p>
    <div class="qr">${qrSvg(personalLink())}</div>
    <div class="row">
      <button class="btn" data-act="copy-link" type="button">Copy personal link</button>
      <button class="btn ghost" data-act="back" type="button">← Back to my topics</button>
    </div>
    <p class="warn">Keep this link private. Anyone who opens it can read and edit your Sheet. ${location.hostname === "localhost" ? "This one points to your laptop (localhost). Open it from your Netlify site to get a link that works on your phone." : ""}</p>
    <p class="hint"><button class="linkish" data-act="forget-key" type="button">Disconnect this device</button> (your Sheet is not touched)</p>` : `
    <h2>Connect this device</h2>
    <p>Your topics are saved in this browser only right now. To use your Google Sheet here, open your personal link on this device once, or scan the QR code from Prep Desk on your laptop (click “Saved to Google Sheet ✓” at the bottom of the sidebar).</p>
    <details><summary>Or paste your key</summary>
      <form class="keyform" id="keyForm"><input name="key" type="password" placeholder="API_TOKEN from Apps Script" autocomplete="off"><button class="btn primary" type="submit">Connect</button></form>
    </details>
    <div class="row"><button class="btn ghost" data-act="back" type="button">← Back to my topics</button></div>`}
  </div>`;
}

// ---------- render: sidebar ----------
function renderSidebar() {
  let all = [];
  const html = sortedTopics().map(t => {
    const c = counts(t.questions); all = all.concat(t.questions);
    const pd = c.total ? (c.done / c.total) * 100 : 0, pr = c.total ? (c.revise / c.total) * 100 : 0;
    return `<button class="topic-btn ${t.id === state.activeId ? "active" : ""}" data-topic="${esc(t.id)}" aria-current="${t.id === state.activeId}" type="button">
      <span class="tn">${esc(t.name || "Untitled topic")}</span><span class="tc">${c.done}/${c.total}</span>
      <span class="bar"><i class="bd" style="width:${pd}%"></i><i class="br" style="width:${pr}%"></i></span></button>`;
  }).join("");
  $("#topics").innerHTML = html || `<div class="hint">No topics yet. Add your first topic above.</div>`;
  const c = counts(all);
  $("#overall").innerHTML = `<div><b>${c.total}</b><small>Questions</small></div><div class="d"><b>${c.done}</b><small>Done</small></div><div class="r"><b>${c.revise}</b><small>Revise</small></div>`;
}

// ---------- render: desk ----------
function visibleQuestions(t) {
  const q = state.query.trim().toLowerCase();
  return t.questions.map((x, i) => ({ ...x, n: i + 1 })).filter(x => {
    const st = x.status || "new";
    if (state.filter !== "all" && st !== state.filter) return false;
    if (q && !x.q.toLowerCase().includes(q) && !x.a.toLowerCase().includes(q)) return false;
    return true;
  });
}
function renderMain() {
  if (!state.loaded) return;
  const desk = $("#desk");
  const t = active();
  if (!t) {
    desk.innerHTML = `<div class="empty welcome">
      ${SPARK}
      <h2>What are we preparing today?</h2>
      <p>Make one topic per resume project or subject, like “Payment Gateway”, “DBMS” or “System Design”. Then add the questions an interviewer could ask and write your answers.</p>
      <div class="row"><button class="btn primary" data-act="focus-topic" type="button">+ Add a topic</button><button class="btn" data-act="sample" type="button">Try a sample topic</button></div>
    </div>`;
    return;
  }
  const c = counts(t.questions);
  const chip = (key, label, n) => `<button class="chip ${state.filter === key ? "on" : ""}" data-filter="${key}" aria-pressed="${state.filter === key}" type="button">${label}<b>${n}</b></button>`;
  const scrollY = window.scrollY;
  desk.innerHTML = `
    <div class="desk-head">
      <div class="topic-heading" tabindex="-1">
        <input class="title-input" id="topicTitle" value="${esc(t.name)}" maxlength="120" aria-label="Topic name">
        <p class="topic-progress">${c.done} of ${c.total} done · ${c.revise} to revise</p>
      </div>
      <div class="seg" role="group" aria-label="Preparation mode">
        <button class="${state.mode === "edit" ? "on" : ""}" data-mode="edit" aria-pressed="${state.mode === "edit"}" type="button">Write answers</button>
        <button class="${state.mode === "practice" ? "on" : ""}" data-mode="practice" aria-pressed="${state.mode === "practice"}" type="button">Practice</button>
      </div>
      <details class="topic-menu">
        <summary class="btn ghost sm">Topic options</summary>
        <div class="topic-options">
          <button class="btn ghost danger sm" data-act="del-topic" type="button">Delete topic</button>
        </div>
      </details>
    </div>
    <div class="toolbar">
      ${chip("all", "All", c.total)}${chip("new", "Not marked", c.fresh)}${chip("revise", "Revise", c.revise)}${chip("done", "Done", c.done)}
      <span class="spacer"></span>
      <input class="search" id="search" type="search" aria-label="Search questions and answers" placeholder="Search questions & answers" value="${esc(state.query)}">
    </div>
    <div class="qlist">${questionList(t)}</div>
    ${state.mode === "edit" ? `
    <div class="composer-wrap"><div class="composer">
      <textarea id="newQ" placeholder="Add an interview question… (paste a list to add many)" rows="1" aria-label="New question"></textarea>
      <div class="composer-row"><span class="hint"><kbd>Enter</kbd> to add · <kbd>Shift</kbd>+<kbd>Enter</kbd> for a new line</span>
        <button class="send" data-act="add-q" type="button" aria-label="Add question"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="M12 19V5M5 12l7-7 7 7"/></svg></button></div>
    </div></div>` : ""}`;
  desk.querySelectorAll("textarea.q-text").forEach(autosize);
  window.scrollTo(0, scrollY);
}
function questionList(t) {
  const list = visibleQuestions(t);
  const card = state.mode === "edit" ? editCard : practiceCard;
  return list.length ? list.map(card).join("") : emptyList(t);
}

function emptyList(t) {
  if (!t.questions.length) return `<div class="empty"><h2>No questions in “${esc(t.name)}” yet</h2><p>${state.mode === "edit" ? "Type your first question in the box below. You can paste a whole list at once, one question per line." : "Add some questions first, then come back to practice."}</p>${state.mode === "practice" ? `<button class="btn primary" data-mode="edit" type="button">Go to Write answers</button>` : ""}</div>`;
  return `<div class="empty"><p>No questions match your search or filters.</p><button class="btn" data-act="clear-filters" type="button">Clear search and filters</button></div>`;
}
const statusPills = q => {
  const st = q.status || "new";
  return `<div class="status">
    <button class="pill new ${st === "new" ? "on" : ""}" data-status="new" data-q="${q.id}" type="button">Not marked</button>
    <button class="pill revise ${st === "revise" ? "on" : ""}" data-status="revise" data-q="${q.id}" type="button">↻ Revise</button>
    <button class="pill done ${st === "done" ? "on" : ""}" data-status="done" data-q="${q.id}" type="button">✓ Done</button></div>`;
};
function editCard(q) {
  const tab = state.ansTab[q.id] || "write";
  return `<article class="q st-${q.status || "new"}" data-qid="${q.id}">
    <div class="q-top"><span class="qno">Q${q.n}</span><textarea class="q-text" rows="1" data-field="q" data-q="${q.id}" placeholder="Question">${esc(q.q)}</textarea></div>
    <div class="ans">
      <div class="ans-tabs"><button class="${tab === "write" ? "on" : ""}" data-tab="write" data-q="${q.id}" type="button">Write</button><button class="${tab === "preview" ? "on" : ""}" data-tab="preview" data-q="${q.id}" type="button">Preview</button><span class="md">Markdown ✓</span></div>
      ${tab === "write"
        ? `<textarea data-field="a" data-q="${q.id}" placeholder="Your answer. Markdown works: **bold**, \`code\`, - bullet points, \`\`\`code blocks\`\`\`">${esc(q.a)}</textarea>`
        : `<div class="preview prose">${md(q.a)}</div>`}
    </div>
    <div class="q-foot">${statusPills(q)}<button class="btn ghost sm" data-act="del-q" data-q="${q.id}" type="button">Delete question</button></div>
  </article>`;
}
function practiceCard(q) {
  const open = state.revealed.has(q.id);
  const status = q.status || "new";
  const label = { new: "Not marked", revise: "Revise", done: "Done" }[status];
  return `<article class="q st-${q.status || "new"}" data-qid="${q.id}">
    <div class="q-top"><span class="qno">Q${q.n}</span><div class="q-read">${esc(q.q || "Untitled question")}</div></div>
    ${open ? `<div class="prose">${md(q.a)}</div>
      <div class="practice-actions"><button class="btn got" data-status="done" data-q="${q.id}" type="button">✓ Got it</button><button class="btn again" data-status="revise" data-q="${q.id}" type="button">↻ Revise again</button><button class="btn ghost sm" data-act="hide" data-q="${q.id}" type="button">Hide answer</button></div>`
      : `<div class="q-foot"><button class="btn primary reveal" data-act="reveal" data-q="${q.id}" type="button">Show answer</button><span class="pill on ${status}">${label}</span></div>`}
  </article>`;
}
function autosize(el) { el.style.height = "auto"; el.style.height = el.scrollHeight + "px"; }
function renderAll() { renderSidebar(); renderMain(); }

// ---------- mutations ----------
function addTopic(name, questions = []) {
  const t = { id: "t" + uid(), name: name.trim() || "Untitled topic", createdAt: Date.now(), questions };
  state.topics.set(t.id, t);
  state.activeId = t.id; state.filter = "all"; state.query = ""; savePrefs();
  persist(0);
  renderAll();
  return t;
}
const findQ = qid => active()?.questions.find(x => x.id === qid);
function newQuestion(t, text, extra = {}) {
  const order = t.questions.reduce((m, q) => Math.max(m, q.order || 0), 0) + 1;
  return { id: "q" + uid(), q: text, a: "", status: "new", order, updatedAt: Date.now(), ...extra };
}
function addQuestions(text) {
  const t = active(); if (!t) return;
  const lines = text.split("\n").map(s => s.replace(/^\s*(\d+[.)]|[-*•])\s+/, "").trim()).filter(Boolean);
  if (!lines.length) return;
  const added = [];
  for (const l of lines) { const q = newQuestion(t, l); t.questions.push(q); added.push(q); }
  persist(0);
  if (state.filter !== "all" && state.filter !== "new") state.filter = "all";
  renderAll();
  toast(lines.length === 1 ? "Question added" : `${lines.length} questions added`);
  $(".qlist .q:last-child")?.scrollIntoView({ behavior: "smooth", block: "center" });
  $("#newQ")?.focus({ preventScroll: true });
}
function setStatus(qid, st) {
  const t = active(), q = findQ(qid); if (!q) return;
  q.status = st; q.updatedAt = Date.now();
  saveQuestion(t, q, 150); renderAll();
}

// ---------- events ----------
const switchTopic = $("#switchTopic");
function setTopicPanel(open) {
  switchTopic.setAttribute("aria-expanded", String(open));
  $("#topicPanel").classList.toggle("open", open);
}

switchTopic.addEventListener("click", () => {
  setTopicPanel(switchTopic.getAttribute("aria-expanded") === "false");
});

$("#addTopicForm").addEventListener("submit", e => {
  e.preventDefault();
  if (!state.loaded) return;
  const v = $("#newTopic").value.trim(); if (!v) { $("#newTopic").focus(); return; }
  $("#newTopic").value = ""; addTopic(v); setTopicPanel(false);
  if (switchTopic.offsetWidth) $(".topic-heading")?.focus();
  toast("Topic added");
});
$("#account").addEventListener("click", e => { if (e.target.closest("[data-act=setup]")) { $("#account").closest("details").open = false; renderSetup(); } });
$("#topics").addEventListener("click", e => {
  const b = e.target.closest("[data-topic]"); if (!b) return;
  state.activeId = b.dataset.topic; state.filter = "all"; state.query = ""; state.revealed.clear(); savePrefs(); renderAll();
  setTopicPanel(false);
  if (switchTopic.offsetWidth) $(".topic-heading")?.focus();
  else $("#topics .active")?.focus();
});

const armed = new WeakSet();
function confirmClick(btn, label, run) {
  if (armed.has(btn)) { run(); return; }
  armed.add(btn); const old = btn.textContent; btn.textContent = label; btn.classList.add("armed");
  setTimeout(() => { if (btn.isConnected) { armed.delete(btn); btn.textContent = old; btn.classList.remove("armed"); } }, 3000);
}

$("#desk").addEventListener("click", e => {
  const el = e.target.closest("button"); if (!el) return;
  const d = el.dataset;
  if (d.mode) {
    state.mode = d.mode; state.revealed.clear(); savePrefs(); renderMain();
    $(".seg .on")?.focus();
    return;
  }
  if (d.filter) {
    state.filter = d.filter; renderMain();
    $(".chip.on")?.focus();
    return;
  }
  if (d.status) { setStatus(d.q, d.status); return; }
  if (d.tab) { state.ansTab[d.q] = d.tab; renderMain(); return; }
  switch (d.act) {
    case "reload": location.reload(); break;
    case "back": renderMain(); break;
    case "setup": renderSetup(); break;
    case "copy-link": navigator.clipboard?.writeText(personalLink()).then(() => toast("Link copied. Send it to yourself and open it on your phone."), () => toast("Couldn't copy. Long-press the QR code instead.")); break;
    case "forget-key": confirmClick(el, "Click again to disconnect", () => {
      forgetKey(); synced = null; dirty = false; syncError = null; clearTimeout(syncTimer); syncTimer = null;
      renderAll(); setSaveState(); toast("This device is disconnected. Your topics stay in this browser.");
    }); break;
    case "focus-topic": setTopicPanel(true); $("#newTopic").focus(); break;
    case "clear-filters":
      state.query = ""; state.filter = "all"; renderMain(); $("#search").focus(); break;
    case "sample": addTopic("Sample: URL Shortener project", sampleQs()); toast("Sample topic added. Delete it whenever you like."); break;
    case "add-q": addQuestions($("#newQ").value); break;
    case "reveal":
    case "hide": {
      const reveal = d.act === "reveal";
      if (reveal) state.revealed.add(d.q);
      else state.revealed.delete(d.q);
      renderMain();
      const card = $("#desk").querySelector(`[data-qid="${CSS.escape(d.q)}"]`);
      card?.querySelector(reveal ? "[data-status=done]" : "[data-act=reveal]")?.focus();
      break;
    }
    case "del-q": confirmClick(el, "Click again to delete", () => {
      const t = active(); t.questions = t.questions.filter(x => x.id !== d.q);
      persist(0);
      renderAll(); toast("Question deleted");
    }); break;
    case "del-topic": confirmClick(el, "Click again: delete topic & all answers", () => {
      const t = active();
      state.topics.delete(t.id); persist(0);
      pickActive(); savePrefs(); renderAll(); toast("Topic deleted");
    }); break;
  }
});
$("#desk").addEventListener("submit", e => {
  if (e.target.id !== "keyForm") return;
  e.preventDefault();
  const k = e.target.key.value.trim(); if (!k) return;
  saveKey(k); renderMain(); connectSheet(true);
});
$("#desk").addEventListener("input", e => {
  const el = e.target, t = active();
  if (el.id === "topicTitle") { if (t) { t.name = el.value; saveTopic(t); renderSidebar(); } return; }
  if (el.id === "newQ") { autosize(el); return; }
  if (el.id === "search") {
    state.query = el.value;
    const list = $(".qlist");
    list.innerHTML = questionList(t);
    list.querySelectorAll("textarea.q-text").forEach(autosize);
    return;
  }
  if (el.dataset.field) {
    const q = findQ(el.dataset.q); if (!q) return;
    q[el.dataset.field] = el.value; q.updatedAt = Date.now();
    if (el.classList.contains("q-text")) autosize(el);
    saveQuestion(t, q);
  }
});
$("#desk").addEventListener("keydown", e => {
  if (e.target.id === "newQ" && e.key === "Enter" && !e.shiftKey && !e.isComposing) { e.preventDefault(); addQuestions(e.target.value); }
  if (e.target.id === "topicTitle" && e.key === "Enter") e.target.blur();
});
$("#desk").addEventListener("paste", e => {
  if (e.target.id !== "newQ") return;
  const txt = e.clipboardData?.getData("text") || "";
  if (txt.includes("\n") && !e.target.value.trim()) { e.preventDefault(); addQuestions(txt); }
});

// ---------- backup ----------
$("#exportBtn").addEventListener("click", () => {
  const data = JSON.stringify({ app: "prep-desk", version: 1, exportedAt: new Date().toISOString(), topics: sortedTopics() }, null, 2);
  const a = document.createElement("a");
  a.href = URL.createObjectURL(new Blob([data], { type: "application/json" }));
  a.download = `prep-desk-backup-${new Date().toISOString().slice(0, 10)}.json`;
  a.click(); setTimeout(() => URL.revokeObjectURL(a.href), 1000);
});
$("#importBtn").addEventListener("click", () => $("#importFile").click());
$("#importFile").addEventListener("change", async e => {
  const f = e.target.files[0]; e.target.value = ""; if (!f || !state.loaded) return;
  try {
    const obj = JSON.parse(await f.text());
    const list = Array.isArray(obj.topics) ? obj.topics : [];
    if (!list.length) throw 0;
    for (const src of list) {
      let order = 0;
      const qs = (Array.isArray(src.questions) ? src.questions : []).map(q => ({
        id: "q" + uid(), q: String(q.q || ""), a: String(q.a || ""), order: ++order, updatedAt: Date.now(),
        status: ["new", "done", "revise"].includes(q.status) ? q.status : "new",
      }));
      addTopic(String(src.name || "Imported topic"), qs);
    }
    toast(`Imported ${list.length} topic${list.length === 1 ? "" : "s"}`);
  } catch { toast("That file isn't a Prep Desk backup. Choose a .json file made with “Download backup”."); }
});

function sampleQs() {
  let order = 0;
  const mk = (q, a, status = "new") => ({ id: "q" + uid(), q, a, status, order: ++order, updatedAt: Date.now() });
  return [
    mk("Walk me through the architecture of your URL shortener.",
      "**Flow:** client → API (Node/Express) → Redis cache → Postgres.\n\n- `POST /shorten` creates a base62 code from an auto-increment id\n- `GET /:code` checks **Redis first**, falls back to Postgres, then returns `301`\n- Click counts are batched to the DB every 30s", "done"),
    mk("Why base62 instead of hashing the URL?",
      "Base62 on a unique id gives **no collisions** and short codes (7 chars ≈ 3.5 trillion URLs).\nHashing (MD5 → first 7 chars) can collide, so you'd need a retry loop.", "revise"),
    mk("How would you scale it to 10k requests per second?", ""),
  ];
}

renderSidebar();
boot();
