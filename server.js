'use strict';
// Claude Sessions: a local dashboard of every Claude Code terminal session,
// with built-in terminals for sessions started from the app.
// Zero dependencies. Listens on 127.0.0.1; it runs terminals, so it is never exposed
// to the network. Phone access (off by default) adds a second listener on this PC's
// Tailscale address only, and every request there needs a paired device's cookie.

const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { spawn, execFile } = require('child_process');

const pkg = require('./package.json');
const sessions = require('./lib/sessions');
const terminal = require('./lib/terminal');
const updater = require('./lib/updater');
const startup = require('./lib/startup');
const library = require('./lib/library');
const usage = require('./lib/usage');
const { Store, projectOf, inside } = require('./lib/store');
const paths = require('./lib/paths');
const clipboard = require('./lib/clipboard');
const { HostClient } = require('./lib/hostclient');
const platform = require('./lib/platform');
const remoteLib = require('./lib/remote');
const webpush = require('./lib/webpush');
const { ChatIndex, dayKey } = require('./lib/chatindex');
const { giveWindowIcon } = require('./lib/windowicon');
const teams = require('./lib/teams');
const appskills = require('./lib/appskills');
const trustprompt = require('./lib/trustprompt');

const PORT = Number(process.env.CS_PORT || 8930);
const HOST = '127.0.0.1';
const APP_DIR = __dirname;
const CLAUDE_DIR = process.env.CS_CLAUDE_DIR || path.join(os.homedir(), '.claude');
const DATA_DIR = platform.dataDir();
const POLL_MS = 3000;
const UPDATE_EVERY_MS = 3600000;
const HISTORY_TTL_MS = 15000;
const MAX_BODY = 256 * 1024; // pastes into a terminal can be large
const MAX_IMAGE = 15 * 1048576; // an image added to a prompt; it arrives as base64, a third bigger
const IMAGE_DIR = path.join(DATA_DIR, 'images');
const IMAGE_KEEP_MS = 30 * 86400000;
// 3D models (.stl, .3mf) dropped on a chat for Claude to review; kept as long as images.
const MODEL_DIR = path.join(DATA_DIR, 'models');
const MAX_MODEL = 300 * 1048576;
// PDFs dropped on a chat go the same way as models, into their own folder.
const DOC_DIR = path.join(DATA_DIR, 'documents');
// PDFs made in the PDF builder are kept for good, in Documents\PDF builder (tests use the data folder).
const PDF_OUT = process.env.CS_PDF_DIR || (process.env.CS_TEST === '1' ? path.join(DATA_DIR, 'pdf-builder') : path.join(os.homedir(), 'Documents', 'PDF builder'));
// Tests pass a fixed pid list instead of asking tasklist, switch off Windows
// Terminal actions, and may replace the claude command with a harmless one.
const FAKE_PIDS = process.env.CS_FAKE_PIDS !== undefined
  ? new Set(process.env.CS_FAKE_PIDS.split(',').filter(Boolean).map(Number)) : null;
const TEST_MODE = process.env.CS_TEST === '1';

const store = new Store(DATA_DIR);
const remote = new remoteLib.Remote(DATA_DIR);
const push = new webpush.Push(DATA_DIR);
// Every saved chat's words and the pages chats made, for Search and Pages. Read once soon after
// start so the first search is quick, then only what is new.
const chatIndex = new ChatIndex(CLAUDE_DIR);
setTimeout(() => chatIndex.refresh().catch(() => {}), TEST_MODE ? 500 : 15000).unref();
// Tests point phone access at a spare loopback address instead of asking Tailscale.
const REMOTE_IP_OVERRIDE = process.env.CS_REMOTE_IP || null;
const host = new HostClient({ dataDir: DATA_DIR, pipe: process.env.CS_HOST_PIPE });
const LOG = path.join(DATA_DIR, 'server.log');

function log(msg) {
  try {
    if (fs.existsSync(LOG) && fs.statSync(LOG).size > 1024 * 1024) fs.renameSync(LOG, LOG + '.1');
    fs.appendFileSync(LOG, `${new Date().toISOString()} ${msg}\n`);
  } catch { /* logging must never take the server down */ }
}

// The kind of image by its first bytes (the name or type the browser gives is not trusted).
function imageType(b) {
  if (b.length > 8 && b.readUInt32BE(0) === 0x89504e47) return 'png';
  if (b.length > 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'jpg';
  if (b.length > 6 && b.toString('latin1', 0, 4) === 'GIF8') return 'gif';
  if (b.length > 12 && b.toString('latin1', 0, 4) === 'RIFF' && b.toString('latin1', 8, 12) === 'WEBP') return 'webp';
  return null;
}

// Images added to prompts are kept 30 days, long enough for the chat to look back at them.
function pruneImages() {
  for (const dir of [IMAGE_DIR, MODEL_DIR, DOC_DIR]) {
    try {
      for (const f of fs.readdirSync(dir)) {
        const p = path.join(dir, f);
        try { if (Date.now() - fs.statSync(p).mtimeMs > IMAGE_KEEP_MS) fs.unlinkSync(p); } catch { /* in use */ }
      }
    } catch { /* none yet */ }
  }
}

// What a dropped file really is: 'stl' (binary or text), '3mf' (a zip) or 'pdf', else null.
function modelType(file, size) {
  const fd = fs.openSync(file, 'r');
  try {
    const head = Buffer.alloc(Math.min(size, 1024));
    fs.readSync(fd, head, 0, head.length, 0);
    if (head.length >= 4 && head.readUInt32LE(0) === 0x04034b50) return '3mf';
    if (head.length >= 84 && 84 + 50 * head.readUInt32LE(80) === size) return 'stl';
    if (/^\s*solid\b/i.test(head.toString('latin1')) && /\bfacet\b|\bendsolid\b/i.test(head.toString('latin1'))) return 'stl';
    // A PDF says %PDF- in its first kilobyte.
    if (head.toString('latin1').includes('%PDF-')) return 'pdf';
    return null;
  } finally { fs.closeSync(fd); }
}

// A model or PDF file sent as the raw request body (it can be hundreds of MB, too big for JSON):
// saved under its own name with a date in front, then its path is typed into the prompt.
async function receiveModel(req, res, url) {
  const fail2 = (code, error) => { if (!res.headersSent) send(res, code, { error }); };
  let t;
  try { t = termOf(url.searchParams.get('id')); } catch (e) { req.resume(); return fail2(e.code, e.message); }
  if (t.exited) { req.resume(); return fail2(409, 'that session has ended'); }
  const name = String(url.searchParams.get('name') || 'model').split(/[\\/]/).pop();
  const ext = (name.match(/\.(stl|3mf|pdf)$/i) || [])[1];
  if (!ext) { req.resume(); return fail2(400, 'only .stl and .3mf models and .pdf files can be added'); }
  const dir = ext.toLowerCase() === 'pdf' ? DOC_DIR : MODEL_DIR;
  if (Number(req.headers['content-length']) > MAX_MODEL) { req.resume(); return fail2(413, `files up to ${MAX_MODEL / 1048576} MB`); }
  const base = name.slice(0, -ext.length - 1).replace(/[^\w .()+-]+/g, '_').replace(/\s+/g, ' ').trim().slice(0, 80) || 'model';
  const stamp = new Date().toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15);
  fs.mkdirSync(dir, { recursive: true });
  // The same name dropped twice in a second gets " (2)", so neither overwrites the other.
  let file = path.join(dir, `${stamp}-${base}.${ext.toLowerCase()}`);
  for (let n = 2; fs.existsSync(file); n++) file = path.join(dir, `${stamp}-${base} (${n}).${ext.toLowerCase()}`);
  let size = 0;
  const ok = await new Promise((resolve) => {
    const out = fs.createWriteStream(file);
    req.on('data', (c) => {
      size += c.length;
      if (size > MAX_MODEL) { req.unpipe(out); out.destroy(); req.resume(); resolve('big'); }
    });
    req.on('error', () => resolve(false));
    out.on('error', () => resolve(false));
    out.on('finish', () => resolve(true));
    req.pipe(out);
  });
  const drop = () => { try { fs.unlinkSync(file); } catch { /* gone */ } };
  if (ok === 'big') { drop(); return fail2(413, `files up to ${MAX_MODEL / 1048576} MB`); }
  if (!ok) { drop(); return fail2(400, 'the file did not arrive whole'); }
  const kind = size ? modelType(file, size) : null;
  if (kind !== ext.toLowerCase()) { drop(); return fail2(400, `that is not a real ${ext.toUpperCase()} file`); }
  try { await pasteFiles(t, [file]); } catch (e) { return fail2(500, e.message); }
  log(`${ext.toLowerCase() === 'pdf' ? 'pdf' : 'model'} ${path.basename(file)} (${size} bytes) added to terminal ${t.id}`);
  send(res, 200, { ok: true, path: file, size });
}

// A PDF made in the PDF builder, sent as the raw body: saved under the name given (" (2)" if
// that name is taken) and never pruned.
async function receivePdfSave(req, res, url) {
  const fail2 = (code, error) => { if (!res.headersSent) send(res, code, { error }); };
  if (Number(req.headers['content-length']) > MAX_MODEL) { req.resume(); return fail2(413, `PDFs up to ${MAX_MODEL / 1048576} MB`); }
  const raw = String(url.searchParams.get('name') || '').split(/[\\/]/).pop().replace(/\.pdf$/i, '');
  const base = raw.replace(/[^\w .()+-]+/g, '_').replace(/\s+/g, ' ').trim().slice(0, 100) || 'Combined';
  fs.mkdirSync(PDF_OUT, { recursive: true });
  let file = path.join(PDF_OUT, `${base}.pdf`);
  for (let n = 2; fs.existsSync(file); n++) file = path.join(PDF_OUT, `${base} (${n}).pdf`);
  let size = 0;
  const ok = await new Promise((resolve) => {
    const out = fs.createWriteStream(file, { flags: 'wx' });
    req.on('data', (c) => {
      size += c.length;
      if (size > MAX_MODEL) { req.unpipe(out); out.destroy(); req.resume(); resolve('big'); }
    });
    req.on('error', () => resolve(false));
    out.on('error', () => resolve(false));
    out.on('finish', () => resolve(true));
    req.pipe(out);
  });
  const drop = () => { try { fs.unlinkSync(file); } catch { /* gone */ } };
  if (ok === 'big') { drop(); return fail2(413, `PDFs up to ${MAX_MODEL / 1048576} MB`); }
  if (!ok) { drop(); return fail2(400, 'the PDF did not arrive whole'); }
  if (!size || modelType(file, size) !== 'pdf') { drop(); return fail2(400, 'that is not a PDF'); }
  log(`pdf builder saved ${path.basename(file)} (${size} bytes)`);
  send(res, 200, { ok: true, path: file, size });
}

// A new chat started from a project joins it once Claude has given it a session id.
function claimProjects() {
  const pending = Object.entries(store.state.termProject);
  // Until the session host has answered, every terminal would look gone.
  if (!pending.length || !host.sock || !host.sessions.size) return;
  const terms = appTerminals();
  for (const [tid, pid] of pending) {
    const t = terms.find((x) => x.id === tid);
    if (t && !t.sessionId && !t.exited) continue;
    if (t && t.sessionId && store.state.projects.some((p) => p.id === pid) && !store.state.assign[t.sessionId]) {
      store.state.assign[t.sessionId] = pid;
      log(`session ${t.sessionId} joined project ${pid}`);
    }
    delete store.state.termProject[tid];
  }
  store.save();
}

// ---- live state ------------------------------------------------------------

let live = [];
let polling = false;

async function poll() {
  if (polling) return;
  polling = true;
  try {
    // Tests also count the stand-ins running in their terminals, so a fake registry entry can point at one.
    const pids = FAKE_PIDS ? new Set([...FAKE_PIDS, ...(TEST_MODE ? host.list().filter((t) => t.pid && !t.exited).map((t) => t.pid) : [])])
      : await sessions.listClaudePids();
    live = sessions.liveSessions(CLAUDE_DIR, pids);
    // Without a trustworthy pid list every session would look closed, so skip tracking.
    if (pids) store.observe(live);
    tendGroups();
    claimProjects();
    tendSleep();
    tendMemory();
    tendNotify();
  } catch (e) {
    log(`poll failed: ${e.stack || e}`);
  } finally {
    polling = false;
  }
}

// ---- memory and sleep ------------------------------------------------------
// Each chat is its own Claude Code process, often 250 to 500 MB with what it starts.
// Memory is read while someone is looking (every 20 seconds); sleep ends idle in-app chats.

let memByPid = new Map();
let memAt = 0;
let memBusy = false;
let lastStateAt = 0; // any dashboard, here or on a phone
// Quick keys: a key combination that types text into the chat. Ctrl, Alt or Cmd plus a letter
// or digit, or F1 to F12. Copy and paste keys stay as they are.
const QUICK_KEY_RE = /^(ctrl\+)?(alt\+)?(shift\+)?(meta\+)?([a-z0-9]|f(?:[1-9]|1[0-2]))$/;
const QUICK_RESERVED = ['ctrl+c', 'ctrl+v', 'ctrl+shift+c', 'ctrl+shift+v', 'meta+c', 'meta+v'];
function checkQuickKeys(list) {
  if (!Array.isArray(list) || list.length > 30) throw fail(400, 'quick keys must be a list of up to 30');
  const seen = new Set();
  return list.map((q) => {
    const key = String((q && q.key) || '').toLowerCase();
    const m = QUICK_KEY_RE.exec(key);
    if (!m) throw fail(400, `${key || 'that key'} cannot be a quick key`);
    if (!m[1] && !m[2] && !m[4] && !/^f/.test(m[5])) throw fail(400, 'a quick key needs Ctrl, Alt or Cmd, or use F1 to F12');
    if (QUICK_RESERVED.includes(key)) throw fail(400, `${key} is kept for copy and paste`);
    if (seen.has(key)) throw fail(400, `${key} is used twice`);
    seen.add(key);
    const text = String(q.text || '').replace(/[\x00-\x1f\x7f]/g, ' ').trim();
    if (!text || text.length > 1000) throw fail(400, 'each quick key needs text to type, up to 1000 characters');
    return { key, text, enter: q.enter === true };
  });
}

const SLEEP_CHOICES = [0, 15, 30, 60, 120, 240, 480];

function tendMemory() {
  if (memBusy || !live.length || Date.now() - memAt < 20000 || Date.now() - lastStateAt > 60000) return;
  memBusy = true;
  memAt = Date.now();
  sessions.processMemory().then((rows) => {
    if (rows) memByPid = sessions.treeMemory(rows, live.map((s) => s.pid));
  }).catch(() => {}).finally(() => { memBusy = false; });
}

// In-app chats that can sleep: running, idle, not pinned, and not in a group (a teammate may message it).
function sleepable(now, minIdleMs) {
  const inGroup = new Set(store.state.groups.flatMap((g) => g.members.map((m) => m.tid)));
  const out = [];
  for (const t of host.list()) {
    if (t.exited || !t.pid || removing.has(t.id) || inGroup.has(t.id)) continue;
    const s = live.find((x) => x.pid === t.pid);
    if (!s || s.status !== 'idle' || s.kind !== 'interactive' || store.state.pinned[s.sessionId]) continue;
    const since = Math.max(s.statusSince || 0, s.lastActivity || 0);
    if (minIdleMs && (!since || now - since < minIdleMs)) continue;
    out.push({ t, s });
  }
  return out;
}

