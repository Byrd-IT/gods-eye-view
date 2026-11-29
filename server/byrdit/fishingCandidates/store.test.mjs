import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import path from 'node:path';
import {
  DATA_FILE_ENV,
  MAX_POINTS,
  defaultDataFile,
  readCandidates,
} from './store.js';

// All coordinates in this file are obvious placeholders (1.0 / 2.0 style), and
// every byte written goes to a scratch directory under the test's own TMPDIR,
// never into the repository.
const dir = mkdtempSync(path.join(tmpdir(), 'fishcand-'));
test.after(() => rmSync(dir, { recursive: true, force: true }));

let counter = 0;
function fileWith(value) {
  counter += 1;
  const file = path.join(dir, `points-${counter}.json`);
  writeFileSync(
    file,
    typeof value === 'string' ? value : JSON.stringify(value, null, 1),
  );
  return file;
}

function point(id, lat = 1, lon = 2) {
  return { id, lat, lon, boats: [], distance_to_nearest_feature_ft: 0 };
}

/** Quiet the one console.error a bad file is allowed to print. */
function silently(fn) {
  const original = console.error;
  const seen = [];
  console.error = (...args) => seen.push(args.join(' '));
  try {
    return { value: fn(), logged: seen };
  } finally {
    console.error = original;
  }
}

test('store: a missing file is disabled and empty, not an error', () => {
  const file = path.join(dir, 'not-there.json');
  const out = silently(() => readCandidates({ file }));
  assert.deepEqual(out.value, { enabled: false, points: [] });
  assert.deepEqual(out.logged, []);
});

test('store: enabled:false serves nothing even when points are present', () => {
  const file = fileWith({ enabled: false, points: [point('fc_a')] });
  assert.deepEqual(readCandidates({ file }), { enabled: false, points: [] });
});

test('store: a non-boolean or missing enabled is off', () => {
  for (const enabled of [1, 'true', null, undefined, false]) {
    const file = fileWith({ enabled, points: [point('fc_a')] });
    assert.deepEqual(readCandidates({ file }), { enabled: false, points: [] });
  }
});

test('store: points must be an array, and the document an object', () => {
  for (const value of [
    { enabled: true, points: {} },
    { enabled: true },
    { enabled: true, points: null },
    [],
    'not an object',
  ]) {
    const file = fileWith(value);
    assert.deepEqual(silently(() => readCandidates({ file })).value, {
      enabled: false,
      points: [],
    });
  }
});

test('store: malformed JSON is off and does not throw; the log names no path', () => {
  const file = fileWith('{ "enabled": true, "points": [');
  const out = silently(() => readCandidates({ file }));
  assert.deepEqual(out.value, { enabled: false, points: [] });
  assert.equal(out.logged.length, 1);
  assert.match(out.logged[0], /^fishing-candidates: SyntaxError$/);
  assert.ok(!out.logged[0].includes(dir), 'the log line leaked the path');
});

test('store: a point without a usable lat/lon/id is dropped, the rest kept', () => {
  const file = fileWith({
    enabled: true,
    points: [
      point('fc_keep_1'),
      { lon: 2 },
      { id: 'fc_no_lat', lon: 2 },
      { id: 'fc_no_lon', lat: 1 },
      { id: 'fc_nan', lat: Number.NaN, lon: 2 },
      { id: 'fc_string_lat', lat: '1', lon: 2 },
      { id: 42, lat: 1, lon: 2 },
      { id: '', lat: 1, lon: 2 },
      { id: 'fc_lat_out', lat: 91, lon: 2 },
      { id: 'fc_lon_out', lat: 1, lon: 181 },
      null,
      ['fc_array'],
      point('fc_keep_2', 11, 12),
    ],
  });
  const out = readCandidates({ file });
  assert.equal(out.enabled, true);
  assert.deepEqual(
    out.points.map((entry) => entry.id),
    ['fc_keep_1', 'fc_keep_2'],
  );
});

test('store: a point passes through unchanged, extra fields and all', () => {
  const full = {
    id: 'fc_full',
    lat: 1,
    lon: 2,
    boats: [{ name: 'Test Boat Alpha', mmsi: '000000000', days_seen: 12 }],
    distance_to_nearest_feature_ft: 10018,
    nearest_feature: 'made up',
    confidence_note: 'candidate - not proof of structure, AIS boats only',
  };
  const file = fileWith({ enabled: true, points: [full] });
  assert.deepEqual(readCandidates({ file }).points, [full]);
});

test('store: more than the cap truncates silently, keeping the first ones', () => {
  const points = [];
  for (let i = 0; i < MAX_POINTS + 1; i += 1)
    points.push(point(`fc_${i}`, 1, 2));
  const file = fileWith({ enabled: true, points });
  const out = readCandidates({ file });
  assert.equal(out.points.length, MAX_POINTS);
  assert.equal(out.points[0].id, 'fc_0');
  assert.equal(out.points[MAX_POINTS - 1].id, `fc_${MAX_POINTS - 1}`);
});

test('store: enabled:true with no points is enabled and empty', () => {
  const file = fileWith({ enabled: true, points: [] });
  assert.deepEqual(readCandidates({ file }), { enabled: true, points: [] });
});

test('store: every call re-reads the file, so an edit needs no restart', () => {
  const file = fileWith({ enabled: true, points: [point('fc_first')] });
  assert.equal(readCandidates({ file }).points[0].id, 'fc_first');

  writeFileSync(
    file,
    JSON.stringify({ enabled: true, points: [point('fc_second')] }),
  );
  assert.equal(readCandidates({ file }).points[0].id, 'fc_second');

  // The off switch: flip enabled and the very next call serves nothing.
  writeFileSync(
    file,
    JSON.stringify({ enabled: false, points: [point('fc_third')] }),
  );
  assert.deepEqual(readCandidates({ file }), { enabled: false, points: [] });
});

test('store: the data file is the absolute env path, else the home default', () => {
  const absolute = path.join(dir, 'from-env.json');
  assert.equal(defaultDataFile({ [DATA_FILE_ENV]: absolute }), absolute);
  // A relative value is never honoured: it would land in the checkout.
  assert.equal(
    defaultDataFile({ [DATA_FILE_ENV]: 'relative/points.json' }),
    path.join(homedir(), 'gev-data', 'fishing-candidates', 'points.json'),
  );
  assert.equal(
    defaultDataFile({}),
    path.join(homedir(), 'gev-data', 'fishing-candidates', 'points.json'),
  );
});

test('store: the reader is injectable, for callers that never touch disk', () => {
  const seen = [];
  const out = readCandidates({
    file: '/nowhere/points.json',
    fs: {
      readFileSync(target) {
        seen.push(target);
        return JSON.stringify({ enabled: true, points: [point('fc_mem')] });
      },
    },
  });
  assert.deepEqual(seen, ['/nowhere/points.json']);
  assert.equal(out.points[0].id, 'fc_mem');
});
