import assert from 'node:assert/strict';
import test from 'node:test';
import { computed } from 'vue';
import * as measured from '../ui/measuredText.js';
import {
  areaParts,
  distanceParts,
  formatAreaText,
  formatDistanceText,
} from './distanceFormat.js';
import {
  getMeasureUnits,
  normalizeMeasureUnits,
  onMeasureUnitsChange,
  setMeasureUnits,
} from './measureUnits.js';

const MILE = 1609.344;
const NM = 1852;
const FOOT = 0.3048;
const ACRE = 4046.8564224;

const using = (t, units) => {
  const before = getMeasureUnits();
  setMeasureUnits(units);
  t.after(() => setMeasureUnits(before));
};

test('metric is the default and reads as it always has', (t) => {
  using(t, getMeasureUnits());
  assert.equal(getMeasureUnits(), 'metric');
  assert.equal(formatDistanceText(850), '850 m');
  assert.equal(formatDistanceText(4600), '4.6 km');
  assert.equal(formatAreaText(268000), '26.8 ha');
});

test('an unknown unit system changes nothing', (t) => {
  using(t, 'imperial');
  setMeasureUnits('furlongs');
  assert.equal(getMeasureUnits(), 'imperial');
  assert.equal(normalizeMeasureUnits(' NAUTICAL '), 'nautical');
  assert.equal(normalizeMeasureUnits(undefined, 'imperial'), 'imperial');
});

test('imperial lengths: feet under 1,000 ft, then miles', (t) => {
  using(t, 'imperial');
  assert.equal(formatDistanceText(0), '0 ft');
  assert.equal(formatDistanceText(100 * FOOT), '100 ft');
  assert.equal(formatDistanceText(999 * FOOT), '999 ft');
  // The cut is taken after rounding: never "1000 ft".
  assert.equal(formatDistanceText(999.6 * FOOT), '0.19 mi');
  assert.equal(formatDistanceText(MILE), '1.00 mi');
  assert.equal(formatDistanceText(9.999 * MILE), '10.0 mi');
  assert.equal(formatDistanceText(42.25 * MILE), '42.3 mi');
  assert.equal(formatDistanceText(2451 * MILE), '2451 mi');
  // Tens of feet where a label asks for tens, whole feet close up.
  assert.equal(
    formatDistanceText(457 * FOOT, { metreStep: 10, exactBelowM: 100 }),
    '460 ft',
  );
  assert.equal(
    formatDistanceText(47 * FOOT, { metreStep: 10, exactBelowM: 100 }),
    '47 ft',
  );
});

test('nautical lengths: feet close up, then nautical miles', (t) => {
  using(t, 'nautical');
  assert.equal(formatDistanceText(500 * FOOT), '500 ft');
  assert.equal(formatDistanceText(NM), '1.00 NM');
  assert.equal(formatDistanceText(25 * NM), '25.0 NM');
  assert.equal(formatDistanceText(1200 * NM), '1200 NM');
});

test('imperial and nautical areas', (t) => {
  using(t, 'imperial');
  assert.equal(formatAreaText(100 * FOOT * FOOT), '100 ft²');
  assert.equal(formatAreaText(ACRE), '1.00 ac');
  assert.equal(formatAreaText(2.5 * ACRE), '2.50 ac');
  assert.equal(formatAreaText(120 * ACRE), '120.0 ac');
  assert.equal(formatAreaText(640 * ACRE), '1.00 mi²');
  setMeasureUnits('nautical');
  assert.equal(formatAreaText(3 * ACRE), '3.00 ac');
  assert.equal(formatAreaText(NM * NM), '1.00 NM²');
});

test('each cut-off falls where the rounding puts it', (t) => {
  using(t, 'nautical');
  assert.equal(formatDistanceText(607 * FOOT), '607 ft');
  assert.equal(formatDistanceText(608 * FOOT), '0.10 NM');
  assert.equal(formatDistanceText(9.996 * NM), '10.0 NM');
  assert.equal(formatDistanceText(99.96 * NM), '100 NM');
  assert.equal(formatAreaText(0.1 * NM * NM), '0.10 NM\u00b2');
  setMeasureUnits('imperial');
  assert.equal(formatAreaText(43_559 * FOOT * FOOT), '43559 ft\u00b2');
  assert.equal(formatAreaText(43_560 * FOOT * FOOT), '1.00 ac');
});

test('nothing to measure stays null in every system', (t) => {
  using(t, getMeasureUnits());
  for (const units of ['metric', 'imperial', 'nautical']) {
    setMeasureUnits(units);
    for (const bad of [-1, NaN, Infinity, undefined]) {
      assert.equal(distanceParts(bad), null);
      assert.equal(areaParts(bad), null);
    }
  }
});

test('a view that mounted first hears the units the page then applies', (t) => {
  using(t, 'metric');
  const heard = [];
  const off = onMeasureUnitsChange((units) => heard.push(units));
  setMeasureUnits('imperial');
  setMeasureUnits('imperial');
  setMeasureUnits('cubits');
  off();
  setMeasureUnits('nautical');
  assert.deepEqual(heard, ['imperial']);
});

test('a computed size is written again when the units change', (t) => {
  using(t, 'metric');
  const length = computed(() => measured.formatDistanceText(MILE));
  const area = computed(() => measured.formatAreaText(ACRE));
  assert.equal(length.value, '1.6 km');
  assert.equal(area.value, '4047 m\u00b2');
  setMeasureUnits('imperial');
  assert.equal(length.value, '1.00 mi');
  assert.equal(area.value, '1.00 ac');
});
