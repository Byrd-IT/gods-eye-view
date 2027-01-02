/**
 * t_85f317d7: the selected ship's trail on a HISTORY frame.
 *
 * A history frame clears the selected trail (its live ring buffer is another
 * time's path) and then asks the ship's recorded track again — the seam in
 * src/layers/vessels/snapshotRenderer.js — so the trail the layer draws is
 * the recorded [t-24 h, t] the history router answers /api/vessels/track
 * from. A plain poll of the same rows asks nothing: only a frame that
 * replaced the world at another time does.
 */
import { TRACK_TIMEOUT_MS } from './policy.js';
import {
  VESSEL_ES_TIMEOUT_MS,
  VESSEL_TRACK_BUDGET_MS,
} from '../../byrdit/history/historyEs.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { north, observation, setupVesselLayer } from './vesselLayerFixture.mjs';

const SHIP = '366000002';

/** The recorded track a ship's source answers (live parser's shape). */
const recorded = () => [
  { latitude: 54.4, longitude: 10.1, observedAtMs: 300 },
  { latitude: north(1), longitude: 10.2, observedAtMs: 500 },
];

/** The backfill is fire-and-forget (a bounded floor lookup follows it). */
async function until(pred, ms = 2_000) {
  const end = Date.now() + ms;
  while (!pred() && Date.now() < end)
    await new Promise((r) => setTimeout(r, 10));
  return pred();
}

test('a history frame re-asks the selected ship recorded track after the frame cleared its trail', async () => {
  const asked = [];
  const { layer, refresh } = await setupVesselLayer(
    [observation(SHIP, { latitude: north(1) })],
    {
      track: (reference) => {
        asked.push(reference);
        return recorded();
      },
    },
  );
  assert.equal(layer.selectById(SHIP), true);
  assert.ok(
    await until(() => asked.length === 1),
    'the selection asks the ship’s track once',
  );
  // a plain poll of the same world asks nothing again: the trail it holds
  // is this time's
  await refresh([observation(SHIP, { latitude: north(1) })], 500);
  assert.equal(asked.length, 1);
  // a history frame replaced the world at another time: the trail is
  // cleared with it, and the recorded track is asked again
  layer.resetForHistoryFrame();
  await refresh([observation(SHIP, { latitude: north(1) })], 600);
  assert.ok(
    await until(() => asked.length === 2),
    `the history frame asks again (asked ${asked.length})`,
  );
  assert.deepEqual(asked, [SHIP, SHIP]);
  assert.equal(layer.testing.vesselState.state.trailId, SHIP);
});

// t_85f317d7: a cold recorded track took 13 s live; the layer waited 8 s.
test('a selected ship waits for its track longer than the history server does', () => {
  assert.ok(TRACK_TIMEOUT_MS > VESSEL_TRACK_BUDGET_MS);
  assert.ok(VESSEL_TRACK_BUDGET_MS > VESSEL_ES_TIMEOUT_MS);
  assert.ok(TRACK_TIMEOUT_MS < 60_000, 'under the reverse proxy');
});
