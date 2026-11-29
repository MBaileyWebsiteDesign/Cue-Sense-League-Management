// Web Push (RFC 8030 / 8291 aes128gcm / 8292 VAPID) with no extra dependency,
// so the server's package-lock.json is untouched. Used to push a notification
// to a player's installed app / browser when they get a new message or a
// result is waiting for their confirmation.
//
// VAPID keys: generated once and kept in DATA_DIR/vapid.json (the same
// persistent volume as db.json), so no Fly secret has to be set. If that file
// is ever lost, new keys are generated and players simply switch push on again.
import crypto from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';

const b64u = (buf) => Buffer.from(buf).toString('base64url');
const fromB64u = (s) => Buffer.from(String(s), 'base64url');

export function loadVapid(dataDir) {
  const file = path.join(dataDir, 'vapid.json');
  if (existsSync(file)) {
    try {
      const k = JSON.parse(readFileSync(file, 'utf8'));
      if (k.publicKey && k.privateJwk) return k;
    } catch { /* regenerate below */ }
  }
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const jwk = publicKey.export({ format: 'jwk' });
  const raw = Buffer.concat([Buffer.from([4]), fromB64u(jwk.x), fromB64u(jwk.y)]);
  const keys = { publicKey: b64u(raw), privateJwk: privateKey.export({ format: 'jwk' }) };
  writeFileSync(file, JSON.stringify(keys), { mode: 0o600 });
  return keys;
}

export function vapidJwt(endpoint, keys, subject) {
  const header = b64u(JSON.stringify({ typ: 'JWT', alg: 'ES256' }));
  const claims = b64u(JSON.stringify({
    aud: new URL(endpoint).origin,
    exp: Math.floor(Date.now() / 1000) + 12 * 3600,
    sub: subject,
  }));
  const key = crypto.createPrivateKey({ key: keys.privateJwk, format: 'jwk' });
  const sig = crypto.sign('sha256', Buffer.from(`${header}.${claims}`), { key, dsaEncoding: 'ieee-p1363' });
  return `${header}.${claims}.${b64u(sig)}`;
}

// RFC 8291 message encryption (aes128gcm content coding, single record).
export function encryptPayload(sub, payload) {
  const uaPublic = fromB64u(sub.keys.p256dh);
  const authSecret = fromB64u(sub.keys.auth);
  const ecdh = crypto.createECDH('prime256v1');
  ecdh.generateKeys();
  const asPublic = ecdh.getPublicKey();
  const shared = ecdh.computeSecret(uaPublic);
  const salt = crypto.randomBytes(16);
  const keyInfo = Buffer.concat([Buffer.from('WebPush: info\0'), uaPublic, asPublic]);
  const ikm = Buffer.from(crypto.hkdfSync('sha256', shared, authSecret, keyInfo, 32));
  const cek = Buffer.from(crypto.hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: aes128gcm\0'), 16));
  const nonce = Buffer.from(crypto.hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: nonce\0'), 12));
  const data = Buffer.concat([Buffer.from(JSON.stringify(payload)), Buffer.from([2])]);
  const cipher = crypto.createCipheriv('aes-128-gcm', cek, nonce);
  const enc = Buffer.concat([cipher.update(data), cipher.final(), cipher.getAuthTag()]);
  const rs = Buffer.alloc(4);
  rs.writeUInt32BE(4096);
  return Buffer.concat([salt, rs, Buffer.from([asPublic.length]), asPublic, enc]);
}

// Resolves to the push service's HTTP status (201 = accepted, 404/410 = the
// subscription is gone and should be deleted).
export async function sendWebPush(keys, sub, payload, { subject, ttl = 3600, urgency = 'normal' } = {}) {
  const body = encryptPayload(sub, payload);
  const jwt = vapidJwt(sub.endpoint, keys, subject);
  const res = await fetch(sub.endpoint, {
    method: 'POST',
    headers: {
      'Content-Encoding': 'aes128gcm',
      'Content-Type': 'application/octet-stream',
      TTL: String(ttl),
      Urgency: urgency,
      Authorization: `vapid t=${jwt}, k=${keys.publicKey}`,
    },
    body,
    signal: AbortSignal.timeout(10000),
  });
  return res.status;
}
