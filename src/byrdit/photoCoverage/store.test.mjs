import test from 'node:test';
import assert from 'node:assert/strict';
import { createCoverageStore, isModelId } from './store.js';
import { expandCompact } from './compactCodec.js';
import compactFixture from './fixtures/compact-v1.json' with { type: 'json' };
const model = 's4_today';
const photos = [
  { name: 'a.jpg', placed: true, looks_at_ground: true, x: 0, y: 0 },
];
const cells = {
  model,
  nx: 2,
  ny: 2,
  x0: 0,
  y0: 0,
  cell_m: 10,
  k: [0],
  photos: [[0]],
};
const meta = { id: model };
const ok = (body) => ({ ok: true, json: async () => body });
test('keep/discard, undo, save and load share upstream contract', async () => {
  const requests = [];
  const fetchImpl = async (url, options) => {
    requests.push([url, options]);
    if (url.endsWith('/model.json')) return ok(meta);
    if (url.endsWith('/photos.json')) return ok({ model, photos });
    if (url.endsWith('/cells.json')) return ok(cells);
    if (url.endsWith('/keepsets.json')) return ok([{ file: 'old' }]);
    if (url.endsWith('/keepsets/old.json'))
      return ok({ model, discard: ['a.jpg'] });
    return ok({ ok: true });
  };
  const s = createCoverageStore({ fetchImpl });
  assert.deepEqual((await s.load(model)).counts, [1]);
  assert.deepEqual(s.setKept(['a.jpg'], false).counts, [0]);
  assert.deepEqual(s.undo().counts, [1]);
  assert.equal((await s.listSets())[0].file, 'old');
  assert.deepEqual((await s.loadSet('old')).counts, [0]);
  await s.save('new');
  const [url, opts] = requests.at(-1);
  assert(url.endsWith('/s4_today/keepsets'));
  assert.deepEqual(JSON.parse(opts.body), {
    name: 'new',
    note: '',
    discard: ['a.jpg'],
  });
  assert.equal(opts.headers['x-requested-with'], 'gev');
  assert.throws(() => s.setKept(['bad'], false));
  await assert.rejects(s.load('../bad'));
});
test('an old load cannot replace the state after clear', async () => {
  let release;
  const gate = new Promise((r) => (release = r));
  const s = createCoverageStore({
    fetchImpl: async (url) => {
      await gate;
      return ok(
        url.endsWith('/model.json')
          ? meta
          : url.endsWith('/photos.json')
            ? { model, photos }
            : cells,
      );
    },
  });
  const loading = s.load(model);
  s.clear();
  release();
  assert.equal(await loading, null);
  assert.equal(s.snapshot(), null);
});

test('transport and JSON parser errors are not exposed to callers', async () => {
  for (const fetchImpl of [
    async () => {
      throw new Error('sensitive upstream detail');
    },
    async () => ({
      ok: true,
      json: async () => {
        throw new Error('sensitive upstream detail');
      },
    }),
  ]) {
    const store = createCoverageStore({ fetchImpl });
    await assert.rejects(store.load(model), (error) => {
      assert.equal(error.message, 'Coverage service unavailable');
      assert.equal(error.cause, undefined);
      return true;
    });
  }
});
test('listBuilds keeps only valid build entries and tolerates a missing field', async () => {
  const good = {
    id: 'cm_s5_0123456789',
    label: 'S5 build',
    photos: 10,
    placed: 9,
    host: 'S5',
    finished: '2026-11-21T15:33:00-06:00',
    parts: 2,
  };
  const urls = [];
  const body = {
    source: 'static',
    models: [],
    builds: [
      { ...good, state: 'discovered', kind: 'colmap-build' },
      { ...good, id: 'cm_bad' },
      { ...good, id: 'cm_s5_aaaaaaaaaa', label: '' },
      { ...good, id: 'cm_s5_bbbbbbbbbb', label: 'x'.repeat(161) },
      { ...good, id: 'cm_s5_cccccccccc', label: 'a\nb' },
      { ...good, id: 'cm_s5_dddddddddd', photos: -1 },
      { ...good, id: 'cm_s5_eeeeeeeeee', photos: 1.5 },
      null,
    ],
  };
  const store = createCoverageStore({
    fetchImpl: async (url) => {
      urls.push(url);
      return ok(body);
    },
  });
  assert.deepEqual(await store.listBuilds(), [good]);
  assert.deepEqual(urls, ['/api/byrdit/coverage/models']);
  const bare = createCoverageStore({
    fetchImpl: async () => ok({ models: [] }),
  });
  assert.deepEqual(await bare.listBuilds(), []);
  const down = createCoverageStore({ fetchImpl: async () => ({ ok: false }) });
  await assert.rejects(down.listBuilds(), /Coverage service unavailable/);
});

