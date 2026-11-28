// Byrd-IT NAS coverage reader: path shapes, published stamp, traversal and
// symlink escapes, size caps, the NFS hang guard, keep set listing and saving.
// Every filesystem root here is a synthetic temporary directory.
import test from 'node:test';
import assert from 'node:assert/strict';
import * as nodeFs from 'node:fs/promises';
import {
  mkdir,
  mkdtemp,
  readFile,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  COVERAGE_NAS_ROOT_ENV,
  COVERAGE_SOURCE_ENV,
  DEFAULT_COVERAGE_NAS_ROOT,
  coverageSource,
  createNasReader,
  isCoverageNasRel,
} from './nasStore.js';

const dirs = [];
async function tempRoot() {
  const dir = await mkdtemp(path.join(tmpdir(), 'cov-nas-'));
  dirs.push(dir);
  return dir;
}
test.after(async () => {
  for (const dir of dirs) await rm(dir, { recursive: true, force: true });
});

const PHOTOS = {
  photos: [
    { name: 'a.jpg', placed: true },
    { name: 'b.jpg', placed: true },
    { name: 'c.jpg', placed: false },
  ],
};
const STAMP = JSON.stringify({ schema: 'gev-cov-publish/1', id: 'x' });
const BUILD_ID = 'cm_s6_abcdefabcd';
const RANCH_REL = `byrd_ranch/ranch-grow-1127-235038-a04b91/cov/${BUILD_ID}`;

async function writeAsset(dir, rel, bytes) {
  const file = path.join(dir, ...rel.split('/'));
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, bytes);
  return file;
}

/** An overlay folder: the data files, an empty keepsets/ and the stamp. */
async function publish(root, rel, { stamp = true, keepsetDir = true } = {}) {
  const dir = path.join(root, ...rel.split('/'));
  await mkdir(dir, { recursive: true });
  if (keepsetDir) await mkdir(path.join(dir, 'keepsets'), { recursive: true });
  await writeFile(path.join(dir, 'model.json'), '{"label":"nas"}');
  await writeFile(path.join(dir, 'photos.json'), JSON.stringify(PHOTOS));
  await writeFile(path.join(dir, 'cells.json'), '{"cells":[]}');
  await writeFile(path.join(dir, 'points.bin'), Buffer.from([0, 1, 2, 3]));
  await writeAsset(dir, 'thumbs/a.jpg', Buffer.from('jpeg'));
  if (stamp) await writeFile(path.join(dir, 'cov-publish.json'), STAMP);
  return dir;
}

/** A reader over the real fs that counts every call it makes. */
function countingReader(options = {}) {
  const calls = [];
  const fsImpl = {};
  for (const name of [
    'realpath',
    'stat',
    'open',
    'readdir',
    'writeFile',
    'rename',
    'link',
    'unlink',
  ]) {
    fsImpl[name] = (...args) => {
      calls.push({ name, args });
      return nodeFs[name](...args);
    };
  }
  const logs = [];
  const reader = createNasReader({
    timeoutMs: 2000,
    fsImpl,
    logger: { info: (line) => logs.push(line), error: (line) => logs.push(line) },
    ...options,
  });
  return { reader, calls, logs };
}

test('NAS settings are exported and an unknown source means nas', () => {
  assert.equal(COVERAGE_NAS_ROOT_ENV, 'GEV_COVERAGE_NAS_ROOT');
  assert.equal(COVERAGE_SOURCE_ENV, 'GEV_COVERAGE_SOURCE');
  assert.equal(
    DEFAULT_COVERAGE_NAS_ROOT,
    '/mnt/byrd_it_public_share/map_builds',
  );
  assert.equal(coverageSource({}), 'nas');
  assert.equal(coverageSource({ GEV_COVERAGE_SOURCE: '' }), 'nas');
  assert.equal(coverageSource({ GEV_COVERAGE_SOURCE: 'NAS' }), 'nas');
  assert.equal(coverageSource({ GEV_COVERAGE_SOURCE: 'nope' }), 'nas');
  assert.equal(coverageSource(undefined), 'nas');
  assert.equal(coverageSource({ GEV_COVERAGE_SOURCE: 'nas' }), 'nas');
  assert.equal(
    coverageSource({ GEV_COVERAGE_SOURCE: 'nas-then-proxy' }),
    'nas-then-proxy',
  );
  assert.equal(coverageSource({ GEV_COVERAGE_SOURCE: 'proxy' }), 'proxy');
});

