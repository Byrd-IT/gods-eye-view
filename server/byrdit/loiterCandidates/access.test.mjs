import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  ALLOWED_USERS_ENV,
  DEFAULT_ALLOWED_USERS,
  allowedUsers,
  isAllowedCaller,
} from './access.js';

test('default allow-list is exactly byrdit and audis', () => {
  assert.deepEqual([...allowedUsers({})].sort(), ['audis', 'byrdit']);
  assert.deepEqual([...DEFAULT_ALLOWED_USERS].sort(), ['audis', 'byrdit']);
});

test('isAllowedCaller: null identity, and every non-listed login, is refused', () => {
  assert.equal(isAllowedCaller(null, {}), false);
  assert.equal(isAllowedCaller({ user: 'todd', admin: false }, {}), false);
  assert.equal(isAllowedCaller({ user: 'byrdit', admin: true }, {}), true);
  assert.equal(isAllowedCaller({ user: 'audis', admin: false }, {}), true);
});

test('env override replaces the default list', () => {
  const env = { [ALLOWED_USERS_ENV]: 'ryan,emily' };
  assert.deepEqual([...allowedUsers(env)].sort(), ['emily', 'ryan']);
  assert.equal(isAllowedCaller({ user: 'byrdit' }, env), false);
  assert.equal(isAllowedCaller({ user: 'ryan' }, env), true);
});

test('env override is case-insensitive and trims whitespace', () => {
  const env = { [ALLOWED_USERS_ENV]: ' Byrdit , AUDIS ' };
  assert.deepEqual([...allowedUsers(env)].sort(), ['audis', 'byrdit']);
});

test('a malformed env override (no valid names) falls back to the default, never to "nobody" or "everybody"', () => {
  const env = { [ALLOWED_USERS_ENV]: '../x, , !!!' };
  assert.deepEqual([...allowedUsers(env)].sort(), ['audis', 'byrdit']);
});

test('an env override keeps only the valid names, dropping malformed ones', () => {
  const env = { [ALLOWED_USERS_ENV]: 'ryan,../x,emily' };
  assert.deepEqual([...allowedUsers(env)].sort(), ['emily', 'ryan']);
});
