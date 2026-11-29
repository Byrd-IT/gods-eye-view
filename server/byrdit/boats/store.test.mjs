// Byrd-IT boat history: the shared list on disk (card t_18bdc983).
//
// These tests pin the rules the design contract states for the store and
// nothing else: the seed appears once, one record per MMSI, a removal is a soft
// delete that only the adder or the admin may do, a re-add keeps the old record
// in `previous`, the selection is per user and holds active boats only, and the
// root is 0700 with 0600 files.

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, statSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { MAX_BULK, SEED_BOATS, SEED_USER, createStore } from './store.js';

/** A fresh root below a temp dir, so the store creates the directory itself. */
function tmpRoot() {
  return path.join(mkdtempSync(path.join(os.tmpdir(), 'boats-')), 'data');
}

function rawList(root) {
  return JSON.parse(readFileSync(path.join(root, 'list.json'), 'utf8'));
}

const isCode = (code, status) => (error) =>
  error?.code === code && (status === undefined || error.status === status);

test('the seed is written once, with the three contract boats added by seed', () => {
  const root = tmpRoot();
  const first = createStore({ root }).list('alice');
  assert.deepEqual(
    first.boats.map((boat) => boat.mmsi),
    SEED_BOATS.map((boat) => boat.mmsi),
  );
  assert.deepEqual(
    first.boats.map((boat) => boat.addedBy),
    [SEED_USER, SEED_USER, SEED_USER],
  );
  assert.equal(first.boats[0].name, 'Annie Girl');
  assert.deepEqual(first.selected, []);
  assert.deepEqual(
    first.boats.map((boat) => boat.canRemove),
    [false, false, false],
  );
  // A second process (a second store) reads the file, it does not seed again.
  assert.equal(
    createStore({ root }).list('alice').boats.length,
    SEED_BOATS.length,
  );
  assert.equal(rawList(root).boats.length, SEED_BOATS.length);
});

test('add: one record per MMSI, an active duplicate answers existed', () => {
  const store = createStore({ root: tmpRoot() });
  const added = store.add('alice', {
    mmsi: '111111111',
    name: '  Test   Boat ',
  });
  assert.equal(added.existed, false);
  assert.equal(added.boat.name, 'Test Boat');
  assert.equal(added.boat.addedBy, 'alice');
  assert.equal(added.boat.canRemove, true);

  const dup = store.add('bob', { mmsi: '111111111', name: 'Other' });
  assert.equal(dup.existed, true);
  assert.equal(dup.boat.name, 'Test Boat', 'the first name is kept');
  assert.equal(store.list('alice').boats.length, SEED_BOATS.length + 1);

  assert.throws(
    () => store.add('alice', { mmsi: '12345' }),
    isCode('bad-mmsi', 400),
  );
  assert.throws(
    () => store.add('alice', { mmsi: ' 111111111' }),
    isCode('bad-mmsi'),
    'never repaired',
  );
});

test('re-activating a removed boat keeps the previous record', () => {
  const root = tmpRoot();
  const store = createStore({ root });
  store.add('alice', { mmsi: '111111111', name: 'First' });
  store.remove('alice', '111111111');
  const back = store.add('bob', { mmsi: '111111111', name: 'Second' });
  assert.equal(back.existed, false);
  assert.equal(back.boat.addedBy, 'bob');

  const record = rawList(root).boats.find((boat) => boat.mmsi === '111111111');
  assert.equal(record.name, 'Second');
  assert.equal(record.removedAt, undefined);
  assert.equal(record.removedBy, undefined);
  assert.equal(record.previous.length, 1);
  assert.equal(record.previous[0].name, 'First');
  assert.equal(record.previous[0].addedBy, 'alice');
  assert.equal(record.previous[0].removedBy, 'alice');
  assert.ok(record.previous[0].removedAt);
  assert.equal(
    store.list('bob').boats.filter((boat) => boat.mmsi === '111111111').length,
    1,
  );
});

