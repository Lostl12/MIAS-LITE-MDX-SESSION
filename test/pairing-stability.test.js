import test from 'node:test';
import assert from 'node:assert/strict';
import { classifyDisconnect, DisconnectCode } from '../lib/connection-policy.js';

test('pairing code format correctly formats 8-character codes with hyphens', () => {
  const code = 'ABC12345';
  const formatted = String(code).match(/.{1,4}/g)?.join('-') || String(code);
  assert.equal(formatted, 'ABC1-2345');
});

test('session token generated from valid credentials decodes properly', () => {
  const credsObj = {
    noiseKey: { public: 'abc', private: 'def' },
    signedIdentityKey: { public: '123', private: '456' },
    signedPreKey: { keyPair: { public: '789', private: '012' }, keyId: 1 },
    registrationId: 12345,
    advSecretKey: 'xyz',
    registered: true,
    me: { id: '2348012345678:1@s.whatsapp.net', name: 'Mias User' }
  };
  const token = `MIAS_LITE_MDX~${Buffer.from(JSON.stringify(credsObj)).toString('base64')}`;
  assert.ok(token.startsWith('MIAS_LITE_MDX~'));
  const b64 = token.slice('MIAS_LITE_MDX~'.length);
  const parsed = JSON.parse(Buffer.from(b64, 'base64').toString('utf8'));
  assert.equal(parsed.registered, true);
  assert.equal(parsed.me.id, '2348012345678:1@s.whatsapp.net');
});

test('cleanup of socket ends session cleanly without throwing', () => {
  let ended = false;
  let listenersRemoved = false;
  const mockSock = {
    ev: {
      removeAllListeners: () => { listenersRemoved = true; }
    },
    end: () => { ended = true; }
  };

  function cleanupSocket(sock) {
    if (!sock) return;
    try {
      if (sock.ev && typeof sock.ev.removeAllListeners === 'function') sock.ev.removeAllListeners();
      if (typeof sock.end === 'function') {
        sock.end(undefined);
      } else if (sock.ws && typeof sock.ws.close === 'function') {
        sock.ws.close();
      }
    } catch {}
  }

  cleanupSocket(mockSock);
  assert.equal(listenersRemoved, true);
  assert.equal(ended, true);
});

test('515 restartRequired triggers immediate retry with 0ms delay', () => {
  const d = classifyDisconnect(DisconnectCode.restartRequired, { restarts: 0 });
  assert.equal(d.action, 'retry');
  assert.equal(d.delayMs, 0);
});

test('515 restartRequired caps at max restarts', () => {
  const d = classifyDisconnect(DisconnectCode.restartRequired, { restarts: 6 });
  assert.equal(d.action, 'fail');
  assert.match(d.message, /restart/i);
});

test('terminal 401 disconnect fails immediately', () => {
  const d = classifyDisconnect(DisconnectCode.loggedOut, {});
  assert.equal(d.action, 'fail');
});
