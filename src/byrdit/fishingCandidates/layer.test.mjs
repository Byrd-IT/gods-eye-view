import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_CONFIDENCE_NOTE,
  MAX_OWN_DETAILS,
  MARKER_RGBA,
  MARKER_SIZE_PX,
  UNKNOWN_BOAT,
  candidateDetails,
  candidateDrawItems,
  candidateLabel,
} from './layer.js';

/** A fake point: nothing here is a real place or a real boat. */
function point(over = {}) {
  return {
    id: 'p1',
    lat: 10.5,
    lon: -20.3,
    boats: [{ name: 'Test Boat Alpha', mmsi: '111111111', days_seen: 9 }],
    distance_to_nearest_feature_ft: 10018,
    nearest_feature: 'reef/platform',
    confidence_note: null,
    ...over,
  };
}

const THREE_BOATS = [
  { name: 'Test Boat Alpha', days_seen: 9 },
  { name: 'Test Boat Beta', days_seen: 28 },
  { name: 'Test Boat Gamma', days_seen: 12 },
];

test('candidateLabel: one named boat is the label', () => {
  assert.equal(candidateLabel(point()), 'Test Boat Alpha');
});

test('candidateLabel: three boats are joined and clamped to 34 characters', () => {
  const label = candidateLabel(point({ boats: THREE_BOATS }));
  assert.equal(label, 'Test Boat Alpha, Test Boat Beta...');
  assert.equal(label.length, 34);
  assert.ok(label.endsWith('...'));
});

test('candidateLabel: a boat with no name is skipped, and none named is Unknown boat', () => {
  assert.equal(
    candidateLabel(
      point({ boats: [{ name: ' Test Boat Beta ' }, { mmsi: '222222222' }] }),
    ),
    'Test Boat Beta',
  );
  assert.equal(candidateLabel(point({ boats: [] })), UNKNOWN_BOAT);
  assert.equal(
    candidateLabel(point({ boats: [{ mmsi: '333333333' }] })),
    UNKNOWN_BOAT,
  );
  assert.equal(candidateLabel(point({ boats: undefined })), UNKNOWN_BOAT);
});

test('candidateDetails: two lines, the boats + longest run, then distance + confidence', () => {
  const lines = candidateDetails(point());
  assert.equal(lines.length, 2);
  for (const line of lines) {
    assert.equal(typeof line, 'string');
    assert.ok(line.length <= 48, `line over 48: ${line}`);
  }
  assert.equal(lines[0], 'Boats: Test Boat Alpha (9d)');
  assert.equal(lines[1], '10,018 ft to reef/platform · AIS candidate only');
  assert.ok(lines[1].includes('AIS'));
  assert.ok(lines[1].includes('candidate'));
});

test('candidateDetails: the day count is the longest single run, not a sum', () => {
  const lines = candidateDetails(point({ boats: THREE_BOATS }));
  assert.ok(lines[0].endsWith('(28d)'), lines[0]);
  assert.ok(!lines[0].includes('49d'), lines[0]);
  assert.ok(lines[0].length <= 48, lines[0]);
  assert.equal(lines[0], 'Boats: Test Boat Alpha, Test Boat Beta,... (28d)');
});

test('candidateDetails: no distance leaves the confidence note on its own line', () => {
  const lines = candidateDetails(
    point({ distance_to_nearest_feature_ft: null, nearest_feature: null }),
  );
  assert.equal(lines.length, 2);
  assert.equal(lines[1], DEFAULT_CONFIDENCE_NOTE);
});

test('candidateDetails: a server confidence note is carried after AIS', () => {
  const lines = candidateDetails(
    point({ confidence_note: 'candidate only — two seasons' }),
  );
  assert.equal(lines[1], '10,018 ft to reef/platform · AIS: candidate o...');
  assert.ok(lines[1].length <= 48);
  assert.ok(lines[1].includes('AIS'));
  assert.ok(lines[1].startsWith('10,018 ft'));
  const already = candidateDetails(
    point({ confidence_note: 'AIS candidate only' }),
  );
  assert.equal(already[1], '10,018 ft to reef/platform · AIS candidate only');
});

test('candidateDetails: no boats and a non-finite distance are still two lines', () => {
  const lines = candidateDetails(
    point({
      boats: [],
      distance_to_nearest_feature_ft: 'not a number',
      nearest_feature: null,
    }),
  );
  assert.equal(lines[0], `Boats: ${UNKNOWN_BOAT}`);
  assert.equal(lines[1], DEFAULT_CONFIDENCE_NOTE);
});

