import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  ALLOWED_USERS_ENV,
  DEFAULT_ALLOWED_USERS,
  allowedUsers,
  isAllowedCaller,
} from './access.js';

/** Isolated QA-viewers file; `names === null` means no file at all. */
function withQaViewers(names, fn) {
  const dir = mkdtempSync(path.join(tmpdir(), 'loiter-access-qa-'));
  const file = path.join(dir, 'qa-viewers.json');
  if (names !== null) writeFileSync(file, JSON.stringify(names));
  try {
    return fn({ file, env: { GEV_QA_VIEWERS_FILE: file } });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test('default allow-list is exactly the owner login, byrdit', () => {
  assert.deepEqual([...allowedUsers({})], ['byrdit']);
  assert.deepEqual([...DEFAULT_ALLOWED_USERS], ['byrdit']);
});

test('isAllowedCaller: null identity, and every login not on the default list, is refused', () => {
  assert.equal(isAllowedCaller(null, {}), false);
  assert.equal(isAllowedCaller({ user: 'mallory', admin: false }, {}), false);
  assert.equal(isAllowedCaller({ user: 'alice', admin: false }, {}), false);
  assert.equal(isAllowedCaller({ user: 'byrdit', admin: true }, {}), true);
});

test('env override replaces the default list', () => {
  const env = { [ALLOWED_USERS_ENV]: 'ryan,emily' };
  assert.deepEqual([...allowedUsers(env)].sort(), ['emily', 'ryan']);
  assert.equal(isAllowedCaller({ user: 'byrdit' }, env), false);
  assert.equal(isAllowedCaller({ user: 'ryan' }, env), true);
});

test('env override is case-insensitive and trims whitespace', () => {
  const env = { [ALLOWED_USERS_ENV]: ' Byrdit , ALICE ' };
  assert.deepEqual([...allowedUsers(env)].sort(), ['alice', 'byrdit']);
});

test('a malformed env override (no valid names) falls back to the default, never to "nobody" or "everybody"', () => {
  const env = { [ALLOWED_USERS_ENV]: '../x, , !!!' };
  assert.deepEqual([...allowedUsers(env)], ['byrdit']);
});

test('an env override keeps only the valid names, dropping malformed ones', () => {
  const env = { [ALLOWED_USERS_ENV]: 'ryan,../x,emily' };
  assert.deepEqual([...allowedUsers(env)].sort(), ['emily', 'ryan']);
});

// --- QA viewers: read access only -------------------------------------------

test('a trusted QA viewer (qa-agent) may read, while other logins still may not', () => {
  withQaViewers(['qa-agent'], ({ env }) => {
    assert.equal(isAllowedCaller({ user: 'qa-agent' }, env), true);
    assert.equal(isAllowedCaller({ user: 'mallory' }, env), false);
    // The default login keeps exactly the access it had; a login the file does
    // not name gains nothing.
    assert.equal(isAllowedCaller({ user: 'byrdit' }, env), true);
    assert.equal(isAllowedCaller({ user: 'alice' }, env), false);
    assert.equal(isAllowedCaller(null, env), false);
  });
});

test('QA access is live-read: revoking qa-agent takes effect on the next call', () => {
  withQaViewers(['qa-agent'], ({ env, file }) => {
    assert.equal(isAllowedCaller({ user: 'qa-agent' }, env), true);
    writeFileSync(file, JSON.stringify([]));
    assert.equal(isAllowedCaller({ user: 'qa-agent' }, env), false);
  });
});

test('a missing QA viewers file fails closed for qa-agent', () => {
  withQaViewers(null, ({ env }) => {
    assert.equal(isAllowedCaller({ user: 'qa-agent' }, env), false);
  });
});
