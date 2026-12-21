import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  ALLOWED_USERS_ENV,
  DEFAULT_ALLOWED_USERS,
  allowedUsers,
  fishingCandidatesIdentity,
} from './identity.js';

// A fake trusted reverse proxy address; nothing here touches a network.
const PROXY = '10.0.0.9';
const ENV = { GEV_TRUSTED_PROXIES: PROXY, GEV_FISHING_USERS: 'alice,byrdit,carol' };

/**
 * An isolated QA-viewers config: a fresh temp dir, one JSON file, removed
 * afterwards. `names === null` leaves the file absent (the fail-closed case).
 */
function withQaViewers(names, fn) {
  const dir = mkdtempSync(path.join(tmpdir(), 'fishing-qa-'));
  const file = path.join(dir, 'qa-viewers.json');
  if (names !== null) writeFileSync(file, JSON.stringify(names));
  try {
    return fn({ file, env: { ...ENV, GEV_QA_VIEWERS_FILE: file } });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** A plain-object stand-in for an IncomingMessage: only the peer and header. */
function fakeRequest({ user, peer = PROXY } = {}) {
  const headers = {};
  if (user !== undefined) headers['x-gev-user'] = user;
  return { headers, socket: { remoteAddress: peer } };
}

test('allow-list comes from the private setting; unset means the owner login only', () => {
  assert.equal(ALLOWED_USERS_ENV, 'GEV_FISHING_USERS');
  assert.deepEqual([...allowedUsers(ENV)], ['alice', 'byrdit', 'carol']);
  // unset, empty, or no valid name: the owner's login only, never wider
  for (const env of [{}, { GEV_FISHING_USERS: '' }, { GEV_FISHING_USERS: ' , ;; ../x' }])
    assert.deepEqual([...allowedUsers(env)], [...DEFAULT_ALLOWED_USERS]);
  assert.deepEqual([...DEFAULT_ALLOWED_USERS], ['byrdit']);
  // names are lower-cased, de-duplicated, and a malformed one is dropped
  assert.deepEqual(
    [...allowedUsers({ GEV_FISHING_USERS: ' Alice, alice ,../x, byrdit' })],
    ['alice', 'byrdit'],
  );
});

test('identity: a trusted proxy naming alice is allowed', () => {
  const who = fishingCandidatesIdentity(fakeRequest({ user: 'alice' }), ENV);
  assert.deepEqual(who, { user: 'alice', allowed: true });
});

test('identity: a trusted proxy naming byrdit is allowed', () => {
  const who = fishingCandidatesIdentity(fakeRequest({ user: 'byrdit' }), ENV);
  assert.deepEqual(who, { user: 'byrdit', allowed: true });
});

test('identity: a trusted proxy naming carol (stored as Carol in NPM) is allowed', () => {
  for (const user of ['carol', 'Carol']) {
    const who = fishingCandidatesIdentity(fakeRequest({ user }), ENV);
    assert.deepEqual(who, { user: 'carol', allowed: true });
  }
});

test('identity: the login name is normalised, so case does not matter', () => {
  const who = fishingCandidatesIdentity(fakeRequest({ user: 'Alice' }), ENV);
  assert.deepEqual(who, { user: 'alice', allowed: true });
});

test('identity: another real GEV login is identified but NOT allowed', () => {
  const who = fishingCandidatesIdentity(fakeRequest({ user: 'mallory' }), ENV);
  assert.deepEqual(who, { user: 'mallory', allowed: false });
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
    'alice byrdit',
    'alice,byrdit',
    '-alice',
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

test('identity: an unproxied peer cannot name itself, even as alice', () => {
  // GEV_TRUSTED_PROXIES unset: this is a direct LAN request to port 4173.
  for (const env of [{}, { GEV_TRUSTED_PROXIES: '' }]) {
    assert.deepEqual(
      fishingCandidatesIdentity(fakeRequest({ user: 'alice' }), env),
      { user: null, allowed: false },
    );
  }
  // A trusted-proxy list that does not include this peer is the same thing.
  assert.deepEqual(
    fishingCandidatesIdentity(
      fakeRequest({ user: 'alice', peer: '10.0.0.10' }),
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

// --- QA viewers: read access only, on top of the untouched normal gate ------

test('identity: a trusted QA viewer (qa-agent) is allowed, with its name normalised', () => {
  withQaViewers(['qa-agent'], ({ env }) => {
    assert.deepEqual(
      fishingCandidatesIdentity(fakeRequest({ user: 'qa-agent' }), env),
      { user: 'qa-agent', allowed: true },
    );
    // NPM may store the login with capitals; libraryIdentity lower-cases it.
    assert.deepEqual(
      fishingCandidatesIdentity(fakeRequest({ user: 'QA-Agent' }), env),
      { user: 'qa-agent', allowed: true },
    );
  });
});

test('identity: QA access is live-read — a revoked name loses it on the next call', () => {
  withQaViewers(['qa-agent'], ({ env, file }) => {
    assert.equal(
      fishingCandidatesIdentity(fakeRequest({ user: 'qa-agent' }), env).allowed,
      true,
    );
    writeFileSync(file, JSON.stringify([]));
    assert.deepEqual(
      fishingCandidatesIdentity(fakeRequest({ user: 'qa-agent' }), env),
      { user: 'qa-agent', allowed: false },
    );
  });
});

test('identity: another login is still refused while QA access is configured', () => {
  withQaViewers(['qa-agent'], ({ env }) => {
    assert.deepEqual(
      fishingCandidatesIdentity(fakeRequest({ user: 'mallory' }), env),
      { user: 'mallory', allowed: false },
    );
    // The original three keep exactly the access they had.
    for (const user of ['alice', 'byrdit', 'carol']) {
      assert.equal(
        fishingCandidatesIdentity(fakeRequest({ user }), env).allowed,
        true,
      );
    }
  });
});

test('identity: an untrusted peer naming qa-agent gets no QA access', () => {
  withQaViewers(['qa-agent'], ({ env }) => {
    assert.deepEqual(
      fishingCandidatesIdentity(
        fakeRequest({ user: 'qa-agent', peer: '10.0.0.10' }),
        env,
      ),
      { user: null, allowed: false },
    );
  });
});

test('identity: a missing QA viewers file fails closed for qa-agent', () => {
  withQaViewers(null, ({ env }) => {
    assert.deepEqual(
      fishingCandidatesIdentity(fakeRequest({ user: 'qa-agent' }), env),
      { user: 'qa-agent', allowed: false },
    );
  });
});
