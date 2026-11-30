import { test } from 'node:test';
import assert from 'node:assert/strict';
import { normalizeCandidateFile, STANDARD_CAVEATS } from './normalize.js';

test('normalizes the AL-shaped file (no boats[], free-text vessel mix)', () => {
  const raw = {
    scope: 'AL coast',
    method: 'geohash grid',
    candidates: [
      {
        lat: 30.2584,
        lon: -87.5562,
        rank: 1,
        distinct_boats: 42,
        distinct_boats_excl_unresolved_fleet: 41,
        days_active: 29,
        nearest_known_feature: 'Charted wreck (NOAA ENC)',
        nearest_feature_ft: 2355,
        vessel_type_mix: 'Mostly Pleasure craft',
        confidence: 'BEST CANDIDATE',
      },
      {
        lat: 30.2292,
        lon: -87.5456,
        rank: 'flagged - not a confident candidate',
        distinct_boats: 15,
        days_active: 22,
        nearest_known_feature: 'Chamber 2* (AL ADCNR reef)',
        nearest_feature_ft: 1038,
        note: 'Close enough to a KNOWN charted reef',
      },
    ],
  };
  const out = normalizeCandidateFile(raw, { sourceFile: 'al.json' });
  assert.equal(out.points.length, 2);
  assert.equal(out.scope, 'AL coast');
  const [first, second] = out.points;
  assert.equal(first.lat, 30.2584);
  assert.equal(first.rank, 1);
  assert.equal(first.rankLabel, null);
  assert.equal(first.confidence, 'BEST CANDIDATE');
  assert.equal(first.distinctBoats, 42);
  assert.deepEqual(first.boats, []);
  // No individual boat identity in this file shape: label falls back to a
  // count, never invents a name.
  assert.equal(first.label, '42 boats');
  assert.equal(second.rank, null);
  assert.equal(second.rankLabel, 'flagged - not a confident candidate');
  assert.equal(second.confidence, 'Close enough to a KNOWN charted reef');
});

test('normalizes the FL-shaped file (boats[] with names/mmsi)', () => {
  const raw = {
    scope: 'FL panhandle',
    candidates: [
      {
        rank: 1,
        lat: 30.2222,
        lon: -87.5386,
        tier: 'candidate unlisted spot',
        distinct_boats: 2,
        days_active: 4,
        nearest_known_feature: 'Eco 13-E10* (AL ADCNR reef)',
        nearest_feature_ft: 2946,
        distance_from_shore_km: 6.3,
        boats: [
          {
            mmsi: '234611790',
            name: null,
            type: null,
            length_ft: null,
            flag: 'GB',
            days_seen_here: 2,
            for_hire_like: false,
            unresolved_default_name: false,
          },
          {
            mmsi: '367162710',
            name: 'Lady D',
            type: 'Pleasure craft',
            length_ft: 32,
            flag: 'US',
            days_seen_here: 3,
            for_hire_like: false,
            unresolved_default_name: false,
          },
        ],
      },
    ],
  };
  const out = normalizeCandidateFile(raw, {
    sourceFile: 'fl.json',
    region: 'fl-panhandle',
  });
  assert.equal(out.points.length, 1);
  const [point] = out.points;
  assert.equal(point.tier, 'candidate unlisted spot');
  assert.equal(point.region, 'fl-panhandle');
  assert.equal(point.boats.length, 2);
  assert.equal(point.boats[0].mmsi, '234611790');
  assert.equal(point.boats[0].name, null);
  assert.equal(point.boats[1].name, 'Lady D');
  // A named boat wins the label over the unnamed one.
  assert.equal(point.label, 'Lady D');
});

test('drops a candidate with no usable lat/lon, keeps the rest', () => {
  const raw = {
    candidates: [
      { lat: 'nope', lon: -87.5, rank: 1 },
      { lat: 400, lon: -87.5, rank: 2 },
      { lat: 30.1, lon: -87.5, rank: 3 },
    ],
  };
  const out = normalizeCandidateFile(raw, { sourceFile: 'bad.json' });
  assert.equal(out.points.length, 1);
  assert.equal(out.points[0].rank, 3);
});

test('a boat with neither mmsi nor name is dropped from boats[]', () => {
  const raw = {
    candidates: [
      {
        lat: 30.1,
        lon: -87.5,
        boats: [{ type: 'Pleasure craft' }, { mmsi: '123456789' }],
      },
    ],
  };
  const out = normalizeCandidateFile(raw, { sourceFile: 'x.json' });
  assert.equal(out.points[0].boats.length, 1);
  assert.equal(out.points[0].boats[0].mmsi, '123456789');
});

test('an empty or malformed file yields zero points, never throws', () => {
  assert.deepEqual(
    normalizeCandidateFile({}, { sourceFile: 'empty.json' }).points,
    [],
  );
  assert.deepEqual(
    normalizeCandidateFile(null, { sourceFile: 'null.json' }).points,
    [],
  );
  assert.deepEqual(
    normalizeCandidateFile({ candidates: 'not-an-array' }, {
      sourceFile: 'bad2.json',
    }).points,
    [],
  );
});

test('the standard caveats are a fixed, non-empty list', () => {
  assert.ok(STANDARD_CAVEATS.length >= 4);
  for (const line of STANDARD_CAVEATS) assert.equal(typeof line, 'string');
});
