'use strict';
// Reads every saved chat once, then only the lines added since, and keeps two things from them:
// what was said (your messages and Claude's replies, for searching every chat) and the web pages
// the chats made (pages Claude published with its Artifact tool, and .html files it wrote).
// Tool output is skipped: it is most of the bytes and little of what anyone searches for.

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { UUID_RE } = require('./sessions');

const MSG_MAX = 4000;            // characters kept per message
const LINE_MAX = 8 * 1024 * 1024; // longer lines are pasted images or huge tool output
const CHUNK = 1 << 20;
// The claude-artifacts connector's publishing tools, used in place of the built-in Artifact tool.
const PUB_RE = /^mcp__claude-artifacts__(publish_files|publish_version|edit_version)$/;
const ART_RE = /https:\/\/claude\.ai\/(?:code\/)?artifact\/[A-Za-z0-9_-]+/g;

// Picture files Claude names in a reply (a preview it rendered, a photo it saved), listed when they exist.
const IMG_EXT = 'png|jpe?g|gif|webp|bmp|svg|avif';
const IMG_ANY_RE = new RegExp(`\\.(?:${IMG_EXT})(?![A-Za-z0-9])`, 'i');
const IMG_TICK_RE = new RegExp(`\`([^\`\\n]{1,400}\\.(?:${IMG_EXT}))\``, 'gi');
// A full Windows path may hold spaces, so it runs to the first picture extension.
const IMG_WIN_RE = new RegExp(`(?:[A-Za-z]:|\\\\\\\\[^\\\\\\s]+)\\\\[^\\n"'\`<>|*?]{0,400}?\\.(?:${IMG_EXT})(?![A-Za-z0-9])`, 'gi');
const IMG_WORD_RE = new RegExp(`(?:^|[\\s(*])((?:~|\\.{1,2})?[\\\\/]?[\\w.\\\\/-]*\\.(?:${IMG_EXT}))(?![A-Za-z0-9])`, 'gi');
function imagesIn(text) {
  const out = new Set();
  for (const re of [IMG_TICK_RE, IMG_WIN_RE, IMG_WORD_RE]) {
    for (const m of text.matchAll(re)) {
      const p = (m[1] || m[0]).trim();
      if (!p.includes('://') && p.length > 4) out.add(p);
    }
  }
  return [...out];
}

