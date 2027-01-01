// Byrd-IT site design: repo defaults, owner overrides, and the rule that a
// broken override is ignored without leaking anything about it.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  CAMERAS_WARNING,
  CONFIG_DIR_ENV,
  REPO_CONFIG_DIR,
  SETTINGS_WARNING,
  createConfigReader,
  defaultConfigDir,
  mergeCameraModels,
} from './config.js';

async function scratch() {
  return await fs.mkdtemp(path.join(os.tmpdir(), 'gev-site-design-config-'));
}

test('config: the repo defaults load, and no override directory means no warnings', async () => {
  const dir = await scratch();
  try {
    const reader = createConfigReader({
      overrideDir: path.join(dir, 'absent'),
    });
    const { settings, cameras, warnings } = await reader.read();
    assert.equal(settings.units, 'ft');
    assert.ok(settings.bands.length >= 3);
    assert.equal(settings.pull.maxBuildings, 200);
    assert.ok(cameras.models.length >= 10);
    assert.ok(cameras.models.some((model) => model.id === 'g5-bullet'));
    assert.deepEqual(warnings, []);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('config: an owner override is merged over the defaults', async () => {
  const dir = await scratch();
  try {
    await fs.writeFile(
      path.join(dir, 'settings.json'),
      JSON.stringify({ targetHeightFt: 3, maxRangeFt: 450 }),
    );
    const base = await createConfigReader({
      overrideDir: path.join(dir, 'nope'),
    }).read();
    await fs.writeFile(
      path.join(dir, 'cameras.json'),
      JSON.stringify({
        models: [
          {
            ...base.cameras.models.find((model) => model.id === 'g5-bullet'),
            name: 'G5 Bullet (mine)',
          },
          {
            id: 'test-cam',
            name: 'Test Cam',
            resolution: { width: 1920, height: 1080 },
            fov: { wide: { h: 90, v: 50 } },
            source: 'https://techspecs.ui.com/unifi/physical-security/test-cam',
          },
        ],
      }),
    );
    const reader = createConfigReader({ overrideDir: dir });
    const { settings, cameras, warnings } = await reader.read();
    assert.deepEqual(warnings, []);
    assert.equal(settings.targetHeightFt, 3);
    assert.equal(settings.maxRangeFt, 450);
    // Untouched keys stay at the repo default.
    assert.equal(settings.snapDistanceFt, base.settings.snapDistanceFt);
    // Same id replaces, new id appends.
    const replaced = cameras.models.filter((model) => model.id === 'g5-bullet');
    assert.equal(replaced.length, 1);
    assert.equal(replaced[0].name, 'G5 Bullet (mine)');
    assert.equal(cameras.models[cameras.models.length - 1].id, 'test-cam');
    assert.equal(cameras.models.length, base.cameras.models.length + 1);

    // Re-read on every call: a second edit is visible at once.
    await fs.writeFile(
      path.join(dir, 'settings.json'),
      JSON.stringify({ targetHeightFt: 0 }),
    );
    assert.equal((await reader.read()).settings.targetHeightFt, 0);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('config: an invalid override is ignored whole, with a generic warning', async () => {
  const dir = await scratch();
  try {
    const base = await createConfigReader({
      overrideDir: path.join(dir, 'nope'),
    }).read();
    const secret = 'do-not-echo-this-value';
    await fs.writeFile(
      path.join(dir, 'settings.json'),
      JSON.stringify({ targetHeightFt: 3, bogusKey: secret }),
    );
    await fs.writeFile(
      path.join(dir, 'cameras.json'),
      JSON.stringify({ models: [{ name: 'no id here', secret }] }),
    );
    const logs = [];
    const reader = createConfigReader({
      overrideDir: dir,
      log: (...args) => logs.push(args.join(' ')),
    });
    const { settings, cameras, warnings } = await reader.read();
    assert.deepEqual(warnings, [SETTINGS_WARNING, CAMERAS_WARNING]);
    // The repo default stands, whole: no half-applied override.
    assert.deepEqual(settings, base.settings);
    assert.deepEqual(cameras, base.cameras);
    // Neither the values nor the paths are echoed.
    const shown = JSON.stringify(warnings) + logs.join(' ');
    assert.equal(shown.includes(secret), false);
    assert.equal(shown.includes(dir), false);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('config: a file that is not JSON is ignored, and the defaults still serve', async () => {
  const dir = await scratch();
  try {
    await fs.writeFile(path.join(dir, 'settings.json'), '{ not json');
    const logs = [];
    const reader = createConfigReader({
      overrideDir: dir,
      log: (...args) => logs.push(args),
    });
    const { settings, warnings } = await reader.read();
    assert.equal(settings.units, 'ft');
    assert.deepEqual(warnings, [SETTINGS_WARNING]);
    assert.ok(logs.length >= 1);
    assert.equal(JSON.stringify(logs).includes(dir), false);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('config: the override directory comes from the env when it is absolute', () => {
  assert.equal(
    defaultConfigDir({ [CONFIG_DIR_ENV]: '/srv/site-design-config' }),
    '/srv/site-design-config',
  );
  // A relative value would depend on the process's cwd: refused.
  assert.equal(
    defaultConfigDir({ [CONFIG_DIR_ENV]: 'site-design-config' }),
    path.join(os.homedir(), 'gev-data', 'site-design-config'),
  );
});

test('config: the repo defaults live where the module says they do', async () => {
  assert.equal(
    REPO_CONFIG_DIR.endsWith(path.join('config', 'byrdit', 'site-design')),
    true,
  );
  const settings = JSON.parse(
    await fs.readFile(path.join(REPO_CONFIG_DIR, 'settings.json'), 'utf8'),
  );
  assert.equal(settings.version, 1);
});

test('cameras: an id-merge never half-replaces a model', () => {
  const base = {
    version: 1,
    models: [
      { id: 'a', name: 'A' },
      { id: 'b', name: 'B' },
    ],
  };
  const merged = mergeCameraModels(base, {
    models: [
      { id: 'b', name: 'B2' },
      { id: 'c', name: 'C' },
    ],
  });
  assert.deepEqual(
    merged.models.map((model) => model.id),
    ['a', 'b', 'c'],
  );
  assert.equal(merged.models[1].name, 'B2');
  // The default catalog object is never mutated in place.
  assert.equal(base.models[1].name, 'B');
  assert.throws(() => mergeCameraModels(base, { models: [{ name: 'no id' }] }));
  assert.throws(() => mergeCameraModels(base, { nope: true }));
});