test('isCoverageNasRel accepts only the two published shapes for that id', () => {
  assert.equal(isCoverageNasRel(RANCH_REL, BUILD_ID), true);
  assert.equal(isCoverageNasRel('_coverage/s4_today', 's4_today'), true);
  for (const [rel, id] of [
    // a folder for another model, or a relative path that names its own id
    [`byrd_ranch/v1/cov/${BUILD_ID}`, 'cm_s6_ffffffffff'],
    [`_coverage/${BUILD_ID}`, 's4_today'],
    [`_coverage/${BUILD_ID}/extra`, BUILD_ID],
    [`byrd_ranch/v1/${BUILD_ID}`, BUILD_ID],
    [`byrd_ranch/v1/cov/cov/${BUILD_ID}`, BUILD_ID],
    [`/byrd_ranch/v1/cov/${BUILD_ID}`, BUILD_ID],
    [`_coverage/../${BUILD_ID}`, BUILD_ID],
    [`byrd_ranch/v1/cov/../../${BUILD_ID}`, BUILD_ID],
    [`_coverage/${BUILD_ID} `, BUILD_ID],
    ['_coverage/S4_TODAY', 'S4_TODAY'],
    [null, BUILD_ID],
    [5, BUILD_ID],
    ['_coverage/s4_today', null],
    ['_coverage/s4_today', '../x'],
  ])
    assert.equal(isCoverageNasRel(rel, id), false, `${rel} / ${id}`);
});

test('resolveModelDir serves a published overlay and caches one log line', async () => {
  const root = await tempRoot();
  const dir = await publish(root, RANCH_REL);
  const { reader, calls, logs } = countingReader({ root });

  const got = await reader.resolveModelDir(BUILD_ID, RANCH_REL);
  assert.equal(got, await nodeFs.realpath(dir));
  assert.equal(logs.length, 1);
  assert.equal(logs[0], `coverage nas: ${BUILD_ID} from ${RANCH_REL}`);
  assert.ok(!logs[0].includes(root), 'the log names a relative path only');

  // A cache hit costs no filesystem call at all.
  const before = calls.length;
  assert.equal(await reader.resolveModelDir(BUILD_ID, RANCH_REL), got);
  assert.equal(calls.length, before);

  // A different manifest value is a different cache entry, and falls back.
  const flat = await publish(root, `_coverage/${BUILD_ID}`);
  const other = await reader.resolveModelDir(
    BUILD_ID,
    `byrd_ranch/v1/cov/${BUILD_ID}`,
  );
  assert.equal(other, await nodeFs.realpath(flat));
  assert.equal(logs.length, 2);
});

test('resolveModelDir falls back to _coverage and ignores an invalid nas value', async () => {
  const root = await tempRoot();
  const flat = await publish(root, '_coverage/s4_today');
  const reader = createNasReader({ root, logger: { info() {}, error() {} } });
  assert.equal(await reader.resolveModelDir('s4_today', null), flat);
  assert.equal(
    await reader.resolveModelDir('s4_today', 'byrd_ranch/v1/cov/s6_shop800'),
    flat,
  );
  assert.equal(await reader.resolveModelDir('s4_today', undefined), flat);
  assert.equal(
    await reader.resolveModelDir('s4_today', '../../etc'),
    flat,
  );
});

