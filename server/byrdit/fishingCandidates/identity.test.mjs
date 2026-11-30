import test from 'node:test';
import assert from 'node:assert/strict';
import { ALLOWED_USERS, fishingCandidatesIdentity } from './identity.js';

// A fake trusted reverse proxy address; nothing here touches a network.
const PROXY = '10.0.0.9';
const ENV = { GEV_TRUSTED_PROXIES: PROXY };

/** A plain-object stand-in for an IncomingMessage: only the peer and header. */
function fakeRequest({ user, peer = PROXY } = {}) {
  const headers = {};
  if (user !== undefined) headers['x-gev-user'] = user;
  return { headers, socket: { remoteAddress: peer } };
}

test('allow-list is exactly the three hardcoded logins', () => {
  assert.deepEqual([...ALLOWED_USERS], ['audis', 'byrdit', 'phil']);
});

test('identity: a trusted proxy naming audis is allowed', () => {
  const who = fishingCandidatesIdentity(fakeRequest({ user: 'audis' }), ENV);
  assert.deepEqual(who, { user: 'audis', allowed: true });
});

test('identity: a trusted proxy naming byrdit is allowed', () => {
  const who = fishingCandidatesIdentity(fakeRequest({ user: 'byrdit' }), ENV);
  assert.deepEqual(who, { user: 'byrdit', allowed: true });
});

test('identity: a trusted proxy naming phil (stored as Phil in NPM) is allowed', () => {
  for (const user of ['phil', 'Phil']) {
    const who = fishingCandidatesIdentity(fakeRequest({ user }), ENV);
    assert.deepEqual(who, { user: 'phil', allowed: true });
  }
});

test('identity: the login name is normalised, so case does not matter', () => {
  const who = fishingCandidatesIdentity(fakeRequest({ user: 'Audis' }), ENV);
  assert.deepEqual(who, { user: 'audis', allowed: true });
});

test('identity: another real GEV login is identified but NOT allowed', () => {
  const who = fishingCandidatesIdentity(fakeRequest({ user: 'todd' }), ENV);
  assert.deepEqual(who, { user: 'todd', allowed: false });
});

test('identity: an admin-looking name is not in the allow-list', () => {
  for (const user of ['admin', 'ADMIN', 'administrator', 'root']) {
    assert.deepEqual(
      fishingCandidatesIdentity(fakeRequest({ user }), ENV),
      { user: user.toLowerCase(), allowed: false },
      `unexpected access for ${user}`,
    );
  }
});

test('identity: a malformed name is no identity at all', () => {
  // Never repaired: these come back with no user and no access.
  for (const user of [
    'byrdit/../x',
    'audis byrdit',
    'audis,byrdit',
    '-audis',
    '',
    '   ',
  ]) {
    assert.deepEqual(
      fishingCandidatesIdentity(fakeRequest({ user }), ENV),
      { user: null, allowed: false },
      `unexpected identity for ${JSON.stringify(user)}`,
    );
  }
  // No header at all is the same as a bad one.
  assert.deepEqual(fishingCandidatesIdentity(fakeRequest(), ENV), {
    user: null,
    allowed: false,
  });
});

test('identity: an unproxied peer cannot name itself, even as audis', () => {
  // GEV_TRUSTED_PROXIES unset: this is a direct LAN request to port 4173.
  for (const env of [{}, { GEV_TRUSTED_PROXIES: '' }]) {
    assert.deepEqual(
      fishingCandidatesIdentity(fakeRequest({ user: 'audis' }), env),
      { user: null, allowed: false },
    );
  }
  // A trusted-proxy list that does not include this peer is the same thing.
  assert.deepEqual(
    fishingCandidatesIdentity(
      fakeRequest({ user: 'audis', peer: '10.0.0.10' }),
      ENV,
    ),
    { user: null, allowed: false },
  );
});

test('identity: an IPv4-mapped proxy peer is still the trusted proxy', () => {
  const who = fishingCandidatesIdentity(
    fakeRequest({ user: 'byrdit', peer: '::ffff:10.0.0.9' }),
    ENV,
  );
  assert.deepEqual(who, { user: 'byrdit', allowed: true });
});
