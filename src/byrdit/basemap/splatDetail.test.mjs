import test from 'node:test';
import assert from 'node:assert/strict';
import {
  SPLAT_DETAIL_FACTORS,
  detailError,
  detailLabel,
  normalizeDetailFactor,
} from './splatDetail.js';

test('SPLAT_DETAIL_FACTORS is the exact frozen list', () => {
  assert.deepEqual(SPLAT_DETAIL_FACTORS, [0.5, 1, 2, 4]);
  assert.equal(Object.isFrozen(SPLAT_DETAIL_FACTORS), true);
});

test('normalizeDetailFactor accepts only listed factors', () => {
  assert.equal(normalizeDetailFactor(0.5), 0.5);
  assert.equal(normalizeDetailFactor(1), 1);
  assert.equal(normalizeDetailFactor(2), 2);
  assert.equal(normalizeDetailFactor(4), 4);
  assert.equal(normalizeDetailFactor('2'), 2);
  assert.equal(normalizeDetailFactor('4'), 4);
  assert.equal(normalizeDetailFactor('0.5'), 0.5);
});

test('normalizeDetailFactor falls back to 1 for bad values', () => {
  assert.equal(normalizeDetailFactor(3), 1);
  assert.equal(normalizeDetailFactor(0), 1);
  assert.equal(normalizeDetailFactor(-1), 1);
  assert.equal(normalizeDetailFactor(NaN), 1);
  assert.equal(normalizeDetailFactor(null), 1);
  assert.equal(normalizeDetailFactor(undefined), 1);
  assert.equal(normalizeDetailFactor('1x'), 1);
});

test('detailError divides the base error by the factor', () => {
  assert.equal(detailError(24, 1), 24);
  assert.equal(detailError(24, 2), 12);
  assert.equal(detailError(24, 4), 6);
  assert.equal(detailError(24, 0.5), 48);
  assert.equal(detailError(64, 4), 16);
});

test('detailError falls back to 1x for a bad factor', () => {
  assert.equal(detailError(24, 3), 24);
  assert.equal(detailError(24, 'nope'), 24);
  assert.equal(detailError(24, null), 24);
});

test('detailError returns a bad base error unchanged', () => {
  assert.equal(detailError(0, 2), 0);
  assert.equal(Number.isNaN(detailError(NaN, 2)), true);
  assert.equal(detailError(-5, 2), -5);
  assert.equal(detailError(undefined, 2), undefined);
  assert.equal(detailError('24', 2), '24');
});

test('detailLabel renders the normalized factor', () => {
  assert.equal(detailLabel(0.5), '0.5x');
  assert.equal(detailLabel(1), '1x');
  assert.equal(detailLabel(2), '2x');
  assert.equal(detailLabel(4), '4x');
  assert.equal(detailLabel('2'), '2x');
  assert.equal(detailLabel(3), '1x');
});