async function sleepTerm(t, s, why) {
  removing.add(t.id);
  pausedTerms.delete(t.id);
  store.state.slept[s.sessionId] = Date.now();
  store.save();
  log(`put ${s.sessionId} to sleep (${why}) to free memory`);
  try {
    await host.request({ t: 'kill', id: t.id });
  } catch (e) {
    removing.delete(t.id);
    delete store.state.slept[s.sessionId];
    store.save();
    throw e;
  }
}

function tendSleep(now = Date.now()) {
  // Forget the mark once the chat is open again or gone from Recently closed.
  const closedIds = new Set(store.state.closed.map((c) => c.sessionId));
  let changed = false;
  for (const [id, at] of Object.entries(store.state.slept)) {
    if (now - at < 60000) continue; // still ending
    if (live.some((s) => s.sessionId === id) || !closedIds.has(id)) { delete store.state.slept[id]; changed = true; }
  }
  if (changed) store.save();
  const mins = store.state.settings.sleepAfter;
  if (!mins || !host.up) return;
  for (const { t, s } of sleepable(now, mins * 60000)) sleepTerm(t, s, `idle ${mins} min`).catch((e) => log(`sleep failed: ${e.message}`));
}

// ---- notifications ------------------------------------------------------------
// A chat that finishes (working, then idle) or starts waiting for you. An open dashboard
// on the PC shows it; with none open, Windows (or macOS) does. Phones get a web push.

const lastStatus = new Map(); // sessionId -> status at the last poll
let notes = []; // newest last: { id, kind, sessionId, tid, title, body, at }
let noteSeq = 0;

function tendNotify() {
  const seen = new Set();
  for (const s of live) {
    if (s.kind !== 'interactive') continue;
    seen.add(s.sessionId);
    const prev = lastStatus.get(s.sessionId);
    lastStatus.set(s.sessionId, s.status);
    if (prev === undefined || prev === s.status) continue;
    if (s.status === 'waiting') notify('waiting', s);
    else if (s.status === 'idle' && prev === 'busy') notify('done', s);
  }
  for (const id of [...lastStatus.keys()]) if (!seen.has(id)) lastStatus.delete(id);
}

function noteText(kind, s) {
  if (kind === 'test') return { title: 'Claude Sessions', body: 'Notifications work. Chats that finish or need you will show up like this.' };
  const name = String(store.state.nicknames[s.sessionId] || s.title || s.firstPrompt || s.name || 'A chat');
  return { title: kind === 'done' ? 'Chat finished' : 'Chat needs you', body: name.length > 90 ? name.slice(0, 89) + '…' : name };
}

function notify(kind, s) {
  const set = store.state.settings;
  if (kind === 'done' && !set.notifyDone) return null;
  if (kind === 'waiting' && !set.notifyWaiting) return null;
  const term = s ? host.list().find((t) => t.pid === s.pid && !t.exited) : null;
  const { title, body } = noteText(kind, s);
  const note = { id: ++noteSeq, kind, sessionId: s ? s.sessionId : null, tid: term ? term.id : null, title, body, at: Date.now() };
  notes.push(note);
  if (notes.length > 30) notes = notes.slice(-30);
  if (set.notifyPc && Date.now() - lastDashboardAt > 20000) systemNotify(title, body);
  if (push.subs.length && !TEST_MODE) {
    push.sendAll({ title, body, tag: note.sessionId || 'test', url: note.tid ? `/#t/${note.tid}` : '/' })
      .then((r) => { if (r.some((x) => x < 200 || x >= 300)) log(`push answers: ${r.join(', ')}`); })
      .catch((e) => log(`push failed: ${e.message}`));
  }
  return note;
}

// The system's own notification, for when no dashboard is open on this PC. On Windows it
// carries the app's own ID, the one the Start menu shortcut has, so it shows our name and icon.
const systemNotes = []; // what tests see instead
function systemNotify(title, body) {
  if (TEST_MODE) { systemNotes.push({ title, body }); return; }
  const esc = (t) => String(t).replace(/[<>&"']/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;', "'": '&apos;' }[c]));
  let child;
  if (platform.WIN) {
    const xml = `<toast><visual><binding template="ToastGeneric"><text>${esc(title)}</text><text>${esc(body)}</text></binding></visual></toast>`;
    const ps = '[Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime] | Out-Null; ' +
      '[Windows.Data.Xml.Dom.XmlDocument, Windows.Data.Xml.Dom.XmlDocument, ContentType = WindowsRuntime] | Out-Null; ' +
      '$x = New-Object Windows.Data.Xml.Dom.XmlDocument; $x.LoadXml($env:CS_TOAST); ' +
      "[Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier('c3dprints.ClaudeSessions').Show((New-Object Windows.UI.Notifications.ToastNotification $x))";
    child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps], { stdio: 'ignore', windowsHide: true, env: { ...process.env, CS_TOAST: xml } });
  } else if (process.platform === 'darwin') {
    child = spawn('osascript', ['-e', 'on run argv', '-e', 'display notification (item 2 of argv) with title (item 1 of argv)', '-e', 'end run', title, body], { stdio: 'ignore' });
  }
  if (child) child.on('error', () => {});
}

let historyCache = { at: 0, key: '', items: [] };

// Sessions put in a project by hand stay listed past the 14 days, so a project keeps them together;
// archived and hidden ones too, so they can always be brought back.
function keptIds() {
  const ids = Object.entries(store.state.assign).filter(([, p]) => p !== 'none').map(([id]) => id);
  return new Set([...ids, ...Object.keys(store.state.archived), ...Object.keys(store.state.hidden)]);
}

function getHistory(excludeIds) {
  const keep = keptIds();
  const key = [...excludeIds].sort().join(',') + '|' + [...keep].sort().join(',');
  if (Date.now() - historyCache.at < HISTORY_TTL_MS && historyCache.key === key) return historyCache.items;
  historyCache = { at: Date.now(), key, items: sessions.history(CLAUDE_DIR, { excludeIds, keep }) };
  return historyCache.items;
}

// In-app terminals, joined to the Claude session running inside each (by process id).
function appTerminals() {
  return host.list().map((t) => {
    const s = t.pid ? live.find((x) => x.pid === t.pid) : null;
    return { ...t, sessionId: s ? s.sessionId : null };
  });
}

function snapshot() {
  const nick = store.state.nicknames;
  const allTerms = appTerminals();
  const terms = allTerms.filter((t) => !removing.has(t.id)).map((t) => ({ ...t, paused: pausedTerms.has(t.id) }));
  const appByPid = new Map(terms.filter((t) => t.pid && !t.exited).map((t) => [t.pid, t.id]));
  // A terminal being removed is still ending: keep its session out of the lists until it is gone.
  const ending = new Set(allTerms.filter((t) => removing.has(t.id) && t.pid).map((t) => t.pid));
  const liveIds = new Set(live.map((s) => s.sessionId));
  const closed = store.state.closed.filter((c) => !liveIds.has(c.sessionId));
  const closedIds = new Set(closed.map((c) => c.sessionId));
  const history = getHistory(new Set([...liveIds, ...closedIds]));
  const withNick = (s) => ({
    ...s, nickname: nick[s.sessionId] || null, project: projectOf(store.state, s),
    archived: store.state.archived[s.sessionId] || null, hidden: store.state.hidden[s.sessionId] || null,
    pinned: store.state.pinned[s.sessionId] || null,
  });
  const liveV = live.filter((s) => !ending.has(s.pid)).map((s) => ({ ...withNick(s), appId: appByPid.get(s.pid) || null, context: contextBrief(s), mem: memByPid.get(s.pid) || null }));
  const closedV = closed.map((c) => ({ ...withNick(c), slept: store.state.slept[c.sessionId] || null }));
  const historyV = history.map(withNick);
  const all = [...liveV, ...closedV, ...historyV];
  return {
    app: { name: 'Claude Sessions', version: pkg.version, platform: process.platform },
    now: Date.now(),
    live: liveV,
    closed: closedV,
    history: historyV,
    folders: recentFolders([...live, ...closed, ...history]).slice(0, 12),
    // used: folders the project's sessions ran in, so a project with no folders set can still start chats.
    projects: store.state.projects.map((p) => ({
      ...p, used: recentFolders(all.filter((s) => s.project === p.id)).filter((f) => !p.folders.includes(f)).slice(0, 8),
    })),
    groups: groupsView(terms),
    terminals: { up: host.up, outdated: host.outdated, error: host.error, list: terms },
    usage: usage.planUsage(CLAUDE_DIR, DATA_DIR),
    // The computer's memory: total and what is still available, for the RAM meter.
    sysMem: { total: os.totalmem(), free: os.freemem() },
    notes,
    push: { phones: push.subs.length },
    update: { ...updateStatus(), busy: updateBusy },
    settings: {
      autoUpdate: !!store.state.settings.autoUpdate,
      startWithWindows: startup.isEnabled(),
      wikiDirs: store.state.settings.wikiDirs,
      theme: store.state.settings.theme || 'system',
      terminal: store.state.settings.terminal || null,
      remote: !!store.state.settings.remote,
      teamTalk: store.state.settings.teamTalk !== false,
      autoTrust: !!store.state.settings.autoTrust,
      sleepAfter: store.state.settings.sleepAfter || 0,
      notifyDone: store.state.settings.notifyDone !== false,
      notifyWaiting: store.state.settings.notifyWaiting !== false,
      notifyPc: !!store.state.settings.notifyPc,
      keepToProject: store.state.settings.keepToProject !== false,
      quickKeys: store.state.settings.quickKeys || [],
      sideOrder: store.state.settings.sideOrder || [],
    },
  };
}

// Terminal look: a preset name, three colors and a font size. null means the default look.
const HEX = /^#[0-9a-f]{6}$/i;
function checkTerminalLook(t) {
  if (t === null) return null;
  if (!t || typeof t !== 'object') throw fail(400, 'bad terminal settings');
  const out = {
    preset: typeof t.preset === 'string' && /^[a-z0-9-]{1,24}$/.test(t.preset) ? t.preset : 'custom',
    fontSize: Number.isInteger(t.fontSize) && t.fontSize >= 10 && t.fontSize <= 24 ? t.fontSize : 13,
  };
  for (const k of ['background', 'foreground', 'cursor']) {
    if (!HEX.test(String(t[k]))) throw fail(400, `terminal ${k} must be a color like #1e1e1e`);
    out[k] = t[k].toLowerCase();
  }
  return out;
}

function recentFolders(list) {
  const folders = [];
  for (const s of list) {
    if (s.cwd && !folders.includes(s.cwd) && !/\\AppData\\Local\\Temp\\claude\\/i.test(s.cwd)) folders.push(s.cwd);
  }
  return folders;
}

// ---- wiki, skills, context -------------------------------------------------------

function cached(ms, fn) {
  let at = 0;
  let value = null;
  let pending = null;
  const get = async () => {
    if (value && Date.now() - at < ms) return value;
    if (!pending) {
      pending = Promise.resolve().then(fn)
        .then((v) => { value = v; at = Date.now(); return v; })
        .finally(() => { pending = null; });
    }
    return pending;
  };
  get.clear = () => { at = 0; };
  return get;
}

// Folders whose .claude holds project skills: project folders and recent session folders.
function knownProjectFolders() {
  const out = new Set();
  for (const p of store.state.projects) for (const f of p.folders) out.add(f);
  for (const f of recentFolders([...live, ...store.state.closed])) out.add(f);
  return [...out];
}

const wikiCache = cached(20000, () => library.wiki({
  claudeDir: CLAUDE_DIR,
  wikiDirs: store.state.settings.wikiDirs,
  folders: [os.homedir(), ...knownProjectFolders()],
}));
// A chat's name as the lists show it: your nickname, else Claude's title, else what you first asked.
function chatTitle(sessionId, file) {
  if (store.state.nicknames[sessionId]) return store.state.nicknames[sessionId];
  const f = file || sessions.findTranscript(CLAUDE_DIR, sessionId);
  const i = f ? sessions.readTranscriptInfo(f) : null;
  return i ? i.title || i.firstPrompt || null : null;
}

// ---- the Apps board ------------------------------------------------------------
// One card per project (the apps being built): how much it changed in the last 30 days
// (git commits in its folders, and chat activity) and the latest progress of its chats.
const ACTIVE_DAYS = 30;
const gitCache = new Map(); // folder -> { at, info }

function git(dir, args) {
  return new Promise((resolve) => execFile('git', ['-C', dir, ...args], { timeout: 8000, windowsHide: true }, (err, out) => resolve(err ? null : String(out).trim())));
}

