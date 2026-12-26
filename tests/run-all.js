'use strict';
// Plain assert checks, no test framework. `node tests/run-all.js`
// Everything runs against a fake ~/.claude in a temp folder; the HTTP check
// starts its own server on port 8931 so it never touches the real one on 8930.

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { spawn } = require('child_process');

const ROOT = path.join(__dirname, '..');
const sessions = require('../lib/sessions');
const terminal = require('../lib/terminal');
const updater = require('../lib/updater');
const { trackClosures, Store, projectOf } = require('../lib/store');
const library = require('../lib/library');
const usage = require('../lib/usage');
const { HostClient } = require('../lib/hostclient');
const teams = require('../lib/teams');
const trustprompt = require('../lib/trustprompt');
const pathsLib = require('../lib/paths');
const clipboardLib = require('../lib/clipboard');

const WIN = process.platform === 'win32';
// Harmless stand-ins for claude that print a marker, then wait for typing.
const shellCmd = (marker) => (WIN ? `cmd.exe /q /k echo ${marker}` : `/bin/sh -c 'echo ${marker}; exec /bin/sh'`);
const testPipe = (name) => (WIN ? `\\\\.\\pipe\\${name}-${process.pid}` : path.join(os.tmpdir(), `${name}-${process.pid}.sock`));

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, ms = 8000) {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error('timed out waiting');
    await sleep(100);
  }
}
const strip = (s) => s.replace(/\x1b\[[0-9;?]*[ -\/]*[@-~]|\x1b\][^\x07]*\x07/g, '');

// Ends whatever a test left in a session host, then stops the host itself.
async function stopHost(dataDir, pipe) {
  const c = new HostClient({ dataDir, pipe });
  await c.attach();
  if (!c.up) return;
  for (const s of c.list()) if (!s.exited) await c.request({ t: 'kill', id: s.id }).catch(() => {});
  await until(() => c.list().every((s) => s.exited), 10000).catch(() => {});
  await c.request({ t: 'shutdown' }).catch(() => {});
}

let passed = 0;
const failures = [];
async function check(name, fn) {
  try { await fn(); passed++; } catch (e) { failures.push(`${name}: ${e.message}`); }
}

const ID1 = '11111111-1111-4111-8111-111111111111';
const ID2 = '22222222-2222-4222-8222-222222222222';
const ID3 = '33333333-3333-4333-8333-333333333333';

function fakeClaude() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cs-test-'));
  const work = path.join(dir, 'work');
  fs.mkdirSync(work);
  fs.mkdirSync(path.join(dir, 'sessions'));
  const proj = path.join(dir, 'projects', 'C--work');
  fs.mkdirSync(proj, { recursive: true });
  const line = (o) => JSON.stringify(o) + '\n';
  const user = (content, extra = {}) => line({ type: 'user', cwd: work, origin: { kind: 'human' }, message: { role: 'user', content }, ...extra });
  const assistant = (input, model) => line({ type: 'assistant', timestamp: '2026-10-28T12:00:00.000Z', message: { model, usage: { input_tokens: 10, cache_creation_input_tokens: input ? input - 10 : 0, cache_read_input_tokens: 0, output_tokens: 50 } } });
  fs.writeFileSync(path.join(proj, ID1 + '.jsonl'),
    line({ type: 'mode', mode: 'normal' }) +
    user('fix the <b>printer</b> page') +
    user([{ type: 'tool_result', content: 'ignored' }]) +
    user('<command-name>/clear</command-name>') +
    user('subagent text', { isSidechain: true }) +
    assistant(1000, 'claude-test-1') +
    assistant(0) + // synthetic message: no usage, must be skipped
    line({ type: 'ai-title', aiTitle: 'Printer page fix' }) +
    user([{ type: 'text', text: 'now   add\n tests' }]) +
    assistant(5000, 'claude-test-1'));
  // What Claude Code loads for that folder: a CLAUDE.md and the auto memory index.
  fs.writeFileSync(path.join(work, 'CLAUDE.md'), 'x'.repeat(400));
  const mem = path.join(dir, 'projects', library.slugOf(work), 'memory');
  fs.mkdirSync(mem, { recursive: true });
  fs.writeFileSync(path.join(mem, 'MEMORY.md'), '- [Ports](ports.md) - which app uses which port\n');
  fs.writeFileSync(path.join(mem, 'ports.md'), '---\nname: ports\ndescription: "Every app and its port"\nmetadata:\n  type: reference\n---\n\nSee [[MEMORY]].\n');
  fs.writeFileSync(path.join(proj, ID2 + '.jsonl'),
    user('second session') + line({ type: 'ai-title', aiTitle: 'Old title' }) + line({ type: 'custom-title', customTitle: 'My name' }));
  fs.writeFileSync(path.join(proj, ID3 + '.jsonl'), line({ type: 'mode' })); // no human prompt
  const reg = (pid, sessionId, extra = {}) => fs.writeFileSync(path.join(dir, 'sessions', `${pid}.json`),
    JSON.stringify({ pid, sessionId, cwd: work, startedAt: pid, status: 'busy', kind: 'interactive', name: 'n' + pid, ...extra }));
  reg(100, ID1);
  reg(200, ID2, { status: 'idle' });
  fs.writeFileSync(path.join(dir, 'sessions', '300.json'), '{half'); // half-written
  fs.writeFileSync(path.join(dir, 'sessions', '400.abc.key'), 'secret'); // must be ignored
  return { dir, work };
}

// Stands in for the Tailscale address in the phone access tests.
const REMOTE_IP = '127.0.0.2';
// Stands in for the PC's tailnet name, which Tailscale Serve (HTTPS) sends as Host.
const SERVE_NAME = 'pc.example.ts.net';

function request(port, method, p, { body, headers = {}, ip = '127.0.0.1' } = {}) {
  return new Promise((resolve, reject) => {
    const data = body === undefined ? null : JSON.stringify(body);
    const req = http.request({ host: ip, port, method, path: p, headers: { Host: `${ip}:${port}`, ...headers, ...(data ? { 'Content-Type': 'application/json' } : {}) } }, (res) => {
      let s = '';
      res.on('data', (c) => { s += c; });
      res.on('end', () => { let j = null; try { j = JSON.parse(s); } catch { /* html */ } resolve({ status: res.statusCode, json: j, text: s, headers: res.headers }); });
    });
    req.on('error', reject);
    req.setTimeout(5000, () => req.destroy(new Error(`${method} ${p} timed out`)));
    if (data) req.write(data);
    req.end();
  });
}

