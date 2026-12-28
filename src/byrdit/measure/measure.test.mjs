import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { getMeasureUnits, setMeasureUnits } from '../../data/measureUnits.js';
import {
  changeMeasureUnits,
  clearMeasurements,
  measuredMarks,
  measuring,
  toggleMeasure,
} from './actions.js';
import {
  chooseMeasureUnits,
  installMeasureUnits,
  MEASURE_UNITS_STORAGE_KEY,
} from './settings.js';

const memory = (seed) => {
  const map = new Map(Object.entries(seed ?? {}));
  return {
    getItem: (key) => map.get(key) ?? null,
    setItem: (key, value) => map.set(key, value),
    map,
  };
};
const blocked = {
  getItem() {
    throw new Error('blocked');
  },
  setItem() {
    throw new Error('blocked');
  },
};
const restore = (t) => {
  const before = getMeasureUnits();
  t.after(() => setMeasureUnits(before));
};
const recorder = () => {
  const calls = [];
  return { calls, act: (...args) => calls.push(args) };
};

test('imperial unless the settings file or this browser says otherwise', (t) => {
  restore(t);
  assert.equal(installMeasureUnits({}), 'imperial');
  assert.equal(
    installMeasureUnits({ env: { VITE_GEV_MEASURE_UNITS: 'metric' } }),
    'metric',
  );
  assert.equal(
    installMeasureUnits({ env: { VITE_GEV_MEASURE_UNITS: 'cubits' } }),
    'imperial',
  );
  const storage = memory({ [MEASURE_UNITS_STORAGE_KEY]: 'nautical' });
  assert.equal(
    installMeasureUnits({
      env: { VITE_GEV_MEASURE_UNITS: 'metric' },
      storage,
    }),
    'nautical',
  );
  assert.equal(installMeasureUnits({ storage: blocked }), 'imperial');
});

test('a chosen unit is used and remembered; a bad one is refused', (t) => {
  restore(t);
  const storage = memory();
  assert.equal(chooseMeasureUnits('metric', storage), 'metric');
  assert.equal(storage.map.get(MEASURE_UNITS_STORAGE_KEY), 'metric');
  assert.equal(chooseMeasureUnits('leagues', storage), null);
  assert.equal(getMeasureUnits(), 'metric');
  assert.equal(chooseMeasureUnits('nautical', blocked), 'nautical');
  assert.equal(getMeasureUnits(), 'nautical');
});

test('Measure starts a line, and a second press stops', () => {
  const off = recorder();
  let revealed = 0;
  toggleMeasure({
    draw: { active: false, shape: 'area' },
    act: off.act,
    reveal: () => revealed++,
  });
  assert.deepEqual(off.calls, [['setDrawShape', 'line'], ['toggleDraw']]);
  assert.equal(revealed, 1);

  // Draw already open on another shape: switch it, do not turn it off.
  const other = recorder();
  toggleMeasure({ draw: { active: true, shape: 'area' }, act: other.act });
  assert.deepEqual(other.calls, [['setDrawShape', 'line']]);

  const on = recorder();
  assert.equal(measuring({ active: true, shape: 'line' }), true);
  toggleMeasure({ draw: { active: true, shape: 'line' }, act: on.act });
  assert.deepEqual(on.calls, [['toggleDraw']]);
});

const draw = {
  color: 'amber',
  marks: [
    { id: 'a', kind: 'line', name: 'Line 1' },
    { id: 'b', kind: 'area', name: 'Area 1' },
    { id: 'c', kind: 'point', name: 'Point 1' },
    { id: 'd', kind: 'line', name: '' },
  ],
};

test('new units word the drawn shapes and the hint again', (t) => {
  restore(t);
  const { calls, act } = recorder();
  assert.equal(changeMeasureUnits('metric', { draw, act }), true);
  assert.deepEqual(calls, [
    ['renameDrawMark', 'a', 'Line 1'],
    ['renameDrawMark', 'b', 'Area 1'],
    ['renameDrawMark', 'd', ''],
    ['setDrawColor', 'amber'],
  ]);
  const none = recorder();
  assert.equal(changeMeasureUnits('leagues', { draw, act: none.act }), false);
  assert.deepEqual(none.calls, []);
});

test('Clear measurements removes lines and areas, never points', () => {
  const { calls, act } = recorder();
  assert.equal(measuredMarks(draw).length, 3);
  assert.equal(clearMeasurements({ draw, act }), 3);
  assert.deepEqual(
    calls.map(([name, id]) => [name, id]),
    [
      ['removeDrawMark', 'a'],
      ['removeDrawMark', 'b'],
      ['removeDrawMark', 'd'],
    ],
  );
  assert.equal(clearMeasurements({ draw: null, act }), 0);
});

test('the TOOLS panel shows Measure beside Draw', () => {
  const view = readFileSync(
    new URL('../../ui/views/LayerPanelsView.vue', import.meta.url),
    'utf8',
  );
  assert.match(view, /<DrawControls \/><MeasureControls \/>/);
});