async function repoInfo(dir) {
  const c = gitCache.get(dir);
  if (c && Date.now() - c.at < 60000) return c.info;
  let info = null;
  if (fs.existsSync(path.join(dir, '.git'))) {
    const [last, dates, tag] = await Promise.all([
      git(dir, ['log', '-1', '--format=%ct%x1f%s']),
      git(dir, ['log', `--since=${ACTIVE_DAYS}.days`, '--format=%cs']), // one YYYY-MM-DD per commit
      git(dir, ['describe', '--tags', '--abbrev=0']),
    ]);
    const [ct, subject] = (last || '').split('\x1f');
    const list = dates ? dates.split(/\r?\n/).filter(Boolean) : [];
    let version = null;
    try { version = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8')).version || null; } catch { /* not a Node app */ }
    // A tag counts as the version only when it looks like one (v1.74, 2.3.4), not makerquote-2026-07-04.
    if (!version && tag && /^v?\d+(\.\d+)+$/.test(tag)) version = tag.replace(/^v/, '');
    info = { dir, lastAt: Number(ct) * 1000 || null, subject: subject || null, commits: list.length, days: [...new Set(list)], tag: tag || null, version };
  }
  gitCache.set(dir, { at: Date.now(), info });
  return info;
}

async function appsBoard() {
  await chatIndex.refresh(3000);
  const now = Date.now();
  const since = now - ACTIVE_DAYS * 86400000;
  const home = os.homedir().toLowerCase().replace(/[\\/]+$/, '');
  const liveBy = new Map(live.map((s) => [s.sessionId, s]));
  const byProject = new Map();
  for (const c of chatIndex.recent(since)) {
    // A chat with no message from you is a background run (a summary job, a test), not one of yours.
    if (!c.you && !liveBy.has(c.sessionId)) continue;
    const pid = projectOf(store.state, { sessionId: c.sessionId, cwd: c.cwd });
    if (!pid) continue;
    if (!byProject.has(pid)) byProject.set(pid, []);
    byProject.get(pid).push(c);
  }
  // Open chats count even before their transcript says anything.
  for (const s of live) {
    const pid = projectOf(store.state, s);
    if (!pid) continue;
    const list = byProject.get(pid) || [];
    if (!list.some((c) => c.sessionId === s.sessionId)) list.push({ sessionId: s.sessionId, cwd: s.cwd, lastAt: s.lastActivity || s.startedAt || now, you: null, claude: null });
    byProject.set(pid, list);
  }
  const apps = [];
  for (const p of store.state.projects) {
    if (p.folders.some((f) => f.toLowerCase().replace(/[\\/]+$/, '') === home)) continue; // a catch-all, not an app
    const repos = (await Promise.all(p.folders.map(repoInfo))).filter(Boolean);
    const chats = (byProject.get(p.id) || []).sort((a, b) => b.lastAt - a.lastAt);
    const lastCommit = Math.max(0, ...repos.map((r) => r.lastAt || 0));
    const lastChat = chats.length ? chats[0].lastAt : 0;
    const lastAt = Math.max(lastCommit, lastChat) || null;
    // Days with any work, inside the same 30 calendar days the board draws.
    const first = dayKey(now - (ACTIVE_DAYS - 1) * 86400000);
    const days = new Set([...chats.flatMap((c) => c.days || []), ...repos.flatMap((r) => r.days)].filter((d) => d >= first));
    const open = chats.filter((c) => liveBy.has(c.sessionId)).map((c) => liveBy.get(c.sessionId));
    const status = open.some((s) => s.status === 'busy') ? 'working'
      : open.some((s) => s.status === 'waiting') ? 'waiting'
        : lastAt && lastAt >= since ? 'active' : 'quiet';
    const newest = repos.filter((r) => r.lastAt).sort((a, b) => b.lastAt - a.lastAt)[0] || null;
    apps.push({
      id: p.id, name: p.name, color: p.color, status, lastAt,
      commits: repos.reduce((n, r) => n + r.commits, 0),
      chatsActive: chats.length, daysActive: days.size, activeDays: [...days],
      version: newest ? newest.version : null,
      lastChange: newest ? { at: newest.lastAt, subject: newest.subject, dir: newest.dir } : null,
      repos: repos.length,
      chats: chats.slice(0, 4).map((c) => {
        const s = liveBy.get(c.sessionId);
        return { sessionId: c.sessionId, title: chatTitle(c.sessionId, c.file) || (c.you && c.you.t) || 'Untitled chat', lastAt: c.lastAt, open: !!s, status: s ? s.status : null, you: c.you, claude: c.claude };
      }),
    });
  }
  const rank = { working: 0, waiting: 1, active: 2, quiet: 3 };
  apps.sort((a, b) => rank[a.status] - rank[b.status] || (b.lastAt || 0) - (a.lastAt || 0));
  return { apps, days: ACTIVE_DAYS };
}

const allCache = cached(30000,() => sessions.history(CLAUDE_DIR, { days: 36500, limit: 2000 }));
const skillsCache = cached(30000, () => library.skills({ claudeDir: CLAUDE_DIR, folders: knownProjectFolders() }));

function contextBrief(s) {
  try {
    const c = usage.contextFor({ claudeDir: CLAUDE_DIR, dataDir: DATA_DIR, sessionId: s.sessionId, transcript: sessions.findTranscript(CLAUDE_DIR, s.sessionId), cwd: null });
    return c.available ? { pct: c.pct, used: c.used, size: c.size } : null;
  } catch { return null; }
}

function contextOf(s) {
  return {
    ...usage.contextFor({
      claudeDir: CLAUDE_DIR, dataDir: DATA_DIR, sessionId: s.sessionId,
      transcript: sessions.findTranscript(CLAUDE_DIR, s.sessionId), cwd: s.cwd,
    }),
    title: store.state.nicknames[s.sessionId] || s.title || s.firstPrompt || s.name || null,
    cwd: s.cwd,
    status: s.status || null,
    live: live.includes(s),
  };
}

function checkProject(b) {
  const name = String(b.name || '').trim().slice(0, 60);
  if (!name) throw fail(400, 'give the project a name');
  if (!PROJECT_COLORS.includes(b.color)) throw fail(400, 'pick one of the colors');
  if (!Array.isArray(b.folders) || b.folders.length > 10) throw fail(400, 'folders must be a list of up to 10');
  const folders = [];
  for (const f of b.folders) {
    let dir;
    try { dir = terminal.checkDir(String(f).trim()); } catch (e) { throw fail(400, e.message); }
    if (!folders.some((x) => x.toLowerCase() === dir.toLowerCase())) folders.push(dir);
  }
  return { name, color: b.color, folders };
}

// Project guidelines live in the folder's CLAUDE.md, which Claude Code reads at the start of
// every chat in that folder and the folders inside it. Only a project's own folders qualify.
function guideFolder(dir) {
  if (typeof dir !== 'string' || !dir) throw fail(400, 'pick one of the project\'s folders');
  const ok = snapshot().projects.some((p) => p.folders.includes(dir) || p.used.includes(dir));
  if (!ok) throw fail(400, 'pick one of the project\'s folders');
  try { if (!fs.statSync(dir).isDirectory()) throw new Error(); } catch { throw fail(404, 'that folder is not there'); }
  return dir;
}

// CLAUDE.md, or .claude/CLAUDE.md when only that one is there.
function guideFile(dir) {
  const top = path.join(dir, 'CLAUDE.md');
  const inner = path.join(dir, '.claude', 'CLAUDE.md');
  return !fs.existsSync(top) && fs.existsSync(inner) ? inner : top;
}

function readGuide(dir) {
  const file = guideFile(dir);
  try {
    const st = fs.statSync(file);
    return { dir, file, exists: true, text: fs.readFileSync(file, 'utf8').replace(/\r\n/g, '\n'), mtime: st.mtimeMs };
  } catch {
    return { dir, file, exists: false, text: '', mtime: 0 };
  }
}

const PROJECT_COLORS = ['#d97757', '#5b9cf6', '#4fbf8a', '#e8b04b', '#b07ce8', '#e86fa5', '#4cc3c9', '#8d95a5'];

// ---- terminals ---------------------------------------------------------------

let claudeExePath = null;

// On macOS the app may be started from Finder with a bare PATH, so the usual
// install folders are checked too; the bridge's login shell finds anything else.
function claudeExe() {
  if (claudeExePath && fs.existsSync(claudeExePath)) return claudeExePath;
  const home = os.homedir();
  const dirs = platform.WIN
    ? [path.join(home, '.local', 'bin'), ...String(process.env.PATH || '').split(';')]
    : [path.join(home, '.local', 'bin'), path.join(home, '.claude', 'local'), path.join(home, '.npm-global', 'bin'),
      '/opt/homebrew/bin', '/usr/local/bin', ...String(process.env.PATH || '').split(':')];
  const name = platform.WIN ? 'claude.exe' : 'claude';
  claudeExePath = dirs.filter(Boolean).map((d) => path.join(d, name)).find((p) => fs.existsSync(p)) || null;
  if (!claudeExePath && platform.WIN) throw fail(500, 'claude.exe was not found (looked in ~/.local/bin and PATH)');
  return claudeExePath;
}

// mcpFile: the team MCP server config of this terminal (see lib/teams.js), or null.
function claudeCommand(resumeId, mcpFile, scopeFile) {
  if (TEST_MODE && process.env.CS_CLAUDE_CMD) return process.env.CS_CLAUDE_CMD;
  const exe = claudeExe();
  const q = (s) => (platform.WIN ? `"${s}"` : terminal.shQuote(s));
  const cmd = exe ? q(exe) : 'claude';
  const scope = scopeFile ? ` --append-system-prompt-file ${q(scopeFile)}` : '';
  // Both flags take a list, so they go before --resume, which ends it. link_chat is left
  // out: Claude Code asks the user before a chat links itself to another one.
  const team = mcpFile ? ` --mcp-config ${q(mcpFile)} --allowedTools mcp__${teams.MCP_NAME}__team_info,mcp__${teams.MCP_NAME}__send_message,mcp__${teams.MCP_NAME}__find_chat` : '';
  return cmd + scope + team + (resumeId ? ` --resume ${resumeId}` : '');
}

// ---- keeping a chat to its project ---------------------------------------------
// Chats for different projects often run in the same folder (the home folder), so
// they share its CLAUDE.md and memory notes and drift into each other's work. A chat
// started or reopened for a project is told which project it is for, and to hand
// work for any other project back to the user instead of doing it there.
const SCOPE_DIR = path.join(DATA_DIR, 'scope');

// The project a chat starting in `dir` belongs to: picked for it, or by its folder.
// A catch-all project (one holding the home folder itself) scopes nothing.
function scopeProject(dir, resumeId, pid) {
  if (store.state.settings.keepToProject === false) return null;
  const id = pid || projectOf(store.state, { sessionId: resumeId || '', cwd: dir });
  const p = id && store.state.projects.find((x) => x.id === id);
  if (!p) return null;
  const home = os.homedir().toLowerCase().replace(/[\\/]+$/, '');
  if (p.folders.some((f) => f.toLowerCase().replace(/[\\/]+$/, '') === home)) return null;
  return p;
}

function scopeText(p) {
  const others = store.state.projects.filter((x) => x.id !== p.id).map((x) => x.name);
  return [
    `# This chat is for the project "${p.name}"`,
    '',
    `The user runs a separate Claude Code chat for each of their projects in the Claude Sessions app. This chat belongs to "${p.name}".`,
    p.folders.length ? `Its folders: ${p.folders.join('; ')}.` : '',
    others.length ? `Other projects have their own chats: ${others.join(', ')}.` : '',
    '',
    `- Work only on "${p.name}" here. Do not build, edit, test, release or deploy anything that belongs to another project in this chat, even when CLAUDE.md, memory notes or earlier messages mention it.`,
    `- Save memory notes only about "${p.name}" from this chat.`,
    `- If the user asks for something that belongs to another project, do not start on it. Say which project it belongs to and ask them to send it to that project's chat. Do it here only if they then say plainly to do it in this chat.`,
    '- Reading another project\'s files to answer a question about how the two connect is fine; changing them is not.',
  ].filter((l, i, a) => l !== '' || a[i - 1] !== '').join('\n') + '\n';
}

function scopeFileFor(p) {
  fs.mkdirSync(SCOPE_DIR, { recursive: true });
  const file = path.join(SCOPE_DIR, `${p.id}.md`);
  fs.writeFileSync(file, scopeText(p));
  return file;
}

function size(b) {
  return {
    cols: Number.isInteger(b.cols) ? b.cols : 120,
    rows: Number.isInteger(b.rows) ? b.rows : 32,
  };
}

async function startTerminal(cwd, resumeId, b) {
  const dir = terminal.checkDir(cwd);
  if (resumeId !== undefined && !sessions.UUID_RE.test(String(resumeId))) throw fail(400, 'bad session id');
  await host.ensure();
  const team = store.state.settings.teamTalk !== false ? teams.writeConfig(DATA_DIR, APP_DIR, PORT) : null;
  const proj = scopeProject(dir, resumeId, b && b.projectId);
  const r = await host.request({ t: 'spawn', cwd: dir, command: claudeCommand(resumeId, team && team.file, proj && scopeFileFor(proj)), resumeId: resumeId || null, ...size(b) });
  if (proj) log(`terminal ${r.session.id} kept to project ${proj.name}`);
  if (team) { store.state.teamKeys[team.key] = r.session.id; store.save(); }
  if (store.state.settings.autoTrust) trustWatch.set(r.session.id, { screen: new trustprompt.Screen(), until: Date.now() + TRUST_WATCH_MS, moves: 0, timer: null });
  log(`terminal ${r.session.id} started in ${dir}${resumeId ? ' resuming ' + resumeId : ''}`);
  return { ok: true, id: r.session.id };
}

// ---- groups ------------------------------------------------------------------
// Sessions shown side by side under one name; with team talk on they can message
// each other (lib/teams.js has the rules).

const bracketed = new Map(); // terminal id -> its program turned on bracketed paste
const lastDelivery = new Map(); // terminal id -> when a message was last typed into it
const pausedTerms = new Set(); // terminals stopped with Pause; team messages wait until Continue or the user types
const removing = new Set(); // terminals taken off the list that are still ending

async function forgetTerm(id) {
  removing.delete(id);
  await host.request({ t: 'forget', id }).catch(() => {});
  host.sessions.delete(id);
}
let teamSecret = null;

function secretKey() { return teamSecret || (teamSecret = teams.secret(DATA_DIR)); }

function trackPasteMode(msg) {
  if (msg.t === 'out') {
    const s = Buffer.from(msg.data, 'base64').toString('latin1');
    const on = s.lastIndexOf('\x1b[?2004h');
    const off = s.lastIndexOf('\x1b[?2004l');
    if (on > off) bracketed.set(msg.id, true);
    else if (off > on) bracketed.set(msg.id, false);
  } else if (msg.t === 'exit') {
    bracketed.delete(msg.session.id);
  }
}

// With settings.autoTrust on, a terminal the app starts is watched until Claude Code asks
// whether to trust its folder; the pointer is moved to "Yes, I trust this folder" and Enter
// pressed (lib/trustprompt.js). Keys go once the screen has been still for a moment.
const TRUST_WATCH_MS = 60000;
const TRUST_MAX_MOVES = 4;
const trustWatch = new Map(); // terminal id -> { screen, until, moves, timer }

function answerTrust(msg) {
  const id = msg.t === 'exit' ? msg.session.id : msg.id;
  const w = trustWatch.get(id);
  if (!w) return;
  clearTimeout(w.timer);
  if (msg.t === 'exit' || Date.now() > w.until) { trustWatch.delete(id); return; }
  if (msg.t !== 'out') return;
  w.screen.feed(Buffer.from(msg.data, 'base64').toString('utf8'));
  w.timer = setTimeout(() => {
    const key = trustprompt.keyFor(w.screen);
    if (!key || trustWatch.get(id) !== w) return;
    if (key === '\r') {
      trustWatch.delete(id);
      host.request({ t: 'input', id, data: key }).then(() => log(`terminal ${id}: trusted its folder`), () => {});
    } else if (++w.moves > TRUST_MAX_MOVES) {
      trustWatch.delete(id);
    } else {
      host.request({ t: 'input', id, data: key }).catch(() => {});
    }
  }, 300);
}

function connectedTids() { return new Set(Object.values(store.state.teamKeys)); }

// Ends a session running outside the app (Windows Terminal or Terminal) by its process.
async function endOutside(s) {
  if (TEST_MODE) return;
  if (platform.WIN) {
    await new Promise((resolve) => execFile('taskkill', ['/PID', String(s.pid), '/T', '/F'], { windowsHide: true }, () => resolve()));
  } else {
    try { process.kill(s.pid, 'SIGTERM'); } catch { /* already gone */ }
    if (!(await processGone(s.pid, 5000))) try { process.kill(s.pid, 'SIGKILL'); } catch { /* gone */ }
  }
  if (!(await processGone(s.pid, 8000))) throw fail(500, `the session did not close in ${platform.WIN ? 'Windows Terminal' : 'Terminal'}`);
  live = live.filter((x) => x.pid !== s.pid);
}

async function endSession(sessionId) {
  const s = live.find((x) => x.sessionId === sessionId);
  if (!s) throw fail(404, 'that session is not open');
  const t = appTerminals().find((x) => x.pid === s.pid && !x.exited);
  if (t) {
    await host.request({ t: 'kill', id: t.id });
    pausedTerms.delete(t.id);
  } else await endOutside(s);
  log(`session ${sessionId} ended from the dashboard`);
}

function liveOfTerm(t) { return t && t.pid && !t.exited ? live.find((x) => x.pid === t.pid) || null : null; }

function groupsView(terms) {
  const connected = connectedTids();
  const nick = store.state.nicknames;
  return store.state.groups.map((g) => ({
    id: g.id, name: g.name, projectId: g.projectId, layout: g.layout, sizes: g.sizes, grid: g.grid || null, boxes: g.boxes || null, paused: !!g.paused, run: g.run || 0,
    members: g.members.map((m) => {
      const t = terms.find((x) => x.id === m.tid);
      const s = liveOfTerm(t);
      return {
        tid: m.tid, sid: m.sid, role: m.role, running: !!t && !t.exited, status: s ? s.status : null,
        title: (m.sid && nick[m.sid]) || (s && (s.title || s.firstPrompt)) || null, cwd: (t && t.cwd) || null, connected: connected.has(m.tid),
      };
    }),
    messages: store.state.teamMsgs.filter((x) => x.gid === g.id).slice(-60),
  }));
}

// Runs on every poll: members follow reopened sessions, old keys go, waiting messages are delivered.
function tendGroups() {
  const terms = appTerminals();
  let changed = teams.syncGroups(store.state.groups, terms);
  if (host.up) changed = teams.pruneKeys(DATA_DIR, store.state.teamKeys, new Set(terms.map((t) => t.id))) || changed;
  if (changed) store.save();
  deliver(terms).catch((e) => log(`team delivery: ${e.stack || e}`));
}

let delivering = false;
async function deliver(terms) {
  if (delivering || !host.up) return;
  delivering = true;
  try {
    for (const g of store.state.groups) {
      const waiting = store.state.teamMsgs.filter((m) => m.gid === g.id && !m.deliveredAt && !m.error);
      if (!waiting.length) continue;
      // A reopened teammate runs in a new terminal; its role still finds it.
      for (const m of waiting) {
        const member = g.members.find((x) => x.tid === m.to) || g.members.find((x) => x.role === m.toRole);
        if (member) m.to = member.tid; else m.error = 'left the group';
      }
      for (const to of new Set(waiting.filter((m) => !m.error).map((m) => m.to))) {
        const t = terms.find((x) => x.id === to);
        const mine = waiting.filter((m) => m.to === to && !m.error);
        if (!t || t.exited || pausedTerms.has(to)) continue; // waits until the session is reopened or continued
        const s = liveOfTerm(t);
        // Only into an idle prompt: typing into a permission prompt would answer it.
        if (!s || s.status !== 'idle' || Date.now() - (lastDelivery.get(to) || 0) < teams.COOLDOWN_MS) continue;
        const agent = mine.filter((m) => m.kind === 'agent').length;
        if (agent && g.paused) continue;
        if (agent && (g.run || 0) + agent > teams.RUN_LIMIT) {
          g.paused = true;
          log(`group ${g.name}: paused after ${g.run} agent messages in a row`);
          continue;
        }
        if (!bracketed.has(to)) await learnPasteMode(to);
        await host.request({ t: 'input', id: to, data: teams.typed(teams.messageText(mine, g.name), bracketed.get(to)) });
        await new Promise((r) => setTimeout(r, 250));
        await host.request({ t: 'input', id: to, data: '\r' });
        lastDelivery.set(to, Date.now());
        const now = Date.now();
        for (const m of mine) m.deliveredAt = now;
        g.run = (g.run || 0) + agent;
      }
    }
    store.save();
  } finally {
    delivering = false;
  }
}

// After a dashboard restart the mode is read from what the terminal printed so far.
function learnPasteMode(id) {
  return new Promise((resolve) => host.call({ t: 'replay', id }, (r) => {
    if (r.ok && r.data) trackPasteMode({ t: 'out', id, data: r.data });
    resolve();
  }));
}

function queueMessages(g, from, list, text, kind) {
  const at = Date.now();
  for (const m of list) {
    store.state.teamMsgs.push({ id: crypto.randomUUID(), gid: g.id, from: from ? from.tid : null, fromRole: from ? from.role : 'you', to: m.tid, toRole: m.role, text, at, deliveredAt: null, kind });
  }
  store.state.teamMsgs = store.state.teamMsgs.slice(-teams.LOG_MAX);
  store.save();
  deliver(appTerminals()).catch((e) => log(`team delivery: ${e.stack || e}`));
}

// The terminal behind a team MCP call; it must prove its key.
function teamCaller(req) {
  const key = String(req.headers['x-team-key'] || '');
  if (!teams.tokenOk(secretKey(), key, req.headers['x-team-token'])) throw fail(403, 'this session is not known to Claude Sessions');
  const tid = store.state.teamKeys[key];
  if (!tid) throw fail(403, 'this session is not known to Claude Sessions');
  return tid;
}

function teamInfo(tid) {
  const g = teams.groupOf(store.state.groups, tid);
  if (!g) return 'You are not in a group yet. The user can put this session in a group in Claude Sessions; then teammates show up here.';
  const view = groupsView(appTerminals()).find((x) => x.id === g.id);
  const me = view.members.find((m) => m.tid === tid);
  const p = store.state.projects.find((x) => x.id === g.projectId);
  const state = (m) => (!m.running ? 'not running' : m.status === 'busy' ? 'working' : m.status === 'waiting' ? 'waiting for the user' : m.status || 'starting');
  const mates = view.members.filter((m) => m.tid !== tid).map((m) => `- ${m.role}: ${state(m)}${m.title ? `, working on "${m.title}"` : ''}${m.cwd ? `, in ${m.cwd}` : ''}${m.connected ? '' : ' (cannot message back)'}`);
  return `Group "${g.name}"${p ? ` in project ${p.name}` : ''}. You are "${me.role}".\n` +
    (mates.length ? `Teammates:\n${mates.join('\n')}` : 'No teammates yet.') +
    (g.paused ? `\nMessages between sessions are paused until the user lets them continue (${teams.RUN_LIMIT} in a row with nobody typing).` : '') +
    '\nA message waits until the teammate is idle, then arrives in its session as a prompt.';
}

function checkGroupBody(b) {
  const name = teams.checkName(b.name, 'group', 50);
  const projectId = b.projectId || null;
  if (projectId && !store.state.projects.some((p) => p.id === projectId)) throw fail(404, 'no such project');
  const layout = teams.LAYOUTS.includes(b.layout) ? b.layout : 'cols';
  if (!Array.isArray(b.members) || b.members.length > teams.MAX_MEMBERS) throw fail(400, `a group holds up to ${teams.MAX_MEMBERS} sessions`);
  const roles = new Set();
  const members = b.members.map((m) => {
    const role = teams.checkName(m.role, 'role', 30);
    if (roles.has(role.toLowerCase())) throw fail(400, `two sessions are both called ${role}`);
    roles.add(role.toLowerCase());
    if (m.cwd) {
      if (!knownFolder(m.cwd)) throw fail(400, 'pick a folder from the list');
      return { role, cwd: m.cwd };
    }
    const t = termOf(String(m.tid));
    return { role, tid: t.id };
  });
  return { name, projectId, layout, members };
}

function cwdForResume(sessionId) {
  const closed = store.state.closed.find((c) => c.sessionId === sessionId);
  const info = sessions.lookup(CLAUDE_DIR, sessionId);
  const cwd = (closed && closed.cwd) || (info && info.cwd);
  if (!cwd) throw fail(404, 'no folder recorded for that session');
  return cwd;
}

// ---- linking two chats -------------------------------------------------------------
// A link puts two chats in one group, so each can see the other and message it. A chat
// already in a group brings the other one into it. A closed or sleeping chat is reopened.

function chatName(tid, sid) {
  const t = tid && appTerminals().find((x) => x.id === tid);
  const id = sid || (t && t.sessionId);
  const s = liveOfTerm(t) || (id && store.state.closed.find((c) => c.sessionId === id));
  const raw = (id && store.state.nicknames[id]) || (s && (s.title || s.firstPrompt)) || (t && path.basename(t.cwd || '')) || 'Chat';
  return String(raw).replace(/\s+/g, ' ').trim();
}

// ref: { tid } of a running in-app chat, or { sessionId } of any chat. Returns { tid, sid } of its running terminal.
async function chatTerminal(ref) {
  if (ref.tid) {
    const t = termOf(String(ref.tid));
    if (t.exited) throw fail(409, 'that chat has ended');
    return { tid: t.id, sid: (appTerminals().find((x) => x.id === t.id) || {}).sessionId || null };
  }
  const sid = String(ref.sessionId || '');
  if (!sessions.UUID_RE.test(sid)) throw fail(400, 'bad session id');
  const t = appTerminals().find((x) => !x.exited && (x.sessionId === sid || x.resumeId === sid));
  if (t) return { tid: t.id, sid };
  if (live.some((s) => s.sessionId === sid)) throw fail(409, `that chat is open in ${platform.WIN ? 'Windows Terminal' : 'Terminal'}; reopen it in the app to link it`);
  return { tid: (await startTerminal(cwdForResume(sid), sid, {})).id, sid };
}

async function linkChats(a, b) {
  const A = await chatTerminal(a);
  const B = await chatTerminal(b);
  const ta = A.tid;
  const tb = B.tid;
  if (ta === tb) throw fail(400, 'pick a different chat to link with');
  const ga = teams.groupOf(store.state.groups, ta);
  const gb = teams.groupOf(store.state.groups, tb);
  if (ga && ga === gb) return { group: ga, already: true };
  const sidOf = (tid) => (tid === ta ? A.sid : B.sid);
  const roleFor = (g, tid) => {
    const base = chatName(tid, sidOf(tid)).slice(0, 26).trim() || 'Chat';
    let role = base;
    for (let n = 2; g.members.some((m) => m.role.toLowerCase() === role.toLowerCase()); n++) role = `${base} ${n}`;
    return role;
  };
  // The bigger side keeps its group; the other chat leaves its own group to join it.
  const [g, joiner] = ga && (!gb || ga.members.length >= gb.members.length) ? [ga, tb] : gb ? [gb, ta] : [null, null];
  if (g) {
    if (g.members.length >= teams.MAX_MEMBERS) throw fail(400, `"${g.name}" already holds ${teams.MAX_MEMBERS} chats`);
    const old = teams.groupOf(store.state.groups, joiner);
    if (old) {
      old.members = old.members.filter((m) => m.tid !== joiner);
      if (!old.members.length) store.state.groups = store.state.groups.filter((x) => x !== old);
      else Object.assign(old, { sizes: old.members.map(() => 1), grid: null, boxes: null });
    }
    g.members.push({ tid: joiner, sid: sidOf(joiner), role: roleFor(g, joiner) });
    Object.assign(g, { sizes: g.members.map(() => 1), grid: null, boxes: null });
    store.save();
    log(`group ${g.name}: chat linked in`);
    return { group: g };
  }
  if (store.state.groups.length >= 30) throw fail(400, 'that is a lot of groups; delete one first');
  const ng = { id: crypto.randomUUID(), paused: false, run: 0, layout: 'cols', projectId: null, members: [], sizes: [1, 1], grid: null, boxes: null };
  ng.members.push({ tid: ta, sid: sidOf(ta), role: roleFor(ng, ta) });
  ng.members.push({ tid: tb, sid: sidOf(tb), role: roleFor(ng, tb) });
  ng.name = teams.checkName(`${ng.members[0].role} + ${ng.members[1].role}`, 'group', 50);
  const sa = live.find((s) => s.sessionId === A.sid) || store.state.closed.find((c) => c.sessionId === A.sid);
  ng.projectId = (sa && projectOf(store.state, sa)) || null;
  store.state.groups.push(ng);
  store.save();
  log(`group ${ng.name} made by linking two chats`);
  return { group: ng, made: true };
}

// The chats /link can mean: running in the app, then closed or sleeping ones.
function linkCandidates(exceptTid) {
  const out = [];
  const seen = new Set();
  for (const t of appTerminals()) {
    if (t.exited || t.id === exceptTid) continue;
    if (t.sessionId) seen.add(t.sessionId);
    out.push({ ref: { tid: t.id }, name: chatName(t.id, t.sessionId), open: true });
  }
  const liveIds = new Set(live.map((s) => s.sessionId));
  for (const c of store.state.closed) {
    if (seen.has(c.sessionId) || liveIds.has(c.sessionId) || store.state.archived[c.sessionId]) continue;
    out.push({ ref: { sessionId: c.sessionId }, name: chatName(null, c.sessionId), open: false });
  }
  return out;
}

// The chats that work on a topic ("pocketz app", "makerq quotes"), best first: words in the
// chat's name, its project or folder count most, then how often its messages mention them;
// a chat quiet for over 30 days counts half.
function findChats(topic, exceptSid) {
  const words = [...new Set(String(topic || '').toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length > 2))].slice(0, 6);
  if (!words.length) return [];
  const found = new Map();
  for (const w of words) {
    for (const r of chatIndex.search(w, { limit: 300, titleOf: chatTitle })) {
      const e = found.get(r.sessionId) || { ...r, score: 0 };
      e.score += Math.min(r.count, 20);
      found.set(r.sessionId, e);
    }
  }
  const liveIds = new Set(live.map((x) => x.sessionId));
  const inApp = new Set(appTerminals().filter((t) => !t.exited && t.sessionId).map((t) => t.sessionId));
  const out = [];
  for (const e of found.values()) {
    if (e.sessionId === exceptSid || store.state.archived[e.sessionId]) continue;
    const name = chatTitle(e.sessionId) || 'Untitled chat';
    const pid = projectOf(store.state, { sessionId: e.sessionId, cwd: e.cwd });
    const p = store.state.projects.find((x) => x.id === pid);
    const has = (txt) => words.filter((w) => String(txt || '').toLowerCase().includes(w)).length;
    let score = e.score + has(name) * 15 + has(p && p.name) * 10 + has(e.cwd) * 8;
    if (Date.now() - (e.when || 0) > 30 * 86400000) score /= 2;
    out.push({
      sessionId: e.sessionId, name, project: p ? p.name : null, cwd: e.cwd, when: e.when, score,
      state: inApp.has(e.sessionId) ? 'open in the app' : liveIds.has(e.sessionId) ? 'open outside the app' : 'closed',
      sample: e.hits && e.hits[0] ? e.hits[0].text : '',
    });
  }
  return out.sort((a, b) => b.score - a.score || (b.when || 0) - (a.when || 0)).slice(0, 6);
}

