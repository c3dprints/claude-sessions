'use strict';
// Web push to paired phones, with Node's own crypto (no packages): VAPID (RFC 8292)
// signs who is sending, aes128gcm (RFC 8291) encrypts the message so the push service
// (Google, Mozilla, Apple, Microsoft) only carries it and cannot read it.
// push.json in the data folder: { vapid: { publicKey, privateKey }, subs: [{ deviceId, endpoint, p256dh, auth, added }] }

const fs = require('fs');
const path = require('path');
const https = require('https');
const crypto = require('crypto');

// Only the browsers' own push services; anything else could point the PC at another server.
const PUSH_HOSTS = ['fcm.googleapis.com', 'updates.push.services.mozilla.com', 'push.services.mozilla.com', 'notify.windows.com', 'push.apple.com'];
const MAX_SUBS = 20;
const SUBJECT = 'https://github.com/c3dprints/claude-sessions';

const b64u = (buf) => Buffer.from(buf).toString('base64url');
const unb64u = (s) => Buffer.from(String(s), 'base64url');

function pushHostOk(endpoint) {
  let u;
  try { u = new URL(endpoint); } catch { return false; }
  if (u.protocol !== 'https:' || u.port || u.username || u.password) return false;
  const h = u.hostname.toLowerCase();
  return PUSH_HOSTS.some((p) => h === p || h.endsWith('.' + p));
}

function newVapid() {
  const ecdh = crypto.createECDH('prime256v1');
  ecdh.generateKeys();
  return { publicKey: b64u(ecdh.getPublicKey()), privateKey: b64u(ecdh.getPrivateKey()) };
}

function vapidKeyObject(v) {
  const pub = unb64u(v.publicKey);
  return crypto.createPrivateKey({
    key: { kty: 'EC', crv: 'P-256', d: v.privateKey, x: b64u(pub.subarray(1, 33)), y: b64u(pub.subarray(33, 65)) },
    format: 'jwk',
  });
}

// The signed token that says this PC sent it, good for 12 hours, for one push service.
function vapidJwt(v, audience, now = Date.now()) {
  const head = b64u(JSON.stringify({ typ: 'JWT', alg: 'ES256' }));
  const body = b64u(JSON.stringify({ aud: audience, exp: Math.floor(now / 1000) + 12 * 3600, sub: SUBJECT }));
  const sig = crypto.sign('sha256', Buffer.from(`${head}.${body}`), { key: vapidKeyObject(v), dsaEncoding: 'ieee-p1363' });
  return `${head}.${body}.${b64u(sig)}`;
}

// RFC 8291: one aes128gcm record, readable only by the phone that made the subscription.
function encrypt(payload, sub, { salt = crypto.randomBytes(16), ecdh = null } = {}) {
  const uaPublic = unb64u(sub.p256dh);
  const authSecret = unb64u(sub.auth);
  if (uaPublic.length !== 65 || authSecret.length !== 16) throw new Error('bad subscription keys');
  const as = ecdh || crypto.createECDH('prime256v1');
  if (!ecdh) as.generateKeys();
  const asPublic = as.getPublicKey();
  const shared = as.computeSecret(uaPublic);
  const keyInfo = Buffer.concat([Buffer.from('WebPush: info\0'), uaPublic, asPublic]);
  const ikm = Buffer.from(crypto.hkdfSync('sha256', shared, authSecret, keyInfo, 32));
  const cek = Buffer.from(crypto.hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: aes128gcm\0'), 16));
  const nonce = Buffer.from(crypto.hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: nonce\0'), 12));
  const c = crypto.createCipheriv('aes-128-gcm', cek, nonce);
  const body = Buffer.concat([c.update(Buffer.concat([Buffer.from(payload), Buffer.from([2])])), c.final(), c.getAuthTag()]);
  const rs = Buffer.alloc(4);
  rs.writeUInt32BE(4096);
  return Buffer.concat([salt, rs, Buffer.from([asPublic.length]), asPublic, body]);
}

class Push {
  constructor(dataDir) {
    this.file = path.join(dataDir, 'push.json');
    this.vapid = null;
    this.subs = [];
    try {
      const j = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      if (j.vapid && j.vapid.publicKey && j.vapid.privateKey) this.vapid = j.vapid;
      if (Array.isArray(j.subs)) this.subs = j.subs.filter((s) => s && pushHostOk(s.endpoint));
    } catch { /* first run */ }
  }

  save() {
    const tmp = this.file + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify({ vapid: this.vapid, subs: this.subs }, null, 2));
    fs.renameSync(tmp, this.file);
  }

  publicKey() {
    if (!this.vapid) { this.vapid = newVapid(); this.save(); }
    return this.vapid.publicKey;
  }

  // One subscription per paired device: a new one replaces that device's old one.
  subscribe(deviceId, sub) {
    const endpoint = String((sub && sub.endpoint) || '');
    const keys = (sub && sub.keys) || {};
    if (!pushHostOk(endpoint)) throw Object.assign(new Error('that is not a known push service'), { code: 400 });
    if (unb64u(keys.p256dh || '').length !== 65 || unb64u(keys.auth || '').length !== 16) throw Object.assign(new Error('bad subscription keys'), { code: 400 });
    this.subs = this.subs.filter((s) => s.deviceId !== deviceId && s.endpoint !== endpoint);
    this.subs.push({ deviceId, endpoint, p256dh: keys.p256dh, auth: keys.auth, added: Date.now() });
    while (this.subs.length > MAX_SUBS) this.subs.shift();
    this.save();
  }

  unsubscribe(deviceId) {
    const before = this.subs.length;
    this.subs = deviceId === 'all' ? [] : this.subs.filter((s) => s.deviceId !== deviceId);
    if (this.subs.length !== before) this.save();
  }

  has(deviceId) { return this.subs.some((s) => s.deviceId === deviceId); }

  // Sends to every phone; a subscription the push service says is gone is dropped.
  async sendAll(message) {
    const results = await Promise.all(this.subs.map((s) => this.send(s, message).then((status) => ({ s, status }))));
    const gone = results.filter((r) => r.status === 404 || r.status === 410).map((r) => r.s.endpoint);
    if (gone.length) { this.subs = this.subs.filter((s) => !gone.includes(s.endpoint)); this.save(); }
    return results.map((r) => r.status);
  }

  send(sub, message) {
    this.publicKey();
    const u = new URL(sub.endpoint);
    const body = encrypt(JSON.stringify(message), sub);
    const jwt = vapidJwt(this.vapid, u.origin);
    return new Promise((resolve) => {
      const req = https.request(u, {
        method: 'POST', timeout: 15000,
        headers: {
          TTL: '3600', Urgency: 'high', 'Content-Encoding': 'aes128gcm', 'Content-Type': 'application/octet-stream',
          'Content-Length': body.length, Authorization: `vapid t=${jwt}, k=${this.vapid.publicKey}`,
        },
      }, (res) => { res.resume(); resolve(res.statusCode); });
      req.on('timeout', () => req.destroy());
      req.on('error', () => resolve(0));
      req.end(body);
    });
  }
}

module.exports = { Push, encrypt, vapidJwt, newVapid, pushHostOk };
