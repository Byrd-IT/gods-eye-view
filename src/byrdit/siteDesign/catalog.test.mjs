import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  CAMERA_SOURCE_PREFIX,
  mergeSettings,
  validateCatalog,
  validateSettings,
} from './catalog.js';
import { FT_M, formatLength, fromM, normalizeUnits, toM } from './units.js';

const CONFIG = new URL('../../../config/byrdit/site-design/', import.meta.url);
const readJson = (name) =>
  JSON.parse(readFileSync(new URL(name, CONFIG), 'utf8'));

const shipped = () => readJson('settings.json');
const shippedCameras = () => readJson('cameras.json');

test('units: the foot is exactly 0.3048 m in both directions', () => {
  assert.equal(FT_M, 0.3048);
  assert.equal(toM(1, 'ft'), 0.3048);
  assert.equal(toM(12, 'ft'), 12 * 0.3048);
  assert.equal(toM(3.048, 'm'), 3.048);
  assert.equal(fromM(0.3048, 'ft'), 1);
  assert.equal(fromM(10, 'm'), 10);
  assert.ok(Math.abs(fromM(toM(37.5, 'ft'), 'ft') - 37.5) < 1e-12);
  assert.equal(normalizeUnits('m'), 'm');
  assert.equal(normalizeUnits('ft'), 'ft');
  assert.equal(normalizeUnits('furlongs'), 'ft');
  assert.equal(toM('nonsense', 'ft'), 0);
});

test('units: formatLength prints the display unit and honours digits', () => {
  assert.equal(formatLength(toM(12, 'ft'), 'ft'), '12 ft');
  assert.equal(formatLength(toM(12, 'ft'), 'm', 1), '3.7 m');
  assert.equal(formatLength(toM(3.5, 'ft'), 'ft'), '4 ft');
  assert.equal(formatLength(toM(3.5, 'ft'), 'ft', 1), '3.5 ft');
  assert.equal(formatLength(0, 'ft'), '0 ft');
  assert.equal(formatLength(-0, 'm'), '0 m');
});

test('the shipped settings.json validates and is normalised to the same shape', () => {
  const raw = shipped();
  const settings = validateSettings(raw);
  assert.equal(settings.version, 1);
  assert.equal(settings.units, 'ft');
  assert.deepEqual(settings.cameraDefaults, {
    model: 'g5-bullet',
    mountHeightFt: 12,
    tiltDeg: 30,
  });
  assert.deepEqual(settings.cameraLimits, {
    minMountHeightFt: 1,
    maxMountHeightFt: 100,
    minTiltDeg: 0,
    maxTiltDeg: 90,
  });
  assert.equal(settings.targetHeightFt, 0);
  assert.equal(settings.maxRangeFt, 300);
  assert.equal(settings.rayStepDeg, 1);
  assert.equal(settings.mountWallToleranceFt, 1.5);
  assert.deepEqual(
    settings.bands.map((band) => [band.id, band.pxPerFt]),
    [
      ['identification', 76],
      ['recognition', 38],
      ['detection', 7.6],
    ],
  );
  assert.deepEqual(
    settings.buildingDefaults.wallTypes,
    raw.buildingDefaults.wallTypes,
  );
  assert.equal(settings.buildingDefaults.wallType, 'Metal');
  assert.equal(settings.pull.maxBuildings, 200);
  assert.equal(settings.volume.segments, 24);
  // The prose key is accepted and dropped, never carried into the app.
  assert.equal('about' in settings, false);
});

test('the shipped cameras.json validates: every model cites a techspecs page', () => {
  const raw = shippedCameras();
  const catalog = validateCatalog(raw);
  assert.equal(catalog.version, 1);
  assert.equal(catalog.models.length, raw.models.length);
  for (const model of catalog.models) {
    assert.ok(
      model.source.startsWith(CAMERA_SOURCE_PREFIX),
      `${model.id} source must be a techspecs page`,
    );
    assert.ok(model.resolution.width > model.resolution.height, model.id);
    assert.ok(model.fov.wide.h > 0 && model.fov.wide.h < 180, model.id);
  }
  const bullet = catalog.models.find((model) => model.id === 'g5-bullet');
  assert.deepEqual(bullet.resolution, { width: 2688, height: 1512 });
  assert.deepEqual(bullet.fov, { wide: { h: 84.4, v: 45.4 } });
  assert.equal(bullet.irRangeM, 9);
  const pro = catalog.models.find((model) => model.id === 'g5-pro');
  assert.deepEqual(pro.fov.tele, { h: 35, v: 19.8 });
  // A model without a tele end must not grow one.
  assert.equal(Object.hasOwn(bullet.fov, 'tele'), false);
});