function findChat(list, wanted) {
  const w = String(wanted || '').replace(/^["'“]|["'”]$/g, '').trim().toLowerCase();
  if (!w) return [];
  const exact = list.filter((c) => c.name.toLowerCase() === w);
  if (exact.length) return exact;
  const words = w.split(/\s+/);
  return list.filter((c) => words.every((x) => c.name.toLowerCase().includes(x)));
}

function processGone(pid, timeoutMs) {
  return new Promise((resolve) => {
    const started = Date.now();
    const tick = () => {
      try { process.kill(pid, 0); } catch { return resolve(true); }
      if (Date.now() - started > timeoutMs) return resolve(false);
      setTimeout(tick, 200);
    };
    tick();
  });
}

// One event stream per open dashboard window carries every terminal's output.
const streams = new Set();

function sse(res, msg) {
  res.write(`data: ${JSON.stringify(msg)}\n\n`);
}

function replayAll(client) {
  for (const t of host.list()) {
    client.pending.add(t.id);
    // Synchronous with the pipe: outs that arrive after this reply are not in it.
    host.call({ t: 'replay', id: t.id }, (r) => {
      client.pending.delete(t.id);
      if (!client.res.writableEnded) sse(client.res, { t: 'replay', id: t.id, data: r.ok ? r.data : '' });
    });
  }
}

host.on('event', (msg) => {
  trackPasteMode(msg);
  answerTrust(msg);
  if (msg.t === 'exit' && msg.session && removing.has(msg.session.id)) forgetTerm(msg.session.id);
  for (const c of streams) {
    if (msg.t === 'out' && c.pending.has(msg.id)) continue;
    sse(c.res, msg);
  }
});
host.on('up', () => {
  for (const c of streams) { sse(c.res, { t: 'host', up: true }); replayAll(c); }
});
host.on('down', () => {
  for (const c of streams) sse(c.res, { t: 'host', up: false });
});

function openStream(req, res) {
  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-store',
    Connection: 'keep-alive',
    'X-Content-Type-Options': 'nosniff',
  });
  const client = { res, pending: new Set() };
  streams.add(client);
  const ping = setInterval(() => res.write(': ping\n\n'), 20000);
  req.on('close', () => { clearInterval(ping); streams.delete(client); });
  sse(res, { t: 'host', up: host.up });
  if (host.up) replayAll(client);
  else host.ensure().catch((e) => sse(res, { t: 'host', up: false, error: e.message }));
}