test('an unpublished folder is missing; a missing root is unreachable', async () => {
  const root = await tempRoot();
  await publish(root, '_coverage/s6_shop800', { stamp: false });
  const reader = createNasReader({ root, logger: { info() {}, error() {} } });
  await assert.rejects(reader.resolveModelDir('s6_shop800', null), (error) => {
    assert.ok(error instanceof Error);
    assert.equal(error.code, 'nas-missing');
    assert.equal(error.status, 404);
    assert.equal(error.message, 'Map data is not on the NAS yet');
    return true;
  });
  // A folder with no model.json is missing too, even with a stamp.
  await mkdir(path.join(root, '_coverage', 'nov16plus'), { recursive: true });
  await writeFile(path.join(root, '_coverage', 'nov16plus', 'cov-publish.json'), STAMP);
  await assert.rejects(
    reader.resolveModelDir('nov16plus', null),
    (error) => error.code === 'nas-missing',
  );

  const gone = createNasReader({
    root: path.join(root, 'no-such-root'),
    logger: { info() {}, error() {} },
  });
  await assert.rejects(gone.resolveModelDir('s4_today', null), (error) => {
    assert.equal(error.code, 'nas-unreachable');
    assert.equal(error.status, 503);
    assert.equal(error.message, 'Map storage is not reachable');
    return true;
  });
});

test('readAsset returns the exact bytes and refuses escapes and oversize files', async () => {
  const root = await tempRoot();
  const dir = await publish(root, '_coverage/s4_today');
  const reader = createNasReader({ root, logger: { info() {}, error() {} } });

  assert.equal(
    (await reader.readAsset(dir, 'model.json', 1024)).toString('utf8'),
    '{"label":"nas"}',
  );
  assert.deepEqual(
    await reader.readAsset(dir, 'points.bin', 1024),
    Buffer.from([0, 1, 2, 3]),
  );
  assert.equal(
    (await reader.readAsset(dir, 'thumbs/a.jpg', 1024)).toString('utf8'),
    'jpeg',
  );

  for (const name of ['../model.json', '/etc/passwd', 'thumbs/../../x', 'a\\b'])
    await assert.rejects(
      reader.readAsset(dir, name, 1024),
      (error) => error.code === 'not-found' && error.status === 404,
      name,
    );
  await assert.rejects(
    reader.readAsset(dir, 'missing.json', 1024),
    (error) => error.code === 'not-found',
  );
  await assert.rejects(
    reader.readAsset(dir, 'model.json', 4),
    (error) => error.code === 'nas-too-large' && error.status === 502,
  );

  // A symlink inside the overlay that points outside it is not an asset.
  const outside = path.join(root, 'outside.jpg');
  await writeFile(outside, 'secret');
  await symlink(outside, path.join(dir, 'thumbs', 'escape.jpg'));
  await assert.rejects(
    reader.readAsset(dir, 'thumbs/escape.jpg', 1024),
    (error) => error.code === 'not-found',
  );
  // A directory is not an asset either.
  await assert.rejects(
    reader.readAsset(dir, 'keepsets', 1024),
    (error) => error.code === 'not-found',
  );
});

test('a hung filesystem is bounded, then fails fast without new calls', async () => {
  let calls = 0;
  const hang = () => {
    calls += 1;
    return new Promise(() => {});
  };
  const reader = createNasReader({
    root: '/mnt/never',
    timeoutMs: 20,
    maxStuck: 2,
    fsImpl: { realpath: hang },
    logger: { info() {}, error() {} },
  });

  const started = Date.now();
  await assert.rejects(
    reader.resolveModelDir('s4_today', null),
    (error) => error.code === 'nas-unreachable' && error.status === 503,
  );
  assert.ok(Date.now() - started < 1000, 'bounded by timeoutMs, not the mount');
  assert.equal(calls, 1);

  await assert.rejects(
    reader.resolveModelDir('s4_today', null),
    (error) => error.code === 'nas-unreachable',
  );
  assert.equal(calls, 2);

  // Two calls are still stuck: the pool is protected, so nothing is issued.
  const before = calls;
  await assert.rejects(
    reader.resolveModelDir('s4_today', null),
    (error) => error.code === 'nas-unreachable',
  );
  await assert.rejects(
    reader.resolveModelDir('s4_today', null),
    (error) => error.code === 'nas-unreachable',
  );
  assert.equal(calls, before, 'no filesystem call while the mount is stuck');
});