test('bulk caps at 50 and refuses the rest', () => {
  const store = createStore({ root: tmpRoot() });
  const many = (n) =>
    Array.from({ length: n }, (_, i) => ({ mmsi: String(500000000 + i) }));
  assert.equal(store.addMany('alice', many(MAX_BULK)).added.length, MAX_BULK);
  assert.throws(
    () => store.addMany('alice', many(MAX_BULK + 1)),
    isCode('bad-request', 400),
  );
  const mixed = store.addMany('bob', [
    { mmsi: '600000001' },
    { mmsi: 'nope' },
    { mmsi: '600000001' },
  ]);
  assert.equal(mixed.added.length, 1);
  assert.equal(mixed.existed.length, 1);
  assert.deepEqual(mixed.refused, [{ mmsi: 'nope', reason: 'bad-mmsi' }]);
});

test('remove: the adder or the admin; a seed boat is the admin alone', () => {
  const store = createStore({ root: tmpRoot() });
  store.add('alice', { mmsi: '111111111' });
  assert.throws(
    () => store.remove('bob', '111111111'),
    isCode('forbidden', 403),
  );
  assert.throws(
    () => store.remove('alice', SEED_BOATS[0].mmsi),
    isCode('forbidden'),
  );
  assert.throws(
    () => store.remove('byrdit', SEED_BOATS[0].mmsi, { admin: false }),
    isCode('forbidden'),
    'the admin may remove a seed boat only as the admin',
  );
  assert.equal(store.remove('alice', '111111111').mmsi, '111111111');
  assert.equal(
    store.remove('bob', SEED_BOATS[1].mmsi, { admin: true }).mmsi,
    SEED_BOATS[1].mmsi,
  );
  assert.throws(
    () => store.remove('bob', '222222222'),
    isCode('not-found', 404),
  );
});

test('a removed boat is hidden from the list and still on disk', () => {
  const root = tmpRoot();
  const store = createStore({ root });
  store.add('alice', { mmsi: '111111111', name: 'Gone' });
  store.remove('alice', '111111111');

  const list = store.list('alice');
  assert.ok(!list.boats.some((boat) => boat.mmsi === '111111111'));
  const record = rawList(root).boats.find((boat) => boat.mmsi === '111111111');
  assert.equal(record.removedBy, 'alice');
  assert.ok(record.removedAt);
  assert.equal(record.name, 'Gone');

  const admin = store.list('byrdit', { admin: true, removed: true });
  assert.deepEqual(
    admin.removed.map((boat) => boat.mmsi),
    ['111111111'],
  );
  assert.equal(admin.removed[0].removedBy, 'alice');
  assert.equal(
    store.list('alice', { admin: false, removed: true }).removed,
    undefined,
    'only the admin sees the removed boats',
  );
});

test('the selection is per user, isolated and filtered to active boats', () => {
  const store = createStore({ root: tmpRoot() });
  store.add('alice', { mmsi: '111111111' });
  store.add('bob', { mmsi: '222222222' });

  const chosen = store.select('alice', [
    '111111111',
    '222222222',
    '999999999',
    'abc',
  ]);
  assert.deepEqual(chosen.selected, ['111111111', '222222222']);
  assert.deepEqual(store.list('alice').selected, ['111111111', '222222222']);
  assert.deepEqual(store.list('bob').selected, [], 'another user has none');

  store.remove('bob', '222222222');
  assert.deepEqual(
    store.list('alice').selected,
    ['111111111'],
    'a removed boat drops out of the selection',
  );

  assert.throws(
    () =>
      store.select(
        'alice',
        Array.from({ length: 51 }, (_, i) => String(700000000 + i)),
      ),
    isCode('bad-request', 400),
  );
});

test('the root is 0700 and every file 0600', () => {
  const root = tmpRoot();
  const store = createStore({ root });
  store.list('alice');
  store.select('alice', [SEED_BOATS[0].mmsi]);
  assert.equal(statSync(root).mode & 0o777, 0o700);
  assert.equal(statSync(path.join(root, 'list.json')).mode & 0o777, 0o600);
  assert.equal(statSync(path.join(root, 'selections')).mode & 0o777, 0o700);
  assert.equal(
    statSync(path.join(root, 'selections', 'alice.json')).mode & 0o777,
    0o600,
  );
});