test('load accepts a build id and rejects malformed ids', async () => {
  const id = 'cm_s5_0123456789';
  const urls = [];
  const store = createCoverageStore({
    fetchImpl: async (url) => {
      urls.push(url);
      if (url.endsWith('/model.json')) return ok({ id });
      if (url.endsWith('/photos.json')) return ok({ model: id, photos });
      return ok({ ...cells, model: id });
    },
  });
  assert.equal((await store.load(id)).model, id);
  assert.ok(urls.every((u) => u.includes(`/${id}/`)));
  for (const bad of [
    'cm_s5_012345678',
    'cm_s5_0123456789a',
    'cm_s5_012345678G',
    'cm_5_0123456789',
    '../x',
    'cm_s5_0123456789/..',
  ])
    await assert.rejects(store.load(bad), /Unknown coverage model/, bad);
});

test('listMaps returns builds and splats from one listing request', async () => {
  const good = {
    id: 'cm_s5_0123456789',
    label: 'S5 build',
    photos: 10,
    placed: 9,
    host: 'S5',
    finished: '2026-11-21T15:33:00-06:00',
    parts: 2,
  };
  const splat = {
    layer: 'odm-sp-t2-w9o00-10k',
    model: 'box9_shopmap-bv1hb-t1-house-best',
    label: 'Ranch box9 t2_W9O00 tile',
    photos: 486,
  };
  const urls = [];
  const store = createCoverageStore({
    fetchImpl: async (url) => {
      urls.push(url);
      return ok({
        source: 'static',
        models: [],
        builds: [good, { ...good, id: 'cm_bad' }, null],
        splats: [
          splat,
          { ...splat, layer: 'sp-t2-w9o00' },
          { ...splat, layer: 'odm-sp-b', model: 'A_upper' },
          { ...splat, layer: 'odm-sp-c', model: '../x' },
          { ...splat, layer: 'odm-sp-d', model: 'a'.repeat(42) },
          { ...splat, layer: 'odm-sp-e', label: '' },
          { ...splat, layer: 'odm-sp-f', label: 'x'.repeat(161) },
          { ...splat, layer: 'odm-sp-g', label: 'a\nb' },
          { ...splat, layer: 'odm-sp-h', photos: -1 },
          { ...splat, layer: 'odm-sp-i', photos: 1.5 },
          { ...splat, layer: 'odm-sp-j', photos: 10_000_001 },
          { ...splat, layer: splat.layer, label: 'second wins never' },
          null,
          'str',
        ],
      });
    },
  });
  const maps = await store.listMaps();
  assert.deepEqual(maps, { builds: [good], splats: [splat], ranchMaps: null });
  assert.deepEqual(urls, ['/api/byrdit/coverage/models']);
  // The builds-only view of the same listing is unchanged.
  assert.deepEqual(await store.listBuilds(), [good]);
});

test('listMaps tolerates a listing with no splats or builds', async () => {
  for (const body of [
    { models: [] },
    { models: [], builds: null, splats: null },
    { builds: {}, splats: 'nope' },
  ]) {
    const store = createCoverageStore({ fetchImpl: async () => ok(body) });
    assert.deepEqual(await store.listMaps(), {
      builds: [],
      splats: [],
      ranchMaps: null,
    });
  }
  const down = createCoverageStore({ fetchImpl: async () => ({ ok: false }) });
  await assert.rejects(down.listMaps(), /Coverage service unavailable/);
});