test('listKeepsets sorts newest first and skips what it cannot read', async () => {
  const root = await tempRoot();
  const dir = await publish(root, '_coverage/s4_today');
  const sets = path.join(dir, 'keepsets');
  const set = (file, doc) =>
    writeFile(path.join(sets, `${file}.json`), JSON.stringify(doc));
  await set('a', {
    name: 'Older',
    file: 'a',
    saved_at: '2026-11-01T10:00:00-0600',
    discarded: 1,
    kept: 2,
    discard: ['a.jpg'],
    note: 'n1',
  });
  await set('b', {
    name: 'Newer',
    file: 'b',
    saved_at: '2026-11-28T10:00:00-0600',
    discarded: 0,
    kept: 3,
    note: '',
  });
  await set('c', { name: 'No Date', file: 'c' });
  // Unreadable: bad JSON, a foreign name and a nested folder.
  await writeFile(path.join(sets, 'broken.json'), '{nope');
  await writeFile(path.join(sets, 'not a set.txt'), 'x');
  await mkdir(path.join(sets, 'nested.json'));

  const reader = createNasReader({ root, logger: { info() {}, error() {} } });
  const rows = await reader.listKeepsets(dir, 4096);
  assert.deepEqual(
    rows.map((row) => row.file),
    ['b', 'a', 'c'],
  );
  assert.deepEqual(rows[0], {
    file: 'b',
    name: 'Newer',
    saved_at: '2026-11-28T10:00:00-0600',
    discarded: 0,
    kept: 3,
    note: '',
  });
  assert.equal(rows[1].discarded, 1);
  assert.equal(rows[2].saved_at, null);
  assert.equal(rows[2].name, 'No Date');
  assert.equal(rows[2].kept, null);
  assert.equal(rows[2].note, '');

  // No keepsets folder at all is an empty list, not a failure.
  const bare = await tempRoot();
  const bareDir = await publish(bare, '_coverage/s4_today', { keepsetDir: false });
  assert.deepEqual(await reader.listKeepsets(bareDir, 4096), []);
});

