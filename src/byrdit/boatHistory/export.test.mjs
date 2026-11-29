import assert from 'node:assert/strict';
import test from 'node:test';
import {
  gpxFileName,
  spotsToGeoJson,
  spotsToGpx,
  spotsToMarks,
} from './export.js';

const BOAT_1 = '111111111';
const BOAT_2 = '222222222';
const BOAT_NAMES = { [BOAT_1]: 'A&B <x>', [BOAT_2]: 'Lady D' };
const FIRST = Date.UTC(2025, 5, 8, 12, 11, 0);
const LAST = Date.UTC(2025, 5, 9, 23, 0, 0);

/** One ranked spot as `computeSpots` returns it. */
function spot(overrides = {}) {
  return {
    id: 'spot-1',
    rank: 1,
    lat: 30.2181,
    lon: -87.5539,
    visits: 2,
    hours: 1,
    boats: [BOAT_1, BOAT_2],
    boatCount: 2,
    perBoat: {},
    first: FIRST,
    last: LAST,
    score: 4.5,
    ...overrides,
  };
}

test('spotsToMarks: the planner Mark shape, coord as [lon, lat]', () => {
  const marks = spotsToMarks([spot({ rank: 3 })]);
  assert.equal(marks.length, 1);
  assert.deepEqual(marks[0], {
    name: 'Boat spot #3',
    lat: 30.2181,
    lon: -87.5539,
    coord: [-87.5539, 30.2181],
    depthFt: null,
    struct: 'boat-watch',
    source: 'boatWatch',
    rank: 3,
    visits: 2,
    hours: 1,
    boatCount: 2,
    boats: [BOAT_1, BOAT_2],
    first: FIRST,
    last: LAST,
  });
  assert.deepEqual(spotsToMarks([]), []);
  assert.deepEqual(spotsToMarks(null), []);
});

test('spotsToGpx: one BW waypoint per spot, escaped, 6 decimals', () => {
  const gpx = spotsToGpx([spot(), spot({ rank: 2, id: 'spot-2' })], {
    title: 'Trip A&B',
    boatNames: BOAT_NAMES,
  });
  assert.ok(gpx.startsWith('<?xml version="1.0" encoding="UTF-8"?>\n'));
  assert.ok(gpx.includes('<gpx version="1.1"'));
  assert.ok(gpx.includes('xmlns="http://www.topografix.com/GPX/1/1"'));
  assert.ok(gpx.trimEnd().endsWith('</gpx>'));

  // Two waypoints, 2-digit names in rank order.
  assert.equal(gpx.match(/<wpt /g).length, 2);
  assert.ok(gpx.includes('<name>BW 01</name>'));
  assert.ok(gpx.includes('<name>BW 02</name>'));

  // Six decimals on the coordinates.
  assert.ok(gpx.includes('<wpt lat="30.218100" lon="-87.553900">'));
  assert.ok(!gpx.includes('lat="30.2181"'));

  // Title and description text is escaped, and nothing raw leaks through.
  assert.ok(gpx.includes('<name>Trip A&amp;B</name>'));
  assert.ok(
    gpx.includes(
      '<desc>visits 2, hours 1.00, boats 2 (A&amp;B &lt;x&gt;, Lady D), ' +
        'first 2025-06-08, last 2025-06-09</desc>',
    ),
  );
  assert.ok(!gpx.includes('<x>'), 'the boat name never breaks the XML');
  assert.equal(gpx.match(/&(?!(amp|lt|gt|quot|apos);)/g), null);
  // Metadata time is the latest spot end, so a download is reproducible.
  assert.ok(gpx.includes(`<time>${new Date(LAST).toISOString()}</time>`));
});

test('spotsToGpx: an empty run still writes a valid document', () => {
  const gpx = spotsToGpx([], { title: 'Nothing' });
  assert.equal(gpx.match(/<wpt /g), null);
  assert.ok(gpx.includes('<name>Nothing</name>'));
  assert.ok(!gpx.includes('<time>'));
  assert.ok(gpx.trimEnd().endsWith('</gpx>'));
});

test('spotsToGeoJson: Points for spots, LineString for a track', () => {
  const spots = [];
  for (let i = 1; i <= 12; i += 1) {
    spots.push(spot({ rank: i, id: `spot-${i}`, lat: 30 + i * 0.01 }));
  }
  const track = [
    [
      [-87.5, 30.2, FIRST],
      [-87.51, 30.21, FIRST + 60000],
    ],
    [[-87.52, 30.22, LAST]],
  ];
  const collection = spotsToGeoJson(spots, { track, boatNames: BOAT_NAMES });
  assert.equal(collection.type, 'FeatureCollection');
  assert.equal(collection.features.length, 13, '12 points plus 1 line');
  const points = collection.features.filter(
    (feature) => feature.geometry.type === 'Point',
  );
  assert.equal(points.length, 12);
  assert.deepEqual(points[0].geometry.coordinates, [-87.5539, 30.01]);
  assert.deepEqual(Object.keys(points[0].properties).sort(), [
    'boats',
    'description',
    'first',
    'hours',
    'last',
    'marker-color',
    'marker-size',
    'name',
    'rank',
    'visits',
  ]);
  assert.equal(points[0].properties.name, 'Boat spot #1');
  assert.equal(points[0].properties.first, '2025-06-08');
  assert.equal(points[0].properties.last, '2025-06-09');
  assert.equal(points[0].properties['marker-color'], '#d32f2f');
  assert.equal(points[0].properties['marker-size'], 'large');
  assert.equal(points[9].properties['marker-color'], '#d32f2f', 'top 10 red');
  assert.equal(points[10].properties['marker-color'], '#f57c00');
  assert.equal(points[11].properties['marker-size'], 'medium');
  assert.ok(
    points[0].properties.description.includes('A&amp;B &lt;x&gt;'),
    'description is plain, escaped text',
  );

  const lines = collection.features.filter(
    (feature) => feature.geometry.type === 'LineString',
  );
  assert.equal(lines.length, 1, 'a one-point segment is not a line');
  assert.deepEqual(lines[0].geometry.coordinates, [
    [-87.5, 30.2],
    [-87.51, 30.21],
  ]);
  assert.equal(lines[0].properties.stroke, '#00bcd4');
  assert.deepEqual(spotsToGeoJson(null), {
    type: 'FeatureCollection',
    features: [],
  });
});

test('gpxFileName: no path characters, always ends in .gpx', () => {
  const name = gpxFileName('../../etc/pass wd/x?.gpx');
  assert.ok(name.endsWith('.gpx'));
  assert.ok(!/[/\\:*?"<>|]/.test(name), `no path characters in ${name}`);
  assert.ok(!name.startsWith('.'));
  assert.ok(!name.includes('..'));
  assert.equal(name, 'etc-pass wd-x.gpx');
  assert.equal(gpxFileName(''), 'boat-spots.gpx');
  assert.equal(gpxFileName(null), 'boat-spots.gpx');
  assert.equal(gpxFileName('   '), 'boat-spots.gpx');
  assert.equal(gpxFileName('Boat spots'), 'Boat spots.gpx');
  assert.equal(gpxFileName('..\\..\\windows'), 'windows.gpx');
  assert.ok(gpxFileName('x'.repeat(200)).length <= 84);
});