function newImageFile(ext) {
  const stamp = new Date().toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15);
  return path.join(IMAGE_DIR, `${stamp}-${crypto.randomBytes(3).toString('hex')}.${ext}`);
}

// Types image paths into the prompt, where Claude Code attaches them as images.
async function pasteFiles(t, files) {
  const text = files.map((f) => (/\s/.test(f) ? `"${f}"` : f)).join(' ') + ' ';
  // Sessions outlive a server restart, which forgets their paste mode. Without the
  // brackets Claude Code shows the path as text instead of attaching the image, and
  // a long session's replay may no longer hold the mode, so only a known "off" skips them.
  if (!bracketed.has(t.id)) await learnPasteMode(t.id);
  await host.request({ t: 'input', id: t.id, data: bracketed.get(t.id) === false ? text : `\x1b[200~${text}\x1b[201~` });
  pausedTerms.delete(t.id);
}

function termOf(id) {
  const t = host.list().find((x) => x.id === id);
  if (!t) throw fail(404, 'no such terminal');
  return t;
}

// ---- updates -----------------------------------------------------------------

let updateBusy = false;
let lastWindowIcon = 0;
let lastDashboardAt = 0; // last time a dashboard on this PC asked for /api/state

// The saved result predates any restart, so "available" is re-judged against the running version.
function updateStatus() {
  const u = { ...store.state.update, current: pkg.version };
  let newer = false;
  try { newer = !!u.latest && updater.compare(u.latest, pkg.version) > 0; } catch { /* bad saved tag */ }
  u.available = !!u.available && newer;
  return u;
}

async function checkForUpdate() {
  if (updateBusy) return store.state.update;
  updateBusy = true;
  try {
    store.state.update = { ...(await updater.check(APP_DIR, pkg.version)), checkedAt: Date.now() };
  } catch (e) {
    store.state.update = { current: pkg.version, available: false, error: e.message, checkedAt: Date.now() };
  } finally {
    updateBusy = false;
  }
  const u = store.state.update;
  if (u.available) {
    try { u.notes = await updater.notes(APP_DIR, pkg.version, u.latest); } catch { u.notes = []; }
  }
  store.save();
  // With the dashboard open the page runs the install itself, so it can show the progress
  // and reload (with automatic updates off it asks first); otherwise the server does it.
  const watched = Date.now() - lastDashboardAt < 20000;
  if (u.available && store.state.settings.autoUpdate && u.mode === 'release') {
    // A watched page normally installs within seconds; if it has not after 90 (the tab is
    // asleep, or another window is open over it), the server goes ahead by itself.
    const go = () => {
      const now = updateStatus();
      if (!now.available || updateBusy) return;
      installUpdate(now.latest).catch((e) => log(`auto update failed: ${e.message}`));
    };
    if (watched) setTimeout(go, 90000).unref();
    else go();
  }
  return store.state.update;
}

async function installUpdate(tag) {
  if (updateBusy) throw new Error('an update is already running');
  updateBusy = true;
  try {
    await updater.install(APP_DIR, tag);
    log(`installed ${tag}, restarting`);
    restart();
  } finally {
    updateBusy = false;
  }
}

// Only the dashboard restarts; terminals live in the session host and keep running.
// The new process waits for the port in listen(), so it is safe to start it first.
function restart() {
  const child = spawn(process.execPath, [path.join(APP_DIR, 'server.js')], {
    cwd: APP_DIR, detached: true, stdio: 'ignore', windowsHide: true, env: process.env,
  });
  child.unref();
  setTimeout(() => process.exit(0), 300);
}

// ---- http --------------------------------------------------------------------

const ALLOWED_HOSTS = new Set([`127.0.0.1:${PORT}`, `localhost:${PORT}`]);
const ALLOWED_ORIGINS = new Set([`http://127.0.0.1:${PORT}`, `http://localhost:${PORT}`]);

// Any web page can fire requests at localhost. The Host check stops DNS
// rebinding; Sec-Fetch-Site and Origin keep other sites off the API (opening
// the page itself from a link is fine); the custom header on POST forces a
// CORS preflight we never answer.
function guard(req) {
  if (!ALLOWED_HOSTS.has(req.headers.host)) return 'bad host';
  const site = req.headers['sec-fetch-site'];
  if (req.url.startsWith('/api/') && site && site !== 'same-origin' && site !== 'none') return 'cross-site request';
  const o = req.headers.origin;
  if (o && !ALLOWED_ORIGINS.has(o)) return 'bad origin';
  if (req.method === 'POST' && req.headers['x-claude-sessions'] !== '1') return 'missing header';
  return null;
}

function send(res, code, body, type = 'application/json; charset=utf-8') {
  const data = typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body);
  res.writeHead(code, {
    'Content-Type': type,
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'Content-Security-Policy': "default-src 'self'; style-src 'self' 'unsafe-inline'; script-src 'self' 'unsafe-inline'; img-src 'self' data:",
  });
  res.end(data);
}

// A picture file for the app's viewer: image files only, up to 60 MB. An SVG is sandboxed
// so a script inside it cannot run if the address is opened as a page.
function sendImage(req, res, url) {
  const cwd = url.searchParams.get('cwd');
  const p = url.searchParams.get('path') || '';
  const full = p.length < 1000 ? paths.resolve(p, cwd && path.isAbsolute(cwd) ? cwd : null) : null;
  const type = full && paths.imageType(full);
  if (!type) return send(res, 400, { error: 'that is not a picture file' });
  let st;
  try { st = fs.statSync(full); } catch { return send(res, 404, { error: 'that picture is not there any more' }); }
  if (!st.isFile()) return send(res, 404, { error: 'that picture is not there any more' });
  if (st.size > 60 * 1024 * 1024) return send(res, 413, { error: 'that picture is too big to show' });
  const tag = `"${st.size.toString(36)}-${Math.floor(st.mtimeMs).toString(36)}"`;
  const head = {
    'Content-Type': type,
    'Cache-Control': 'private, no-cache',
    ETag: tag,
    'X-Content-Type-Options': 'nosniff',
    'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; img-src data:; sandbox",
  };
  if (req.headers['if-none-match'] === tag) { res.writeHead(304, head); return res.end(); }
  res.writeHead(200, { ...head, 'Content-Length': st.size });
  fs.createReadStream(full).on('error', () => res.destroy()).pipe(res);
}

function readBody(req, limit = MAX_BODY) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size <= limit) chunks.push(c);
    });
    req.on('end', () => {
      if (size > limit) return reject(Object.assign(new Error('body too large'), { code: 413 }));
      if (!chunks.length) return resolve({});
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); } catch { reject(Object.assign(new Error('bad json'), { code: 400 })); }
    });
    req.on('error', reject);
  });
}

function fail(code, message) {
  return Object.assign(new Error(message), { code });
}

// A folder new chats may start in: one the app lists, or a folder that exists inside one of them.
// Paths must be written out in full (no "..", no links leading out), so nothing outside them is reachable.
function knownFolder(cwd) {
  if (typeof cwd !== 'string' || !cwd) return false;
  const snap = snapshot();
  const roots = [...snap.folders, ...snap.projects.flatMap((p) => [...p.folders, ...p.used])];
  if (roots.includes(cwd)) return true;
  if (!path.isAbsolute(cwd) || path.resolve(cwd) !== cwd) return false;
  let real;
  try {
    if (!fs.statSync(cwd).isDirectory()) return false;
    real = fs.realpathSync.native(cwd);
  } catch { return false; }
  return roots.some((r) => {
    try { return inside(cwd, r) && inside(real, fs.realpathSync.native(r)); } catch { return false; }
  });
}