test('saveKeepset writes both files, never overwrites and validates input', async () => {
  const root = await tempRoot();
  const dir = await publish(root, '_coverage/s4_today');
  const reader = createNasReader({ root, logger: { info() {}, error() {} } });
  const body = (value) => Buffer.from(JSON.stringify(value), 'utf8');

  const first = await reader.saveKeepset(
    dir,
    's4_today',
    body({ name: 'My Set', discard: ['b.jpg', 'a.jpg', 'a.jpg'], note: 'hi' }),
    1024 * 1024,
  );
  assert.deepEqual(first, {
    ok: true,
    file: 'My-Set',
    kept: 0,
    discarded: 2,
  });
  const saved = JSON.parse(
    await readFile(path.join(dir, 'keepsets', 'My-Set.json'), 'utf8'),
  );
  assert.equal(saved.name, 'My Set');
  assert.equal(saved.file, 'My-Set');
  assert.equal(saved.model, 's4_today');
  assert.match(saved.saved_at, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}[+-]\d{4}$/);
  assert.equal(saved.photos, 2);
  assert.equal(saved.kept, 0);
  assert.deepEqual(saved.discard, ['a.jpg', 'b.jpg']);
  assert.equal(saved.note, 'hi');
  assert.equal(
    await readFile(path.join(dir, 'keepsets', 'My-Set.train_exclude.txt'), 'utf8'),
    'a.jpg\nb.jpg\n',
  );
  // The temporary files are gone.
  const left = await nodeFs.readdir(path.join(dir, 'keepsets'));
  assert.deepEqual(left.sort(), ['My-Set.json', 'My-Set.train_exclude.txt']);

  // The same name again takes the next free stem; nothing is overwritten.
  const second = await reader.saveKeepset(
    dir,
    's4_today',
    body({ name: 'My Set', discard: [] }),
    1024 * 1024,
  );
  assert.equal(second.file, 'My-Set-2');
  const third = await reader.saveKeepset(
    dir,
    's4_today',
    body({ name: 'My Set', discard: [] }),
    1024 * 1024,
  );
  assert.equal(third.file, 'My-Set-3');
  assert.equal(
    (await nodeFs.readdir(path.join(dir, 'keepsets'))).length,
    6,
  );

  // Everything below is the client's fault and never touches the folder.
  for (const bad of [
    { name: 'keep', discard: ['nope.jpg'] },
    { name: '', discard: [] },
    { name: 'x'.repeat(61), discard: [] },
    { name: 'k.TRAIN_EXCLUDE', discard: [] },
    { name: 'k', discard: 'a.jpg' },
    { name: 'k', discard: [1] },
    { discard: [] },
    { name: 'k' },
    [],
    'text',
  ])
    await assert.rejects(
      reader.saveKeepset(dir, 's4_today', body(bad), 1024 * 1024),
      (error) => error.code === 'bad-keepset' && error.status === 400,
      JSON.stringify(bad),
    );
  for (const raw of ['', '{nope', 'null'])
    await assert.rejects(
      reader.saveKeepset(dir, 's4_today', Buffer.from(raw, 'utf8'), 4096),
      (error) => error.code === 'bad-keepset',
      raw,
    );
  assert.equal((await nodeFs.readdir(path.join(dir, 'keepsets'))).length, 6);
});

test('saveKeepset never replaces an orphan exclude list; it takes the next stem', async () => {
  const root = await tempRoot();
  const dir = await publish(root, '_coverage/s4_today');
  const reader = createNasReader({ root, logger: { info() {}, error() {} } });
  // A left-over exclude list with no json (an interrupted save) owns its stem.
  await nodeFs.writeFile(path.join(dir, 'keepsets', 'Orphan.train_exclude.txt'), 'old\n');
  const saved = await reader.saveKeepset(
    dir,
    's4_today',
    Buffer.from(JSON.stringify({ name: 'Orphan', discard: ['a.jpg'] }), 'utf8'),
    1024 * 1024,
  );
  assert.equal(saved.file, 'Orphan-2');
  assert.equal(
    await readFile(path.join(dir, 'keepsets', 'Orphan.train_exclude.txt'), 'utf8'),
    'old\n',
    'the orphan is untouched',
  );
  assert.equal(
    await readFile(path.join(dir, 'keepsets', 'Orphan-2.train_exclude.txt'), 'utf8'),
    'a.jpg\n',
  );
  const left = (await nodeFs.readdir(path.join(dir, 'keepsets'))).sort();
  assert.deepEqual(left, [
    'Orphan-2.json',
    'Orphan-2.train_exclude.txt',
    'Orphan.train_exclude.txt',
  ]);
});

test('saveKeepset trims a name into the S3 server stem shape', async () => {
  const root = await tempRoot();
  const dir = await publish(root, '_coverage/s4_today');
  const reader = createNasReader({ root, logger: { info() {}, error() {} } });
  const cases = [
    ['weird  name', 'weird-name'],
    ['a.', 'a'],
    ['a.b_c', 'a.b_c'],
    ['set 2', 'set-2'],
  ];
  for (const [name, file] of cases) {
    const saved = await reader.saveKeepset(
      dir,
      's4_today',
      Buffer.from(JSON.stringify({ name, discard: [] }), 'utf8'),
      4096,
    );
    assert.equal(saved.file, file, name);
  }
});

