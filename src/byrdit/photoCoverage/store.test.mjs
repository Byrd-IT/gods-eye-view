import test from 'node:test';
import assert from 'node:assert/strict';
import { createCoverageStore } from './store.js';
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
  const bare = createCoverageStore({ fetchImpl: async () => ok({ models: [] }) });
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
  for (const bad of ['cm_s5_012345678', 'cm_s5_0123456789a', 'cm_s5_012345678G', 'cm_5_0123456789', '../x', 'cm_s5_0123456789/..'])
    await assert.rejects(store.load(bad), /Unknown coverage model/, bad);
});
