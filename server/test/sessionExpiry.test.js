// Run with: node --test test/   (from the server folder).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cs-sess-'));
process.env.DATA_DIR = dir;
const { createSessionToken, verifySessionToken } = await import('../src/userAuth.js');
const { writeDb, readDb } = await import('../src/db.js');

test('topspinstaff gets a ~10 year session, everyone else 24 hours', () => {
  const db = readDb();
  db.users = [
    { id: 'u1', email: ' TopSpinStaff@Gmail.com ' },
    { id: 'u2', email: 'someone@example.com' },
  ];
  writeDb(db);
  const day = 24 * 60 * 60 * 1000;
  const a = createSessionToken('u1');
  const b = createSessionToken('u2');
  assert.ok(a.expiresAt - Date.now() > 3000 * day);
  assert.ok(b.expiresAt - Date.now() <= day + 1000);
  assert.equal(verifySessionToken(a.token).userId, 'u1');
  assert.equal(verifySessionToken(b.token).userId, 'u2');
});