test('saveKeepset reports an unwritable folder and unreadable photos', async () => {
  const root = await tempRoot();
  const dir = await publish(root, '_coverage/s4_today', { keepsetDir: false });
  const reader = createNasReader({ root, logger: { info() {}, error() {} } });
  const body = Buffer.from(JSON.stringify({ name: 'k', discard: [] }), 'utf8');
  await assert.rejects(reader.saveKeepset(dir, 's4_today', body, 4096), (error) => {
    assert.equal(error.code, 'nas-unwritable');
    assert.equal(error.status, 500);
    assert.equal(error.message, 'The keep set folder is not writable');
    return true;
  });

  // A keepsets folder that leaves the overlay is not writable either.
  const outside = await tempRoot();
  await mkdir(path.join(outside, 'elsewhere'), { recursive: true });
  await symlink(path.join(outside, 'elsewhere'), path.join(dir, 'keepsets'));
  await assert.rejects(
    reader.saveKeepset(dir, 's4_today', body, 4096),
    (error) => error.code === 'nas-unwritable',
  );

  // photos.json is what decides which names are real: without it, nothing is
  // saved and the overlay reads as not published.
  const other = await tempRoot();
  const published = await publish(other, '_coverage/s4_today');
  await rm(path.join(published, 'photos.json'));
  const reader2 = createNasReader({ root: other, logger: { info() {}, error() {} } });
  await assert.rejects(
    reader2.saveKeepset(published, 's4_today', body, 4096),
    (error) => error.code === 'nas-missing' && error.status === 404,
  );
  // A photos.json over the cap is refused whole, never half-read.
  const big = await tempRoot();
  const bigDir = await publish(big, '_coverage/s4_today');
  const reader3 = createNasReader({ root: big, logger: { info() {}, error() {} } });
  await assert.rejects(
    reader3.saveKeepset(bigDir, 's4_today', body, 4),
    (error) => error.code === 'nas-too-large' && error.status === 502,
  );
});

test('the reader exposes exactly the contracted reader surface', () => {
  const reader = createNasReader({ root: '/mnt/x' });
  assert.deepEqual(Object.keys(reader).sort(), [
    'listKeepsets',
    'readAsset',
    'resolveModelDir',
    'saveKeepset',
  ]);
  for (const name of Object.keys(reader))
    assert.equal(typeof reader[name], 'function', name);
  // An unusable root falls back to the default instead of throwing.
  const fallback = createNasReader({ root: '', logger: { info() {}, error() {} } });
  assert.deepEqual(Object.keys(fallback).sort(), Object.keys(reader).sort());
});

test('a stamp that is not a regular file does not publish an overlay', async () => {
  // The stamp is checked with a stat: a stamp that is a directory does not
  // publish the overlay, so a half-copied folder is missing, not broken.
  const root = await tempRoot();
  const dir = await publish(root, '_coverage/s4_today', { stamp: false });
  await mkdir(path.join(dir, 'cov-publish.json'));
  const reader = createNasReader({ root, logger: { info() {}, error() {} } });
  await assert.rejects(
    reader.resolveModelDir('s4_today', null),
    (error) => error.code === 'nas-missing',
  );
});

test('resolveModelDir refuses an id that is not a coverage model id', async () => {
  const root = await tempRoot();
  await publish(root, '_coverage/s4_today');
  const reader = createNasReader({ root, logger: { info() {}, error() {} } });
  for (const id of ['../s4_today', 'S4_TODAY', '', 'a/b', '.hidden', null])
    await assert.rejects(
      reader.resolveModelDir(id, null),
      (error) => error.code === 'not-found' && error.status === 404,
      String(id),
    );
});
