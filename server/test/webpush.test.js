import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { loadVapid, vapidJwt, encryptPayload } from '../src/webpush.js';

const fromB64u = (s) => Buffer.from(s, 'base64url');

// Receiver side of RFC 8291, written independently of the sender code.
function decrypt(body, uaEcdh, authSecret) {
  const salt = body.subarray(0, 16);
  const idLen = body[20];
  const asPublic = body.subarray(21, 21 + idLen);
  const ct = body.subarray(21 + idLen);
  const uaPublic = uaEcdh.getPublicKey();
  const shared = uaEcdh.computeSecret(asPublic);
  const ikm = Buffer.from(crypto.hkdfSync('sha256', shared, authSecret,
    Buffer.concat([Buffer.from('WebPush: info\0'), uaPublic, asPublic]), 32));
  const cek = Buffer.from(crypto.hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: aes128gcm\0'), 16));
  const nonce = Buffer.from(crypto.hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: nonce\0'), 12));
  const d = crypto.createDecipheriv('aes-128-gcm', cek, nonce);
  d.setAuthTag(ct.subarray(ct.length - 16));
  const plain = Buffer.concat([d.update(ct.subarray(0, ct.length - 16)), d.final()]);
  assert.equal(plain[plain.length - 1], 2, 'padding delimiter');
  return JSON.parse(plain.subarray(0, plain.length - 1).toString());
}

test('payload encrypts and decrypts for the subscribed browser', () => {
  const ua = crypto.createECDH('prime256v1');
  ua.generateKeys();
  const auth = crypto.randomBytes(16);
  const sub = { endpoint: 'https://push.example/abc', keys: { p256dh: ua.getPublicKey().toString('base64url'), auth: auth.toString('base64url') } };
  const payload = { title: 'Alex Morgan', body: 'sent you a message', url: '/messages/1', badgeCount: 3 };
  assert.deepEqual(decrypt(encryptPayload(sub, payload), ua, auth), payload);
});

test('VAPID keys persist and the JWT verifies with the public key', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'vapid-'));
  const keys = loadVapid(dir);
  assert.equal(loadVapid(dir).publicKey, keys.publicKey, 'reloaded, not regenerated');
  const raw = fromB64u(keys.publicKey);
  assert.equal(raw.length, 65);
  const jwt = vapidJwt('https://fcm.googleapis.com/fcm/send/xyz', keys, 'https://app.cuesense.co.uk');
  const [h, c, s] = jwt.split('.');
  const pub = crypto.createPublicKey({ key: { kty: 'EC', crv: 'P-256', x: raw.subarray(1, 33).toString('base64url'), y: raw.subarray(33).toString('base64url') }, format: 'jwk' });
  assert.ok(crypto.verify('sha256', Buffer.from(`${h}.${c}`), { key: pub, dsaEncoding: 'ieee-p1363' }, fromB64u(s)));
  const claims = JSON.parse(fromB64u(c).toString());
  assert.equal(claims.aud, 'https://fcm.googleapis.com');
  assert.ok(claims.exp > Date.now() / 1000);
});