test('load accepts a hyphenated splat model id and refuses malformed ids', async () => {
  const id = 'box9_shopmap-bv1hb-t1-house-best';
  const urls = [];
  const store = createCoverageStore({
    fetchImpl: async (url) => {
      urls.push(url);
      if (url.endsWith('/model.json')) return ok({ id });
      if (url.endsWith('/photos.json')) return ok({ model: id, photos });
      return ok({ ...cells, model: id });
    },
  });
  assert.equal((await store.load(id)).model, id);
  assert.ok(urls.every((u) => u.includes(`/${id}/`)));
  for (const good of [
    's4_today',
    's6_shop800',
    'nov16plus',
    'odm-sp-t2-w9o00-10k',
  ])
    assert.ok(isModelId(good), good);
  for (const bad of [
    '../x',
    'A_upper',
    'box9 t2',
    'cm_s5_0123456789a',
    'cm_5_0123456789',
    '',
  ])
    assert.equal(isModelId(bad), false, bad);
  for (const bad of ['../x', 'A_upper', 'cm_s5_0123456789a'])
    await assert.rejects(store.load(bad), /Unknown coverage model/, bad);
});

const ranchCurrent = {
  version: 'ranch-grow-1126-044413-b9a88a',
  current: true,
  photos: 7543,
  parent: 'adjusted_h3weak',
  published: '2026-11-26T04:44:13-06:00',
  capture_first: '2026-11-01',
  capture_last: '2026-11-15',
  capture_days: 12,
  build: 'cm_s5_0123456789',
};
const ranchOld = {
  version: 'adjusted_h3weak',
  current: false,
  photos: 7539,
  parent: 'adjusted_hb351',
  published: '2026-11-24T18:02:00-06:00',
  capture_first: '2026-11-01',
  capture_last: '2026-11-14',
  capture_days: 11,
  build: null,
};

test('listMaps returns the ranch map versions validated like the server', async () => {
  const urls = [];
  const store = createCoverageStore({
    fetchImpl: async (url) => {
      urls.push(url);
      return ok({
        source: 'static',
        models: [],
        builds: [],
        ranchMaps: {
          current: ranchCurrent.version,
          versions: [ranchCurrent, ranchOld],
        },
      });
    },
  });
  assert.deepEqual(await store.listMaps(), {
    builds: [],
    splats: [],
    ranchMaps: {
      current: ranchCurrent.version,
      versions: [ranchCurrent, ranchOld],
    },
  });
  assert.deepEqual(urls, ['/api/byrdit/coverage/models']);
});

test('listMaps forwards sanitized unavailable reasons for listed versions only', async () => {
  const listing = (ranchMaps) =>
    createCoverageStore({
      fetchImpl: async () => ok({ ranchMaps }),
    });
  const reasons = await listing({
    current: ranchCurrent.version,
    versions: [ranchCurrent, ranchOld],
    unavailable_versions: {
      [ranchOld.version]: '  Build\tfailed\nat part 3  ',
      'not-listed': 'never shown',
      [ranchCurrent.version]: 12,
    },
  }).listMaps();
  assert.deepEqual(reasons.ranchMaps.unavailable_versions, {
    [ranchOld.version]: 'Build failed at part 3',
  });

  for (const unavailable of [undefined, null, [], 'x']) {
    const maps = await listing({
      current: ranchCurrent.version,
      versions: [ranchCurrent, ranchOld],
      ...(unavailable === undefined
        ? {}
        : { unavailable_versions: unavailable }),
    }).listMaps();
    assert.equal(
      'unavailable_versions' in maps.ranchMaps,
      false,
      JSON.stringify(unavailable),
    );
  }
});