const routes = {
  'GET /api/ping': () => ({ ok: true, app: 'claude-sessions', version: pkg.version }),
  'GET /api/state': () => snapshot(),

  'POST /api/focus': async (b) => {
    const s = live.find((x) => x.sessionId === b.sessionId);
    if (!s) throw fail(404, 'that session is not open');
    if (TEST_MODE) return { ok: true, test: true };
    const r = await terminal.focus(s.pid, s.title);
    if (!r.ok) throw fail(500, r.error || 'could not find the window');
    return r;
  },

  // Reopen a closed or past session. Default is an in-app terminal; where:'terminal' uses Windows Terminal.
  'POST /api/resume': async (b) => {
    if (!sessions.UUID_RE.test(String(b.sessionId))) throw fail(400, 'bad session id');
    if (live.some((x) => x.sessionId === b.sessionId)) throw fail(409, 'already open');
    const cwd = cwdForResume(b.sessionId);
    if (b.where === 'terminal') {
      const args = terminal.claudeTabArgs(cwd, b.sessionId); // validates before anything runs
      if (TEST_MODE) return { ok: true, test: true, args };
      terminal.resume(cwd, b.sessionId);
      log(`reopened ${b.sessionId} in Windows Terminal, ${cwd}`);
      return { ok: true };
    }
    return startTerminal(cwd, b.sessionId, b);
  },

  // projectId: the new chat joins that project as soon as Claude gives it a session id (claimProjects).
  'POST /api/new': async (b) => {
    if (!knownFolder(b.cwd)) throw fail(400, 'pick a folder from the list');
    const pid = b.projectId || null;
    if (pid && !store.state.projects.some((p) => p.id === pid)) throw fail(404, 'no such project');
    if (b.where === 'terminal') {
      const args = terminal.claudeTabArgs(b.cwd);
      if (TEST_MODE) return { ok: true, test: true, args };
      terminal.newSession(b.cwd);
      return { ok: true };
    }
    const r = await startTerminal(b.cwd, undefined, b);
    if (pid) { store.state.termProject[r.id] = pid; store.save(); }
    return r;
  },

  // Bring a Windows Terminal session into the app: end it there, resume it here.
  // Only while idle, so no running work or open permission prompt is cut off.
  // Ends any open session: one in the app through the host, one in Windows Terminal (or Terminal) by its process.
  'POST /api/session/end': async (b) => {
    await endSession(String(b.sessionId));
    return { ok: true };
  },

  // archived / hidden: true or false. Archiving an open session ends it first.
  'POST /api/session/mark': async (b) => {
    const id = String(b.sessionId);
    if (!sessions.UUID_RE.test(id)) throw fail(400, 'bad session id');
    if (b.archived === true && live.some((x) => x.sessionId === id)) await endSession(id);
    for (const k of ['archived', 'hidden']) {
      if (b[k] === true) store.state[k][id] = Date.now();
      else if (b[k] === false) delete store.state[k][id];
    }
    if (b.archived === true) delete store.state.hidden[id];
    store.save();
    historyCache.at = 0;
    return { ok: true };
  },

  // Pinned chats never sleep by themselves (idle timer or "sleep all idle"); putting one
  // to sleep by hand still works.
  'POST /api/session/pin': async (b) => {
    const id = String(b.sessionId);
    if (!sessions.UUID_RE.test(id)) throw fail(400, 'bad session id');
    if (b.pinned === false) delete store.state.pinned[id];
    else {
      if (Object.keys(store.state.pinned).length >= 500) throw fail(400, 'that is a lot of pins; unpin some first');
      store.state.pinned[id] = Date.now();
    }
    store.save();
    return { ok: true, pinned: !!store.state.pinned[id] };
  },

  // Pause = Esc, which stops what Claude is doing; the session stays open. Continue types "continue".
  'POST /api/term/pause': async (b) => {
    const t = termOf(b.id);
    if (t.exited) throw fail(409, 'that session has ended');
    await host.request({ t: 'input', id: t.id, data: '\x1b' });
    pausedTerms.add(t.id);
    log(`terminal ${t.id} paused`);
    return { ok: true };
  },

  'POST /api/term/continue': async (b) => {
    const t = termOf(b.id);
    if (t.exited) throw fail(409, 'that session has ended');
    pausedTerms.delete(t.id);
    await host.request({ t: 'input', id: t.id, data: 'continue' });
    await new Promise((r) => setTimeout(r, 150));
    await host.request({ t: 'input', id: t.id, data: '\r' });
    return { ok: true };
  },

  'POST /api/move': async (b) => {
    const s = live.find((x) => x.sessionId === b.sessionId);
    if (!s) throw fail(404, 'that session is not open');
    if (appTerminals().some((t) => t.pid === s.pid && !t.exited)) throw fail(409, 'already in the app');
    if (s.status !== 'idle') throw fail(409, 'wait until it is idle, then move it');
    await endOutside(s);
    log(`moving ${s.sessionId} from Windows Terminal into the app`);
    return startTerminal(s.cwd, s.sessionId, b);
  },

  'POST /api/term/input': async (b) => {
    const t = termOf(b.id);
    if (typeof b.data !== 'string') throw fail(400, 'data must be text');
    if (t.exited) throw fail(409, 'that session has ended');
    await host.request({ t: 'input', id: t.id, data: b.data });
    pausedTerms.delete(t.id);
    // Someone is at the keyboard: the group's count of agent messages in a row starts over.
    const g = teams.groupOf(store.state.groups, t.id);
    if (g && g.run && !g.paused) g.run = 0;
    return { ok: true };
  },

  // An image for the prompt (pasted, dropped or picked, also from a phone): saved
  // under data/images and its path pasted into the prompt, which Claude Code turns
  // into an attached image the same way as a file dragged onto a terminal.
  'POST /api/term/image': async (b) => {
    const t = termOf(b.id);
    if (t.exited) throw fail(409, 'that session has ended');
    const buf = Buffer.from(typeof b.data === 'string' ? b.data : '', 'base64');
    const ext = imageType(buf);
    if (!ext) throw fail(400, 'only PNG, JPEG, GIF and WebP images can be added');
    if (buf.length > MAX_IMAGE) throw fail(413, `images up to ${MAX_IMAGE / 1048576} MB`);
    fs.mkdirSync(IMAGE_DIR, { recursive: true });
    const file = newImageFile(ext);
    fs.writeFileSync(file, buf);
    await pasteFiles(t, [file]);
    log(`image ${path.basename(file)} (${buf.length} bytes) added to terminal ${t.id}`);
    return { ok: true, path: file };
  },

  // A screenshot the browser could not hand over: the server reads the clipboard (PC only).
  'POST /api/term/clipboard-image': async (b) => {
    const t = termOf(b.id);
    if (t.exited) throw fail(409, 'that session has ended');
    fs.mkdirSync(IMAGE_DIR, { recursive: true });
    const file = newImageFile('png');
    const got = TEST_MODE && process.env.CS_TEST_CLIPBOARD
      ? (fs.copyFileSync(process.env.CS_TEST_CLIPBOARD, file), { image: true })
      : await clipboard.readImage(file);
    let files = [];
    if (got.image && fs.existsSync(file)) {
      const st = fs.statSync(file);
      if (st.size > MAX_IMAGE) { fs.unlinkSync(file); throw fail(413, `images up to ${MAX_IMAGE / 1048576} MB`); }
      files = [file];
    } else if (got.files) {
      files = got.files.filter((f) => fs.existsSync(f));
    }
    if (!files.length) throw fail(404, 'there is no picture on the clipboard');
    await pasteFiles(t, files);
    log(`clipboard: ${files.length} image(s) added to terminal ${t.id}`);
    return { ok: true, paths: files };
  },

  // ---- groups
  'POST /api/groups/save': async (b) => {
    const p = checkGroupBody(b);
    let g = b.id ? store.state.groups.find((x) => x.id === b.id) : null;
    if (b.id && !g) throw fail(404, 'no such group');
    if (!g && store.state.groups.length >= 30) throw fail(400, 'that is a lot of groups; delete one first');
    // New sessions first, so a failed start changes nothing.
    const members = [];
    for (const m of p.members) {
      if (m.cwd) {
        const r = await startTerminal(m.cwd, undefined, b);
        members.push({ tid: r.id, sid: null, role: m.role });
      } else {
        const old = g && g.members.find((x) => x.tid === m.tid);
        const known = appTerminals().find((t) => t.id === m.tid);
        members.push({ tid: m.tid, sid: (known && known.sessionId) || (old && old.sid) || null, role: m.role });
      }
    }
    // A session is in one group at a time.
    for (const o of store.state.groups) if (o !== g) o.members = o.members.filter((x) => !members.some((m) => m.tid === x.tid));
    if (!g) {
      g = { id: crypto.randomUUID(), paused: false, run: 0 };
      store.state.groups.push(g);
    }
    if (!g.members || g.members.length !== members.length) Object.assign(g, { sizes: members.map(() => 1), grid: null, boxes: null });
    Object.assign(g, { name: p.name, projectId: p.projectId, layout: p.layout, members });
    store.save();
    log(`group ${g.name} saved with ${members.length} sessions`);
    return { ok: true, id: g.id, started: members.filter((m, i) => p.members[i].cwd).map((m) => m.tid) };
  },

  // Takes one session out of its group. The session keeps running; the others keep their
  // layout. A group left with nobody in it goes too.
  'POST /api/groups/leave': async (b) => {
    const g = store.state.groups.find((x) => x.id === b.id);
    if (!g) throw fail(404, 'no such group');
    const i = g.members.findIndex((m) => m.tid === b.tid);
    if (i < 0) throw fail(404, 'that session is not in this group');
    const [gone] = g.members.splice(i, 1);
    const n = g.members.length;
    store.state.teamMsgs = store.state.teamMsgs.filter((m) => !(m.gid === g.id && m.to === gone.tid && !m.deliveredAt));
    if (!n) {
      store.state.groups = store.state.groups.filter((x) => x !== g);
      store.state.teamMsgs = store.state.teamMsgs.filter((m) => m.gid !== g.id);
    } else {
      if (Array.isArray(g.sizes) && g.sizes.length === n + 1) g.sizes.splice(i, 1); else g.sizes = g.members.map(() => 1);
      if (Array.isArray(g.boxes) && g.boxes.length === n + 1) g.boxes.splice(i, 1); else g.boxes = null;
    }
    store.save();
    log(`group ${g.name}: ${gone.role} taken out${n ? '' : '; nobody left, group removed'}`);
    return { ok: true, removedGroup: !n };
  },

  'POST /api/groups/delete': async (b) => {
    if (!store.state.groups.some((g) => g.id === b.id)) throw fail(404, 'no such group');
    store.state.groups = store.state.groups.filter((g) => g.id !== b.id);
    store.state.teamMsgs = store.state.teamMsgs.filter((m) => m.gid !== b.id);
    store.save();
    return { ok: true };
  },

  // Order of the panes (dragged around), their sizes and the layout.
  'POST /api/groups/layout': async (b) => {
    const g = store.state.groups.find((x) => x.id === b.id);
    if (!g) throw fail(404, 'no such group');
    if (b.layout !== undefined) {
      if (!teams.LAYOUTS.includes(b.layout)) throw fail(400, 'layout must be cols, rows, grid or free');
      g.layout = b.layout;
    }
    if (Array.isArray(b.order)) {
      if (b.order.length !== g.members.length || !g.members.every((m) => b.order.includes(m.tid))) throw fail(400, 'order must list every session of the group');
      const was = g.members.map((m) => m.tid);
      g.members.sort((x, y) => b.order.indexOf(x.tid) - b.order.indexOf(y.tid));
      if (g.boxes && g.boxes.length === was.length) g.boxes = g.members.map((m) => g.boxes[was.indexOf(m.tid)]);
    }
    if (Array.isArray(b.sizes)) {
      if (b.sizes.length !== g.members.length || !b.sizes.every((n) => typeof n === 'number' && n >= 0.1 && n <= 10)) throw fail(400, 'bad sizes');
      g.sizes = b.sizes.map((n) => Math.round(n * 1000) / 1000);
    }
    const frac = (n, lo = 0, hi = 1) => typeof n === 'number' && Number.isFinite(n) && n >= lo && n <= hi;
    const round = (n) => Math.round(n * 10000) / 10000;
    // Grid: how many across, and the share of each column and row.
    if (b.grid !== undefined) {
      const gr = b.grid;
      if (gr !== null && (!gr || typeof gr !== 'object' || !Number.isInteger(gr.across) || gr.across < 1 || gr.across > 4
        || !Array.isArray(gr.cols) || !Array.isArray(gr.rows) || gr.cols.length > 4 || gr.rows.length > 9
        || ![...gr.cols, ...gr.rows].every((n) => frac(n, 0.02, 1)))) throw fail(400, 'bad grid');
      g.grid = gr && { across: gr.across, cols: gr.cols.map(round), rows: gr.rows.map(round) };
    }
    // Free: where each pane sits, as shares of the area: { x, y, w, h } in the order of the members.
    if (b.boxes !== undefined) {
      if (b.boxes !== null && (!Array.isArray(b.boxes) || b.boxes.length !== g.members.length
        || !b.boxes.every((x) => x && frac(x.x) && frac(x.y) && frac(x.w, 0.05) && frac(x.h, 0.05)))) throw fail(400, 'bad pane boxes');
      g.boxes = b.boxes && b.boxes.map((x) => ({ x: round(x.x), y: round(x.y), w: round(x.w), h: round(x.h) }));
    }
    store.save();
    return { ok: true };
  },

  // Passes the last reply of one member to another, as if the user had pasted it there.
  'POST /api/groups/handoff': async (b) => {
    const g = store.state.groups.find((x) => x.id === b.id);
    if (!g) throw fail(404, 'no such group');
    const from = g.members.find((m) => m.tid === b.from);
    const to = g.members.find((m) => m.tid === b.to);
    if (!from || !to || from === to) throw fail(400, 'pick two different sessions of the group');
    const file = from.sid && sessions.findTranscript(CLAUDE_DIR, from.sid);
    const text = file && teams.lastReply(file);
    if (!text) throw fail(409, `${from.role} has not written a reply yet`);
    queueMessages(g, from, [to], text, 'handoff');
    return { ok: true };
  },

  'POST /api/groups/continue': async (b) => {
    const g = store.state.groups.find((x) => x.id === b.id);
    if (!g) throw fail(404, 'no such group');
    g.paused = false;
    g.run = 0;
    store.save();
    deliver(appTerminals()).catch((e) => log(`team delivery: ${e.stack || e}`));
    return { ok: true };
  },

  // A session started before team talk was on has no team tools: restart it (same conversation) with them.
  'POST /api/groups/connect': async (b) => {
    const t = termOf(String(b.tid));
    const g = teams.groupOf(store.state.groups, t.id);
    const s = liveOfTerm(t);
    if (!g || !s) throw fail(404, 'that session is not running in a group');
    if (store.state.settings.teamTalk === false) throw fail(400, 'turn on messages between sessions in Settings first');
    if (s.status !== 'idle') throw fail(409, 'wait until it is idle, then connect it');
    await host.request({ t: 'kill', id: t.id });
    if (!(await processGone(s.pid, 8000))) throw fail(500, 'the session did not stop');
    const r = await startTerminal(t.cwd, s.sessionId, b);
    const m = g.members.find((x) => x.tid === t.id);
    if (m) { m.tid = r.id; m.sid = s.sessionId; }
    store.save();
    host.request({ t: 'forget', id: t.id }).catch(() => {});
    log(`group ${g.name}: ${m ? m.role : t.id} restarted with team tools`);
    return { ok: true, id: r.id };
  },

  // Right-click > Link to chat: { tid or sessionId } of the chat, and other: { tid or sessionId }.
  'POST /api/link': async (b) => {
    const ref = (x) => (x && x.tid ? { tid: x.tid } : { sessionId: x && x.sessionId });
    const r = await linkChats(ref(b), ref(b.other));
    return { ok: true, id: r.group.id, name: r.group.name, already: !!r.already };
  },

  // ---- the team MCP server of each session (scripts/team-mcp.js); handle() keeps these off the phone
  'POST /api/team/info': async (b, url, req) => ({ text: teamInfo(teamCaller(req)) }),

  // /handoff: which chats work on a topic.
  'POST /api/team/find': async (b, url, req) => {
    const tid = teamCaller(req);
    const topic = String(b.topic || '').trim().slice(0, 200);
    if (!topic) throw fail(400, 'Say what the chat works on, for example "pocketz android app".');
    await chatIndex.refresh(3000);
    const me = appTerminals().find((t) => t.id === tid);
    const list = findChats(topic, me && me.sessionId);
    if (!list.length) return { text: `No chat mentions "${topic}".` };
    const day = (t) => (t ? new Date(t).toISOString().slice(0, 10) : 'unknown');
    return { text: `Chats about "${topic}", best match first. Pass the id to link_chat.\n` + list.map((c, i) =>
      `${i + 1}. "${c.name}" id ${c.sessionId}${c.project ? `, project ${c.project}` : ''}, folder ${c.cwd || 'unknown'}, last active ${day(c.when)}, ${c.state}${c.sample ? `\n   says: ${c.sample.replace(/\s+/g, ' ').slice(0, 160)}` : ''}`).join('\n') };
  },

  // /link <chat name or id>: links the calling chat with that chat.
  'POST /api/team/link': async (b, url, req) => {
    const tid = teamCaller(req);
    if (sessions.UUID_RE.test(String(b.chat || '').trim())) {
      const sid = String(b.chat).trim();
      if (!sessions.findTranscript(CLAUDE_DIR, sid) && !store.state.closed.some((c) => c.sessionId === sid)) throw fail(404, 'No chat has that id.');
      const r = await linkChats({ tid }, { sessionId: sid });
      const me = r.group.members.find((m) => m.tid === tid);
      const mates = r.group.members.filter((m) => m.tid !== tid).map((m) => `"${m.role}"`).join(', ');
      return { text: `${r.already ? 'Already linked' : 'Linked'}: group "${r.group.name}". You are "${me.role}"; message ${mates} with send_message.` };
    }
    const list = linkCandidates(tid);
    const found = findChat(list, b.chat);
    const names = (xs) => xs.slice(0, 15).map((c) => `- ${c.name}${c.open ? '' : ' (closed; linking reopens it)'}`).join('\n');
    if (!String(b.chat || '').trim()) throw fail(400, `Say which chat to link. Chats:\n${names(list) || 'none'}`);
    if (!found.length) throw fail(404, `No chat is called "${b.chat}". Chats:\n${names(list) || 'none'}`);
    if (found.length > 1) throw fail(409, `Several chats match "${b.chat}":\n${names(found)}\nAsk the user which one.`);
    const r = await linkChats({ tid }, found[0].ref);
    const me = r.group.members.find((m) => m.tid === tid);
    const mates = r.group.members.filter((m) => m.tid !== tid).map((m) => `"${m.role}"`).join(', ');
    return { text: `${r.already ? 'Already linked' : 'Linked'}: group "${r.group.name}". You are "${me.role}"; message ${mates} with send_message.` +
      (store.state.settings.teamTalk === false ? ' Messages between chats are off in Settings, so nothing can be sent until the user turns them on.' : '') };
  },

  'POST /api/team/send': async (b, url, req) => {
    const tid = teamCaller(req);
    const g = teams.groupOf(store.state.groups, tid);
    if (!g) throw fail(409, 'You are not in a group, so there is nobody to message.');
    const text = String(b.message || '').trim();
    if (!text) throw fail(400, 'The message is empty.');
    if (text.length > teams.MSG_MAX) throw fail(400, `The message is too long (over ${teams.MSG_MAX} characters). Put the details in a file and send its path.`);
    const to = teams.recipients(g, tid, b.to);
    if (!to.length) throw fail(400, `Nobody in group "${g.name}" is called "${b.to}". Teammates: ${g.members.filter((m) => m.tid !== tid).map((m) => m.role).join(', ') || 'none'}.`);
    queueMessages(g, g.members.find((m) => m.tid === tid), to, text, 'agent');
    const names = to.map((m) => m.role).join(', ');
    return { text: g.paused
      ? `Saved for ${names}, but messages in this group are paused until the user lets them continue.`
      : `Sent to ${names}. It arrives as a prompt once ${to.length > 1 ? 'each one is' : 'it is'} idle. Its answer, if any, comes back to you the same way.` };
  },

  'POST /api/term/resize': async (b) => {
    const t = termOf(b.id);
    if (!Number.isInteger(b.cols) || !Number.isInteger(b.rows)) throw fail(400, 'cols and rows must be whole numbers');
    await host.request({ t: 'resize', id: t.id, cols: b.cols, rows: b.rows });
    return { ok: true };
  },

  'POST /api/term/kill': async (b) => {
    const t = termOf(b.id);
    await host.request({ t: 'kill', id: t.id });
    log(`terminal ${t.id} ended from the dashboard`);
    return { ok: true };
  },

  'POST /api/term/forget': async (b) => {
    const t = termOf(b.id);
    await host.request({ t: 'forget', id: t.id });
    host.sessions.delete(t.id);
    return { ok: true };
  },

  // Takes a terminal off the In this app list, ending it first if it still runs.
  // Its session (if Claude started one) stays under Recently closed, so it can be reopened.
  // A running one leaves the list at once and is forgotten when it has exited (host 'exit' event).
  'POST /api/term/remove': async (b) => {
    const t = termOf(b.id);
    if (removing.has(t.id)) throw fail(404, 'no such terminal');
    pausedTerms.delete(t.id);
    if (t.exited) await forgetTerm(t.id);
    else {
      removing.add(t.id);
      await host.request({ t: 'kill', id: t.id });
    }
    log(`terminal ${t.id} removed from the list`);
    return { ok: true };
  },

  // Sleep one chat (sessionId), or every idle chat in the app now (all: true). The conversation is kept.
  'POST /api/sleep': async (b) => {
    const now = Date.now();
    if (b.all === true) {
      const list = sleepable(now, 0);
      for (const { t, s } of list) await sleepTerm(t, s, 'by hand');
      return { ok: true, count: list.length };
    }
    if (!sessions.UUID_RE.test(String(b.sessionId))) throw fail(400, 'bad session id');
    const s = live.find((x) => x.sessionId === b.sessionId);
    const t = s && host.list().find((x) => x.pid === s.pid && !x.exited && !removing.has(x.id));
    if (!t) throw fail(404, 'that chat is not running in this app');
    if (s.status !== 'idle') throw fail(409, 'wait until it is idle, then put it to sleep');
    await sleepTerm(t, s, 'by hand');
    return { ok: true, count: 1 };
  },

  // Notifications. A phone's push subscription belongs to the paired device making the request.
  'GET /api/push': (b, url, req) => {
    const d = remote.check(req.headers.cookie);
    return { key: push.publicKey(), on: !!d && push.has(d.id) };
  },
  'POST /api/push/subscribe': (b, url, req) => {
    const d = remote.check(req.headers.cookie);
    if (!d) throw fail(403, 'only a paired phone turns on push here');
    push.subscribe(d.id, b.subscription);
    log(`push on for ${d.name}`);
    return { ok: true };
  },
  // A phone turns off its own; the PC can turn off any (deviceId) or all.
  'POST /api/push/unsubscribe': (b, url, req) => {
    const d = remote.check(req.headers.cookie);
    const id = d ? d.id : String(b.deviceId || '');
    if (!d && id !== 'all' && !/^[0-9a-f]{12}$/.test(id)) throw fail(400, 'bad device id');
    push.unsubscribe(id);
    return { ok: true };
  },
  'POST /api/notify/test': () => {
    notify('test', null);
    return { ok: true, phones: push.subs.length };
  },

  'POST /api/rename': async (b) => {
    if (!sessions.UUID_RE.test(String(b.sessionId))) throw fail(400, 'bad session id');
    const name = String(b.name || '').trim().slice(0, 80);
    if (name) store.state.nicknames[b.sessionId] = name;
    else delete store.state.nicknames[b.sessionId];
    store.save();
    return { ok: true };
  },

  'POST /api/closed/dismiss': async (b) => {
    store.state.closed = store.state.closed.filter((c) => c.sessionId !== b.sessionId);
    store.save();
    return { ok: true };
  },

  // ---- projects
  'POST /api/projects/save': async (b) => {
    const p = checkProject(b);
    if (b.id) {
      const old = store.state.projects.find((x) => x.id === b.id);
      if (!old) throw fail(404, 'no such project');
      Object.assign(old, p);
    } else {
      if (store.state.projects.length >= 50) throw fail(400, 'that is a lot of projects; delete one first');
      store.state.projects.push({ id: crypto.randomUUID(), ...p });
    }
    store.save();
    skillsCache.clear();
    return { ok: true, id: b.id || store.state.projects[store.state.projects.length - 1].id };
  },

  'GET /api/guidelines': (b, url) => readGuide(guideFolder(url.searchParams.get('dir'))),

  // mtime is what the editor loaded, so a change made meanwhile (Claude edits CLAUDE.md too) is not lost.
  'POST /api/guidelines': async (b) => {
    const dir = guideFolder(b.dir);
    if (typeof b.text !== 'string' || b.text.length > 100000) throw fail(400, 'the guidelines must be text, at most 100,000 characters');
    const now = readGuide(dir);
    if (Number(b.mtime || 0) !== now.mtime) throw fail(409, 'CLAUDE.md changed since you opened it; close and open Guidelines again to see the new text');
    if (!now.exists && !b.text.trim()) return now;
    const crlf = now.exists && fs.readFileSync(now.file, 'utf8').includes('\r\n');
    let text = b.text.replace(/\r\n/g, '\n');
    if (text && !text.endsWith('\n')) text += '\n';
    const tmp = now.file + '.cs-tmp';
    fs.writeFileSync(tmp, crlf ? text.replace(/\n/g, '\r\n') : text);
    fs.renameSync(tmp, now.file);
    log(`guidelines saved in ${now.file}`);
    return readGuide(dir);
  },

  'POST /api/projects/delete': async (b) => {
    if (!store.state.projects.some((p) => p.id === b.id)) throw fail(404, 'no such project');
    store.state.projects = store.state.projects.filter((p) => p.id !== b.id);
    for (const [sid, pid] of Object.entries(store.state.assign)) if (pid === b.id) delete store.state.assign[sid];
    store.save();
    return { ok: true };
  },

  // sessionId or sessionIds (many at once); projectId: a project, 'none' (keep
  // them out of every project), or null (their folder decides again)
  'POST /api/projects/assign': async (b) => {
    const ids = Array.isArray(b.sessionIds) ? b.sessionIds : [b.sessionId];
    if (!ids.length || ids.length > 1000 || !ids.every((id) => sessions.UUID_RE.test(String(id)))) throw fail(400, 'bad session id');
    const clear = b.projectId === null || b.projectId === undefined;
    if (!clear && b.projectId !== 'none' && !store.state.projects.some((p) => p.id === b.projectId)) throw fail(404, 'no such project');
    for (const id of ids) {
      if (clear) delete store.state.assign[id];
      else store.state.assign[id] = b.projectId;
    }
    store.save();
    allCache.clear();
    return { ok: true, count: ids.length };
  },

  // Every session there is (open, closed and every saved transcript), for picking ones to put in a project.
  'GET /api/sessions/all': async () => {
    const nick = store.state.nicknames;
    const liveIds = new Set(live.map((s) => s.sessionId));
    const closed = store.state.closed.filter((c) => !liveIds.has(c.sessionId));
    const seen = new Set([...liveIds, ...closed.map((c) => c.sessionId)]);
    const past = (await allCache()).filter((h) => !seen.has(h.sessionId));
    const row = (s, state) => ({
      sessionId: s.sessionId, state, cwd: s.cwd, title: s.title || null, firstPrompt: s.firstPrompt || null, lastPrompt: s.lastPrompt || null,
      nickname: nick[s.sessionId] || null, when: state === 'open' ? s.lastActivity || s.startedAt : state === 'closed' ? s.closedAt : s.lastActivity,
      project: projectOf(store.state, s), picked: store.state.assign[s.sessionId] || null,
    });
    return { sessions: [...live.map((s) => row(s, 'open')), ...closed.map((s) => row(s, 'closed')), ...past.map((s) => row(s, 'past'))] };
  },

  // ---- wiki, skills, context, plan usage
  // File and folder paths in a line of terminal text, so they can be clicked (PC only).
  'POST /api/paths/find': (b) => {
    const cwd = typeof b.cwd === 'string' && path.isAbsolute(b.cwd) ? b.cwd : null;
    return { links: paths.findPaths(typeof b.line === 'string' ? b.line : '', cwd) };
  },

  // Opens a path's folder in Explorer (Finder on a Mac), the file picked out (PC only).
  'POST /api/paths/open': (b) => {
    const cwd = typeof b.cwd === 'string' && path.isAbsolute(b.cwd) ? b.cwd : null;
    const full = typeof b.path === 'string' && b.path.length < 1000 ? paths.resolve(b.path, cwd) : null;
    if (!full || !fs.existsSync(full)) throw fail(404, 'that file or folder is not there');
    if (TEST_MODE) return { ok: true, test: true, path: full };
    paths.reveal(full);
    return { ok: true, path: full };
  },

  // Image files in a line of terminal text, for the picture viewer (the phone too).
  'POST /api/images/find': (b) => {
    const cwd = typeof b.cwd === 'string' && path.isAbsolute(b.cwd) ? b.cwd : null;
    const line = typeof b.line === 'string' ? b.line : '';
    return { links: paths.findPaths(line, cwd).filter((l) => paths.imageType(line.substr(l.start, l.len))) };
  },

  // Opens a web link in the default browser (PC only, like every /api/paths/ call).
  'POST /api/paths/url': (b) => {
    const href = paths.webUrl(b.url);
    if (!href) throw fail(400, 'that is not a web link');
    if (!TEST_MODE) paths.openUrl(href);
    return { ok: true, url: href };
  },

  // The folders inside one a new chat may start in, for the project page's folder picker.
  'GET /api/folders': (b, url) => {
    const dir = url.searchParams.get('dir') || '';
    if (!knownFolder(dir)) throw fail(400, 'pick a folder from the list');
    let ents;
    try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch { throw fail(404, 'that folder cannot be read'); }
    const subs = ents.filter((d) => d.isDirectory() && !/^[.$]|^node_modules$/i.test(d.name))
      .map((d) => d.name).sort((x, y) => x.localeCompare(y, undefined, { sensitivity: 'base' })).slice(0, 300)
      .map((name) => ({ name, path: path.join(dir, name) }));
    return { dir, subs };
  },

  // ---- search every chat, and the pages chats made
  'GET /api/search': async (b, url) => {
    const q = String(url.searchParams.get('q') || '').trim().slice(0, 200);
    const t0 = Date.now();
    await chatIndex.refresh(3000);
    const results = q ? chatIndex.search(q, { limit: 40, titleOf: chatTitle }) : [];
    return { q, results, chats: chatIndex.files.size, ms: Date.now() - t0 };
  },

  'GET /api/apps': () => appsBoard(),

  'GET /api/pages': async () => {
    await chatIndex.refresh(3000);
    const hidden = store.state.pagesHidden || {};
    return { pages: chatIndex.pages().map((p) => ({ ...p, hidden: !!hidden[p.id], chat: p.sessionId ? chatTitle(p.sessionId) : null })) };
  },

  'POST /api/pages/hide': (b) => {
    const id = String(b.id || '');
    if (!/^[0-9a-f]{12}$/.test(id)) throw fail(400, 'bad page id');
    const hidden = store.state.pagesHidden || (store.state.pagesHidden = {});
    if (b.hidden === false) delete hidden[id];
    else {
      hidden[id] = Date.now();
      const ids = Object.keys(hidden);
      if (ids.length > 1000) for (const old of ids.sort((x, y) => hidden[x] - hidden[y]).slice(0, ids.length - 1000)) delete hidden[old];
    }
    store.save();
    return { ok: true };
  },

  // A page saved on this PC: opens in the default browser, or its folder in Explorer (PC only, like every /api/paths/ call).
  'POST /api/paths/page': (b) => {
    const p = chatIndex.pages().find((x) => x.id === b.id && x.file);
    if (!p || !fs.existsSync(p.file)) throw fail(404, 'that page is not on this PC any more');
    const how = b.how === 'folder' ? 'folder' : 'open';
    if (TEST_MODE) return { ok: true, test: true, how, path: p.file };
    if (how === 'folder') paths.reveal(p.file); else paths.openFile(p.file);
    return { ok: true, how, path: p.file };
  },

  'GET /api/wiki': async (b, url) => {
    if (url.searchParams.get('fresh')) wikiCache.clear();
    return { groups: await wikiCache() };
  },

  'GET /api/skills': async () => ({ skills: (await skillsCache()).map(({ file, ...s }) => ({ ...s, where: library.home(file) })) }),

  'GET /api/skills/file': async (b, url) => {
    const s = (await skillsCache()).find((x) => x.id === url.searchParams.get('id'));
    if (!s) throw fail(404, 'no such skill');
    let text;
    try { text = fs.readFileSync(s.file, 'utf8'); } catch { throw fail(404, 'the file is gone'); }
    return { id: s.id, text: library.frontmatter(text).body, where: library.home(s.file) };
  },

  'GET /api/context': async (b, url) => {
    const id = url.searchParams.get('id');
    if (id) {
      if (!sessions.UUID_RE.test(id)) throw fail(400, 'bad session id');
      const s = live.find((x) => x.sessionId === id) || sessions.lookup(CLAUDE_DIR, id);
      if (!s) throw fail(404, 'no such session');
      return { sessions: [contextOf(s)] };
    }
    return { sessions: live.map(contextOf) };
  },

  'POST /api/usage/statusline': async (b) => {
    if (b.on) usage.enableStatusLine(CLAUDE_DIR, DATA_DIR, APP_DIR);
    else usage.disableStatusLine(CLAUDE_DIR);
    log(`status line ${b.on ? 'turned on' : 'turned off'}`);
    return usage.planUsage(CLAUDE_DIR, DATA_DIR);
  },

  'POST /api/settings': async (b) => {
    if (Array.isArray(b.wikiDirs)) {
      const dirs = b.wikiDirs.map((d) => String(d).trim()).filter(Boolean).slice(0, 5);
      if (dirs.some((d) => !path.isAbsolute(d))) throw fail(400, 'wiki folders must be full paths');
      store.state.settings.wikiDirs = dirs;
      wikiCache.clear();
    }
    if (b.theme !== undefined) {
      if (!['system', 'dark', 'light', 'nightcity', 'netrunner'].includes(b.theme)) throw fail(400, 'theme must be system, dark, light, nightcity or netrunner');
      store.state.settings.theme = b.theme;
    }
    if (b.terminal !== undefined) store.state.settings.terminal = checkTerminalLook(b.terminal);
    if (typeof b.autoUpdate === 'boolean') store.state.settings.autoUpdate = b.autoUpdate;
    if (typeof b.teamTalk === 'boolean') store.state.settings.teamTalk = b.teamTalk;
    if (typeof b.autoTrust === 'boolean') store.state.settings.autoTrust = b.autoTrust;
    for (const k of ['notifyDone', 'notifyWaiting', 'notifyPc', 'keepToProject']) if (typeof b[k] === 'boolean') store.state.settings[k] = b[k];
    if (b.quickKeys !== undefined) store.state.settings.quickKeys = checkQuickKeys(b.quickKeys);
    // The order chats were dragged into in the sidebar: session ids, first on top.
    if (b.sideOrder !== undefined) {
      if (!Array.isArray(b.sideOrder)) throw fail(400, 'sideOrder must be a list of session ids');
      store.state.settings.sideOrder = [...new Set(b.sideOrder.map(String).filter((x) => /^[\w-]{8,64}$/.test(x)))].slice(0, 300);
    }
    if (b.sleepAfter !== undefined) {
      if (!SLEEP_CHOICES.includes(b.sleepAfter)) throw fail(400, 'sleepAfter must be one of ' + SLEEP_CHOICES.join(', ') + ' minutes');
      store.state.settings.sleepAfter = b.sleepAfter;
    }
    if (typeof b.startWithWindows === 'boolean' && !TEST_MODE) await startup.setEnabled(b.startWithWindows);
    store.save();
    return snapshot().settings;
  },

  'POST /api/update/check': () => checkForUpdate(),

  // What changed since `from` in the running version, for the window shown after an update.
  'GET /api/update/notes': async (_b, url) => {
    const from = String(url.searchParams.get('from') || '');
    if (!updater.parseVersion(from)) throw fail(400, 'bad version');
    return { current: pkg.version, notes: await updater.notes(APP_DIR, from, null).then((n) => n.filter((x) => updater.compare(x.version, pkg.version) <= 0)) };
  },

  // The page asks on every load: Edge puts its own taskbar app ID back on a reload,
  // which drops the window under a plain browser icon.
  'POST /api/window-icon': () => {
    if (TEST_MODE || !platform.WIN) return { ok: true, skipped: true };
    if (Date.now() - lastWindowIcon > 3000) {
      lastWindowIcon = Date.now();
      giveWindowIcon(APP_DIR);
    }
    return { ok: true };
  },

  'POST /api/update/install': async () => {
    const u = updateStatus();
    if (!u.available) throw fail(400, 'no update available');
    if (TEST_MODE) return { ok: true, test: true };
    await installUpdate(u.latest);
    return { ok: true, restarting: true };
  },

  // Phone access. handle() answers these on the PC only, never over the tailnet.
  'GET /api/remote': () => remoteInfo(),

  'POST /api/remote': async (b) => {
    if (typeof b.enabled !== 'boolean') throw fail(400, 'enabled must be true or false');
    store.state.settings.remote = b.enabled;
    if (!b.enabled) remote.pending = null;
    store.save();
    log(`phone access turned ${b.enabled ? 'on' : 'off'}`);
    await syncRemote();
    return remoteInfo();
  },

  'POST /api/remote/https': async (b) => {
    if (typeof b.on !== 'boolean') throw fail(400, 'on must be true or false');
    if (b.on && !store.state.settings.remote) throw fail(400, 'turn on phone access first');
    if (TEST_MODE) return remoteInfo();
    const t = await tailscale(0);
    if (!t.running || !t.dns) throw fail(400, 'Tailscale is not connected on this PC');
    const r = b.on
      ? await tsCli(['serve', '--bg', '--yes', '--https=443', `http://127.0.0.1:${PORT}`], 20000)
      : await tsCli(['serve', '--https=443', 'off'], 10000);
    httpsCache.at = 0;
    const info = await remoteInfo();
    log(`phone HTTPS ${b.on ? 'on' : 'off'} requested: ${info.https.on ? 'on' : 'off'}${r.ok ? '' : ` (${r.out.trim().slice(0, 200)})`}`);
    if (b.on && !info.https.on) {
      // Most often the tailnet has HTTPS certificates switched off; Tailscale prints where to switch them on.
      const link = (r.out.match(/https:\/\/login\.tailscale\.com\/\S+/) || [])[0] || null;
      info.https.enableUrl = link || 'https://login.tailscale.com/admin/dns';
      info.https.message = r.out.trim().slice(0, 300);
    }
    return info;
  },

  'POST /api/remote/code': () => {
    if (!store.state.settings.remote) throw fail(400, 'turn on phone access first');
    remote.newCode();
    return remoteInfo();
  },

  'POST /api/remote/forget': (b) => {
    const id = String(b.id || '');
    if (id !== 'all' && !/^[0-9a-f]{12}$/.test(id)) throw fail(400, 'bad device id');
    remote.forget(id);
    push.unsubscribe(id);
    // Drop open phone connections; devices that are still paired reconnect by themselves.
    if (remoteSrv && remoteSrv.closeAllConnections) remoteSrv.closeAllConnections();
    return remoteInfo();
  },
};