// Web addresses Claude writes in its replies (a dev server, a deploy, a store page) are kept as links.
const URL_RE = /https?:\/\/[^\s<>"'`|\]]+/g;
const MD_LINK_RE = /\[([^\]\n]{1,200})\]\((https?:\/\/[^\s)]+)\)/g;
const LINKS_MAX = 2000; // per chat
function cleanUrl(u) {
  u = u.replace(/[.,;:!?*_'"]+$/, '');
  // A closing bracket belongs to the address only when it opened one: (see https://x.com/a_(b)).
  while (u.endsWith(')') && (u.match(/\(/g) || []).length < (u.match(/\)/g) || []).length) u = u.slice(0, -1).replace(/[.,;:!?*_]+$/, '');
  let x;
  try { x = new URL(u); } catch { return null; }
  const h = x.hostname;
  if (!h || !(h.includes('.') || h === 'localhost' || h.startsWith('[')) || /(^|\.)example\.(com|org|net)$/.test(h)) return null;
  if (/[<>{}$]/.test(u) || u.length > 2000) return null;
  return u;
}
// Each address in a reply, with its link text when written [like this](url) and the line it was on.
function linksIn(text) {
  const out = new Map();
  const named = new Map();
  for (const m of text.matchAll(MD_LINK_RE)) { const u = cleanUrl(m[2]); if (u && !named.has(u)) named.set(u, m[1].replace(/[*_`]/g, '').trim()); }
  for (const line of text.split('\n')) {
    for (const m of line.matchAll(URL_RE)) {
      const u = cleanUrl(m[0]);
      if (!u || out.has(u) || ART_RE.test(u)) { ART_RE.lastIndex = 0; continue; }
      const said = line.replace(MD_LINK_RE, '$1').replace(/[*_`#>]+/g, '').replace(/^\s*[-\d.)]+\s+/, '').replace(/\s*\|\s*/g, ' · ').replace(/\s+/g, ' ').replace(/^[\s·]+|[\s·]+$/g, '');
      out.set(u, { url: u, title: named.get(u) || null, desc: said && said !== u ? said.slice(0, 300) : null });
    }
  }
  return [...out.values()];
}

const idOf = (s) => crypto.createHash('sha1').update(s).digest('hex').slice(0, 12);
const clip = (s) => {
  s = String(s).replace(/\s+/g, ' ').trim();
  return s.length > MSG_MAX ? s.slice(0, MSG_MAX) + '…' : s;
};
const norm = (f) => path.resolve(String(f)).toLowerCase();

// Something you typed (not a tool result, a reminder, a slash command wrapper or a summary).
function userText(o) {
  if (!o || o.type !== 'user' || o.isSidechain || o.isMeta || o.isCompactSummary) return null;
  if (o.origin && o.origin.kind && o.origin.kind !== 'human') return null;
  if (o.promptSource === 'sdk' || String(o.entrypoint || '').startsWith('sdk')) return null;
  const c = o.message && o.message.content;
  const s = typeof c === 'string' ? c
    : Array.isArray(c) ? c.filter((b) => b && b.type === 'text' && typeof b.text === 'string').map((b) => b.text).join(' ') : '';
  const t = String(s || '').trim();
  return t && !t.startsWith('<') ? clip(t) : null;
}

function resultText(b) {
  const c = b.content;
  if (typeof c === 'string') return c;
  return Array.isArray(c) ? c.map((x) => (x && typeof x.text === 'string' ? x.text : '')).join('\n') : '';
}

// Calls onLine with each whole line from `start` on; returns the offset after the last whole line,
// so a line still being written is read next time. Yields between chunks so the app stays responsive.
async function readFrom(file, start, onLine) {
  const fh = await fs.promises.open(file, 'r');
  try {
    const buf = Buffer.alloc(CHUNK);
    let pos = start;
    let done = start;
    let acc = [];
    let accLen = 0;
    let skip = false;
    for (;;) {
      const { bytesRead } = await fh.read(buf, 0, CHUNK, pos);
      if (!bytesRead) break;
      const view = buf.subarray(0, bytesRead);
      let s = 0;
      let i;
      while ((i = view.indexOf(10, s)) !== -1) {
        if (!skip) {
          const piece = view.subarray(s, i);
          const line = accLen ? Buffer.concat([...acc, piece]) : piece;
          if (line.length) onLine(line);
        }
        acc = []; accLen = 0; skip = false;
        s = i + 1;
        done = pos + s;
      }
      if (s < bytesRead && !skip) {
        accLen += bytesRead - s;
        if (accLen > LINE_MAX) { skip = true; acc = []; } else acc.push(Buffer.from(view.subarray(s)));
      }
      pos += bytesRead;
      await new Promise((r) => setImmediate(r));
    }
    return done;
  } finally {
    await fh.close();
  }
}

const titleCache = new Map(); // file -> { mtimeMs, title }
function htmlTitle(file) {
  let st;
  try { st = fs.statSync(file); } catch { return null; }
  const hit = titleCache.get(file);
  if (hit && hit.mtimeMs === st.mtimeMs) return hit.title;
  let title = null;
  try {
    const fd = fs.openSync(file, 'r');
    const buf = Buffer.alloc(65536);
    const n = fs.readSync(fd, buf, 0, buf.length, 0);
    fs.closeSync(fd);
    const m = /<title[^>]*>([^<]{1,300})<\/title>/i.exec(buf.toString('utf8', 0, n));
    if (m) {
      title = m[1].replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/\s+/g, ' ').trim() || null;
    }
  } catch { /* unreadable */ }
  titleCache.set(file, { mtimeMs: st.mtimeMs, title });
  return title;
}

function snippet(text, words) {
  const low = text.toLowerCase();
  let at = -1;
  for (const w of words) { const i = low.indexOf(w); if (i !== -1 && (at === -1 || i < at)) at = i; }
  if (at === -1) at = 0;
  let start = Math.max(0, at - 70);
  if (start > 0) { const sp = text.indexOf(' ', start); if (sp !== -1 && sp < at) start = sp + 1; }
  const end = Math.min(text.length, start + 240);
  return (start > 0 ? '…' : '') + text.slice(start, end) + (end < text.length ? '…' : '');
}

// The local calendar day of a time, as YYYY-MM-DD (the same form git's %cs gives).
function dayKey(t) {
  const d = new Date(t);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

// A message cut down to a line or two of plain text: Markdown marks, code blocks and
// table rules go, so a card can show it.
function brief(text, max = 280) {
  const t = String(text)
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/^\s*\|?\s*:?-{3,}.*$/gm, ' ')
    .replace(/[#>*_`|]+/g, ' ')
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\s+/g, ' ')
    .trim();
  return t.length > max ? t.slice(0, max - 1).replace(/\s+\S*$/, '') + '…' : t;
}

// The title in a connector answer, which starts with one line of JSON.
function jsonTitle(text) {
  try { return JSON.parse(String(text).split('\n')[0]).title || null; } catch { return null; }
}

class ChatIndex {
  constructor(claudeDir) {
    this.claudeDir = claudeDir;
    this.files = new Map(); // transcript path -> what was read from it
    this.at = 0;
    this.running = null;
  }

  // Reads what is new; at most once every maxAgeMs, and one read at a time.
  refresh(maxAgeMs = 5000) {
    if (this.running) return this.running;
    if (this.at && Date.now() - this.at < maxAgeMs) return Promise.resolve();
    this.running = this.scan().finally(() => { this.at = Date.now(); this.running = null; });
    return this.running;
  }

  async scan() {
    const root = path.join(this.claudeDir, 'projects');
    const seen = new Set();
    let dirs = [];
    try { dirs = await fs.promises.readdir(root, { withFileTypes: true }); } catch { /* no chats yet */ }
    for (const d of dirs) {
      if (!d.isDirectory()) continue;
      const dir = path.join(root, d.name);
      let names;
      try { names = await fs.promises.readdir(dir); } catch { continue; }
      for (const n of names) {
        if (!n.endsWith('.jsonl') || !UUID_RE.test(n.slice(0, -6))) continue;
        const p = path.join(dir, n);
        seen.add(p);
        let st;
        try { st = await fs.promises.stat(p); } catch { continue; }
        let f = this.files.get(p);
        if (f && st.size === f.size && st.mtimeMs === f.mtimeMs) continue;
        if (!f || st.size < f.offset) {
          f = { sessionId: n.slice(0, -6), file: p, cwd: null, offset: 0, lastAt: 0, msgs: [], low: null, pending: new Map(), pages: [], listed: [], html: new Map(), links: [], images: new Map() };
          this.files.set(p, f);
        }
        try { f.offset = await readFrom(p, f.offset, (line) => this.line(f, line)); } catch { /* busy or gone: next time */ }
        f.size = st.size;
        f.mtimeMs = st.mtimeMs;
      }
    }
    for (const p of [...this.files.keys()]) if (!seen.has(p)) this.files.delete(p);
  }

  line(f, buf) {
    const head = buf.toString('latin1', 0, Math.min(buf.length, 600));
    const isAsst = head.includes('"role":"assistant"');
    const isUser = !isAsst && head.includes('"role":"user"') && !head.startsWith('{"type":"api');
    if (!isAsst && !isUser) return;
    let o;
    try { o = JSON.parse(buf.toString('utf8')); } catch { return; }
    if (!o || o.isSidechain) return;
    const at = Date.parse(o.timestamp) || null;
    if (!f.cwd && typeof o.cwd === 'string') f.cwd = o.cwd;
    const c = o.message && o.message.content;
    const add = (r, t) => {
      if (!t) return;
      f.msgs.push({ r, t, at });
      f.low = null;
      if (at && at > f.lastAt) f.lastAt = at;
    };
    if (isAsst) {
      if (!Array.isArray(c)) return;
      for (const b of c) {
        if (!b) continue;
        if (b.type === 'text' && typeof b.text === 'string') {
          add('a', clip(b.text));
          if (b.text.includes('://') && f.links.length < LINKS_MAX) for (const l of linksIn(b.text)) f.links.push({ ...l, at });
          if (f.images.size < LINKS_MAX && IMG_ANY_RE.test(b.text)) for (const p of imagesIn(b.text)) f.images.set(p, at || Date.now());
        }
        else if (b.type === 'tool_use' && b.name === 'Artifact' && b.input && typeof b.input === 'object') {
          const a = b.input;
          if ((!a.action || a.action === 'publish') && !a.asset) f.pending.set(b.id, { title: a.title, desc: a.description, file: a.file_path, skip: a.type_url });
        } else if (b.type === 'tool_use' && PUB_RE.test(String(b.name)) && b.input && typeof b.input === 'object') {
          const files = Array.isArray(b.input.files) ? b.input.files : [];
          const main = files.find((x) => x && x.as === 'index.html');
          f.pending.set(b.id, { title: b.input.title, file: main && main.path, json: true });
        } else if (b.type === 'tool_use' && /Claude_Docs__batch$/.test(String(b.name)) && b.input && b.input.container && b.input.container.create) {
          const cr = b.input.container.create;
          f.pending.set(b.id, { title: cr.name || null, doc: true });
        } else if (b.type === 'tool_use' && b.name === 'Write' && b.input && IMG_ANY_RE.test(String(b.input.file_path || '').slice(-6))) {
          f.images.set(String(b.input.file_path), at || Date.now());
        } else if (b.type === 'tool_use' && b.name === 'Write' && b.input && /\.html?$/i.test(String(b.input.file_path || ''))) {
          f.html.set(String(b.input.file_path), at || Date.now());
        }
      }
      return;
    }
    add('u', userText(o));
    // A list of your hosted pages (the Artifact tool's list action): every one, with its title and date.
    const listed = o.toolUseResult && o.toolUseResult.artifacts;
    if (Array.isArray(listed)) {
      for (const x of listed.slice(0, 500)) {
        if (!x || typeof x.url !== 'string' || !(x.url.match(ART_RE) || []).includes(x.url)) continue;
        const kind = String(x.listedKind || '');
        f.listed.push({ url: x.url, title: typeof x.title === 'string' ? x.title.slice(0, 200) : null, at: Date.parse(x.updatedAt) || at, doc: /^docs?$/i.test(kind) });
      }
    }
    if (!Array.isArray(c)) return;
    for (const b of c) {
      if (!b || b.type !== 'tool_result' || !f.pending.has(b.tool_use_id)) continue;
      const use = f.pending.get(b.tool_use_id);
      f.pending.delete(b.tool_use_id);
      if (b.is_error) continue;
      const url = (resultText(b).slice(0, 4000).match(ART_RE) || []).find((u) => u !== use.skip);
      if (url) {
        // A republish may leave the title out; the connector's answer always has it.
        if (use.json && !use.title) use.title = jsonTitle(resultText(b));
        f.pages.push({
          url, at, doc: !!use.doc,
          title: typeof use.title === 'string' ? use.title.slice(0, 200) : null,
          desc: typeof use.desc === 'string' ? use.desc.slice(0, 1000) : null,
          file: typeof use.file === 'string' ? use.file : null,
        });
      }
    }
  }

  // Chats with every word somewhere in them, best first, each with up to three matching messages.
  // Every chat active since `since` (ms), with the last thing you asked and the last
  // thing Claude said: what the Apps board shows as a chat's latest progress.
  recent(since) {
    const out = [];
    for (const f of this.files.values()) {
      if (!f.msgs.length || f.lastAt < since) continue;
      let you = null;
      let claude = null;
      for (let i = f.msgs.length - 1; i >= 0 && (!you || !claude); i--) {
        const m = f.msgs[i];
        if (m.r === 'u' && !you) you = { t: brief(m.t), at: m.at };
        else if (m.r !== 'u' && !claude) claude = { t: brief(m.t), at: m.at };
      }
      const days = new Set();
      for (const m of f.msgs) if (m.at && m.at >= since) days.add(dayKey(m.at));
      out.push({ sessionId: f.sessionId, cwd: f.cwd, lastAt: f.lastAt, you, claude, file: f.file, days: [...days] });
    }
    return out.sort((a, b) => b.lastAt - a.lastAt);
  }

  search(q, { limit = 40, titleOf = () => null } = {}) {
    const words = [...new Set(String(q || '').toLowerCase().split(/\s+/).filter((w) => w.length))].slice(0, 8);
    if (!words.length) return [];
    const out = [];
    for (const f of this.files.values()) {
      if (!f.msgs.length) continue;
      if (!f.low) f.low = f.msgs.map((m) => m.t.toLowerCase());
      const title = titleOf(f.sessionId, f.file) || '';
      const tl = title.toLowerCase();
      const hits = [];
      const found = new Set(words.filter((w) => tl.includes(w)));
      for (let i = 0; i < f.low.length; i++) {
        let n = 0;
        for (const w of words) if (f.low[i].includes(w)) { n++; found.add(w); }
        if (n) hits.push({ i, n });
      }
      if (found.size < words.length) continue;
      hits.sort((a, b) => b.n - a.n || b.i - a.i);
      const best = hits.length ? hits[0].n : 0;
      out.push({
        sessionId: f.sessionId, title: title || null, cwd: f.cwd, when: f.lastAt || f.mtimeMs || null,
        count: hits.length,
        rank: (best === words.length ? 2 : 0) + (words.every((w) => tl.includes(w)) ? 1 : 0),
        hits: hits.slice(0, 3).map((h) => ({ role: f.msgs[h.i].r === 'u' ? 'you' : 'claude', at: f.msgs[h.i].at || f.lastAt || null, text: snippet(f.msgs[h.i].t, words) })),
      });
    }
    out.sort((a, b) => b.rank - a.rank || (b.when || 0) - (a.when || 0));
    return out.slice(0, limit).map(({ rank, ...r }) => r);
  }

  // Every page, newest first: hosted ones by link, and .html files still on this PC that were not published.
  pages() {
    const byUrl = new Map();
    const published = new Set();
    const local = new Map();
    const listed = [];
    for (const f of this.files.values()) {
      for (const x of f.listed) listed.push(x);
      for (const p of f.pages) {
        if (p.file) published.add(norm(p.file));
        const e = byUrl.get(p.url);
        if (!e) {
          byUrl.set(p.url, { id: idOf(p.url), kind: 'hosted', doc: p.doc, url: p.url, title: p.title, description: p.desc, file: p.file, firstAt: p.at, at: p.at, versions: 1, sessionId: f.sessionId, cwd: f.cwd });
          continue;
        }
        e.versions++;
        if ((p.at || 0) >= (e.at || 0)) {
          e.at = p.at;
          if (p.title) e.title = p.title;
          if (p.desc) e.description = p.desc;
          if (p.file) e.file = p.file;
          e.sessionId = f.sessionId;
          e.cwd = f.cwd;
        }
        if (p.at && (!e.firstAt || p.at < e.firstAt)) e.firstAt = p.at;
      }
      for (const [file, at] of f.html) {
        const k = norm(file);
        const e = local.get(k);
        if (!e || at > e.at) local.set(k, { file, at, sessionId: f.sessionId, cwd: f.cwd });
      }
    }
    // What a list said fills in titles and dates (the newest listing last), and adds pages made elsewhere.
    listed.sort((a, b) => (a.at || 0) - (b.at || 0));
    for (const x of listed) {
      const e = byUrl.get(x.url);
      if (!e) {
        byUrl.set(x.url, { id: idOf(x.url), kind: 'hosted', doc: x.doc, url: x.url, title: x.title, description: null, file: null, firstAt: x.at, at: x.at, versions: 1, sessionId: null, cwd: null, listedOnly: true });
        continue;
      }
      if (x.title && (e.listedOnly || !e.title)) e.title = x.title;
      if (x.doc) e.doc = true;
      if (x.at && x.at > (e.at || 0)) e.at = x.at;
    }
    const out = [...byUrl.values()].map(({ listedOnly, ...p }) => p);
    // Addresses written in replies: one entry each, the newest mention giving its chat and words.
    const links = new Map();
    for (const f of this.files.values()) {
      for (const l of f.links) {
        if (byUrl.has(l.url)) continue;
        const e = links.get(l.url);
        if (!e) { links.set(l.url, { id: idOf(l.url), kind: 'link', url: l.url, title: l.title, description: l.desc, file: null, firstAt: l.at, at: l.at, versions: 1, sessionId: f.sessionId, cwd: f.cwd }); continue; }
        e.versions++;
        if ((l.at || 0) >= (e.at || 0)) {
          e.at = l.at;
          if (l.title) e.title = l.title;
          if (l.desc) e.description = l.desc;
          e.sessionId = f.sessionId;
          e.cwd = f.cwd;
        }
        if (l.at && (!e.firstAt || l.at < e.firstAt)) e.firstAt = l.at;
      }
    }
    for (const e of links.values()) out.push(e);
    // Pictures named in replies that are still on this PC: one entry per file, the newest mention.
    const pics = new Map();
    for (const f of this.files.values()) {
      for (const [p, at] of f.images) {
        let full = p;
        if (/^~[\\/]/.test(full)) full = path.join(os.homedir(), full.slice(2));
        if (!path.isAbsolute(full)) {
          if (!f.cwd) continue;
          full = path.join(f.cwd, full);
        }
        const k = norm(full);
        const e = pics.get(k);
        if (!e) pics.set(k, { file: path.normalize(full), at, n: 1, sessionId: f.sessionId, cwd: f.cwd });
        else {
          e.n++;
          if ((at || 0) >= (e.at || 0)) Object.assign(e, { at, sessionId: f.sessionId, cwd: f.cwd });
        }
      }
    }
    for (const [k, e] of pics) {
      // Not templates under .claude, nor the browser tool's own screenshots.
      if (/[\\/]\.claude[\\/]|[\\/]claude-chrome-screenshots-/i.test(e.file)) continue;
      let st;
      try { st = fs.statSync(e.file); } catch { continue; }
      if (!st.isFile()) continue;
      out.push({ id: idOf(k), kind: 'image', url: null, title: path.basename(e.file), description: null, file: e.file, firstAt: e.at, at: e.at, versions: e.n, sessionId: e.sessionId, cwd: e.cwd });
    }
    for (const [k, l] of local) {
      // Skill and plugin templates under .claude are not pages anyone made.
      if (published.has(k) || /[\\/]\.claude[\\/]/.test(l.file) || !fs.existsSync(l.file)) continue;
      out.push({ id: idOf(k), kind: 'local', url: null, title: null, description: null, file: l.file, firstAt: l.at, at: l.at, versions: 1, sessionId: l.sessionId, cwd: l.cwd });
    }
    for (const p of out) {
      if (!p.title && p.file) p.title = htmlTitle(p.file);
      if (!p.title) p.title = p.file ? path.basename(p.file).replace(/\.html?$/i, '') : p.url;
    }
    out.sort((a, b) => (b.at || 0) - (a.at || 0));
    return out;
  }
}

module.exports = { ChatIndex, readFrom, snippet, userText, dayKey, linksIn, imagesIn };