test('catalog validation names the model and the field it rejects', () => {
  const base = shippedCameras();
  const clone = () => JSON.parse(JSON.stringify(base));

  const noSource = clone();
  delete noSource.models[0].source;
  assert.throws(
    () => validateCatalog(noSource),
    /catalog model "g3-flex": source/,
  );

  const wrongSource = clone();
  wrongSource.models[0].source = 'https://example.com/uvc-g3-flex';
  assert.throws(() => validateCatalog(wrongSource), /"g3-flex": source/);

  const negativeFov = clone();
  negativeFov.models[2].fov.wide.h = -84;
  assert.throws(() => validateCatalog(negativeFov), /"g4-dome": fov\.wide\.h/);

  const missingResolution = clone();
  delete missingResolution.models[3].resolution;
  assert.throws(
    () => validateCatalog(missingResolution),
    /"g5-bullet": resolution/,
  );

  const noHeight = clone();
  delete noHeight.models[3].resolution.height;
  assert.throws(
    () => validateCatalog(noHeight),
    /"g5-bullet": resolution\.height/,
  );

  const halfTele = { version: 1, models: [] };
  halfTele.models.push({
    id: 'g9-test',
    name: 'G9 Test',
    resolution: { width: 3840, height: 2160 },
    fov: { wide: { h: 109.9, v: 60 }, tele: { h: 35 } },
    source: 'https://techspecs.ui.com/unifi/physical-security/uvc-g9',
  });
  assert.throws(() => validateCatalog(halfTele), /g9-test.*fov\.tele\.v/s);

  assert.throws(() => validateCatalog({ version: 1, models: [] }), /models/);
  assert.throws(() => validateCatalog(null), /catalog/);
});

test('settings validation throws naming the offending key', () => {
  const base = shipped();
  const clone = () => JSON.parse(JSON.stringify(base));

  assert.throws(
    () => validateSettings({ ...clone(), maxRangeFt: -5 }),
    /maxRangeFt/,
  );
  assert.throws(
    () => validateSettings({ ...clone(), maxRangeFt: 'far' }),
    /maxRangeFt/,
  );
  assert.throws(() => validateSettings({ ...clone(), bands: [] }), /bands/);
  assert.throws(
    () => validateSettings({ ...clone(), colour: '#fff' }),
    /colour is not a known key/,
  );

  const unordered = clone();
  unordered.bands[0].pxPerFt = 1;
  assert.throws(() => validateSettings(unordered), /bands\[1\]\.pxPerFt/);

  const badWall = clone();
  badWall.buildingDefaults.wallType = 'Titanium';
  assert.throws(() => validateSettings(badWall), /buildingDefaults\.wallType/);

  const badLimits = clone();
  badLimits.cameraLimits.maxMountHeightFt = 0.5;
  assert.throws(
    () => validateSettings(badLimits),
    /cameraLimits\.minMountHeightFt/,
  );

  const badColor = clone();
  badColor.coverage.color = 'cyan';
  assert.throws(() => validateSettings(badColor), /coverage\.color/);

  const badStep = clone();
  badStep.rayStepDeg = 0;
  assert.throws(() => validateSettings(badStep), /rayStepDeg/);

  assert.throws(() => validateSettings(null), /settings/);
});

test('mergeSettings deep-merges plain objects and replaces arrays and scalars', () => {
  const defaults = shipped();
  const merged = mergeSettings(defaults, {
    units: 'm',
    bands: [
      { id: 'only', label: 'Only', pxPerFt: 10, color: '#000000', alpha: 0.5 },
    ],
    cameraLimits: { maxMountHeightFt: 40 },
    pull: { maxBuildings: 5 },
  });
  assert.equal(merged.units, 'm');
  assert.equal(merged.bands.length, 1);
  assert.equal(merged.cameraLimits.maxMountHeightFt, 40);
  // Untouched siblings survive the deep merge.
  assert.equal(merged.cameraLimits.minMountHeightFt, 1);
  assert.equal(merged.maxRangeFt, 300);
  assert.equal(merged.pull.maxSpanFt, defaults.pull.maxSpanFt);
  assert.equal(merged.pull.maxBuildings, 5);
  // The defaults object is never modified.
  assert.equal(defaults.units, 'ft');
  assert.equal(defaults.cameraLimits.maxMountHeightFt, 100);
});

