import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import {
  generateShortSessionId,
  saveSession,
  getSession,
  deleteSession,
  listSessions
} from '../sessionStore.js';

test('generateShortSessionId creates valid short IDs with custom prefix', () => {
  const id1 = generateShortSessionId('MIAS_LITE_~');
  assert.ok(id1.startsWith('MIAS_LITE_~'));
  assert.equal(id1.length, 'MIAS_LITE_~'.length + 10);
  assert.match(id1, /^MIAS_LITE_~[A-Za-z0-9]{10}$/);

  const id2 = generateShortSessionId('MIAS_LITE_~');
  assert.notEqual(id1, id2, 'Generated session IDs must be unique');
});

test('saveSession, getSession, listSessions and deleteSession lifecycle', () => {
  const testId = generateShortSessionId('TEST_~');
  const mockCreds = {
    noiseKey: { private: 'test_priv', public: 'test_pub' },
    me: { id: '2348012345678:1@s.whatsapp.net', name: 'Tester' }
  };

  const saveRes = saveSession(testId, mockCreds, '2348012345678');
  assert.ok(saveRes.ok);

  const retrieved = getSession(testId);
  assert.ok(retrieved);
  assert.equal(retrieved.sessionId, testId);
  assert.equal(retrieved.phoneNumber, '2348012345678');
  assert.deepEqual(retrieved.creds, mockCreds);

  const list = listSessions();
  const found = list.find(s => s.sessionId === testId);
  assert.ok(found, 'Session should be found in listSessions');

  const delRes = deleteSession(testId);
  assert.equal(delRes, true);

  const afterDel = getSession(testId);
  assert.equal(afterDel, null);
});

test('session tokens are opaque, high-entropy references and do not embed credential JSON', () => {
  const token = generateShortSessionId('JUST_X~');
  const creds = { noiseKey: { private: 'not-in-token' }, me: { id: '2348012345678:1@s.whatsapp.net' } };
  const saveRes = saveSession(token, creds, '2348012345678');
  assert.ok(saveRes.ok);
  assert.match(token, /^JUST_X~[A-Za-z0-9]{10}$/);
  assert.equal(Buffer.from(token.slice('JUST_X~'.length), 'base64url').toString('utf8').includes('not-in-token'), false);
  assert.deepEqual(getSession(token).creds, creds);
  assert.equal(deleteSession(token), true);
});

test('getSession cleanly decodes inline base64 credentials with MIAS_LITE_MDX prefix', () => {
  const creds = {
    noiseKey: { private: 'priv', public: 'pub' },
    me: { id: '2349012345678:0@s.whatsapp.net', name: 'Mias User' },
    registrationId: 12345
  };
  const b64 = Buffer.from(JSON.stringify(creds)).toString('base64');
  const sessionId = `MIAS_LITE_MDX~${b64}`;

  const retrieved = getSession(sessionId);
  assert.ok(retrieved, 'Should retrieve session from inline base64');
  assert.equal(retrieved.sessionId, sessionId);
  assert.equal(retrieved.phoneNumber, '2349012345678');
  assert.deepEqual(retrieved.creds, creds);
});

test('getSession cleanly decodes inline base64 credentials with URL-safe characters and no padding', () => {
  const creds = {
    noiseKey: { private: 'priv_key-test' },
    me: { id: '1234567890:1@s.whatsapp.net' }
  };
  let b64url = Buffer.from(JSON.stringify(creds)).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  const sessionId = `JUST_X~${b64url}`;

  const retrieved = getSession(sessionId);
  assert.ok(retrieved, 'Should retrieve session from url-safe unpadded base64');
  assert.equal(retrieved.phoneNumber, '1234567890');
  assert.deepEqual(retrieved.creds, creds);
});