// ---- phone access over Tailscale ----------------------------------------------

let ts = { installed: false, running: false, ip: null, dns: null, at: 0 };
let remoteSrv = null;
let remoteBound = null;
let remoteError = null;
let remoteSyncing = false;

async function tailscale(maxAgeMs = 10000) {
  if (Date.now() - ts.at < maxAgeMs) return ts;
  const t = REMOTE_IP_OVERRIDE
    ? { installed: true, running: true, ip: REMOTE_IP_OVERRIDE, dns: process.env.CS_REMOTE_DNS || null }
    : await remoteLib.tailscaleStatus();
  ts = { ...t, at: Date.now() };
  return ts;
}

// Listens on the Tailscale address while phone access is on and Tailscale is up,
// and follows the address if it changes. Never binds to the LAN or 0.0.0.0.
async function syncRemote() {
  if (remoteSyncing) return;
  remoteSyncing = true;
  try {
    const want = !!store.state.settings.remote;
    const t = want ? await tailscale(0) : null;
    const ip = t && t.running ? t.ip : null;
    if (ip === remoteBound && (ip || !remoteSrv)) return;
    if (remoteSrv) {
      const old = remoteSrv;
      remoteSrv = null;
      remoteBound = null;
      old.close();
      if (old.closeAllConnections) old.closeAllConnections();
      log('phone access listener closed');
    }
    if (!ip) return;
    await new Promise((resolve) => {
      const srv = http.createServer((req, res) => handle(req, res, true));
      srv.once('error', (e) => {
        remoteError = e.message;
        log(`phone access could not listen on ${ip}:${PORT}: ${e.message}`);
        // Right after an update the old server can still hold the address for a moment.
        if (e.code === 'EADDRINUSE') setTimeout(syncRemote, 2000);
        resolve();
      });
      srv.listen(PORT, ip, () => {
        remoteSrv = srv;
        remoteBound = ip;
        remoteError = null;
        log(`phone access on http://${ip}:${PORT}`);
        resolve();
      });
    });
  } catch (e) {
    remoteError = e.message;
    log(`phone access: ${e.stack || e}`);
  } finally {
    remoteSyncing = false;
  }
}