test('mergeSettings ignores prototype-poisoning keys', () => {
  const hostile = JSON.parse(
    '{"__proto__":{"polluted":true},"constructor":{"prototype":{"polluted":true}},"units":"m","maxRangeFt":120}',
  );
  const merged = mergeSettings(shipped(), hostile);
  assert.equal(merged.units, 'm');
  assert.equal(merged.maxRangeFt, 120);
  assert.equal({}.polluted, undefined);
  assert.equal(Object.getPrototypeOf(merged), Object.prototype);
  assert.equal('polluted' in merged, false);
});

test('settings: pull.maxSpanFt is a site, not a county (100..10000 ft)', () => {
  const clone = () => JSON.parse(JSON.stringify(shipped()));
  for (const feet of [100, 2000, 10000]) {
    const raw = clone();
    raw.pull.maxSpanFt = feet;
    assert.equal(validateSettings(raw).pull.maxSpanFt, feet);
  }
  for (const feet of [99, 0, -2000, 10001, 1_000_000]) {
    const raw = clone();
    raw.pull.maxSpanFt = feet;
    assert.throws(() => validateSettings(raw), /pull\.maxSpanFt/, String(feet));
  }
});

test('settings: cameraLimits.minTiltDeg is at least 0 and maxTiltDeg at most 90', () => {
  const clone = () => JSON.parse(JSON.stringify(shipped()));
  const up = clone();
  up.cameraLimits.minTiltDeg = -1;
  assert.throws(() => validateSettings(up), /cameraLimits\.minTiltDeg/);
  const down = clone();
  down.cameraLimits.maxTiltDeg = 91;
  assert.throws(() => validateSettings(down), /cameraLimits\.maxTiltDeg/);
  const range = clone();
  range.cameraLimits.minTiltDeg = 0;
  range.cameraLimits.maxTiltDeg = 90;
  range.cameraDefaults.tiltDeg = 90;
  assert.deepEqual(validateSettings(range).cameraLimits, {
    minMountHeightFt: 1,
    maxMountHeightFt: 100,
    minTiltDeg: 0,
    maxTiltDeg: 90,
  });
});

test('settings: the server block ships with sane bounds and rejects the absurd', () => {
  const settings = validateSettings(shipped());
  const server = settings.server;
  assert.equal(server.maxDesignBytes, 1024 * 1024);
  assert.equal(server.maxTileBytes, 16 * 1024 * 1024);
  assert.equal(server.pullBudgetMs, 15000);
  assert.equal(server.maxPullBuildings, 200);
  assert.equal(server.maxTilesPerLevel, 16);
  assert.equal(server.maxConcurrentPulls, 2);
  assert.equal(server.bodyTimeoutMs, 15000);
  assert.deepEqual(server.tileLevels, [12, 13, 14]);

  const clone = () => JSON.parse(JSON.stringify(shipped()));
  const rejects = (mutate, pattern) => {
    const raw = clone();
    mutate(raw.server);
    assert.throws(() => validateSettings(raw), pattern);
  };
  rejects((s) => delete s.maxConcurrentPulls, /server\.maxConcurrentPulls/);
  rejects((s) => (s.maxConcurrentPulls = 0), /server\.maxConcurrentPulls/);
  rejects((s) => (s.maxConcurrentPulls = 3.5), /server\.maxConcurrentPulls/);
  rejects((s) => (s.maxConcurrentPulls = 10_000), /server\.maxConcurrentPulls/);
  rejects((s) => (s.bodyTimeoutMs = 10), /server\.bodyTimeoutMs/);
  rejects((s) => (s.maxDesignBytes = 8), /server\.maxDesignBytes/);
  rejects((s) => (s.maxTileBytes = 1024), /server\.maxTileBytes/);
  rejects((s) => (s.pullBudgetMs = 0), /server\.pullBudgetMs/);
  rejects((s) => (s.maxPullBuildings = 0), /server\.maxPullBuildings/);
  rejects((s) => (s.maxTilesPerLevel = 0), /server\.maxTilesPerLevel/);
  rejects((s) => (s.tileLevels = []), /server\.tileLevels/);
  rejects(
    (s) => (s.tileLevels = [14, 12]),
    /server\.tileLevels must be strictly ascending/,
  );
  rejects((s) => (s.tileLevels = [12, 12]), /strictly ascending/);
  rejects((s) => (s.tileLevels = [0]), /server\.tileLevels\[0\]/);
  rejects(
    (s) => (s.tileLevels = [12, 13, 14, 15, 16, 17, 18, 19, 20]),
    /at most 8/,
  );
  // The whole block is required: a settings file without it is not valid.
  const raw = clone();
  delete raw.server;
  assert.throws(() => validateSettings(raw), /server must be an object/);
});