test('candidateDrawItems: one icon and one card per finite point', () => {
  const items = candidateDrawItems([
    point(),
    point({ id: 'p2', lat: 1.0, lon: 2.0 }),
  ]);
  assert.equal(items.icons.length, 2);
  assert.equal(items.cards.length, 2);

  const [icon] = items.icons;
  assert.equal(icon.id, 'fc:p1');
  assert.equal(icon.lat, 10.5);
  assert.equal(icon.lon, -20.3);
  assert.equal(icon.scale, 1);
  assert.equal(icon.label, 'Test Boat Alpha');
  assert.deepEqual(icon.size, [MARKER_SIZE_PX, MARKER_SIZE_PX]);
  assert.equal(typeof icon.image.svg, 'string');
  assert.ok(
    icon.image.svg.includes('rgba(184,255,33,1)'),
    'the pin is drawn in the marker colour',
  );
  // Degrees in, no engine: the caller converts.
  assert.equal(icon.pos, undefined);

  const [card] = items.cards;
  assert.equal(card.id, 'fc:p1');
  assert.equal(card.title, 'Test Boat Alpha');
  assert.equal(card.lat, 10.5);
  assert.equal(card.lon, -20.3);
  assert.equal(card.details.length, 2);
});

test('candidateDrawItems: non-finite lat/lon and a missing id are dropped', () => {
  const items = candidateDrawItems([
    point(),
    point({ id: 'p2', lat: Number.NaN }),
    point({ id: 'p3', lon: Number.POSITIVE_INFINITY }),
    point({ id: 'p4', lat: undefined, lon: undefined }),
    point({ id: '' }),
    null,
  ]);
  assert.deepEqual(
    items.icons.map((icon) => icon.id),
    ['fc:p1'],
  );
  assert.deepEqual(
    items.cards.map((card) => card.id),
    ['fc:p1'],
  );
});

test('candidateDrawItems: nothing in gives nothing out', () => {
  assert.deepEqual(candidateDrawItems([]), { icons: [], cards: [] });
  assert.deepEqual(candidateDrawItems(undefined), { icons: [], cards: [] });
});

test('MARKER_RGBA is a four-channel colour distinct from the ADS-B pink', () => {
  assert.equal(MARKER_RGBA.length, 4);
  assert.ok(MARKER_RGBA.every((channel) => channel >= 0 && channel <= 1));
  // The local ADS-B aircraft pink (#ff4fd8) is [1, 0.31, 0.847]: not ours.
  assert.notDeepEqual([...MARKER_RGBA].slice(0, 3), [1, 0.31, 0.847]);
});

// Card t_b1458923: a point may bring its own label and card lines.
test('candidateLabel: a point label wins over the boat names and is clamped', () => {
  assert.equal(
    candidateLabel(point({ label: ' Test mark label ' })),
    'Test mark label',
  );
  const long = candidateLabel(point({ label: 'x'.repeat(60) }));
  assert.equal(long.length, 34);
  assert.ok(long.endsWith('...'));
  // Blank or non-string labels fall back to the boats.
  assert.equal(candidateLabel(point({ label: '   ' })), 'Test Boat Alpha');
  assert.equal(candidateLabel(point({ label: 42 })), 'Test Boat Alpha');
  assert.equal(candidateLabel(point({ label: null })), 'Test Boat Alpha');
});

test('candidateDetails: own lines are shown as given, clamped, capped', () => {
  const lines = candidateDetails(
    point({ details: [' Line one ', 'y'.repeat(60), '', 7, { x: 1 }, null] }),
  );
  assert.deepEqual(lines, ['Line one', `${'y'.repeat(45)}...`, '7']);
  const many = candidateDetails(
    point({ details: Array.from({ length: 10 }, (_, i) => `L${i}`) }),
  );
  assert.equal(many.length, MAX_OWN_DETAILS);
  assert.equal(many[0], 'L0');
  for (const line of many) assert.ok(line.length <= 48);
});

test('candidateDetails: empty or unusable own lines fall back to the boat lines', () => {
  const fallback = [
    'Boats: Test Boat Alpha (9d)',
    '10,018 ft to reef/platform · AIS candidate only',
  ];
  assert.deepEqual(candidateDetails(point({ details: [] })), fallback);
  assert.deepEqual(
    candidateDetails(point({ details: ['  ', null, Number.NaN] })),
    fallback,
  );
  assert.deepEqual(
    candidateDetails(point({ details: 'not an array' })),
    fallback,
  );
});

test('candidateDrawItems: own label and lines reach both the pin and the card', () => {
  const items = candidateDrawItems([
    point({
      label: 'Test mark label',
      details: ['Test line A', 'Test line B', 'Test line C'],
    }),
  ]);
  assert.equal(items.icons[0].label, 'Test mark label');
  assert.equal(items.cards[0].title, 'Test mark label');
  assert.deepEqual(items.cards[0].details, [
    'Test line A',
    'Test line B',
    'Test line C',
  ]);
});