test('listMaps drops invalid ranch versions and degrades a bad link to null', async () => {
  const bad = [
    { ...ranchOld, version: 'ranch grow' },
    { ...ranchOld, version: '.hidden' },
    { ...ranchOld, version: `${'a'.repeat(82)}` },
    { ...ranchOld, version: 7 },
    { ...ranchOld, current: 'yes' },
    { ...ranchOld, photos: -1 },
    { ...ranchOld, photos: 1.5 },
    { ...ranchOld, photos: 10_000_001 },
    { ...ranchOld, capture_first: '2026-11-1' },
    { ...ranchOld, capture_last: '2026/11/14' },
    { ...ranchOld, capture_days: -1 },
    { ...ranchOld, published: 'not a date' },
    {
      ...ranchOld,
      published: `${'2026-11-24T18:02:00-06:00'}${'x'.repeat(40)}`,
    },
    null,
    'str',
    [],
  ];
  for (const row of bad) {
    const store = createCoverageStore({
      fetchImpl: async () =>
        ok({ ranchMaps: { current: null, versions: [row] } }),
    });
    assert.equal((await store.listMaps()).ranchMaps, null, JSON.stringify(row));
  }
  const loose = createCoverageStore({
    fetchImpl: async () =>
      ok({
        ranchMaps: {
          current: ranchOld.version,
          versions: [
            {
              ...ranchOld,
              current: true,
              build: 'cm_s5_0123456789a',
              parent: 'a/b',
            },
          ],
        },
      }),
  });
  assert.deepEqual((await loose.listMaps()).ranchMaps, {
    current: ranchOld.version,
    versions: [{ ...ranchOld, current: true, build: null, parent: null }],
  });
  const many = createCoverageStore({
    fetchImpl: async () =>
      ok({
        ranchMaps: {
          current: null,
          versions: Array.from({ length: 201 }, (_, i) => ({
            ...ranchOld,
            version: `ranch-grow-${i}`,
          })),
        },
      }),
  });
  const capped = (await many.listMaps()).ranchMaps;
  assert.equal(capped.versions.length, 200);
  assert.equal(capped.versions[199].version, 'ranch-grow-199');
});

test('listMaps keeps only the first current ranch version; a mismatch means null', async () => {
  const two = createCoverageStore({
    fetchImpl: async () =>
      ok({
        ranchMaps: {
          current: ranchCurrent.version,
          versions: [ranchCurrent, { ...ranchOld, current: true }],
        },
      }),
  });
  const got = (await two.listMaps()).ranchMaps;
  assert.equal(got.current, ranchCurrent.version);
  assert.deepEqual(
    got.versions.map((v) => v.current),
    [true, false],
  );

  for (const current of ['adjusted_hb351', 'ranch-gone', null, 7]) {
    const store = createCoverageStore({
      fetchImpl: async () =>
        ok({ ranchMaps: { current, versions: [ranchCurrent, ranchOld] } }),
    });
    const block = (await store.listMaps()).ranchMaps;
    assert.equal(block.current, null, String(current));
    assert.deepEqual(
      block.versions.map((v) => v.current),
      [false, false],
    );
  }

  for (const block of [
    null,
    {},
    { versions: {} },
    { current: 'x' },
    'str',
    [],
  ]) {
    const store = createCoverageStore({
      fetchImpl: async () => ok({ ranchMaps: block }),
    });
    assert.equal(
      (await store.listMaps()).ranchMaps,
      null,
      JSON.stringify(block),
    );
  }
  // listBuilds is untouched by any of this.
  const buildsOnly = createCoverageStore({
    fetchImpl: async () =>
      ok({ builds: [], ranchMaps: { current: null, versions: [ranchOld] } }),
  });
  assert.deepEqual(await buildsOnly.listBuilds(), []);
});

// ---- NAS load failures: the browser owns the wording --------------------
/** A non-ok response naming a server code, with text a browser must not show. */
const refused = (error, message = 'server says /mnt/secret/path is gone') => ({
  ok: false,
  status: 404,
  json: async () => ({ error, message }),
});

test('the two NAS codes become their own fixed message and carry the code', async () => {
  for (const [code, message] of [
    ['nas-missing', 'Map data is not on the NAS yet'],
    ['nas-unreachable', 'Map storage is not reachable'],
  ]) {
    const store = createCoverageStore({ fetchImpl: async () => refused(code) });
    await assert.rejects(store.load(model), (error) => {
      // The server's own text (a path) never reaches the caller.
      assert.equal(error.message, message);
      assert.equal(error.code, code);
      assert(!error.message.includes('/mnt/'));
      return true;
    });
    await assert.rejects(store.listMaps(), (error) => {
      assert.equal(error.message, message);
      assert.equal(error.code, code);
      return true;
    });
  }
});