test('settings: flyTo and labels are validated data, not code', () => {
  const settings = validateSettings(shipped());
  assert.deepEqual(settings.flyTo, { heightFt: 1300, pitchDeg: -60 });
  assert.deepEqual(settings.labels, {
    fontPx: 13,
    color: '#ffffff',
    background: '#0b1220',
  });

  const clone = () => JSON.parse(JSON.stringify(shipped()));
  const rejects = (mutate, pattern) => {
    const raw = clone();
    mutate(raw);
    assert.throws(() => validateSettings(raw), pattern);
  };
  rejects((raw) => delete raw.flyTo, /flyTo must be an object/);
  rejects((raw) => (raw.flyTo.heightFt = 0), /flyTo\.heightFt/);
  rejects((raw) => (raw.flyTo.heightFt = 'high'), /flyTo\.heightFt/);
  rejects((raw) => (raw.flyTo.pitchDeg = -120), /flyTo\.pitchDeg/);
  rejects((raw) => (raw.flyTo.pitchDeg = 91), /flyTo\.pitchDeg/);
  rejects((raw) => delete raw.labels, /labels must be an object/);
  rejects((raw) => (raw.labels.fontPx = 0), /labels\.fontPx/);
  rejects((raw) => (raw.labels.fontPx = 400), /labels\.fontPx/);
  // A colour name is not a colour: the map needs #rrggbb for both.
  rejects((raw) => (raw.labels.color = 'cyan'), /labels\.color/);
  rejects((raw) => (raw.labels.color = '#ffff'), /labels\.color/);
  rejects((raw) => delete raw.labels.color, /labels\.color/);
  rejects((raw) => (raw.labels.background = 0x0b1220), /labels\.background/);
  rejects((raw) => (raw.pull.minHalfSpanFt = 0), /pull\.minHalfSpanFt/);
  rejects((raw) => (raw.pull.minHalfSpanFt = 'wide'), /pull\.minHalfSpanFt/);
  rejects((raw) => delete raw.pull.minHalfSpanFt, /pull\.minHalfSpanFt/);

  // Every one is owner-changeable: a merged override is normalised like the
  // default, and the validated object carries the override through.
  const merged = mergeSettings(clone(), {
    flyTo: { heightFt: 900 },
    labels: { fontPx: 15, color: '#00ff00', background: '#101010' },
    pull: { minHalfSpanFt: 120 },
  });
  const out = validateSettings(merged);
  assert.deepEqual(out.flyTo, { heightFt: 900, pitchDeg: -60 });
  assert.deepEqual(out.labels, {
    fontPx: 15,
    color: '#00ff00',
    background: '#101010',
  });
  assert.equal(out.pull.minHalfSpanFt, 120);
  assert.equal(out.pull.maxSpanFt, 2000);
});

test('settings: every leaf key in the shipped settings.json survives validation', () => {
  // validateSettings rebuilds its output field by field, so a leaf key it
  // forgets silently becomes a dead setting: an owner override would be
  // ignored, and nothing would say so. Walk the shipped file instead of
  // trusting the list, so a new key cannot be added without being handled.
  const leaves = (value, prefix = []) => {
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
      return [{ path: prefix.join('.'), value }];
    }
    return Object.entries(value).flatMap(([key, child]) =>
      leaves(child, [...prefix, key]),
    );
  };
  const out = validateSettings(shipped());
  const missing = [];
  for (const { path: leaf, value } of leaves(shipped())) {
    // 'about' is documentation text, not a setting: it is not passed on.
    if (leaf === 'about') continue;
    const parts = leaf.split('.');
    let at = out;
    for (const part of parts) {
      at = at?.[part];
    }
    if (at === undefined) missing.push(leaf);
    // An object-shaped leaf (an array entry) cannot be compared by value here.
    else if (typeof value !== 'object' && at !== value)
      missing.push(`${leaf} (became ${JSON.stringify(at)})`);
  }
  assert.deepEqual(missing, []);
});