// HTTPS for phones goes through Tailscale Serve (https://<pc>.<tailnet>.ts.net, a real
// certificate), which a phone needs before it offers to install the app. Only turned
// on or off from Settings on the PC.
function tsCli(args, ms) {
  return new Promise((resolve) => {
    execFile(remoteLib.tailscaleExe(), args, { timeout: ms, windowsHide: true }, (err, out, errOut) => {
      resolve({ ok: !err, out: `${out || ''}${errOut || ''}` });
    });
  });
}

let httpsCache = { at: 0, value: { on: false, url: null } };
async function httpsState(t) {
  if (REMOTE_IP_OVERRIDE || !t.dns || !t.running) return { on: false, url: null };
  if (Date.now() - httpsCache.at < 10000) return httpsCache.value;
  const r = await tsCli(['serve', 'status', '--json'], 6000);
  let on = false;
  try {
    const web = (JSON.parse(r.out || '{}').Web || {})[`${t.dns}:443`];
    const h = web && web.Handlers && web.Handlers['/'];
    on = !!h && h.Proxy === `http://127.0.0.1:${PORT}`;
  } catch { /* no serve config */ }
  httpsCache = { at: Date.now(), value: { on, url: on ? `https://${t.dns}` : null } };
  return httpsCache.value;
}

async function remoteInfo() {
  const t = await tailscale();
  return {
    https: await httpsState(t),
    enabled: !!store.state.settings.remote,
    port: PORT,
    tailscale: { installed: t.installed, running: t.running, ip: t.ip, dns: t.dns },
    listening: remoteBound,
    error: remoteBound ? null : remoteError,
    url: t.ip ? `http://${t.ip}:${PORT}` : null,
    dnsUrl: t.dns ? `http://${t.dns}:${PORT}` : null,
    code: remote.code(),
    devices: remote.list(),
  };
}

// Tailscale Serve (the HTTPS address phones can install from) hands requests to
// 127.0.0.1 with this PC's tailnet name as Host and the phone's address in
// X-Forwarded-For. Those are phone requests: they get the tailnet rules and pairing,
// never the trust a request from this PC gets.
function servedHost(req) {
  return String(req.headers.host || '').toLowerCase().replace(/:443$/, '');
}
function viaServe(req) {
  return !!ts.dns && servedHost(req) === ts.dns && req.headers['x-forwarded-for'] !== undefined;
}

// Phone requests: they must come from a tailnet address, name this PC's tailnet
// address or MagicDNS name, and stay same-origin.
function remoteGuard(req, served) {
  let h, origin;
  if (served) {
    if (!store.state.settings.remote) return 'phone access is off';
    const peer = String(req.headers['x-forwarded-for']).split(',').pop().trim();
    if (!remoteLib.isTailnetPeer(peer)) return 'not on your tailnet';
    h = servedHost(req);
    origin = `https://${h}`;
  } else {
    if (!REMOTE_IP_OVERRIDE && !remoteLib.isTailnetPeer(req.socket.remoteAddress)) return 'not on your tailnet';
    h = String(req.headers.host || '').toLowerCase();
    const names = [remoteBound, ts.dns, ts.dns && ts.dns.split('.')[0]].filter(Boolean).map((n) => `${n}:${PORT}`);
    if (!names.includes(h)) return 'bad host';
    origin = `http://${h}`;
  }
  const site = req.headers['sec-fetch-site'];
  if (req.url.startsWith('/api/') && site && site !== 'same-origin' && site !== 'none') return 'cross-site request';
  const o = req.headers.origin;
  if (o && o.toLowerCase() !== origin) return 'bad origin';
  if (req.method === 'POST' && req.headers['x-claude-sessions'] !== '1') return 'missing header';
  return null;
}

// Lax, not Strict: Chrome leaves Strict cookies off when the page is opened from
// a link in another app, which made paired phones look unpaired. Changes still
// need a same-origin POST with the app's header, so Lax opens nothing new.
function setDeviceCookie(res, token) {
  res.setHeader('Set-Cookie', `${remoteLib.COOKIE}=${token}; Path=/; Max-Age=31536000; HttpOnly; SameSite=Lax`);
}

const pairTries = [];
async function pairDevice(req, res) {
  const now = Date.now();
  while (pairTries.length && now - pairTries[0] > 60000) pairTries.shift();
  if (pairTries.length >= 10) return send(res, 429, { error: 'too many tries; wait a minute' });
  pairTries.push(now);
  try {
    const b = await readBody(req);
    const token = remote.pair(b.code, req.headers['user-agent']);
    log(`paired ${remoteLib.deviceName(req.headers['user-agent'])} from ${req.headers['x-forwarded-for'] || req.socket.remoteAddress}`);
    setDeviceCookie(res, token);
    send(res, 200, { ok: true });
  } catch (e) {
    send(res, Number.isInteger(e.code) ? e.code : 500, { error: e.message });
  }
}

// What a phone may load before it is paired: the pairing page's icon and what installing needs.
const PUBLIC_FILES = new Set(['/icon.svg', '/manifest.webmanifest', '/sw.js', '/icon-192.png', '/icon-512.png', '/icon-maskable-512.png', '/apple-touch-icon.png']);

const STATIC = {
  '/': ['index.html', 'text/html; charset=utf-8'],
  '/icon.svg': ['icon.svg', 'image/svg+xml'],
  '/manifest.webmanifest': ['manifest.webmanifest', 'application/manifest+json; charset=utf-8'],
  '/sw.js': ['sw.js', 'text/javascript; charset=utf-8'],
  '/icon-192.png': ['icon-192.png', 'image/png'],
  '/icon-512.png': ['icon-512.png', 'image/png'],
  '/icon-maskable-512.png': ['icon-maskable-512.png', 'image/png'],
  '/apple-touch-icon.png': ['apple-touch-icon.png', 'image/png'],
  '/vendor/xterm.js': ['vendor/xterm.js', 'text/javascript; charset=utf-8'],
  '/vendor/xterm.css': ['vendor/xterm.css', 'text/css; charset=utf-8'],
  '/vendor/addon-fit.js': ['vendor/addon-fit.js', 'text/javascript; charset=utf-8'],
  // The PDF builder: pdf-lib (MIT) puts pages together, pdf.js (Apache-2.0) draws them. See vendor/pdf.
  '/vendor/pdf/pdf-lib.min.js': ['vendor/pdf/pdf-lib.min.js', 'text/javascript; charset=utf-8'],
  '/vendor/pdf/pdf.min.mjs': ['vendor/pdf/pdf.min.mjs', 'text/javascript; charset=utf-8'],
  '/vendor/pdf/pdf.worker.min.mjs': ['vendor/pdf/pdf.worker.min.mjs', 'text/javascript; charset=utf-8'],
  // Fonts for the Night City and Netrunner looks (SIL Open Font License, see vendor/fonts).
  '/vendor/fonts/Orbitron-Variable.ttf': ['vendor/fonts/Orbitron-Variable.ttf', 'font/ttf'],
  '/vendor/fonts/Rajdhani-SemiBold.ttf': ['vendor/fonts/Rajdhani-SemiBold.ttf', 'font/ttf'],
  '/vendor/fonts/Rajdhani-Bold.ttf': ['vendor/fonts/Rajdhani-Bold.ttf', 'font/ttf'],
};

async function handle(req, res, isRemote = false) {
  const served = !isRemote && viaServe(req);
  if (served) isRemote = true;
  const why = isRemote ? remoteGuard(req, served) : guard(req);
  if (why) return send(res, 403, { error: why });
  const url = new URL(req.url, `http://${req.headers.host}`);

  if (isRemote) {
    // Cookies belong to one address, so send the tailnet name to the IP the phone paired on.
    const host = String(req.headers.host || '').toLowerCase();
    if (!served && req.method === 'GET' && url.pathname === '/' && remoteBound && host !== `${remoteBound}:${PORT}`) {
      res.writeHead(302, { Location: `http://${remoteBound}:${PORT}/` });
      return res.end();
    }
    if (!remote.check(req.headers.cookie)) {
      // Not paired: only the pairing page, its icon and the pairing call.
      if (req.method === 'GET' && url.pathname === '/') return send(res, 200, fs.readFileSync(path.join(APP_DIR, 'public', 'pair.html')), 'text/html; charset=utf-8');
      if (req.method === 'POST' && url.pathname === '/api/remote/pair') return pairDevice(req, res);
      if (!(req.method === 'GET' && PUBLIC_FILES.has(url.pathname))) return send(res, 401, { error: 'pair this phone first' });
    } else if (url.pathname.startsWith('/api/remote')) {
      return send(res, 403, { error: 'phone access is managed on the PC' });
    } else if (url.pathname.startsWith('/api/team/')) {
      return send(res, 403, { error: 'only sessions on this PC use this' });
    } else if (url.pathname.startsWith('/api/paths/') || url.pathname === '/api/term/clipboard-image') {
      return send(res, 403, { error: 'folders open on the PC only' });
    } else if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/api/ping')) {
      // Renew the year and move older Strict cookies to Lax.
      setDeviceCookie(res, remoteLib.cookieToken(req.headers.cookie));
    }
  }

  if (!isRemote && req.method === 'GET' && url.pathname === '/api/state') lastDashboardAt = Date.now();
  if (req.method === 'GET' && url.pathname === '/api/state') lastStateAt = Date.now();

  if (req.method === 'GET' && STATIC[url.pathname]) {
    const [file, type] = STATIC[url.pathname];
    try { return send(res, 200, fs.readFileSync(path.join(APP_DIR, 'public', file)), type); } catch { return send(res, 404, { error: 'missing' }); }
  }
  if (req.method === 'GET' && url.pathname === '/api/term/stream') return openStream(req, res);

  if (req.method === 'GET' && url.pathname === '/api/image') return sendImage(req, res, url);
  if (req.method === 'POST' && url.pathname === '/api/term/model') return receiveModel(req, res, url);
  if (req.method === 'POST' && url.pathname === '/api/pdf/save') return receivePdfSave(req, res, url);

  const route = routes[`${req.method} ${url.pathname}`];
  if (!route) return send(res, 404, { error: 'not found' });
  try {
    const body = req.method === 'POST' ? await readBody(req, url.pathname === '/api/term/image' ? MAX_IMAGE * 1.4 : MAX_BODY) : {};
    send(res, 200, await route(body, url, req));
  } catch (e) {
    const code = Number.isInteger(e.code) ? e.code : 500;
    if (code === 500) log(`${url.pathname}: ${e.stack || e}`);
    send(res, code, { error: e.message });
  }
}

const server = http.createServer((req, res) => handle(req, res, false));

// Attached once: a callback passed to listen() would be added again on every retry.
server.once('listening', () => {
  log(`v${pkg.version} listening on http://${HOST}:${PORT}`);
  poll();
  setInterval(poll, POLL_MS);
  host.attach();
  syncRemote();
  setInterval(syncRemote, 30000);
  // An update may have changed the status line script; refresh the copy Claude Code runs.
  try { if (usage.statusLineState(CLAUDE_DIR).enabled) usage.installScript(DATA_DIR, APP_DIR); } catch (e) { log(`status line copy failed: ${e.message}`); }
  // Skills that come with the app (like /link), for every chat.
  try {
    const put = appskills.install(APP_DIR, CLAUDE_DIR, store.state.appSkills);
    if (put.length) { store.save(); log(`skills copied: ${put.join(', ')}`); }
  } catch (e) { log(`skill copy failed: ${e.message}`); }
  usage.pruneStatus(DATA_DIR);
  pruneImages();
  setInterval(() => { usage.pruneStatus(DATA_DIR); pruneImages(); }, 86400000);
  if (!TEST_MODE) {
    setTimeout(checkForUpdate, 30000);
    setInterval(checkForUpdate, UPDATE_EVERY_MS);
  }
});

// After an update the old server may still hold the port for a moment.
function listen(tries = 0) {
  server.once('error', (e) => {
    if (e.code === 'EADDRINUSE' && tries < 40) return setTimeout(() => listen(tries + 1), 250);
    log(`listen failed: ${e.message}`);
    process.exit(1);
  });
  server.listen(PORT, HOST);
}

listen();