(async () => {
  const fx = fakeClaude();

  await check('web push: the phone can read the message, the signature checks out, only real push services', () => {
    const webpush = require('../lib/webpush');
    const crypto = require('crypto');
    // The phone's side, as a browser makes it.
    const ua = crypto.createECDH('prime256v1');
    ua.generateKeys();
    const auth = crypto.randomBytes(16);
    const subKeys = { p256dh: ua.getPublicKey().toString('base64url'), auth: auth.toString('base64url') };
    const msg = JSON.stringify({ title: 'Chat finished', body: 'fix the printer page' });
    const body = webpush.encrypt(msg, subKeys);
    const salt = body.subarray(0, 16);
    assert.strictEqual(body.readUInt32BE(16), 4096);
    const asPub = body.subarray(21, 21 + body[20]);
    const shared = ua.computeSecret(asPub);
    const ikm = Buffer.from(crypto.hkdfSync('sha256', shared, auth, Buffer.concat([Buffer.from('WebPush: info\0'), ua.getPublicKey(), asPub]), 32));
    const cek = Buffer.from(crypto.hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: aes128gcm\0'), 16));
    const nonce = Buffer.from(crypto.hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: nonce\0'), 12));
    const ct = body.subarray(21 + body[20]);
    const d = crypto.createDecipheriv('aes-128-gcm', cek, nonce);
    d.setAuthTag(ct.subarray(ct.length - 16));
    const plain = Buffer.concat([d.update(ct.subarray(0, ct.length - 16)), d.final()]);
    assert.strictEqual(plain[plain.length - 1], 2, 'last record');
    assert.strictEqual(plain.subarray(0, -1).toString(), msg);
    // The VAPID token verifies with the public key the phone subscribed with.
    const v = webpush.newVapid();
    const jwt = webpush.vapidJwt(v, 'https://fcm.googleapis.com', 1000000);
    const [h, p, sig] = jwt.split('.');
    const pub = Buffer.from(v.publicKey, 'base64url');
    const key = crypto.createPublicKey({ key: { kty: 'EC', crv: 'P-256', x: pub.subarray(1, 33).toString('base64url'), y: pub.subarray(33).toString('base64url') }, format: 'jwk' });
    assert.ok(crypto.verify('sha256', Buffer.from(h + '.' + p), { key, dsaEncoding: 'ieee-p1363' }, Buffer.from(sig, 'base64url')));
    const claims = JSON.parse(Buffer.from(p, 'base64url'));
    assert.strictEqual(claims.aud, 'https://fcm.googleapis.com');
    assert.strictEqual(claims.exp, 1000 + 12 * 3600);
    // Where it may send.
    assert.ok(webpush.pushHostOk('https://fcm.googleapis.com/fcm/send/abc'));
    assert.ok(webpush.pushHostOk('https://web.push.apple.com/abc'));
    assert.ok(!webpush.pushHostOk('http://fcm.googleapis.com/x'), 'https only');
    assert.ok(!webpush.pushHostOk('https://fcm.googleapis.com.evil.example/x'));
    assert.ok(!webpush.pushHostOk('https://192.168.1.1/x'));
    assert.ok(!webpush.pushHostOk('https://fcm.googleapis.com:8443/x'));
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cs-push-'));
    const pz = new webpush.Push(dir);
    assert.throws(() => pz.subscribe('aaaaaaaaaaaa', { endpoint: 'https://evil.example/x', keys: { p256dh: subKeys.p256dh, auth: subKeys.auth } }), /push service/);
    pz.subscribe('aaaaaaaaaaaa', { endpoint: 'https://fcm.googleapis.com/fcm/send/1', keys: { p256dh: subKeys.p256dh, auth: subKeys.auth } });
    pz.subscribe('aaaaaaaaaaaa', { endpoint: 'https://fcm.googleapis.com/fcm/send/2', keys: { p256dh: subKeys.p256dh, auth: subKeys.auth } });
    assert.strictEqual(pz.subs.length, 1, 'a phone has one subscription; the new one replaces the old');
    const firstKey = pz.publicKey();
    const again = new webpush.Push(dir);
    assert.strictEqual(again.subs[0].endpoint, 'https://fcm.googleapis.com/fcm/send/2');
    assert.strictEqual(again.publicKey(), firstKey, 'the key stays the same across restarts');
  });

  await check('chat index: finds words in any chat, lists the pages chats made, reads only new lines again', async () => {
    const { ChatIndex } = require('../lib/chatindex');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cs-ix-'));
    const proj = path.join(dir, 'projects', 'C--site');
    fs.mkdirSync(proj, { recursive: true });
    const site = path.join(dir, 'site');
    fs.mkdirSync(site);
    const pageFile = path.join(site, 'stats.html');
    fs.writeFileSync(pageFile, '<html><head><title>Shop &amp; Stats</title></head></html>');
    fs.mkdirSync(path.join(site, 'shots'), { recursive: true });
    fs.writeFileSync(path.join(site, 'shots', 'preview.png'), 'png');
    const tplDir = path.join(dir, '.claude', 'skills', 'shop');
    fs.mkdirSync(tplDir, { recursive: true });
    fs.writeFileSync(path.join(tplDir, 'template.html'), '<title>__TITLE__</title>');
    const scratch = path.join(dir, 'scratch.html');
    fs.writeFileSync(scratch, '<title>Scratch</title>');
    const L = (o) => JSON.stringify(o) + '\n';
    const ts = (m) => new Date(Date.UTC(2026, 10, 1, 12, m)).toISOString();
    const U = (content, m, extra = {}) => L({ parentUuid: null, isSidechain: false, type: 'user', message: { role: 'user', content }, timestamp: ts(m), cwd: site, ...extra });
    const A = (content, m) => L({ parentUuid: null, isSidechain: false, message: { role: 'assistant', content }, type: 'assistant', timestamp: ts(m) });
    const S1 = 'aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa';
    const f1 = path.join(proj, S1 + '.jsonl');
    fs.writeFileSync(f1,
      U('make a stats page for the printer farm', 1) +
      A([{ type: 'text', text: 'The site runs at **http://127.0.0.1:5173/**. Docs: [Vite guide](https://vite.dev/guide/). Not https://example.com/x nor https://claude.ai/artifact/AbC123xyz.' }], 1) +
      A([{ type: 'text', text: 'Still at http://127.0.0.1:5173/. Preview: `shots/preview.png`, old one gone.png.' }], 2) +
      A([{ type: 'text', text: 'Here is the plan for the Printer Farm stats.' }], 2) +
      A([{ type: 'tool_use', id: 'w1', name: 'Write', input: { file_path: pageFile, content: '<html>' } }], 3) +
      A([{ type: 'tool_use', id: 'w2', name: 'Write', input: { file_path: path.join(tplDir, 'template.html'), content: 'x' } }], 3) +
      A([{ type: 'tool_use', id: 'w3', name: 'Write', input: { file_path: scratch, content: 'x' } }], 3) +
      A([{ type: 'tool_use', id: 'p1', name: 'Artifact', input: { action: 'publish', file_path: scratch, description: 'Farm numbers' } }], 4) +
      U([{ type: 'tool_result', tool_use_id: 'p1', content: 'Published ' + scratch + ' at https://claude.ai/artifact/AbC123xyz (Version 1)' }], 5) +
      A([{ type: 'tool_use', id: 'p2', name: 'Artifact', input: { action: 'publish', file_path: scratch } }], 6) +
      U([{ type: 'tool_result', tool_use_id: 'p2', content: [{ type: 'text', text: 'Published again at https://claude.ai/artifact/AbC123xyz (Version 2)' }] }], 7) +
      A([{ type: 'tool_use', id: 'p3', name: 'Artifact', input: { action: 'publish', file_path: scratch } }], 8) +
      U([{ type: 'tool_result', tool_use_id: 'p3', is_error: true, content: 'refused: https://claude.ai/artifact/Bad999' }], 9) +
      A([{ type: 'tool_use', id: 't1', name: 'Artifact', input: { type_url: 'https://claude.ai/artifact/TypeDocs1', title: 'Chopstick Box' } }], 10) +
      U([{ type: 'tool_result', tool_use_id: 't1', content: 'Made from https://claude.ai/artifact/TypeDocs1: your new Artifact https://claude.ai/artifact/NewDoc55' }], 10) +
      A([{ type: 'tool_use', id: 'm1', name: 'mcp__claude-artifacts__publish_files', input: { title: 'Mount Brief', files: [{ as: 'index.html', path: scratch }] } }], 10) +
      U([{ type: 'tool_result', tool_use_id: 'm1', content: [{ type: 'text', text: '{"title":"Mount Brief","url":"https://claude.ai/artifact/Mcp11"}' }, { type: 'text', text: 'note' }] }], 10) +
      A([{ type: 'tool_use', id: 'm2', name: 'mcp__claude-artifacts__edit_version', input: { slug: 'x', edits: [] } }], 10) +
      U([{ type: 'tool_result', tool_use_id: 'm2', content: [{ type: 'text', text: '{"title":"Mount Brief 2","url":"https://claude.ai/artifact/Mcp11"}' }, { type: 'text', text: 'note' }] }], 10) +
      A([{ type: 'tool_use', id: 'l1', name: 'Artifact', input: { action: 'list' } }], 11) +
      U([{ type: 'tool_result', tool_use_id: 'l1', content: '2 published artifacts' }], 11, { toolUseResult: { artifacts: [
        { title: 'Farm Stats Live', url: 'https://claude.ai/artifact/AbC123xyz', updatedAt: ts(20), listedKind: 'web page, not a Doc' },
        { title: 'Box Guide', url: 'https://claude.ai/artifact/Doc777', updatedAt: ts(15), listedKind: 'Docs' },
      ] } }) +
      U('subagent words zebra', 12, { isSidechain: true }) +
      U('<command-name>/clear</command-name>', 13));
    const ix = new ChatIndex(dir);
    await ix.refresh(0);

    const pages = ix.pages();
    const byUrl = (u) => pages.find((p) => p.url === 'https://claude.ai/artifact/' + u);
    const farm = byUrl('AbC123xyz');
    assert.strictEqual(farm.title, 'Farm Stats Live', 'the title from the list of pages');
    assert.strictEqual(farm.description, 'Farm numbers');
    assert.strictEqual(farm.versions, 2, 'published twice; the refused one does not count');
    assert.strictEqual(farm.sessionId, S1);
    assert.strictEqual(farm.at, Date.parse(ts(20)));
    assert.ok(!byUrl('Bad999'), 'a refused publish is not a page');
    assert.ok(!byUrl('TypeDocs1'), 'the type it was made from is not a page');
    assert.strictEqual(byUrl('NewDoc55').title, 'Chopstick Box');
    const box = byUrl('Doc777');
    assert.ok(box.doc && box.title === 'Box Guide' && box.sessionId === null, 'pages only a list named are kept too');
    const mcp = byUrl('Mcp11');
    assert.ok(mcp && mcp.kind === 'hosted' && mcp.versions === 2 && mcp.title === 'Mount Brief 2', 'pages from the claude-artifacts connector');
    const locals = pages.filter((p) => p.kind === 'local');
    assert.deepStrictEqual(locals.map((p) => [p.file, p.title]), [[pageFile, 'Shop & Stats']], 'not the published scratch file, not a skill template');
    const links = pages.filter((p) => p.kind === 'link');
    assert.deepStrictEqual(links.map((p) => p.url).sort(), ['http://127.0.0.1:5173/', 'https://vite.dev/guide/'], 'addresses Claude gave, not dummy or hosted ones');
    const dev = links.find((p) => p.url.includes('5173'));
    assert.ok(dev.versions === 2 && dev.sessionId === S1 && dev.description === 'Still at http://127.0.0.1:5173/. Preview: shots/preview.png, old one gone.png.' && dev.at === Date.parse(ts(2)), 'one entry, the newest mention');
    assert.strictEqual(links.find((p) => p.url.includes('vite')).title, 'Vite guide', 'the link text names it');
    const pics = pages.filter((p) => p.kind === 'image');
    assert.deepStrictEqual(pics.map((p) => [p.file, p.title, p.sessionId]), [[path.join(site, 'shots', 'preview.png'), 'preview.png', S1]], 'a picture a reply named, found from the chat folder; a missing one is left out');
    assert.strictEqual(pages.length, 8);

    const r = ix.search('printer   FARM');
    assert.strictEqual(r.length, 1);
    assert.strictEqual(r[0].sessionId, S1);
    assert.strictEqual(r[0].count, 2);
    assert.strictEqual(r[0].cwd, site);
    assert.ok(r[0].hits.some((h) => h.role === 'you') && r[0].hits.some((h) => h.role === 'claude'));
    assert.deepStrictEqual(ix.search('zebra'), [], 'side chats are not searched');
    assert.deepStrictEqual(ix.search('clear'), [], 'slash command wrappers are not searched');
    assert.deepStrictEqual(ix.search('printer giraffe'), [], 'every word must be in the chat');
    assert.strictEqual(ix.search('gizmo', { titleOf: () => 'Gizmo work' }).length, 1, 'the chat name counts');
    assert.deepStrictEqual(ix.search('   '), []);
    // The Apps board: each chat's last words from you and from Claude, and the days it was worked on.
    const rec = ix.recent(0).find((c) => c.sessionId === S1);
    assert.strictEqual(rec.claude.t, 'Here is the plan for the Printer Farm stats.');
    assert.strictEqual(rec.you.t, 'make a stats page for the printer farm');
    const { dayKey } = require('../lib/chatindex');
    assert.strictEqual(dayKey(new Date(2026, 0, 5, 23, 59).getTime()), '2026-01-05');
    assert.deepStrictEqual(rec.days, [dayKey(Date.UTC(2026, 10, 1, 12, 1))]);
    assert.deepStrictEqual(ix.recent(Date.now()), [], 'nothing older than the cut-off');

    // New lines: read on the next refresh; a line still being written waits for its end.
    fs.appendFileSync(f1, U('later words quokka', 30) + '{"type":"user","message":{"role":"user","content":"half pen');
    await ix.refresh(0);
    assert.strictEqual(ix.search('quokka').length, 1);
    assert.strictEqual(ix.search('penguin').length, 0);
    fs.appendFileSync(f1, 'guin"},"timestamp":"' + ts(31) + '"}\n');
    await ix.refresh(0);
    assert.strictEqual(ix.search('penguin').length, 1);
    assert.strictEqual(ix.search('printer farm')[0].count, 2, 'old lines are not read twice');
    assert.strictEqual(ix.pages().length, 8);
    // A chat that is deleted leaves the index.
    fs.unlinkSync(f1);
    await ix.refresh(0);
    assert.deepStrictEqual(ix.search('quokka'), []);
  });

  await check('memory: a chat counts the programs it started, once each', () => {
    const sessions = require('../lib/sessions');
    const rows = sessions.parseProcRows('10,1,100\n11,10,50\n12,11,25\n13,1,999\n0,0,7\nbad line\n');
    assert.strictEqual(rows.length, 5);
    const m = sessions.treeMemory(rows, [10, 13, 77]);
    assert.strictEqual(m.get(10), 175, 'the chat, its child and grandchild');
    assert.strictEqual(m.get(13), 999);
    assert.ok(!m.has(77), 'a process that is gone has no number');
    assert.strictEqual(sessions.treeMemory(rows, [0]).get(0), 7, 'a process that is its own parent is counted once');
    assert.strictEqual(sessions.parseProcRows('  5   1  2048', 1024)[0].bytes, 2048 * 1024, 'ps gives KB');
  });

  await check('phone access: tailnet range, device names, a code dies after 5 wrong tries', () => {
    const rl = require('../lib/remote');
    assert.ok(rl.isTailnetPeer('100.101.102.103') && rl.isTailnetPeer('::ffff:100.64.0.1'));
    assert.ok(!rl.isTailnetPeer('100.63.0.1') && !rl.isTailnetPeer('100.128.0.1') && !rl.isTailnetPeer('192.168.1.5'));
    assert.strictEqual(rl.deviceName('Mozilla/5.0 (Linux; Android 15) Chrome/130.0 Mobile Safari/537.36'), 'Android, Chrome');
    const r = new rl.Remote(fs.mkdtempSync(path.join(os.tmpdir(), 'cs-remote-')));
    const { code } = r.newCode();
    const wrong = code === '000000' ? '111111' : '000000';
    for (let i = 0; i < 5; i++) assert.throws(() => r.pair(wrong, ''));
    assert.throws(() => r.pair(code, ''), /no pairing code/, 'the right code no longer works after 5 wrong ones');
    assert.strictEqual(r.check('cs_device=' + 'x'.repeat(43)), null);
  });

  await check('app skills: copied once, updated while untouched, a changed copy is left alone', () => {
    const { install } = require('../lib/appskills');
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cs-skills-'));
    const app = path.join(tmp, 'app');
    const home = path.join(tmp, 'claude');
    fs.mkdirSync(path.join(app, 'skills', 'link'), { recursive: true });
    const src = path.join(app, 'skills', 'link', 'SKILL.md');
    const dest = path.join(home, 'skills', 'link', 'SKILL.md');
    const written = {};
    fs.writeFileSync(src, 'v1');
    assert.deepStrictEqual(install(app, home, written), ['link']);
    assert.strictEqual(fs.readFileSync(dest, 'utf8'), 'v1');
    assert.deepStrictEqual(install(app, home, written), [], 'nothing to do the second time');
    fs.writeFileSync(src, 'v2');
    assert.deepStrictEqual(install(app, home, written), ['link'], 'a new version replaces an untouched copy');
    fs.writeFileSync(dest, 'mine');
    fs.writeFileSync(src, 'v3');
    assert.deepStrictEqual(install(app, home, written), []);
    assert.strictEqual(fs.readFileSync(dest, 'utf8'), 'mine', 'a copy the user changed is kept');
    fs.rmSync(tmp, { recursive: true, force: true });
    assert.ok(fs.existsSync(path.join(ROOT, 'skills', 'link', 'SKILL.md')), 'the app ships /link');
    assert.ok(fs.existsSync(path.join(ROOT, 'skills', 'handoff', 'SKILL.md')), 'and /handoff');
  });

  await check('groups: keys, recipients, typing, last reply, members follow a reopened session', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cs-team-'));
    const sec = teams.secret(dir);
    assert.strictEqual(teams.secret(dir), sec, 'the secret is kept');
    const { key, file } = teams.writeConfig(dir, ROOT, 8931);
    const env = JSON.parse(fs.readFileSync(file, 'utf8')).mcpServers[teams.MCP_NAME].env;
    assert.ok(teams.tokenOk(sec, key, env.CS_TEAM_TOKEN));
    assert.ok(!teams.tokenOk(sec, key, 'f'.repeat(64)));
    assert.ok(!teams.tokenOk(sec, '../x', env.CS_TEAM_TOKEN));
    const g = { members: [{ tid: 'a', role: 'Research' }, { tid: 'b', role: 'Build' }, { tid: 'c', role: 'Docs' }] };
    assert.deepStrictEqual(teams.recipients(g, 'a', 'build').map((m) => m.tid), ['b']);
    assert.deepStrictEqual(teams.recipients(g, 'a', 'all').map((m) => m.tid), ['b', 'c']);
    assert.deepStrictEqual(teams.recipients(g, 'a', 'Research'), [], 'never to itself');
    assert.strictEqual(teams.typed('one\r\ntwo\x1b[31m', true), '\x1b[200~one\ntwo[31m\x1b[201~');
    assert.strictEqual(teams.typed('one\n\ntwo', false), 'one two', 'without bracketed paste a newline would send early');
    const tr = path.join(dir, 't.jsonl');
    fs.writeFileSync(tr, [
      { type: 'assistant', message: { content: [{ type: 'text', text: 'first' }] } },
      { type: 'assistant', message: { content: [{ type: 'text', text: 'the answer' }, { type: 'tool_use', name: 'x' }] } },
      { type: 'assistant', isSidechain: true, message: { content: [{ type: 'text', text: 'subagent' }] } },
      { type: 'assistant', message: { content: [{ type: 'tool_use', name: 'y' }] } },
    ].map((o) => JSON.stringify(o)).join('\n') + '\n');
    assert.strictEqual(teams.lastReply(tr), 'the answer');
    assert.strictEqual(teams.lastReply(path.join(dir, 'none.jsonl')), null);
    const groups = [{ members: [{ tid: 'old', sid: ID1, role: 'Research' }] }];
    assert.ok(teams.syncGroups(groups, [{ id: 'old', exited: true }, { id: 'new', exited: false, resumeId: ID1, sessionId: null }]));
    assert.strictEqual(groups[0].members[0].tid, 'new', 'a reopened session takes its place in the group');
    teams.syncGroups(groups, [{ id: 'new', exited: false, sessionId: ID2 }]);
    assert.strictEqual(groups[0].members[0].sid, ID2, '/clear in the same terminal is followed');
    const keys = { [key]: 'gone', keep: 'new' };
    assert.ok(teams.pruneKeys(dir, keys, new Set(['new'])));
    assert.deepStrictEqual(Object.keys(keys), ['keep']);
    assert.ok(!fs.existsSync(file), 'the config of an ended terminal is removed');
  });

  await check('team MCP server: lists its tools and answers without the dashboard', async () => {
    const child = spawn(process.execPath, [path.join(ROOT, 'scripts', 'team-mcp.js')], { env: { ...process.env, CS_TEAM_URL: 'http://127.0.0.1:9' }, windowsHide: true });
    let out = '';
    child.stdout.on('data', (d) => { out += d; });
    const send = (o) => child.stdin.write(JSON.stringify(o) + '\n');
    try {
      send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } } });
      send({ jsonrpc: '2.0', method: 'notifications/initialized' });
      send({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
      send({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'send_message', arguments: { to: 'Build', message: 'hi' } } });
      const lines = await until(() => { const l = out.split('\n').filter(Boolean); return l.length >= 3 && l; }, 10000);
      const byId = Object.fromEntries(lines.map((l) => JSON.parse(l)).map((m) => [m.id, m]));
      assert.ok(byId[1].result.instructions.includes('send_message'));
      assert.deepStrictEqual(byId[2].result.tools.map((t) => t.name), ['team_info', 'send_message', 'find_chat', 'link_chat']);
      assert.ok(byId[3].result.isError && /not reachable/.test(byId[3].result.content[0].text));
    } finally {
      child.kill();
    }
  });

  await check('paths in terminal text: only ones that exist, the longest, spaces in full paths', () => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), 'cs-paths-'));
    const deep = path.join(base, 'Bambu X1C', 'Ramps');
    fs.mkdirSync(deep, { recursive: true });
    fs.mkdirSync(path.join(base, 'lib'));
    fs.writeFileSync(path.join(base, 'lib', 'x.js'), '');
    fs.writeFileSync(path.join(base, 'notes.md'), '');
    const found = (line, cwd = base) => pathsLib.findPaths(line, cwd).map((f) => line.substr(f.start, f.len));
    assert.deepStrictEqual(found(`Saved to ${deep} and done.`), [deep], 'a full path with a space, stopped before " and"');
    assert.deepStrictEqual(found(`see ${path.join(base, 'notes.md')}.`), [path.join(base, 'notes.md')], 'the full stop is not part of it');
    assert.deepStrictEqual(found('● Update(lib/x.js) and lib\\x.js:12, then notes.md'), ['lib/x.js', 'lib\\x.js', 'notes.md']);
    assert.deepStrictEqual(found('missing.md, lib/nope.js, https://example.com/a.js'), []);
    assert.deepStrictEqual(found('lib/x.js', null), [], 'relative paths need the folder the terminal is in');
    assert.strictEqual(pathsLib.resolve('~/x', null), path.join(os.homedir(), 'x'));
    fs.rmSync(base, { recursive: true, force: true });
  });

  await check('clipboard: a picture, or image files copied in Explorer (other files left out)', () => {
    assert.deepStrictEqual(clipboardLib.parse('IMAGE\r\n'), { image: true });
    assert.deepStrictEqual(clipboardLib.parse('FILE C:\\a b\\shot.PNG\r\nFILE C:\\notes.txt\r\nFILE C:\\x.jpeg\r\n'), { files: ['C:\\a b\\shot.PNG', 'C:\\x.jpeg'] });
    assert.deepStrictEqual(clipboardLib.parse('FILE C:\\notes.txt'), {});
    assert.deepStrictEqual(clipboardLib.parse(null), {});
  });

  await check('trust question: the pointer is moved to Yes, then Enter', () => {
    const C = '\x1b[1C';
    // Laid out like Claude Code 2.1 under ConPTY: spaces as cursor moves, a link ended by ESC \.
    const question = `\x1b[?2026h\x1b[2;1HAccessing${C}workspace:\x1b[4;2HQuick${C}safety${C}check:`
      + `\x1b]8;id=x;https://example.com/security\x1b\\\x1b[12;2HSecurity guide\x1b]8;;\x1b\\`
      + `\x1b[14;2H❯${C}No,${C}exit\x1b[15;4HYes,${C}I${C}trust${C}this${C}folder`;
    const s = new trustprompt.Screen();
    s.feed(question);
    assert.strictEqual(trustprompt.keyFor(s), null, 'not until it is fully drawn');
    s.feed(`\x1b[17;2HEnter${C}to${C}confirm${C}·${C}Esc${C}to${C}cancel`);
    assert.strictEqual(trustprompt.keyFor(s), '\x1b[B');
    s.feed('\x1b[?2026h\x1b[?2026l\x1b[14;2H \x1b[15;2H❯');
    assert.strictEqual(trustprompt.keyFor(s), '\r');
    s.feed('\x1b[2J\x1b[1;1H❯ Try something');
    assert.strictEqual(trustprompt.keyFor(s), null, 'gone once the screen is cleared');
    // Yes first with the pointer on it (older order): Enter right away.
    const t = new trustprompt.Screen();
    t.feed('\x1b[5;2H❯ 1. Yes, I trust this folder\x1b[6;4H2. No, exit\x1b[8;2HEnter to confirm');
    assert.strictEqual(trustprompt.keyFor(t), '\r');
    // Pointer below Yes: Up.
    t.feed('\x1b[5;2H \x1b[6;2H❯');
    assert.strictEqual(trustprompt.keyFor(t), '\x1b[A');
    // Claude Code 2.1.319 draws the pointer as a plain >.
    const u = new trustprompt.Screen();
    u.feed('\x1b[14;2H> No, exit\x1b[15;4HYes, I trust this folder\x1b[17;2HEnter to confirm · Esc to cancel');
    assert.strictEqual(trustprompt.keyFor(u), '\x1b[B');
    u.feed('\x1b[14;2H \x1b[15;2H>');
    assert.strictEqual(trustprompt.keyFor(u), '\r');
    // Claude Code 2.1.341 writes the hint in lower case.
    const w = new trustprompt.Screen();
    w.feed('\x1b[14;2H> No, exit\x1b[15;4HYes, I trust this folder\x1b[17;2Henter to confirm · esc to cancel');
    assert.strictEqual(trustprompt.keyFor(w), '\x1b[B');
  });

  await check('tasklist parsing keeps only claude.exe', () => {
    const pids = sessions.parseTasklist('"claude.exe","94796","Console","1","400,000 K"\r\n"node.exe","5","Console","1","1 K"\r\nINFO: No tasks');
    assert.deepStrictEqual([...pids], [94796]);
  });

  await check('ps parsing keeps only claude', () => {
    const pids = sessions.parsePs('  1470 claude\n 2001 /Users/a/.npm-global/lib/node_modules/@anthropic-ai/claude-code/bin/claude.exe\n   5 /usr/local/bin/node\n  77 claude-helper\n');
    assert.deepStrictEqual([...pids], [1470, 2001]);
  });

  await check('prompt text skips tool results, wrappers, sidechains, non-human', () => {
    assert.strictEqual(sessions.promptText({ type: 'user', message: { content: 'hi' } }), 'hi');
    assert.strictEqual(sessions.promptText({ type: 'user', message: { content: [{ type: 'tool_result' }] } }), null);
    assert.strictEqual(sessions.promptText({ type: 'user', message: { content: '<command-name>x' } }), null);
    assert.strictEqual(sessions.promptText({ type: 'user', isSidechain: true, message: { content: 'x' } }), null);
    assert.strictEqual(sessions.promptText({ type: 'user', origin: { kind: 'task-notification' }, message: { content: 'x' } }), null);
    assert.strictEqual(sessions.promptText({ type: 'user', promptSource: 'sdk', entrypoint: 'sdk-cli', message: { content: 'Below is a log' } }), null);
    assert.ok(sessions.promptText({ type: 'user', message: { content: 'a'.repeat(1000) } }).length <= 300);
  });

  await check('transcript info: title, cwd, first and last prompt', () => {
    const info = sessions.lookup(fx.dir, ID1);
    assert.strictEqual(info.title, 'Printer page fix');
    assert.strictEqual(info.cwd, fx.work);
    assert.strictEqual(info.firstPrompt, 'fix the <b>printer</b> page');
    assert.strictEqual(info.lastPrompt, 'now add tests');
  });

  await check('a /rename title beats the automatic one', () => {
    assert.strictEqual(sessions.lookup(fx.dir, ID2).title, 'My name');
  });

  await check('large transcript: head and tail both read', () => {
    const p = path.join(fx.dir, 'projects', 'C--work', '44444444-4444-4444-8444-444444444444.jsonl');
    const filler = JSON.stringify({ type: 'assistant', message: { content: 'x'.repeat(2000) } }) + '\n';
    fs.writeFileSync(p, JSON.stringify({ type: 'user', cwd: 'C:\\big', message: { content: 'first one' } }) + '\n' + filler.repeat(400) +
      JSON.stringify({ type: 'ai-title', aiTitle: 'Big' }) + '\n' + JSON.stringify({ type: 'user', message: { content: 'last one' } }) + '\n');
    const info = sessions.readTranscriptInfo(p);
    assert.deepStrictEqual([info.cwd, info.firstPrompt, info.lastPrompt, info.title], ['C:\\big', 'first one', 'last one', 'Big']);
    fs.unlinkSync(p);
  });

  await check('live sessions: only running pids, bad files ignored', () => {
    const live = sessions.liveSessions(fx.dir, new Set([100]));
    assert.deepStrictEqual(live.map((s) => s.sessionId), [ID1]);
    assert.strictEqual(live[0].title, 'Printer page fix');
    assert.strictEqual(sessions.liveSessions(fx.dir, new Set([100, 200])).length, 2);
  });

  await check('live sessions: tasklist failure falls back to the registry', () => {
    assert.strictEqual(sessions.liveSessions(fx.dir, null).length, 2);
  });

  await check('history excludes live ids and prompt-less sessions', () => {
    const h = sessions.history(fx.dir, { excludeIds: new Set([ID1]) });
    assert.deepStrictEqual(h.map((x) => x.sessionId), [ID2]);
  });

  await check('closure tracking: gone pid is closed, /clear in same tab is not', () => {
    const a = { pid: 1, sessionId: ID1, cwd: 'C:\\a', title: 'A' };
    const b = { pid: 2, sessionId: ID2, cwd: 'C:\\b', title: 'B' };
    let closed = trackClosures([a, b], [{ ...b, sessionId: ID3 }], 1000, []);
    assert.deepStrictEqual(closed.map((c) => c.sessionId), [ID1]);
    assert.strictEqual(closed[0].closedAt, 1000);
    closed = trackClosures([], [a], 2000, closed); // reopened: drops off the list
    assert.strictEqual(closed.length, 0);
    const old = trackClosures([], [], 8 * 86400000, [{ ...a, closedAt: 0 }]);
    assert.strictEqual(old.length, 0, 'entries expire after 7 days');
  });

  await check('store persists and only writes on change', () => {
    const d = fs.mkdtempSync(path.join(os.tmpdir(), 'cs-store-'));
    const s = new Store(d);
    s.observe([{ pid: 1, sessionId: ID1, cwd: 'C:\\a', title: 'A', kind: 'interactive' }], 1);
    s.observe([], 2);
    const again = new Store(d);
    assert.strictEqual(again.state.closed[0].sessionId, ID1);
    const m = fs.statSync(path.join(d, 'state.json')).mtimeMs;
    again.save();
    assert.strictEqual(fs.statSync(path.join(d, 'state.json')).mtimeMs, m);
  });

  if (!WIN) await check('Terminal.app args: folder quoted for sh, trailing slash trimmed', () => {
    const odd = path.join(fx.dir, "it's here");
    fs.mkdirSync(odd);
    const args = terminal.claudeTabArgs(odd + '/', ID1);
    assert.strictEqual(args[0], '-e');
    assert.strictEqual(args[2], `cd '${odd.replace("'", "'\\''")}' && claude --resume ${ID1}`);
    assert.ok(terminal.claudeTabArgs(fx.work).pop().endsWith('&& claude'));
  });

  if (WIN) await check('wt args: resume command, ; escaped, trailing slash trimmed', () => {
    const semi = path.join(fx.dir, 'a;b');
    fs.mkdirSync(semi);
    const args = terminal.claudeTabArgs(semi + '\\', ID1);
    assert.deepStrictEqual(args.slice(0, 3), ['-w', '0', 'new-tab']);
    assert.strictEqual(args[4], semi.replace(';', '\\;'));
    assert.strictEqual(args[args.length - 1], `claude --resume ${ID1}`);
    assert.strictEqual(terminal.claudeTabArgs(fx.work).pop(), 'claude');
  });

  await check('wt args: refuse bad ids and missing or relative folders', () => {
    assert.throws(() => terminal.claudeTabArgs(fx.work, 'x; rm -rf'), /bad session id/);
    assert.throws(() => terminal.claudeTabArgs(path.join(fx.dir, 'nope'), ID1), /no longer exists/);
    assert.throws(() => terminal.claudeTabArgs(WIN ? 'relative\\dir' : 'relative/dir', ID1), /unknown folder/);
  });

  await check('updater: semver ordering, not string ordering', () => {
    assert.strictEqual(updater.latestTag(['v1.0.9', 'v1.0.10', 'v1.0.2', 'junk', 'v2.0.0-beta']), 'v1.0.10');
    assert.ok(updater.compare('v1.10.0', '1.9.9') > 0);
    assert.strictEqual(updater.compare('1.0.0', 'v1.0.0'), 0);
    assert.strictEqual(updater.latestTag([]), null);
  });

  await check('updater: release notes are the CHANGELOG sections after the running version', () => {
    const text = [
      '# Changelog', '', '## 1.5.25 (2026-11-10)', '', '- c', '',
      '## 1.5.24 (2026-11-09)', '', '- **b** fix', '- b2', '',
      '## 1.5.23 (2026-11-08)', '', '- a', '',
    ].join('\r\n');
    const n = updater.parseNotes(text, '1.5.23', 'v1.5.24');
    assert.deepStrictEqual(n.map((x) => x.version), ['1.5.24']);
    assert.strictEqual(n[0].date, '2026-11-09');
    assert.strictEqual(n[0].body, '- **b** fix\n- b2');
    assert.deepStrictEqual(updater.parseNotes(text, '1.5.22', null).map((x) => x.version), ['1.5.25', '1.5.24', '1.5.23']);
    assert.deepStrictEqual(updater.parseNotes(text, '1.5.25', null), []);
  });

  await check('updater: install refuses a bad tag', async () => {
    await assert.rejects(updater.install(ROOT, 'v1; evil'), /bad tag/);
  });

  await check('version matches the top CHANGELOG entry', () => {
    const v = require('../package.json').version;
    const top = fs.readFileSync(path.join(ROOT, 'CHANGELOG.md'), 'utf8').match(/^## (\d+\.\d+\.\d+)/m);
    assert.ok(top, 'CHANGELOG has no "## x.y.z" heading');
    assert.strictEqual(top[1], v);
  });

  // ---- projects, wiki, skills, context, plan usage -----------------------------
  await check('projects: deepest folder wins, a hand-picked project or "none" beats folders', () => {
    const st = {
      projects: [{ id: 'a', folders: ['C:\\code'] }, { id: 'b', folders: ['C:\\code\\makerq\\'] }],
      assign: { [ID2]: 'a', [ID3]: 'none' },
    };
    assert.strictEqual(projectOf(st, { sessionId: ID1, cwd: 'C:\\Code\\MakerQ\\web' }), 'b');
    assert.strictEqual(projectOf(st, { sessionId: ID1, cwd: 'C:\\code' }), 'a');
    assert.strictEqual(projectOf(st, { sessionId: ID1, cwd: 'C:\\codex' }), null, 'a folder name prefix is not inside it');
    assert.strictEqual(projectOf(st, { sessionId: ID2, cwd: 'C:\\code\\makerq' }), 'a');
    assert.strictEqual(projectOf(st, { sessionId: ID3, cwd: 'C:\\code' }), null);
    assert.strictEqual(projectOf({ ...st, assign: { [ID1]: 'deleted' } }, { sessionId: ID1, cwd: 'C:\\code' }), 'a');
  });

  await check('frontmatter: quoted values, folded blocks, nested type', () => {
    const { data, body } = library.frontmatter('---\nname: x\ndescription: "say \\"hi\\""\nlong: >\n  one\n  two\nmetadata:\n  type: project\n---\n# Body\n');
    assert.strictEqual(data.name, 'x');
    assert.strictEqual(data.description, 'say "hi"');
    assert.strictEqual(data.long, 'one two');
    assert.strictEqual(data.type, 'project');
    assert.strictEqual(body, '# Body\n');
    assert.deepStrictEqual(library.frontmatter('# none').data, {});
  });

  await check('context: first and last reply give startup cost and total; memory files counted', () => {
    const c = usage.contextFor({ claudeDir: fx.dir, dataDir: fx.dir, sessionId: ID1, transcript: sessions.findTranscript(fx.dir, ID1), cwd: fx.work });
    assert.ok(c.available);
    assert.strictEqual(c.used, 5000);
    assert.strictEqual(c.size, 200000);
    assert.strictEqual(c.model, 'claude-test-1');
    const part = (k) => c.parts.find((p) => p.key === k).tokens;
    assert.strictEqual(part('messages'), 4000);
    assert.ok(part('memory') >= 100, 'CLAUDE.md (400 chars) and MEMORY.md are counted');
    assert.strictEqual(part('system') + part('memory'), 1000);
    assert.strictEqual(usage.contextFor({ claudeDir: fx.dir, dataDir: fx.dir, sessionId: ID3, transcript: sessions.findTranscript(fx.dir, ID3), cwd: fx.work }).available, false);
  });

  await check('context: finds the first reply past a large start of the transcript', () => {
    const f = path.join(fx.dir, 'big.jsonl');
    const pad = JSON.stringify({ type: 'file-history-snapshot', blob: 'y'.repeat(600 * 1024) }) + '\n';
    const a = (n) => JSON.stringify({ type: 'assistant', message: { usage: { input_tokens: n } } }) + '\n';
    fs.writeFileSync(f, pad + a(777) + pad + pad + a(9000));
    const u = usage.transcriptUsage(f);
    assert.strictEqual(u.first.input, 777);
    assert.strictEqual(u.last.input, 9000);
  });

  await check('wiki: pages of each wiki folder and every auto memory folder', async () => {
    const wdir = path.join(fx.dir, 'wiki');
    fs.mkdirSync(wdir);
    fs.writeFileSync(path.join(wdir, 'Apps and Ports.md'), '# Our apps\n\n| App | Port |\n|---|---|\n| X | 1 |\n');
    fs.writeFileSync(path.join(wdir, 'notes.txt'), 'not markdown');
    const groups = await library.wiki({ claudeDir: fx.dir, wikiDirs: [wdir, path.join(fx.dir, 'missing')], folders: [fx.work] });
    const [w, missing, mem] = groups;
    assert.deepStrictEqual(w.pages.map((p) => p.title), ['Our apps']);
    assert.strictEqual(missing.error, 'folder not reachable');
    assert.strictEqual(mem.label, 'Claude memory');
    assert.ok(mem.where.endsWith('work'), 'memory folder is named by its project folder');
    assert.strictEqual(mem.pages[0].name, 'MEMORY', 'the index comes first');
    const ports = mem.pages.find((p) => p.name === 'ports');
    assert.strictEqual(ports.description, 'Every app and its port');
    assert.strictEqual(ports.type, 'reference');
  });

  await check('skills: personal, claude.ai, plugin (on and off) and project skills and commands', () => {
    const sk = (dir, name, desc) => { fs.mkdirSync(path.join(dir, name), { recursive: true }); fs.writeFileSync(path.join(dir, name, 'SKILL.md'), `---\nname: ${name}\ndescription: ${desc}\n---\nBody of ${name}\n`); };
    sk(path.join(fx.dir, 'skills'), 'mine', 'My own skill');
    sk(path.join(fx.dir, 'skills', 'synced', 'bucket1'), 'pdf', 'Read PDFs');
    const plug = path.join(fx.dir, 'plugins', 'cache', 'p1');
    sk(path.join(plug, 'skills'), 'review', 'Review code');
    fs.mkdirSync(path.join(plug, 'commands'), { recursive: true });
    fs.writeFileSync(path.join(plug, 'commands', 'ship.md'), '---\ndescription: Ship it\n---\nSteps\n');
    fs.writeFileSync(path.join(fx.dir, 'plugins', 'installed_plugins.json'), JSON.stringify({ plugins: { 'p1@market': [{ installPath: plug, version: '1.2.3' }] } }));
    sk(path.join(fx.work, '.claude', 'skills'), 'local', 'Project skill');
    const list = library.skills({ claudeDir: fx.dir, folders: [fx.work] });
    const by = Object.fromEntries(list.map((s) => [s.qualified, s]));
    assert.deepStrictEqual(Object.keys(by).sort(), ['anthropic-skills:pdf', 'local', 'mine', 'p1:review', 'p1:ship']);
    assert.strictEqual(by['p1:review'].enabled, false, 'plugin is not in enabledPlugins');
    assert.strictEqual(by['p1:ship'].kind, 'command');
    assert.strictEqual(by['p1:ship'].description, 'Ship it');
    assert.ok(by.local.source.startsWith('Project'));
    assert.ok(by.mine.listTokens > 0 && by.mine.fullTokens > by.mine.listTokens);
  });

  await check('status line: turns on and off without touching other settings, never replaces a foreign one', () => {
    const cd = fs.mkdtempSync(path.join(os.tmpdir(), 'cs-sl-'));
    const dd = path.join(cd, 'data');
    const file = path.join(cd, 'settings.json');
    fs.writeFileSync(file, '\uFEFF' + JSON.stringify({ theme: 'dark', enabledPlugins: { a: true } }));
    usage.enableStatusLine(cd, dd, ROOT);
    let s = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.strictEqual(s.theme, 'dark');
    assert.deepStrictEqual(s.enabledPlugins, { a: true });
    assert.strictEqual(s.statusLine.command, usage.commandFor(dd));
    assert.ok(fs.existsSync(path.join(dd, 'statusline.js')), 'the script is copied next to the app data');
    assert.strictEqual(usage.planUsage(cd, dd).statusLine, true);
    usage.disableStatusLine(cd);
    s = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.strictEqual(s.statusLine, undefined);
    assert.strictEqual(s.theme, 'dark');
    fs.writeFileSync(file, JSON.stringify({ statusLine: { type: 'command', command: 'my-own.sh' } }));
    assert.throws(() => usage.enableStatusLine(cd, dd, ROOT), /already has its own status line/);
    usage.disableStatusLine(cd);
    assert.strictEqual(JSON.parse(fs.readFileSync(file, 'utf8')).statusLine.command, 'my-own.sh', 'a foreign status line is left alone');
    assert.strictEqual(usage.planUsage(cd, dd).otherStatusLine, 'my-own.sh');
  });

  await check('status line script: saves usage and context, prints a short line', () => {
    const dd = fs.mkdtempSync(path.join(os.tmpdir(), 'cs-sls-'));
    usage.installScript(dd, ROOT);
    const reset = Math.floor(Date.now() / 1000) + 3600;
    const input = {
      session_id: ID1, model: { id: 'm', display_name: 'Opus' }, workspace: { current_dir: 'C:\\w' },
      context_window: { used_percentage: 12.4, context_window_size: 1000000, current_usage: { input_tokens: 5, cache_read_input_tokens: 120000 } },
      rate_limits: { five_hour: { used_percentage: 34.6, resets_at: reset }, seven_day: { used_percentage: 10, resets_at: reset + 86400 } },
    };
    const r = require('child_process').spawnSync(process.execPath, [path.join(dd, 'statusline.js')], { input: JSON.stringify(input), encoding: 'utf8' });
    assert.strictEqual(r.status, 0, r.stderr);
    assert.ok(/Opus · context 12% · 5h 35%/.test(r.stdout), r.stdout);
    const pu = usage.planUsage(fx.dir, dd);
    assert.strictEqual(pu.fiveHour.pct, 34.6);
    assert.strictEqual(pu.fiveHour.resetsAt, reset * 1000);
    assert.strictEqual(usage.planUsage(fx.dir, dd, (reset + 1) * 1000).fiveHour, null, 'a window past its reset time reads as empty');
    const c = usage.contextFor({ claudeDir: fx.dir, dataDir: dd, sessionId: ID1, transcript: null, cwd: null });
    assert.strictEqual(c.size, 1000000);
    assert.strictEqual(c.used, 120005);
    assert.ok(c.sizeKnown);
    const bad = require('child_process').spawnSync(process.execPath, [path.join(dd, 'statusline.js')], { input: 'not json', encoding: 'utf8' });
    assert.strictEqual(bad.status, 0, 'bad input never breaks Claude Code');
  });

  // ---- session host + ConPTY bridge ----------------------------------------
  const hostRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'cs-host-'));
  const hostData = path.join(hostRoot, 'data');
  const hostPipe = testPipe('cs-test-host');
  const hc = new HostClient({ dataDir: hostData, pipe: hostPipe });
  try {
    await check('host: starts, runs a command in a pseudo console, takes typing', async () => {
      await hc.ensure();
      let out = '';
      hc.on('event', (m) => { if (m.t === 'out') out += Buffer.from(m.data, 'base64').toString('utf8'); });
      const r = await hc.request({ t: 'spawn', cwd: fx.work, command: shellCmd('HOST-READY'), cols: 100, rows: 30 });
      const id = r.session.id;
      await until(() => strip(out).includes('HOST-READY'));
      await until(() => hc.list().find((s) => s.id === id).pid > 0);
      await hc.request({ t: 'input', id, data: WIN ? 'echo typed-%COMPUTERNAME%\r' : 'echo typed-$((6*7))\r' });
      await until(() => /typed-\w+/.test(strip(out)));
      await hc.request({ t: 'resize', id, cols: 140, rows: 40 });
      const rep = await hc.request({ t: 'replay', id });
      assert.ok(strip(Buffer.from(rep.data, 'base64').toString('utf8')).includes('HOST-READY'), 'replay holds earlier output');
      await hc.request({ t: 'kill', id });
      await until(() => hc.list().find((s) => s.id === id).exited, 10000);
    });

    await check('host: a second dashboard connection sees the running sessions (survives restarts)', async () => {
      const r = await hc.request({ t: 'spawn', cwd: fx.work, command: shellCmd('AGAIN'), cols: 80, rows: 24 });
      const other = new HostClient({ dataDir: hostData, pipe: hostPipe });
      await other.attach();
      assert.ok(other.up);
      assert.ok(other.list().some((s) => s.id === r.session.id && !s.exited));
      other.sock.destroy();
    });

    await check('host: refuses shutdown while a session runs', async () => {
      await assert.rejects(hc.request({ t: 'shutdown' }), /still running/);
    });

    await check('host: wrong token is refused', async () => {
      const bad = new HostClient({ dataDir: fs.mkdtempSync(path.join(os.tmpdir(), 'cs-bad-')), pipe: hostPipe });
      await assert.rejects(bad._connect(), /refused/);
    });
  } finally {
    if (hc.sock) hc.sock.destroy();
    await stopHost(hostData, hostPipe);
  }

  // ---- HTTP contract -------------------------------------------------------
  const PORT = 8931;
  const data = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'cs-data-')), 'data');
  fs.mkdirSync(data);
  const httpPipe = testPipe('cs-test-http');
  // What a server leaves behind right before it installs v0.0.1 and restarts.
  fs.writeFileSync(path.join(data, 'state.json'), JSON.stringify({ update: { current: '0.0.0', latest: 'v0.0.1', available: true, mode: 'release' } }));
  // Hold the port briefly, like an old server mid-restart, so the server has to retry.
  const blocker = require('net').createServer((sock) => sock.destroy());
  await new Promise((r) => blocker.listen(PORT, '127.0.0.1', r));
  setTimeout(() => blocker.close(), 700);
  const srv = spawn(process.execPath, [path.join(ROOT, 'server.js')], {
    env: {
      ...process.env, CS_PORT: String(PORT), CS_CLAUDE_DIR: fx.dir, CS_DATA: data, CS_FAKE_PIDS: '100,200', CS_TEST: '1',
      CS_HOST_PIPE: httpPipe, CS_CLAUDE_CMD: shellCmd('APP-READY'), CS_TEAM_RUN_LIMIT: '1', CS_TEAM_COOLDOWN: '0', CS_TEST_CLIPBOARD: path.join(fx.dir, 'clip.png'), ...(WIN ? { CS_REMOTE_IP: REMOTE_IP, CS_REMOTE_DNS: SERVE_NAME } : {}),
    },
    stdio: 'ignore', windowsHide: true,
  });
  try {
    let up = false;
    for (let i = 0; i < 40 && !up; i++) {
      await new Promise((r) => setTimeout(r, 150));
      up = await request(PORT, 'GET', '/api/ping').then((r) => r.status === 200, () => false);
    }
    const H = { 'X-Claude-Sessions': '1' };

    await check('http: port retry after a restart starts the server only once', () => {
      assert.ok(up, 'server never came up after the port was freed');
      const lines = fs.readFileSync(path.join(data, 'server.log'), 'utf8').split('\n').filter((l) => l.includes('listening'));
      assert.strictEqual(lines.length, 1);
    });

    await check('http: state lists live sessions', async () => {
      const r = await request(PORT, 'GET', '/api/state');
      assert.strictEqual(r.status, 200);
      assert.deepStrictEqual(r.json.live.map((s) => s.sessionId).sort(), [ID1, ID2]);
      assert.strictEqual(r.json.folders[0], fx.work);
    });

    await check('http: a saved update older than the running version is not offered', async () => {
      const r = await request(PORT, 'GET', '/api/state');
      assert.strictEqual(r.json.update.available, false);
      assert.strictEqual(r.json.update.current, require('../package.json').version);
      const inst = await request(PORT, 'POST', '/api/update/install', { body: {}, headers: H });
      assert.strictEqual(inst.status, 400);
    });

    await check('http: what changed since an older version comes from the local CHANGELOG', async () => {
      const v = require('../package.json').version;
      const r = await request(PORT, 'GET', '/api/update/notes?from=0.0.1');
      assert.strictEqual(r.status, 200);
      assert.strictEqual(r.json.notes[0].version, v);
      assert.ok(r.json.notes[0].body.length > 10);
      assert.strictEqual((await request(PORT, 'GET', '/api/update/notes?from=' + v)).json.notes.length, 0);
      assert.strictEqual((await request(PORT, 'GET', '/api/update/notes?from=junk')).status, 400);
    });

    await check('http: page is served', async () => {
      const r = await request(PORT, 'GET', '/');
      assert.strictEqual(r.status, 200);
      assert.ok(r.text.includes('<title>Claude Sessions</title>'));
    });

    await check('http: foreign Host header is refused (DNS rebinding)', async () => {
      const r = await request(PORT, 'GET', '/api/state', { headers: { Host: 'evil.example:8931' } });
      assert.strictEqual(r.status, 403);
    });

    await check('http: POST without the app header is refused (CSRF)', async () => {
      const r = await request(PORT, 'POST', '/api/rename', { body: { sessionId: ID1, name: 'x' } });
      assert.strictEqual(r.status, 403);
    });

    await check('http: POST from another origin is refused', async () => {
      const r = await request(PORT, 'POST', '/api/rename', { body: { sessionId: ID1, name: 'x' }, headers: { ...H, Origin: 'https://evil.example' } });
      assert.strictEqual(r.status, 403);
    });

    await check('http: rename sets and clears a nickname', async () => {
      await request(PORT, 'POST', '/api/rename', { body: { sessionId: ID1, name: '  Printer work  ' }, headers: H });
      let s = (await request(PORT, 'GET', '/api/state')).json;
      assert.strictEqual(s.live.find((x) => x.sessionId === ID1).nickname, 'Printer work');
      await request(PORT, 'POST', '/api/rename', { body: { sessionId: ID1, name: '' }, headers: H });
      s = (await request(PORT, 'GET', '/api/state')).json;
      assert.strictEqual(s.live.find((x) => x.sessionId === ID1).nickname, null);
    });

    await check('http: hide and archive take a session out of the lists and bring it back', async () => {
      const get = async () => (await request(PORT, 'GET', '/api/state')).json.live.find((x) => x.sessionId === ID1);
      assert.strictEqual((await request(PORT, 'POST', '/api/session/mark', { body: { sessionId: ID1, hidden: true }, headers: H })).status, 200);
      assert.ok((await get()).hidden);
      await request(PORT, 'POST', '/api/session/mark', { body: { sessionId: ID1, hidden: false }, headers: H });
      assert.strictEqual((await get()).hidden, null);
      // Archiving a hidden session clears hidden, so it is listed once.
      await request(PORT, 'POST', '/api/session/mark', { body: { sessionId: ID1, hidden: true }, headers: H });
      await request(PORT, 'POST', '/api/session/mark', { body: { sessionId: ID1, archived: true }, headers: H });
      let s = await get();
      assert.ok(s.archived && !s.hidden);
      await request(PORT, 'POST', '/api/session/mark', { body: { sessionId: ID1, archived: false }, headers: H });
      s = await get();
      assert.ok(!s.archived && !s.hidden);
      assert.strictEqual((await request(PORT, 'POST', '/api/session/mark', { body: { sessionId: 'nope', hidden: true }, headers: H })).status, 400);
      assert.strictEqual((await request(PORT, 'POST', '/api/session/end', { body: { sessionId: '00000000-0000-4000-8000-000000000000' }, headers: H })).status, 404);
      assert.strictEqual((await request(PORT, 'POST', '/api/term/pause', { body: { id: 'nope' }, headers: H })).status, 404);
    });

    await check('http: resume of an open session is refused', async () => {
      const r = await request(PORT, 'POST', '/api/resume', { body: { sessionId: ID1 }, headers: H });
      assert.strictEqual(r.status, 409);
    });

    await check('http: closing a session shows it under Recently closed, resume builds the right tab', async () => {
      fs.unlinkSync(path.join(fx.dir, 'sessions', '200.json'));
      let s;
      for (let i = 0; i < 20; i++) {
        await new Promise((r) => setTimeout(r, 250));
        s = (await request(PORT, 'GET', '/api/state')).json;
        if (s.closed.length) break;
      }
      assert.deepStrictEqual(s.closed.map((c) => c.sessionId), [ID2]);
      assert.ok(!s.history.some((h) => h.sessionId === ID2), 'closed sessions are not repeated in history');
      const wt = await request(PORT, 'POST', '/api/resume', { body: { sessionId: ID2, where: 'terminal' }, headers: H });
      assert.strictEqual(wt.status, 200);
      assert.ok(wt.json.args[wt.json.args.length - 1].endsWith(`claude --resume ${ID2}`));
      const inApp = await request(PORT, 'POST', '/api/resume', { body: { sessionId: ID2 }, headers: H });
      assert.strictEqual(inApp.status, 200, JSON.stringify(inApp.json));
      assert.ok(inApp.json.id, 'reopening defaults to an in-app terminal');
      const t = (await request(PORT, 'GET', '/api/state')).json.terminals.list.find((x) => x.id === inApp.json.id);
      assert.strictEqual(t.resumeId, ID2);
    });

    await check('http: new session only in a known folder', async () => {
      const bad = await request(PORT, 'POST', '/api/new', { body: { cwd: 'C:\\Windows' }, headers: H });
      assert.strictEqual(bad.status, 400);
      const ok = await request(PORT, 'POST', '/api/new', { body: { cwd: fx.work }, headers: H });
      assert.strictEqual(ok.status, 200);
    });

    await check('http: remove takes a running terminal off the In this app list (ending it first)', async () => {
      const r = await request(PORT, 'POST', '/api/new', { body: { cwd: fx.work }, headers: H });
      assert.strictEqual(r.status, 200);
      const listed = async () => (await request(PORT, 'GET', '/api/state')).json.terminals.list.some((x) => x.id === r.json.id);
      assert.ok(await listed());
      const rm = await request(PORT, 'POST', '/api/term/remove', { body: { id: r.json.id }, headers: H });
      assert.strictEqual(rm.status, 200, JSON.stringify(rm.json));
      assert.ok(!(await listed()));
      assert.strictEqual((await request(PORT, 'POST', '/api/term/remove', { body: { id: r.json.id }, headers: H })).status, 404);
    });

    await check('http: a path in terminal text is found and opened (not in test mode)', async () => {
      const f = await request(PORT, 'POST', '/api/paths/find', { body: { line: `cd ${fx.work} now`, cwd: fx.work }, headers: H });
      assert.deepStrictEqual(f.json.links, [{ start: 3, len: fx.work.length }]);
      const w = await request(PORT, 'POST', '/api/paths/url', { body: { url: 'https://example.com/a?b=1&c=2' }, headers: H });
      assert.strictEqual(w.status, 200);
      for (const bad of ['file:///c:/windows', 'javascript:alert(1)', 'calc.exe', '']) {
        assert.strictEqual((await request(PORT, 'POST', '/api/paths/url', { body: { url: bad }, headers: H })).status, 400);
      }
      const o = await request(PORT, 'POST', '/api/paths/open', { body: { path: fx.work }, headers: H });
      assert.strictEqual(o.status, 200, JSON.stringify(o.json));
      assert.strictEqual(o.json.path, fx.work);
      assert.strictEqual((await request(PORT, 'POST', '/api/paths/open', { body: { path: path.join(fx.work, 'nope.txt') }, headers: H })).status, 404);
    });

    await check('http: a picture file is shown for the viewer, nothing else is', async () => {
      const pic = path.join(fx.work, 'my preview.png');
      const png = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex');
      fs.writeFileSync(pic, png);
      fs.writeFileSync(path.join(fx.work, 'notes.txt'), 'secret');
      const line = `Saved ${pic} for you`;
      const f = await request(PORT, 'POST', '/api/images/find', { body: { line: line + ' and notes.txt', cwd: fx.work }, headers: H });
      assert.deepStrictEqual(f.json.links, [{ start: 6, len: pic.length }], 'only the picture, spaces and all');
      const g = await request(PORT, 'GET', '/api/image?path=' + encodeURIComponent('my preview.png') + '&cwd=' + encodeURIComponent(fx.work));
      assert.strictEqual(g.status, 200);
      assert.strictEqual(g.headers['content-type'], 'image/png');
      assert.strictEqual(Number(g.headers['content-length']), png.length);
      assert.ok(/sandbox/.test(g.headers['content-security-policy']));
      const again = await request(PORT, 'GET', '/api/image?path=' + encodeURIComponent(pic), { headers: { 'If-None-Match': g.headers.etag } });
      assert.strictEqual(again.status, 304, 'unchanged: not sent again');
      assert.strictEqual((await request(PORT, 'GET', '/api/image?path=' + encodeURIComponent(path.join(fx.work, 'notes.txt')))).status, 400, 'not a picture');
      assert.strictEqual((await request(PORT, 'GET', '/api/image?path=' + encodeURIComponent(path.join(fx.work, 'gone.png')))).status, 404);
      assert.strictEqual((await request(PORT, 'GET', '/api/image?path=x.png')).status, 400, 'a relative path needs its folder');
    });

    await check('http: oversized body is rejected', async () => {
      const r = await request(PORT, 'POST', '/api/rename', { body: { sessionId: ID1, name: 'x'.repeat(300000) }, headers: H });
      assert.strictEqual(r.status, 413);
    });

    await check('http: projects: make, assign by folder and by hand, start a session in its folder, delete', async () => {
      const proj = path.join(fx.dir, 'proj-folder');
      fs.mkdirSync(proj);
      const bad = await request(PORT, 'POST', '/api/projects/save', { body: { name: 'X', color: '#d97757', folders: [path.join(fx.dir, 'nope')] }, headers: H });
      assert.strictEqual(bad.status, 400);
      const badColor = await request(PORT, 'POST', '/api/projects/save', { body: { name: 'X', color: 'red;}', folders: [] }, headers: H });
      assert.strictEqual(badColor.status, 400);
      const made = await request(PORT, 'POST', '/api/projects/save', { body: { name: ' Printer ', color: '#5b9cf6', folders: [fx.work, fx.work.toUpperCase(), proj] }, headers: H });
      assert.strictEqual(made.status, 200, JSON.stringify(made.json));
      const pid = made.json.id;
      let s = (await request(PORT, 'GET', '/api/state')).json;
      assert.strictEqual(s.projects[0].name, 'Printer');
      assert.strictEqual(s.projects[0].folders.length, 2, 'the same folder twice is kept once');
      assert.ok(s.live.every((x) => x.project === pid), 'sessions in its folder join by themselves');
      await request(PORT, 'POST', '/api/projects/assign', { body: { sessionId: ID1, projectId: 'none' }, headers: H });
      s = (await request(PORT, 'GET', '/api/state')).json;
      assert.strictEqual(s.live.find((x) => x.sessionId === ID1).project, null);
      assert.strictEqual((await request(PORT, 'POST', '/api/projects/assign', { body: { sessionId: ID1, projectId: 'no-such' }, headers: H })).status, 404);
      await request(PORT, 'POST', '/api/projects/assign', { body: { sessionId: ID1, projectId: null }, headers: H });
      s = (await request(PORT, 'GET', '/api/state')).json;
      assert.strictEqual(s.live.find((x) => x.sessionId === ID1).project, pid, 'back to going by folder');
      const started = await request(PORT, 'POST', '/api/new', { body: { cwd: proj, where: 'terminal' }, headers: H });
      assert.strictEqual(started.status, 200, 'a project folder counts as a known folder');
      await request(PORT, 'POST', '/api/projects/delete', { body: { id: pid }, headers: H });
      s = (await request(PORT, 'GET', '/api/state')).json;
      assert.strictEqual(s.projects.length, 0);
      assert.ok(s.live.every((x) => x.project === null));
    });

    await check('http: a new chat can start in a folder inside a project folder, and nowhere outside', async () => {
      const root = path.join(fx.dir, 'deep-proj');
      const sub = path.join(root, 'app', 'src');
      const outside = path.join(fx.dir, 'outside');
      for (const d of [sub, path.join(root, '.git'), path.join(root, 'node_modules'), outside]) fs.mkdirSync(d, { recursive: true });
      const pid = (await request(PORT, 'POST', '/api/projects/save', { body: { name: 'Deep', color: '#4fbf8a', folders: [root] }, headers: H })).json.id;
      const ls = await request(PORT, 'GET', '/api/folders?dir=' + encodeURIComponent(root));
      assert.strictEqual(ls.status, 200, JSON.stringify(ls.json));
      assert.deepStrictEqual(ls.json.subs, [{ name: 'app', path: path.join(root, 'app') }], 'hidden folders and node_modules are left out');
      assert.strictEqual((await request(PORT, 'GET', '/api/folders?dir=' + encodeURIComponent(path.join(root, 'app')))).json.subs[0].path, sub);
      assert.strictEqual((await request(PORT, 'GET', '/api/folders?dir=' + encodeURIComponent(outside))).status, 400);
      const start = (cwd) => request(PORT, 'POST', '/api/new', { body: { cwd, where: 'terminal' }, headers: H });
      assert.strictEqual((await start(sub)).status, 200, 'a folder inside the project folder');
      assert.strictEqual((await start(root + '\\app\\..\\..\\outside')).status, 400, 'no climbing out with ..');
      assert.strictEqual((await start(path.join(root, 'missing'))).status, 400, 'only folders that exist');
      assert.strictEqual((await start(outside)).status, 400);
      // A project with no folders set offers the folders its sessions ran in.
      const bare = (await request(PORT, 'POST', '/api/projects/save', { body: { name: 'Bare', color: '#5b9cf6', folders: [] }, headers: H })).json.id;
      await request(PORT, 'POST', '/api/projects/assign', { body: { sessionId: ID1, projectId: bare }, headers: H });
      const s = (await request(PORT, 'GET', '/api/state')).json;
      assert.deepStrictEqual(s.projects.find((p) => p.id === bare).used, [fx.work]);
      assert.deepStrictEqual(s.projects.find((p) => p.id === pid).used, []);
      await request(PORT, 'POST', '/api/projects/assign', { body: { sessionId: ID1, projectId: null }, headers: H });
      for (const id of [pid, bare]) await request(PORT, 'POST', '/api/projects/delete', { body: { id }, headers: H });
    });

    await check('http: project guidelines are read from and saved to a project folder CLAUDE.md', async () => {
      const root = path.join(fx.dir, 'guide-proj');
      const other = path.join(fx.dir, 'guide-other');
      for (const d of [root, other]) fs.mkdirSync(d, { recursive: true });
      const pid = (await request(PORT, 'POST', '/api/projects/save', { body: { name: 'Guide', color: '#4fbf8a', folders: [root] }, headers: H })).json.id;
      const get = (dir) => request(PORT, 'GET', '/api/guidelines?dir=' + encodeURIComponent(dir));
      const put = (body) => request(PORT, 'POST', '/api/guidelines', { body, headers: H });
      let g = (await get(root)).json;
      assert.strictEqual(g.exists, false);
      assert.strictEqual(g.file, path.join(root, 'CLAUDE.md'));
      assert.strictEqual((await get(other)).status, 400, 'only the project folders');
      assert.strictEqual((await put({ dir: other, text: 'x', mtime: 0 })).status, 400);
      assert.strictEqual((await put({ dir: root, text: '  ', mtime: 0 })).json.exists, false, 'nothing written for empty text');
      const saved = await put({ dir: root, text: 'Use plain language.', mtime: 0 });
      assert.strictEqual(saved.status, 200, JSON.stringify(saved.json));
      assert.strictEqual(fs.readFileSync(path.join(root, 'CLAUDE.md'), 'utf8'), 'Use plain language.\n');
      assert.strictEqual((await put({ dir: root, text: 'stale', mtime: 0 })).status, 409, 'a change made meanwhile is not overwritten');
      fs.writeFileSync(path.join(root, 'CLAUDE.md'), 'one\r\ntwo\r\n');
      g = (await get(root)).json;
      assert.strictEqual(g.text, 'one\ntwo\n');
      await put({ dir: root, text: g.text + 'three', mtime: g.mtime });
      assert.strictEqual(fs.readFileSync(path.join(root, 'CLAUDE.md'), 'utf8'), 'one\r\ntwo\r\nthree\r\n', 'Windows line endings are kept');
      // Only .claude/CLAUDE.md there: that one is edited.
      fs.mkdirSync(path.join(other, '.claude'));
      fs.writeFileSync(path.join(other, '.claude', 'CLAUDE.md'), 'inner');
      await request(PORT, 'POST', '/api/projects/save', { body: { id: pid, name: 'Guide', color: '#4fbf8a', folders: [root, other] }, headers: H });
      g = (await get(other)).json;
      assert.strictEqual(g.file, path.join(other, '.claude', 'CLAUDE.md'));
      assert.strictEqual(g.text, 'inner');
      await request(PORT, 'POST', '/api/projects/delete', { body: { id: pid }, headers: H });
    });

    await check('http: put many sessions in a project at once, old ones stay listed with it', async () => {
      // A session last used 30 days ago: too old for History until it is put in a project.
      const ID4 = '44444444-4444-4444-8444-444444444444';
      const old = path.join(fx.dir, 'projects', 'C--work', ID4 + '.jsonl');
      fs.writeFileSync(old, JSON.stringify({ type: 'user', cwd: fx.work, message: { content: 'an old job' } }) + '\n');
      const then = (Date.now() - 30 * 86400000) / 1000;
      fs.utimesSync(old, then, then);
      const all = (await request(PORT, 'GET', '/api/sessions/all')).json.sessions;
      const states = Object.fromEntries(all.map((s) => [s.sessionId, s.state]));
      assert.strictEqual(states[ID1], 'open');
      assert.strictEqual(states[ID2], 'closed');
      assert.strictEqual(states[ID4], 'past', 'the picker lists sessions of any age');
      let s = (await request(PORT, 'GET', '/api/state')).json;
      assert.ok(!s.history.some((h) => h.sessionId === ID4));
      const pid = (await request(PORT, 'POST', '/api/projects/save', { body: { name: 'Bulk', color: '#4fbf8a', folders: [] }, headers: H })).json.id;
      const bad = await request(PORT, 'POST', '/api/projects/assign', { body: { sessionIds: [ID1, 'nope'], projectId: pid }, headers: H });
      assert.strictEqual(bad.status, 400, 'one bad id refuses the whole batch');
      const r = await request(PORT, 'POST', '/api/projects/assign', { body: { sessionIds: [ID1, ID2, ID4], projectId: pid }, headers: H });
      assert.strictEqual(r.json.count, 3);
      s = (await request(PORT, 'GET', '/api/state')).json;
      assert.strictEqual(s.live.find((x) => x.sessionId === ID1).project, pid);
      assert.strictEqual(s.closed.find((x) => x.sessionId === ID2).project, pid);
      const h4 = s.history.find((h) => h.sessionId === ID4);
      assert.ok(h4 && h4.project === pid, 'an old session put in a project shows up in its history');
      await request(PORT, 'POST', '/api/projects/delete', { body: { id: pid }, headers: H });
      s = (await request(PORT, 'GET', '/api/state')).json;
      assert.ok(!s.history.some((h) => h.sessionId === ID4), 'deleting the project lets the old session go again');
    });

    await check('http: wiki, skills and a skill file', async () => {
      const w = await request(PORT, 'POST', '/api/settings', { body: { wikiDirs: [path.join(fx.dir, 'wiki')] }, headers: H });
      assert.strictEqual(w.status, 200);
      assert.strictEqual((await request(PORT, 'POST', '/api/settings', { body: { wikiDirs: ['relative'] }, headers: H })).status, 400);
      const wiki = (await request(PORT, 'GET', '/api/wiki')).json;
      assert.ok(wiki.groups.some((g) => g.label === 'Wiki' && g.pages.some((p) => p.title === 'Our apps')));
      const sk = (await request(PORT, 'GET', '/api/skills')).json.skills;
      const mine = sk.find((s) => s.qualified === 'mine');
      assert.ok(mine && !('file' in mine), 'the list gives no raw file paths to open');
      const f = await request(PORT, 'GET', '/api/skills/file?id=' + mine.id);
      assert.strictEqual(f.json.text, 'Body of mine\n');
      assert.strictEqual((await request(PORT, 'GET', '/api/skills/file?id=..%5C..%5Cwin.ini')).status, 404);
    });

    await check('http: settings: app theme and terminal look are checked, saved and reset', async () => {
      const post = (body) => request(PORT, 'POST', '/api/settings', { body, headers: H });
      let s = (await request(PORT, 'GET', '/api/state')).json.settings;
      assert.strictEqual(s.theme, 'system');
      assert.strictEqual(s.terminal, null);
      assert.strictEqual((await post({ theme: 'light' })).json.theme, 'light');
      assert.strictEqual((await post({ theme: 'pink' })).status, 400);
      assert.strictEqual((await post({ theme: 'nightcity' })).json.theme, 'nightcity');
      assert.strictEqual((await post({ theme: 'netrunner' })).json.theme, 'netrunner');
      const font = await request(PORT, 'GET', '/vendor/fonts/Orbitron-Variable.ttf');
      assert.strictEqual(font.status, 200);
      assert.strictEqual(font.headers['content-type'], 'font/ttf');
      await post({ theme: 'light' });
      const ok = await post({ terminal: { preset: 'forest', background: '#0F1A14', foreground: '#d3e8d8', cursor: '#4fbf8a', fontSize: 15 } });
      assert.deepStrictEqual(ok.json.terminal, { preset: 'forest', fontSize: 15, background: '#0f1a14', foreground: '#d3e8d8', cursor: '#4fbf8a' });
      assert.strictEqual((await post({ terminal: { background: 'red;}', foreground: '#ffffff', cursor: '#ffffff' } })).status, 400, 'only #rrggbb colors');
      const odd = await post({ terminal: { preset: '<b>', background: '#000000', foreground: '#ffffff', cursor: '#ffffff', fontSize: 99 } });
      assert.strictEqual(odd.json.terminal.preset, 'custom');
      assert.strictEqual(odd.json.terminal.fontSize, 13);
      assert.strictEqual(odd.json.theme, 'light', 'one setting leaves the others alone');
      await post({ terminal: null, theme: 'system' });
      s = (await request(PORT, 'GET', '/api/state')).json.settings;
      assert.strictEqual(s.terminal, null);
      assert.strictEqual(s.theme, 'system');
    });

    // macOS only answers on 127.0.0.1 out of the box, so the stand-in tailnet address is Windows only.
    if (WIN) await check('http: phone access: off by default, pairs once by code, cookie only, controls stay on the PC', async () => {
      const R = (method, p, opts = {}) => request(PORT, method, p, { ...opts, ip: REMOTE_IP });
      await assert.rejects(R('GET', '/'), 'nothing listens on the tailnet address while it is off');
      let info = (await request(PORT, 'GET', '/api/remote')).json;
      assert.strictEqual(info.enabled, false);
      assert.strictEqual(info.url, `http://${REMOTE_IP}:${PORT}`);
      assert.strictEqual((await request(PORT, 'POST', '/api/remote/code', { body: {}, headers: H })).status, 400, 'no code while off');
      info = (await request(PORT, 'POST', '/api/remote', { body: { enabled: true }, headers: H })).json;
      assert.strictEqual(info.listening, REMOTE_IP);

      const page = await R('GET', '/');
      assert.ok(page.status === 200 && page.text.includes('Pair this phone'), 'an unpaired phone gets the pairing page');
      assert.strictEqual((await R('GET', '/api/state')).status, 401);
      assert.strictEqual((await R('GET', '/api/term/stream')).status, 401);
      assert.strictEqual((await R('GET', '/', { headers: { Host: `evil.example:${PORT}` } })).status, 403, 'other host names are refused');
      assert.strictEqual((await R('POST', '/api/remote/pair', { body: { code: '123456' }, headers: H })).status, 400, 'no code open yet');

      const code = (await request(PORT, 'POST', '/api/remote/code', { body: {}, headers: H })).json.code.code;
      assert.match(code, /^\d{6}$/);
      assert.strictEqual((await R('POST', '/api/remote/pair', { body: { code: code === '000000' ? '111111' : '000000' }, headers: H })).status, 403);
      const ua = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 Version/18.0 Mobile/15E148 Safari/604.1';
      const ok = await R('POST', '/api/remote/pair', { body: { code }, headers: { ...H, 'User-Agent': ua } });
      assert.strictEqual(ok.status, 200);
      const set = ok.headers['set-cookie'][0];
      assert.ok(/HttpOnly/.test(set) && /SameSite=Lax/.test(set) && /Max-Age=31536000/.test(set), 'Lax, so opening from another app keeps the phone paired');
      const cookie = set.split(';')[0];
      assert.strictEqual((await R('POST', '/api/remote/pair', { body: { code }, headers: H })).status, 400, 'a code works once');
      const back = await R('GET', '/', { headers: { Cookie: cookie, 'Sec-Fetch-Site': 'cross-site', 'Sec-Fetch-Mode': 'navigate' } });
      assert.ok(back.status === 200 && !back.text.includes('Pair this phone'), 'a paired phone opened from a link gets the app');
      assert.strictEqual(back.headers['set-cookie'][0].split(';')[0], cookie, 'each visit renews the same cookie');
      const named = await R('GET', '/', { headers: { Host: `${SERVE_NAME}:${PORT}`, Cookie: cookie } });
      assert.ok(named.status === 302 && named.headers.location === `http://${REMOTE_IP}:${PORT}/`, 'the tailnet name goes to the address the phone paired on');

      const st = await R('GET', '/api/state', { headers: { Cookie: cookie } });
      assert.strictEqual(st.status, 200);
      assert.ok(Array.isArray(st.json.live) && st.json.app.name === 'Claude Sessions');
      assert.strictEqual((await R('GET', '/api/remote', { headers: { Cookie: cookie } })).status, 403, 'a phone cannot see pairing controls');
      assert.strictEqual((await R('POST', '/api/remote/code', { body: {}, headers: { ...H, Cookie: cookie } })).status, 403);
      assert.strictEqual((await R('POST', '/api/rename', { body: {}, headers: { ...H, Cookie: cookie, Origin: 'http://evil.example' } })).status, 403);
      assert.ok(!fs.readFileSync(path.join(data, 'remote.json'), 'utf8').includes(cookie.split('=')[1]), 'only a hash is stored');

      info = (await request(PORT, 'GET', '/api/remote')).json;
      assert.strictEqual(info.devices.length, 1);
      assert.strictEqual(info.devices[0].name, 'iPhone, Safari');
      await request(PORT, 'POST', '/api/remote/forget', { body: { id: info.devices[0].id }, headers: H });
      assert.strictEqual((await R('GET', '/api/state', { headers: { Cookie: cookie } })).status, 401, 'a removed phone is locked out');
      // Through Tailscale Serve (HTTPS): requests reach 127.0.0.1 but are phone requests.
      const S = (method, p, { headers = {}, ...o } = {}) => request(PORT, method, p, { ...o, headers: { Host: SERVE_NAME, 'X-Forwarded-For': '100.70.1.2', ...headers } });
      const sPage = await S('GET', '/');
      assert.ok(sPage.status === 200 && sPage.text.includes('Pair this phone'), 'an unpaired phone over HTTPS gets the pairing page');
      assert.strictEqual((await S('GET', '/api/state')).status, 401, 'Serve requests never get the PC\'s trust');
      assert.strictEqual((await S('GET', '/api/remote')).status, 401);
      assert.strictEqual((await S('GET', '/manifest.webmanifest')).status, 200, 'installing works before pairing');
      assert.strictEqual((await S('GET', '/api/state', { headers: { 'X-Forwarded-For': '8.8.8.8' } })).status, 403, 'only tailnet addresses');
      const code2 = (await request(PORT, 'POST', '/api/remote/code', { body: {}, headers: H })).json.code.code;
      assert.strictEqual((await S('POST', '/api/remote/pair', { body: { code: code2 }, headers: { ...H, Origin: 'http://evil.example' } })).status, 403);
      const sOk = await S('POST', '/api/remote/pair', { body: { code: code2 }, headers: { ...H, Origin: `https://${SERVE_NAME}` } });
      assert.strictEqual(sOk.status, 200);
      const sCookie = sOk.headers['set-cookie'][0].split(';')[0];
      assert.strictEqual((await S('GET', '/api/state', { headers: { Cookie: sCookie } })).status, 200);
      assert.strictEqual((await S('POST', '/api/remote', { body: { enabled: false }, headers: { ...H, Cookie: sCookie } })).status, 403, 'a phone cannot change phone access');

      await request(PORT, 'POST', '/api/remote', { body: { enabled: false }, headers: H });
      await assert.rejects(R('GET', '/'), 'turning it off closes the listener');
      assert.strictEqual((await S('GET', '/', { headers: { Cookie: sCookie } })).status, 403, 'HTTPS is refused too while it is off');
      await request(PORT, 'POST', '/api/remote/forget', { body: { id: 'all' }, headers: H });
    });

    await check('http: context of open sessions, plan usage switch', async () => {
      const ctx = (await request(PORT, 'GET', '/api/context')).json.sessions;
      const one = ctx.find((c) => c.sessionId === ID1);
      assert.ok(one.available && one.used === 5000 && one.live);
      const s = (await request(PORT, 'GET', '/api/state')).json;
      assert.strictEqual(Math.round(s.live.find((x) => x.sessionId === ID1).context.pct * 100), 250);
      assert.strictEqual(s.usage.statusLine, false);
      const on = await request(PORT, 'POST', '/api/usage/statusline', { body: { on: true }, headers: H });
      assert.strictEqual(on.json.statusLine, true);
      assert.ok(JSON.parse(fs.readFileSync(path.join(fx.dir, 'settings.json'), 'utf8')).statusLine.command.includes(usage.MARK));
      await request(PORT, 'POST', '/api/usage/statusline', { body: { on: false }, headers: H });
      assert.strictEqual(JSON.parse(fs.readFileSync(path.join(fx.dir, 'settings.json'), 'utf8')).statusLine, undefined);
    });

    await check('http: a cross-site request is refused even with the header', async () => {
      const r = await request(PORT, 'GET', '/api/state', { headers: { 'Sec-Fetch-Site': 'cross-site' } });
      assert.strictEqual(r.status, 403);
      const s = await request(PORT, 'GET', '/api/term/stream', { headers: { 'Sec-Fetch-Site': 'cross-site' } });
      assert.strictEqual(s.status, 403, 'terminal output is not readable cross-site');
      const page = await request(PORT, 'GET', '/', { headers: { 'Sec-Fetch-Site': 'cross-site', 'Sec-Fetch-Mode': 'navigate' } });
      assert.strictEqual(page.status, 200, 'opening the page from a link still works');
    });

    await check('http: in-app terminal: start, stream, type, end, close', async () => {
      let streamed = '';
      const events = [];
      const sreq = http.get({ host: '127.0.0.1', port: PORT, path: '/api/term/stream', headers: { Host: `127.0.0.1:${PORT}` } }, (res) => {
        res.setEncoding('utf8');
        let buf = '';
        res.on('data', (d) => {
          buf += d;
          let i;
          while ((i = buf.indexOf('\n\n')) >= 0) {
            const block = buf.slice(0, i);
            buf = buf.slice(i + 2);
            if (!block.startsWith('data: ')) continue;
            const m = JSON.parse(block.slice(6));
            events.push(m);
            if ((m.t === 'out' || m.t === 'replay') && m.data) streamed += Buffer.from(m.data, 'base64').toString('utf8');
          }
        });
      });
      try {
        const r = await request(PORT, 'POST', '/api/new', { body: { cwd: fx.work, cols: 100, rows: 30 }, headers: H });
        assert.strictEqual(r.status, 200, JSON.stringify(r.json));
        const id = r.json.id;
        await until(() => strip(streamed).includes('APP-READY'), 15000);
        const typed = await request(PORT, 'POST', '/api/term/input', { body: { id, data: 'echo via-http-ok\r' }, headers: H });
        assert.strictEqual(typed.status, 200);
        await until(() => strip(streamed).includes('via-http-ok'));
        assert.strictEqual((await request(PORT, 'POST', '/api/term/resize', { body: { id, cols: 90, rows: 20 }, headers: H })).status, 200);
        const st = (await request(PORT, 'GET', '/api/state')).json;
        assert.ok(st.terminals.up && st.terminals.list.some((t) => t.id === id && !t.exited));
        await request(PORT, 'POST', '/api/term/kill', { body: { id }, headers: H });
        await until(() => events.some((m) => m.t === 'exit' && m.session.id === id), 10000);
        const late = await request(PORT, 'POST', '/api/term/input', { body: { id, data: 'x' }, headers: H });
        assert.strictEqual(late.status, 409, 'typing into an ended session is refused');
        await request(PORT, 'POST', '/api/term/forget', { body: { id }, headers: H });
        const after = (await request(PORT, 'GET', '/api/state')).json;
        assert.ok(!after.terminals.list.some((t) => t.id === id));
      } finally {
        sreq.destroy();
      }
    });

    await check('http: an idle chat in the app can be put to sleep, and wakes from Recently closed', async () => {
      const SS = '5a5a5a5a-5a5a-4a5a-8a5a-5a5a5a5a5a5a';
      const state = async () => (await request(PORT, 'GET', '/api/state')).json;
      assert.strictEqual((await request(PORT, 'POST', '/api/settings', { body: { sleepAfter: 7 }, headers: H })).status, 400);
      assert.strictEqual((await request(PORT, 'POST', '/api/settings', { body: { sleepAfter: 30 }, headers: H })).json.sleepAfter, 30);
      await request(PORT, 'POST', '/api/settings', { body: { sleepAfter: 0 }, headers: H });
      assert.strictEqual((await request(PORT, 'POST', '/api/sleep', { body: { sessionId: SS }, headers: H })).status, 404);
      const r = await request(PORT, 'POST', '/api/new', { body: { cwd: fx.work, cols: 80, rows: 24 }, headers: H });
      const tid = r.json.id;
      const t = await until(async () => (await state()).terminals.list.find((x) => x.id === tid && x.pid), 15000);
      const regFile = path.join(fx.dir, 'sessions', `${t.pid}.json`);
      const reg = (status) => fs.writeFileSync(regFile, JSON.stringify({ pid: t.pid, sessionId: SS, cwd: fx.work, startedAt: 20, status, kind: 'interactive' }));
      try {
        reg('busy');
        await until(async () => (await state()).live.some((x) => x.sessionId === SS), 15000);
        assert.strictEqual((await request(PORT, 'POST', '/api/sleep', { body: { sessionId: SS }, headers: H })).status, 409, 'not while it works');
        reg('idle');
        await until(async () => (await state()).live.some((x) => x.sessionId === SS && x.status === 'idle'), 15000);
        const slept = await request(PORT, 'POST', '/api/sleep', { body: { sessionId: SS }, headers: H });
        assert.strictEqual(slept.status, 200, JSON.stringify(slept.json));
        assert.ok(!(await state()).terminals.list.some((x) => x.id === tid), 'it leaves the In this app list at once');
        fs.rmSync(regFile, { force: true });
        const st = await until(async () => { const v = await state(); return v.closed.some((c) => c.sessionId === SS) && v; }, 15000);
        assert.ok(st.closed.find((c) => c.sessionId === SS).slept, 'marked asleep under Recently closed');
      } finally {
        fs.rmSync(regFile, { force: true });
        await request(PORT, 'POST', '/api/term/kill', { body: { id: tid }, headers: H }).catch(() => {});
        await request(PORT, 'POST', '/api/closed/dismiss', { body: { sessionId: SS }, headers: H });
      }

      // By itself: idle longer than the setting, so the next poll puts it to sleep.
      const SA = '6b6b6b6b-6b6b-4b6b-8b6b-6b6b6b6b6b6b';
      const r2 = await request(PORT, 'POST', '/api/new', { body: { cwd: fx.work, cols: 80, rows: 24 }, headers: H });
      const t2 = await until(async () => (await state()).terminals.list.find((x) => x.id === r2.json.id && x.pid), 15000);
      const reg2 = path.join(fx.dir, 'sessions', t2.pid + '.json');
      const old = Date.now() - 20 * 60000;
      fs.writeFileSync(reg2, JSON.stringify({ pid: t2.pid, sessionId: SA, cwd: fx.work, startedAt: old, updatedAt: old, statusUpdatedAt: old, status: 'idle', kind: 'interactive' }));
      try {
        await until(async () => (await state()).live.some((x) => x.sessionId === SA), 15000);
        assert.ok((await state()).terminals.list.some((x) => x.id === r2.json.id), 'nothing happens while sleep is off');
        // Pinned: it stays awake through the idle timer and Sleep all idle.
        assert.strictEqual((await request(PORT, 'POST', '/api/session/pin', { body: { sessionId: 'nope' }, headers: H })).status, 400);
        assert.strictEqual((await request(PORT, 'POST', '/api/session/pin', { body: { sessionId: SA }, headers: H })).json.pinned, true);
        assert.ok((await state()).live.find((x) => x.sessionId === SA).pinned, 'the state says it is pinned');
        await request(PORT, 'POST', '/api/settings', { body: { sleepAfter: 15 }, headers: H });
        assert.strictEqual((await request(PORT, 'POST', '/api/sleep', { body: { all: true }, headers: H })).status, 200);
        await new Promise((res) => setTimeout(res, 3500));
        assert.ok((await state()).terminals.list.some((x) => x.id === r2.json.id && !x.exited), 'a pinned chat is not put to sleep');
        assert.strictEqual((await request(PORT, 'POST', '/api/session/pin', { body: { sessionId: SA, pinned: false }, headers: H })).json.pinned, false);
        await until(async () => !(await state()).terminals.list.some((x) => x.id === r2.json.id), 15000);
      } finally {
        await request(PORT, 'POST', '/api/session/pin', { body: { sessionId: SA, pinned: false }, headers: H });
        await request(PORT, 'POST', '/api/settings', { body: { sleepAfter: 0 }, headers: H });
        fs.rmSync(reg2, { force: true });
        await request(PORT, 'POST', '/api/term/kill', { body: { id: r2.json.id }, headers: H }).catch(() => {});
        await request(PORT, 'POST', '/api/closed/dismiss', { body: { sessionId: SA }, headers: H });
      }
    });

    await check('http: the Apps board shows each project with its git updates and its chats, but not a catch-all', async () => {
      const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'cs-app-'));
      const g = (...a) => require('child_process').execFileSync('git', ['-C', repo, ...a], { stdio: 'pipe' });
      g('init', '-q');
      fs.writeFileSync(path.join(repo, 'package.json'), '{"version":"2.3.4"}');
      g('add', '.');
      g('-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-q', '-m', 'Add the wombat counter');
      const save = async (name, folders) => (await request(PORT, 'POST', '/api/projects/save', { body: { name, color: '#4fbf8a', folders }, headers: H })).json.id;
      const pa = await save('Wombat App', [repo]);
      const pall = await save('All of it', [os.homedir()]);
      try {
        const b = (await request(PORT, 'GET', '/api/apps')).json;
        assert.strictEqual(b.days, 30);
        const a = b.apps.find((x) => x.id === pa);
        assert.ok(a, JSON.stringify(b.apps.map((x) => x.name)));
        assert.strictEqual(a.status, 'active', 'updated today');
        assert.strictEqual(a.commits, 1);
        assert.strictEqual(a.version, '2.3.4');
        assert.strictEqual(a.lastChange.subject, 'Add the wombat counter');
        assert.strictEqual(a.daysActive, 1);
        assert.ok(!b.apps.some((x) => x.id === pall), 'a project holding the home folder is not an app');
      } finally {
        for (const id of [pa, pall]) await request(PORT, 'POST', '/api/projects/delete', { body: { id }, headers: H }).catch(() => {});
        fs.rmSync(repo, { recursive: true, force: true });
      }
    });

    await check('http: a chat started for a project is told to keep to that project; a catch-all project is not', async () => {
      const save = async (name, folders) => (await request(PORT, 'POST', '/api/projects/save', { body: { name, color: '#5b9cf6', folders }, headers: H })).json.id;
      const pa = await save('Zebra Works', []);
      const pb = await save('Okapi Shop', []);
      const pall = await save('Everything Else', [os.homedir()]);
      const scopeFile = (id) => path.join(data, 'scope', id + '.md');
      const started = [];
      try {
        assert.strictEqual((await request(PORT, 'GET', '/api/state')).json.settings.keepToProject, true, 'on by default');
        const r = await request(PORT, 'POST', '/api/new', { body: { cwd: fx.work, projectId: pa, cols: 80, rows: 24 }, headers: H });
        started.push(r.json.id);
        const text = fs.readFileSync(scopeFile(pa), 'utf8');
        assert.match(text, /This chat is for the project "Zebra Works"/);
        assert.match(text, /Okapi Shop/, 'it names the other projects');
        started.push((await request(PORT, 'POST', '/api/new', { body: { cwd: fx.work, projectId: pall, cols: 80, rows: 24 }, headers: H })).json.id);
        assert.ok(!fs.existsSync(scopeFile(pall)), 'a project holding the whole home folder keeps nothing');
        await request(PORT, 'POST', '/api/settings', { body: { keepToProject: false }, headers: H });
        started.push((await request(PORT, 'POST', '/api/new', { body: { cwd: fx.work, projectId: pb, cols: 80, rows: 24 }, headers: H })).json.id);
        assert.ok(!fs.existsSync(scopeFile(pb)), 'off in Settings: nothing is added');
      } finally {
        await request(PORT, 'POST', '/api/settings', { body: { keepToProject: true }, headers: H });
        for (const id of started) if (id) await request(PORT, 'POST', '/api/term/kill', { body: { id }, headers: H }).catch(() => {});
        for (const id of [pa, pb, pall]) await request(PORT, 'POST', '/api/projects/delete', { body: { id }, headers: H }).catch(() => {});
      }
    });

    await check('http: the state says how much memory the computer has and has free, for the RAM meter', async () => {
      const m = (await request(PORT, 'GET', '/api/state')).json.sysMem;
      assert.ok(m.total > 0 && m.free > 0 && m.free <= m.total, JSON.stringify(m));
    });

    await check('http: quick keys: Ctrl+S types /shop by default, and only sensible keys are kept', async () => {
      const set = (quickKeys) => request(PORT, 'POST', '/api/settings', { body: { quickKeys }, headers: H });
      const st = (await request(PORT, 'GET', '/api/state')).json;
      assert.deepStrictEqual(st.settings.quickKeys, [{ key: 'ctrl+s', text: '/shop', enter: false }]);
      assert.strictEqual((await set([{ key: 's', text: 'x' }])).status, 400, 'a plain letter would stop typing');
      assert.strictEqual((await set([{ key: 'ctrl+c', text: 'x' }])).status, 400, 'copy stays copy');
      assert.strictEqual((await set([{ key: 'ctrl+s', text: '' }])).status, 400);
      assert.strictEqual((await set([{ key: 'ctrl+s', text: 'a' }, { key: 'CTRL+S', text: 'b' }])).status, 400, 'the same key twice');
      const ok = await set([{ key: 'Ctrl+Shift+1', text: ' /review[2J ', enter: true }, { key: 'f5', text: '/compact' }]);
      assert.strictEqual(ok.status, 200, JSON.stringify(ok.json));
      assert.deepStrictEqual(ok.json.quickKeys, [{ key: 'ctrl+shift+1', text: '/review [2J', enter: true }, { key: 'f5', text: '/compact', enter: false }]);
      await set([{ key: 'ctrl+s', text: '/shop', enter: false }]);
    });

    await check('http: the order chats were dragged into in the sidebar is kept, ids only', async () => {
      const st = (await request(PORT, 'GET', '/api/state')).json;
      assert.deepStrictEqual(st.settings.sideOrder, []);
      const A = '11111111-1111-4111-8111-111111111111', B = '22222222-2222-4222-8222-222222222222';
      const r = await request(PORT, 'POST', '/api/settings', { body: { sideOrder: [B, A, B, '<script>', 7, ''] }, headers: H });
      assert.strictEqual(r.status, 200, JSON.stringify(r.json));
      assert.deepStrictEqual(r.json.sideOrder, [B, A], 'repeats and anything not an id are dropped');
      assert.deepStrictEqual((await request(PORT, 'GET', '/api/state')).json.settings.sideOrder, [B, A]);
      assert.strictEqual((await request(PORT, 'POST', '/api/settings', { body: { sideOrder: 'nope' }, headers: H })).status, 400);
      const many = Array.from({ length: 400 }, (_, i) => `id-${String(i).padStart(6, '0')}`);
      assert.strictEqual((await request(PORT, 'POST', '/api/settings', { body: { sideOrder: many }, headers: H })).json.sideOrder.length, 300);
      await request(PORT, 'POST', '/api/settings', { body: { sideOrder: [] }, headers: H });
    });

    await check('http: notifications when a chat finishes or needs you, and the switches for them', async () => {
      const SN = '7c7c7c7c-7c7c-4c7c-8c7c-7c7c7c7c7c7c';
      const state = async () => (await request(PORT, 'GET', '/api/state')).json;
      const st0 = await state();
      assert.strictEqual(st0.settings.notifyDone, true);
      assert.strictEqual(st0.settings.notifyWaiting, true);
      assert.strictEqual(st0.settings.notifyPc, false);
      const pk = await request(PORT, 'GET', '/api/push');
      assert.strictEqual(Buffer.from(pk.json.key, 'base64url').length, 65);
      assert.strictEqual(pk.json.on, false);
      assert.strictEqual((await request(PORT, 'POST', '/api/push/subscribe', { body: { subscription: {} }, headers: H })).status, 403, 'only a paired phone');
      assert.strictEqual((await request(PORT, 'POST', '/api/push/unsubscribe', { body: { deviceId: '../x' }, headers: H })).status, 400);
      assert.strictEqual((await request(PORT, 'POST', '/api/push/unsubscribe', { body: { deviceId: 'all' }, headers: H })).status, 200);
      await request(PORT, 'POST', '/api/notify/test', { body: {}, headers: H });
      assert.strictEqual((await state()).notes.slice(-1)[0].kind, 'test');

      const r = await request(PORT, 'POST', '/api/new', { body: { cwd: fx.work, cols: 80, rows: 24 }, headers: H });
      const tid = r.json.id;
      const t = await until(async () => (await state()).terminals.list.find((x) => x.id === tid && x.pid), 15000);
      const regFile = path.join(fx.dir, 'sessions', t.pid + '.json');
      const reg = (status) => fs.writeFileSync(regFile, JSON.stringify({ pid: t.pid, sessionId: SN, cwd: fx.work, startedAt: 20, status, kind: 'interactive', name: 'notify me' }));
      const lastFor = async (kind) => (await state()).notes.filter((n) => n.sessionId === SN && n.kind === kind);
      try {
        reg('busy');
        await until(async () => (await state()).live.some((x) => x.sessionId === SN && x.status === 'busy'), 15000);
        reg('idle');
        const done = await until(async () => { const l = await lastFor('done'); return l.length && l; }, 15000);
        assert.strictEqual(done[0].title, 'Chat finished');
        assert.strictEqual(done[0].body, 'notify me');
        assert.strictEqual(done[0].tid, tid, 'tapping it can open that chat');
        reg('waiting');
        const wait = await until(async () => { const l = await lastFor('waiting'); return l.length && l; }, 15000);
        assert.strictEqual(wait[0].title, 'Chat needs you');
        // Switched off: no more "finished".
        await request(PORT, 'POST', '/api/settings', { body: { notifyDone: false }, headers: H });
        reg('busy');
        await until(async () => (await state()).live.some((x) => x.sessionId === SN && x.status === 'busy'), 15000);
        reg('idle');
        await until(async () => (await state()).live.some((x) => x.sessionId === SN && x.status === 'idle'), 15000);
        await new Promise((res) => setTimeout(res, 3500));
        assert.strictEqual((await lastFor('done')).length, 1, 'finished is off');
      } finally {
        await request(PORT, 'POST', '/api/settings', { body: { notifyDone: true }, headers: H });
        fs.rmSync(regFile, { force: true });
        await request(PORT, 'POST', '/api/term/kill', { body: { id: tid }, headers: H }).catch(() => {});
        await request(PORT, 'POST', '/api/closed/dismiss', { body: { sessionId: SN }, headers: H });
      }
    });

    await check('http: Pages lists the pages chats made, Search finds words in any chat', async () => {
      const proj = path.join(fx.dir, 'projects', 'C--pages');
      fs.mkdirSync(proj, { recursive: true });
      const html = path.join(fx.work, 'report.html');
      fs.writeFileSync(html, '<title>Weekly Report</title>');
      const SP = 'bbbbbbbb-2222-4222-8222-bbbbbbbbbbbb';
      const tf = path.join(proj, SP + '.jsonl');
      const L = (o) => JSON.stringify(o) + '\n';
      const now = new Date().toISOString();
      fs.writeFileSync(tf,
        L({ type: 'user', cwd: fx.work, timestamp: now, message: { role: 'user', content: 'build the weekly wombat report' } }) +
        L({ type: 'assistant', timestamp: now, message: { role: 'assistant', content: [
          { type: 'tool_use', id: 'h1', name: 'Write', input: { file_path: html, content: 'x' } },
          { type: 'tool_use', id: 'h2', name: 'Artifact', input: { file_path: path.join(fx.work, 'gone.html'), title: 'Wombat Board' } }] } }) +
        L({ type: 'user', timestamp: now, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'h2', content: 'Published at https://claude.ai/artifact/Wombat42' }] } }));
      try {
        const pg = await until(async () => {
          const l = (await request(PORT, 'GET', '/api/pages')).json.pages;
          return l.some((p) => p.url === 'https://claude.ai/artifact/Wombat42') && l.some((p) => p.file === html) && l;
        }, 15000);
        const hosted = pg.find((p) => p.url === 'https://claude.ai/artifact/Wombat42');
        assert.strictEqual(hosted.title, 'Wombat Board');
        assert.strictEqual(hosted.chat, 'build the weekly wombat report', 'the chat that made it, by name');
        const local = pg.find((p) => p.file === html);
        assert.strictEqual(local.title, 'Weekly Report');
        assert.strictEqual(local.kind, 'local');

        assert.strictEqual((await request(PORT, 'POST', '/api/pages/hide', { body: { id: hosted.id }, headers: H })).status, 200);
        assert.ok((await request(PORT, 'GET', '/api/pages')).json.pages.find((p) => p.id === hosted.id).hidden);
        await request(PORT, 'POST', '/api/pages/hide', { body: { id: hosted.id, hidden: false }, headers: H });
        assert.ok(!(await request(PORT, 'GET', '/api/pages')).json.pages.find((p) => p.id === hosted.id).hidden);
        assert.strictEqual((await request(PORT, 'POST', '/api/pages/hide', { body: { id: '../x' }, headers: H })).status, 400);

        // Only a page from the list opens, and only while its file is there.
        const op = await request(PORT, 'POST', '/api/paths/page', { body: { id: local.id }, headers: H });
        assert.strictEqual(op.json.path, html);
        assert.strictEqual(op.json.how, 'open');
        assert.strictEqual((await request(PORT, 'POST', '/api/paths/page', { body: { id: local.id, how: 'folder' }, headers: H })).json.how, 'folder');
        assert.strictEqual((await request(PORT, 'POST', '/api/paths/page', { body: { id: hosted.id }, headers: H })).status, 404);
        assert.strictEqual((await request(PORT, 'POST', '/api/paths/page', { body: { id: 'C:\\Windows\\win.ini' }, headers: H })).status, 404);

        const sr = (await request(PORT, 'GET', '/api/search?q=' + encodeURIComponent('Wombat WEEKLY'))).json;
        assert.strictEqual(sr.results.length, 1);
        assert.strictEqual(sr.results[0].sessionId, SP);
        assert.strictEqual(sr.results[0].title, 'build the weekly wombat report');
        assert.match(sr.results[0].hits[0].text, /weekly wombat/);
        assert.deepStrictEqual((await request(PORT, 'GET', '/api/search?q=')).json.results, []);
      } finally {
        fs.rmSync(tf, { force: true });
      }
    });

    await check('http: Move here only while idle', async () => {
      const busy = await request(PORT, 'POST', '/api/move', { body: { sessionId: ID1 }, headers: H });
      assert.strictEqual(busy.status, 409);
      // pid 200 is free again after the closing test; give it an idle session.
      fs.writeFileSync(path.join(fx.dir, 'sessions', '200.json'),
        JSON.stringify({ pid: 200, sessionId: ID3, cwd: fx.work, startedAt: 5, status: 'idle', kind: 'interactive' }));
      await until(async () => (await request(PORT, 'GET', '/api/state')).json.live.some((s) => s.sessionId === ID3));
      const idle = await request(PORT, 'POST', '/api/move', { body: { sessionId: ID3, cols: 80, rows: 24 }, headers: H });
      assert.strictEqual(idle.status, 200, JSON.stringify(idle.json));
      assert.ok(idle.json.id);
    });

    await check('http: with autoTrust on, the folder trust question is answered Yes', async () => {
      let streamed = '';
      const sreq = http.get({ host: '127.0.0.1', port: PORT, path: '/api/term/stream', headers: { Host: `127.0.0.1:${PORT}` } }, (res) => {
        res.setEncoding('utf8');
        let buf = '';
        res.on('data', (d) => {
          buf += d;
          let i;
          while ((i = buf.indexOf('\n\n')) >= 0) {
            const block = buf.slice(0, i);
            buf = buf.slice(i + 2);
            if (!block.startsWith('data: ')) continue;
            const m = JSON.parse(block.slice(6));
            if (m.t === 'out' && m.data) streamed += Buffer.from(m.data, 'base64').toString('utf8');
          }
        });
      });
      const ids = [];
      // A stand-in for the question, drawn the way Claude Code 2.x draws it: "No, exit" first with
      // the pointer on it. Down / Up move the pointer, Enter prints which answer was picked.
      const asker = path.join(fx.work, 'trust-ask.js');
      fs.writeFileSync(asker, `const W = (s) => process.stdout.write(s);
let at = 0;
const draw = () => W('\\x1b[14;2H' + (at ? ' ' : '\\u276f') + '\\x1b[15;2H' + (at ? '\\u276f' : ' '));
W('\\x1b[2J\\x1b[8;2HQuick safety check\\x1b[14;4HNo, exit\\x1b[15;4HYes, I trust this folder\\x1b[17;2HEnter to confirm');
draw();
process.stdin.setRawMode(true);
process.stdin.on('data', (d) => {
  const s = d.toString();
  if (s.includes('\\r')) { W('\\x1b[2J\\x1b[1;1HCHOSE-' + (at ? 'YES' : 'NO') + '\\r\\n'); process.exit(0); }
  if (s.includes('\\x1b[B')) at = 1;
  if (s.includes('\\x1b[A')) at = 0;
  draw();
});
`);
      const ask = `node "${asker}"\r`;
      const start = async (on) => {
        assert.strictEqual((await request(PORT, 'POST', '/api/settings', { body: { autoTrust: on }, headers: H })).status, 200);
        const r = await request(PORT, 'POST', '/api/new', { body: { cwd: fx.work, cols: 100, rows: 30 }, headers: H });
        assert.strictEqual(r.status, 200, JSON.stringify(r.json));
        ids.push(r.json.id);
        await until(() => strip(streamed).includes('APP-READY'), 15000);
        await request(PORT, 'POST', '/api/term/input', { body: { id: r.json.id, data: ask }, headers: H });
      };
      try {
        await start(false);
        await sleep(3000);
        assert.ok(!/CHOSE-/.test(strip(streamed)), 'off: nobody answers');
        streamed = '';
        await start(true);
        assert.strictEqual((await request(PORT, 'GET', '/api/state')).json.settings.autoTrust, true);
        await until(() => /CHOSE-/.test(strip(streamed)), 10000);
        assert.ok(/CHOSE-YES/.test(strip(streamed)), 'the pointer was moved to Yes before Enter');
      } finally {
        sreq.destroy();
        await request(PORT, 'POST', '/api/settings', { body: { autoTrust: false }, headers: H });
        for (const id of ids) {
          await request(PORT, 'POST', '/api/term/kill', { body: { id }, headers: H });
          await sleep(300);
          await request(PORT, 'POST', '/api/term/forget', { body: { id }, headers: H });
        }
      }
    });

    await check('http: a new chat started from a project joins it; images go into the prompt', async () => {
      const SC = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
      const state = async () => (await request(PORT, 'GET', '/api/state')).json;
      // No folders: the chat can only join by the choice made when starting it.
      const p = await request(PORT, 'POST', '/api/projects/save', { body: { name: 'Img', color: '#5b9cf6', folders: [] }, headers: H });
      assert.strictEqual(p.status, 200, JSON.stringify(p.json));
      const pid = p.json.id;
      assert.strictEqual((await request(PORT, 'POST', '/api/new', { body: { cwd: fx.work, projectId: 'nope' }, headers: H })).status, 404);
      const r = await request(PORT, 'POST', '/api/new', { body: { cwd: fx.work, projectId: pid, cols: 80, rows: 24 }, headers: H });
      assert.strictEqual(r.status, 200, JSON.stringify(r.json));
      const tid = r.json.id;
      assert.strictEqual(JSON.parse(fs.readFileSync(path.join(data, 'state.json'), 'utf8')).termProject[tid], pid);
      const t = await until(async () => (await state()).terminals.list.find((x) => x.id === tid && x.pid), 15000);
      const regFile = path.join(fx.dir, 'sessions', `${t.pid}.json`);
      fs.writeFileSync(regFile, JSON.stringify({ pid: t.pid, sessionId: SC, cwd: fx.work, startedAt: 20, status: 'idle', kind: 'interactive' }));
      try {
        await until(async () => (await state()).live.some((s) => s.sessionId === SC && s.project === pid), 15000);
        const saved = JSON.parse(fs.readFileSync(path.join(data, 'state.json'), 'utf8'));
        assert.strictEqual(saved.assign[SC], pid, 'chosen by hand, so it stays');
        assert.ok(!saved.termProject[tid], 'nothing left waiting');

        const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');
        const img = await request(PORT, 'POST', '/api/term/image', { body: { id: tid, name: 'a.png', data: png.toString('base64') }, headers: H });
        assert.strictEqual(img.status, 200, JSON.stringify(img.json));
        assert.ok(img.json.path.startsWith(path.join(data, 'images')) && img.json.path.endsWith('.png'));
        assert.ok(fs.readFileSync(img.json.path).equals(png));
        const bad = await request(PORT, 'POST', '/api/term/image', { body: { id: tid, data: Buffer.from('<svg/>').toString('base64') }, headers: H });
        assert.strictEqual(bad.status, 400, 'not an image by its bytes');
        assert.strictEqual((await request(PORT, 'POST', '/api/term/image', { body: { id: 'nope', data: png.toString('base64') }, headers: H })).status, 404);
        // A screenshot the browser could not read: the server takes it from the clipboard.
        fs.writeFileSync(path.join(fx.dir, 'clip.png'), png);
        const clip = await request(PORT, 'POST', '/api/term/clipboard-image', { body: { id: tid }, headers: H });
        assert.strictEqual(clip.status, 200, JSON.stringify(clip.json));
        assert.ok(fs.readFileSync(clip.json.paths[0]).equals(png));
        assert.strictEqual((await request(PORT, 'POST', '/api/term/clipboard-image', { body: { id: 'nope' }, headers: H })).status, 404);
        // A 3D model goes up as raw bytes and keeps its name; the bytes must match the kind.
        const raw = (q, buf, hdr = H, at = '/api/term/model?') => new Promise((resolve, reject) => {
          const rq = http.request({ host: '127.0.0.1', port: PORT, method: 'POST', path: at + q, headers: { Host: `127.0.0.1:${PORT}`, 'Content-Type': 'application/octet-stream', ...hdr } }, (res) => {
            let t = ''; res.on('data', (c) => { t += c; }); res.on('end', () => resolve({ status: res.statusCode, json: JSON.parse(t) }));
          });
          rq.on('error', reject);
          rq.end(buf);
        });
        const stl = Buffer.alloc(84 + 50 * 2);
        stl.write('solid but really binary', 0);
        stl.writeUInt32LE(2, 80);
        const m = await raw(`id=${tid}&name=${encodeURIComponent('Ramp v2 (final).STL')}`, stl);
        assert.strictEqual(m.status, 200, JSON.stringify(m.json));
        assert.ok(m.json.path.startsWith(path.join(data, 'models')) && /\d-Ramp v2 \(final\)\.stl$/.test(m.json.path), m.json.path);
        assert.ok(fs.readFileSync(m.json.path).equals(stl));
        const ascii = await raw(`id=${tid}&name=part.stl`, Buffer.from('solid part\n facet normal 0 0 1\nendsolid part\n'));
        assert.strictEqual(ascii.status, 200, 'a text STL');
        const zip = await raw(`id=${tid}&name=plate.3mf`, Buffer.concat([Buffer.from([0x50, 0x4b, 3, 4]), Buffer.alloc(40)]));
        assert.strictEqual(zip.status, 200, 'a 3MF is a zip');
        assert.strictEqual((await raw(`id=${tid}&name=plate.3mf`, stl)).status, 400, 'the bytes are not a 3MF');
        assert.strictEqual((await raw(`id=${tid}&name=evil.exe`, stl)).status, 400, 'only models');
        assert.strictEqual((await raw(`id=nope&name=a.stl`, stl)).status, 404);
        assert.strictEqual((await raw(`id=${tid}&name=a.stl`, stl, {})).status, 403, 'needs the app header');
        assert.ok(fs.readFileSync(zip.json.path)[0] === 0x50, 'a refused file with the same name leaves the good one alone');
        assert.strictEqual(fs.readdirSync(path.join(data, 'models')).length, 3);
        const pdf = await raw(`id=${tid}&name=${encodeURIComponent('Bracket spec.PDF')}`, Buffer.from('%PDF-1.7\n%âãÏÓ\n1 0 obj\n<<>>\nendobj\n%%EOF\n', 'latin1'));
        assert.strictEqual(pdf.status, 200, JSON.stringify(pdf.json));
        assert.ok(pdf.json.path.startsWith(path.join(data, 'documents')) && /\d-Bracket spec\.pdf$/.test(pdf.json.path), pdf.json.path);
        assert.strictEqual((await raw(`id=${tid}&name=fake.pdf`, stl)).status, 400, 'the bytes are not a PDF');
        assert.strictEqual(fs.readdirSync(path.join(data, 'documents')).length, 1, 'a refused PDF is not kept');
        // The PDF builder saves what it made under the name given, in its own folder, kept for good.
        const pdfBytes = fs.readFileSync(pdf.json.path);
        const out1 = await raw('name=' + encodeURIComponent('Quote: v2/final.pdf'), pdfBytes, H, '/api/pdf/save?');
        assert.strictEqual(out1.status, 200, JSON.stringify(out1.json));
        assert.strictEqual(out1.json.path, path.join(data, 'pdf-builder', 'final.pdf'), 'only the last part of the name, nothing outside the folder');
        const out2 = await raw('name=final', pdfBytes, H, '/api/pdf/save?');
        assert.strictEqual(path.basename(out2.json.path), 'final (2).pdf', 'a taken name is not overwritten');
        assert.strictEqual((await raw('name=x.pdf', stl, H, '/api/pdf/save?')).status, 400, 'only a real PDF is saved');
        assert.strictEqual((await raw('name=x.pdf', pdfBytes, {}, '/api/pdf/save?')).status, 403, 'needs the app header');
        assert.strictEqual(fs.readdirSync(path.join(data, 'pdf-builder')).length, 2);
        for (const lib of ['/vendor/pdf/pdf-lib.min.js', '/vendor/pdf/pdf.min.mjs', '/vendor/pdf/pdf.worker.min.mjs']) {
          const r = await request(PORT, 'GET', lib);
          assert.strictEqual(r.status, 200, lib);
          assert.match(String(r.headers['content-type']), /javascript/, lib);
        }
      } finally {
        fs.rmSync(regFile, { force: true });
        await request(PORT, 'POST', '/api/term/kill', { body: { id: tid }, headers: H });
        await request(PORT, 'POST', '/api/projects/delete', { body: { id: pid }, headers: H });
      }
    });

    await check('http: groups: new sessions side by side, a message waits until idle, then is typed in; a run of messages pauses', async () => {
      let streamed = '';
      const sreq = http.get({ host: '127.0.0.1', port: PORT, path: '/api/term/stream', headers: { Host: `127.0.0.1:${PORT}` } }, (res) => {
        res.setEncoding('utf8');
        let buf = '';
        res.on('data', (d) => {
          buf += d;
          let i;
          while ((i = buf.indexOf('\n\n')) >= 0) {
            const block = buf.slice(0, i);
            buf = buf.slice(i + 2);
            if (!block.startsWith('data: ')) continue;
            const m = JSON.parse(block.slice(6));
            if ((m.t === 'out' || m.t === 'replay') && m.data) streamed += Buffer.from(m.data, 'base64').toString('utf8');
          }
        });
      });
      const SA = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
      const SB = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
      const reg = (pid, sessionId, status) => fs.writeFileSync(path.join(fx.dir, 'sessions', `${pid}.json`),
        JSON.stringify({ pid, sessionId, cwd: fx.work, startedAt: 10, status, kind: 'interactive' }));
      const state = async () => (await request(PORT, 'GET', '/api/state')).json;
      try {
        const save = (body) => request(PORT, 'POST', '/api/groups/save', { body, headers: H });
        assert.strictEqual((await save({ name: 'X', members: [{ role: 'A', cwd: fx.work }, { role: 'a', cwd: fx.work }] })).status, 400, 'two roles with one name');
        assert.strictEqual((await save({ name: '', members: [] })).status, 400);
        assert.strictEqual((await save({ name: 'X', members: [{ role: 'A', cwd: path.join(fx.dir, 'nope') }] })).status, 400, 'only known folders');
        const r = await save({ name: 'Printcost', members: [{ role: 'Research', cwd: fx.work }, { role: 'Build', cwd: fx.work }], cols: 80, rows: 24 });
        assert.strictEqual(r.status, 200, JSON.stringify(r.json));
        const gid = r.json.id;
        const [ta, tb] = r.json.started;
        assert.ok(ta && tb && ta !== tb);
        // Pause marks the terminal (team messages wait for it); Continue and typing clear it.
        const pausedOf = async (tid) => (await state()).terminals.list.find((t) => t.id === tid).paused;
        assert.strictEqual((await request(PORT, 'POST', '/api/term/pause', { body: { id: ta }, headers: H })).status, 200);
        assert.strictEqual(await pausedOf(ta), true);
        assert.strictEqual((await request(PORT, 'POST', '/api/term/continue', { body: { id: ta }, headers: H })).status, 200);
        assert.strictEqual(await pausedOf(ta), false);
        await request(PORT, 'POST', '/api/term/pause', { body: { id: ta }, headers: H });
        await request(PORT, 'POST', '/api/term/input', { body: { id: ta, data: '' }, headers: H });
        assert.strictEqual(await pausedOf(ta), false);
        const saved = JSON.parse(fs.readFileSync(path.join(data, 'state.json'), 'utf8'));
        const keyOf = (tid) => Object.keys(saved.teamKeys).find((k) => saved.teamKeys[k] === tid);
        const tokenOf = (k) => JSON.parse(fs.readFileSync(path.join(data, 'team', `${k}.json`), 'utf8')).mcpServers[teams.MCP_NAME].env.CS_TEAM_TOKEN;
        const ka = keyOf(ta);
        const kb = keyOf(tb);
        assert.ok(ka && kb, 'each new session gets its own team key');
        const T = (route, k, body, tok) => request(PORT, 'POST', `/api/team/${route}`, { body, headers: { ...H, 'X-Team-Key': k, 'X-Team-Token': tok || tokenOf(k) } });
        assert.strictEqual((await T('info', ka, {}, 'f'.repeat(64))).status, 403, 'a wrong token is refused');
        assert.strictEqual((await T('info', kb, {}, tokenOf(ka))).status, 403, 'one session cannot pose as another');
        const info = await T('info', ka, {});
        assert.ok(/You are "Research"/.test(info.json.text) && /- Build:/.test(info.json.text), info.json.text);
        assert.strictEqual((await T('send', ka, { to: 'Docs', message: 'x' })).status, 400, 'unknown teammate');

        const terms = await until(async () => { const l = (await state()).terminals.list.filter((t) => [ta, tb].includes(t.id) && t.pid); return l.length === 2 && l; }, 15000);
        const pidOf = (tid) => terms.find((t) => t.id === tid).pid;
        reg(pidOf(ta), SA, 'idle');
        reg(pidOf(tb), SB, 'busy');
        await until(async () => (await state()).live.some((s) => s.sessionId === SB));
        const sent = await T('send', ka, { to: 'build', message: 'hello-build-123' });
        assert.strictEqual(sent.status, 200, JSON.stringify(sent.json));
        await sleep(3500);
        let g = (await state()).groups.find((x) => x.id === gid);
        assert.strictEqual(g.messages.length, 1);
        assert.strictEqual(g.messages[0].deliveredAt, null, 'nothing is typed into a busy session');
        assert.strictEqual(g.members.find((m) => m.tid === tb).sid, SB, 'members learn their session id');
        reg(pidOf(tb), SB, 'idle');
        await until(() => strip(streamed).includes('hello-build-123'), 15000);
        assert.ok(strip(streamed).includes('Team message from Research'));
        await until(async () => (await state()).groups.find((x) => x.id === gid).messages[0].deliveredAt);

        // The test limit is one agent message in a row: the answer waits until the user lets them continue.
        assert.strictEqual((await T('send', kb, { to: 'Research', message: 'answer-456' })).status, 200);
        await until(async () => (await state()).groups.find((x) => x.id === gid).paused, 10000);
        assert.ok(!strip(streamed).includes('answer-456'));
        assert.strictEqual((await request(PORT, 'POST', '/api/groups/continue', { body: { id: gid }, headers: H })).status, 200);
        await until(() => strip(streamed).includes('answer-456'), 15000);

        const lay = (body) => request(PORT, 'POST', '/api/groups/layout', { body: { id: gid, ...body }, headers: H });
        assert.strictEqual((await lay({ layout: 'grid', order: [tb, ta], sizes: [2, 1] })).status, 200);
        assert.strictEqual((await lay({ layout: 'tabs' })).status, 400);
        assert.strictEqual((await lay({ order: [ta] })).status, 400, 'order must list every session');
        g = (await state()).groups.find((x) => x.id === gid);
        assert.deepStrictEqual([g.layout, g.members.map((m) => m.role), g.sizes], ['grid', ['Build', 'Research'], [2, 1]]);
        // Grid shares and free pane boxes are kept; a swap takes each box along with its session.
        assert.strictEqual((await lay({ grid: { across: 2, cols: [0.7, 0.3], rows: [1] } })).status, 200);
        assert.strictEqual((await lay({ grid: { across: 9, cols: [1], rows: [1] } })).status, 400);
        const bx = [{ x: 0, y: 0, w: 0.5, h: 1 }, { x: 0.5, y: 0.25, w: 0.5, h: 0.5 }];
        assert.strictEqual((await lay({ layout: 'free', boxes: bx })).status, 200);
        assert.strictEqual((await lay({ boxes: [{ x: 0, y: 0, w: 0, h: 1 }, bx[1]] })).status, 400, 'a pane needs some size');
        assert.strictEqual((await lay({ boxes: [bx[0]] })).status, 400, 'one box per session');
        assert.strictEqual((await lay({ order: [ta, tb] })).status, 200);
        g = (await state()).groups.find((x) => x.id === gid);
        assert.deepStrictEqual([g.layout, g.grid.cols, g.boxes], ['free', [0.7, 0.3], [bx[1], bx[0]]]);
        // Taking one session out keeps the others' places; it keeps running.
        const leave = (id, tid) => request(PORT, 'POST', '/api/groups/leave', { body: { id, tid }, headers: H });
        assert.strictEqual((await leave(gid, 'nope')).status, 404);
        const left = await leave(gid, ta);
        assert.deepStrictEqual([left.status, left.json.removedGroup], [200, false]);
        g = (await state()).groups.find((x) => x.id === gid);
        assert.deepStrictEqual([g.members.map((m) => m.role), g.boxes, g.layout], [['Build'], [bx[0]], 'free']);
        assert.ok((await state()).terminals.list.some((t) => t.id === ta && !t.exited), 'a session taken out keeps running');
        // Moving a session into another group takes it out of this one.
        const other = await save({ name: 'Other', members: [{ role: 'Solo', tid: ta }] });
        assert.strictEqual(other.status, 200);
        g = (await state()).groups.find((x) => x.id === gid);
        assert.deepStrictEqual(g.members.map((m) => m.role), ['Build']);
        // The last one out takes the group with it.
        assert.strictEqual((await leave(other.json.id, ta)).json.removedGroup, true);
        assert.ok(!(await state()).groups.some((x) => x.id === other.json.id));
        assert.strictEqual((await request(PORT, 'POST', '/api/groups/delete', { body: { id: gid }, headers: H })).status, 200);
        assert.strictEqual((await state()).groups.length, 0);
        assert.ok((await state()).terminals.list.some((t) => t.id === ta && !t.exited), 'deleting a group leaves its sessions running');

        // Linking: /link <name> from a chat (team tool), and right-click > Link to chat (/api/link).
        await request(PORT, 'POST', '/api/rename', { body: { sessionId: SA, name: 'Pulse work' }, headers: H });
        await request(PORT, 'POST', '/api/rename', { body: { sessionId: SB, name: 'MakerQ quotes' }, headers: H });
        // /handoff: find_chat names chats by topic; link_chat also takes a chat's id.
        assert.strictEqual((await T('find', ka, { topic: ' ' })).status, 400);
        assert.match((await T('find', ka, { topic: 'zebrafishquux' })).json.text, /^No chat mentions/);
        assert.strictEqual((await T('link', ka, { chat: '12345678-1234-4234-8234-123456789abc' })).status, 404, 'an unknown id');
        const none = await T('link', ka, { chat: 'wombat' });
        assert.ok(none.status === 404 && /MakerQ quotes/.test(none.json.error), 'an unknown name lists the chats');
        const linked = await T('link', ka, { chat: 'makerq' });
        assert.strictEqual(linked.status, 200, JSON.stringify(linked.json));
        assert.ok(/^Linked/.test(linked.json.text) && /"MakerQ quotes"/.test(linked.json.text), linked.json.text);
        let lg = (await state()).groups;
        assert.deepStrictEqual([lg.length, lg[0].name, lg[0].members.map((m) => m.role)], [1, 'Pulse work + MakerQ quotes', ['Pulse work', 'MakerQ quotes']]);
        assert.ok(/^Already linked/.test((await T('link', kb, { chat: 'Pulse work' })).json.text));
        const link = (body) => request(PORT, 'POST', '/api/link', { body, headers: H });
        assert.strictEqual((await link({ tid: ta, other: { tid: ta } })).status, 400, 'a chat cannot link to itself');
        assert.strictEqual((await link({ tid: ta, other: { sessionId: 'nope' } })).status, 400);
        // A chat outside any group joins the other chat's group.
        await leave(lg[0].id, tb);
        const ui = await link({ tid: tb, other: { sessionId: SA } });
        assert.strictEqual(ui.status, 200, JSON.stringify(ui.json));
        lg = (await state()).groups;
        assert.deepStrictEqual([lg.length, lg[0].id, lg[0].members.map((m) => m.tid)], [1, ui.json.id, [ta, tb]]);
        assert.strictEqual((await request(PORT, 'POST', '/api/groups/delete', { body: { id: ui.json.id }, headers: H })).status, 200);
      } finally {
        sreq.destroy();
      }
    });
  } finally {
    srv.kill();
    await stopHost(data, httpPipe);
  }

  const total = passed + failures.length;
  if (failures.length) {
    console.log(`FAILED ${failures.length} of ${total}`);
    for (const f of failures) console.log('  x ' + f);
    process.exit(1);
  }
  console.log(`all ${total} checks passed`);
})();