test('every other failure keeps the one generic message and no code', async () => {
  const other = [
    refused('nas-too-large', 'The map data file is too large'),
    refused('nas-unwritable'),
    refused('bad-keepset'),
    // A prototype key is not a code: the table is checked for own keys only.
    refused('toString'),
    refused('constructor'),
    refused(42),
    { ok: false },
    { ok: false, status: 500 },
    {
      ok: false,
      json: async () => {
        throw new Error('body is not JSON');
      },
    },
    { ok: false, json: async () => 'not an object' },
  ];
  for (const response of other) {
    const store = createCoverageStore({ fetchImpl: async () => response });
    await assert.rejects(store.load(model), (error) => {
      assert.equal(error.message, 'Coverage service unavailable');
      assert.equal(error.code, undefined);
      return true;
    });
    await assert.rejects(store.listMaps(), /Coverage service unavailable/);
  }
  // A network failure is generic too.
  const down = createCoverageStore({
    fetchImpl: async () => {
      throw new Error('fetch failed');
    },
  });
  await assert.rejects(down.load(model), (error) => {
    assert.equal(error.message, 'Coverage service unavailable');
    assert.equal(error.code, undefined);
    return true;
  });
});

test('the decoder expands the Python publisher fixtures byte-for-byte', () => {
  // The fixture is written by tools/cov_nas_publish.py itself, so a drift in
  // either language fails here instead of at a map that will not load.
  assert.deepEqual(
    expandCompact(compactFixture.cells.env, 'cells'),
    compactFixture.cells.raw,
  );
  assert.deepEqual(
    expandCompact(compactFixture.photos.env, 'photos'),
    compactFixture.photos.raw,
  );
  // A raw document (a legacy overlay) is returned untouched.
  assert.equal(
    expandCompact(compactFixture.cells.raw, 'cells'),
    compactFixture.cells.raw,
  );
  assert.equal(
    expandCompact(compactFixture.photos.raw, 'photos'),
    compactFixture.photos.raw,
  );
  // Bounds are refused before any large allocation.
  assert.throws(
    () => expandCompact({ ...compactFixture.cells.env, n: 300_001 }, 'cells'),
    /Invalid coverage asset/,
  );
  assert.throws(
    () =>
      expandCompact(
        {
          ...compactFixture.photos.env,
          columns: ['name', 'name'],
          values: [[], []],
        },
        'photos',
      ),
    /Invalid coverage asset/,
  );
});

test('load expands compact documents and opts in only for cells and photos', async () => {
  const seen = [];
  const store = createCoverageStore({
    fetchImpl: async (url, options) => {
      seen.push([url, options]);
      if (url.endsWith('/model.json')) return ok({ id: model });
      if (url.endsWith('/photos.json')) return ok(compactFixture.photos.env);
      if (url.endsWith('/cells.json')) return ok(compactFixture.cells.env);
      return ok({});
    },
  });
  const snapshot = await store.load(model);
  assert.equal(snapshot.photos.length, 3);
  assert.deepEqual(snapshot.cells.k, [2, 5, 9]);
  const headers = (suffix) =>
    seen.find(([url]) => url.endsWith(suffix))[1]?.headers;
  assert.deepEqual(headers('/cells.json'), { 'x-gev-cov-compact': '1' });
  assert.deepEqual(headers('/photos.json'), { 'x-gev-cov-compact': '1' });
  assert.equal(headers('/model.json'), undefined);
});

test('a compact document this client cannot expand falls back to the plain one', async () => {
  // The server validates the envelope with the same walk, so this is defence
  // against a client running a different codec: a broken twin must never lose
  // the map while the raw document is intact.
  const broken = {
    ...compactFixture.cells.env,
    photos: { ...compactFixture.cells.env.photos, count: 1 },
  };
  const asked = [];
  const store = createCoverageStore({
    fetchImpl: async (url, options) => {
      asked.push([url, options?.headers ? 'compact' : 'plain']);
      if (url.endsWith('/model.json')) return ok({ id: model });
      if (url.endsWith('/photos.json')) return ok(compactFixture.photos.env);
      if (url.endsWith('/cells.json'))
        return options?.headers ? ok(broken) : ok(cells);
      return ok({});
    },
  });
  const snapshot = await store.load(model);
  assert.equal(snapshot.photos.length, 3);
  assert.deepEqual(snapshot.cells.k, [0]);
  assert.deepEqual(
    asked.filter(([url]) => url.endsWith('/cells.json')).map(([, how]) => how),
    ['compact', 'plain'],
  );
});
