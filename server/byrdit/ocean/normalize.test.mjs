import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { deflateRawSync } from 'node:zlib';

import {
  bboxFilter,
  centroidOfRing,
  decodeXmlEntities,
  normalizeAlReefs,
  normalizeEnc,
  normalizeFlReefs,
  normalizeLaReefs,
  normalizeMsReefs,
  normalizeNdbcObservations,
  normalizePipelines,
  normalizePlatforms,
  normalizeTxReefs,
  parseGpxWaypoints,
  parseNdbcStations,
  ndbcStationMap,
  rankAndCap,
  unzipFirstEntry,
} from './normalize.js';

const fixtureText = (name) =>
  readFileSync(new URL(`./fixtures/${name}`, import.meta.url), 'utf8');
const fixture = (name) => JSON.parse(fixtureText(name));

/** The fixture's own observation times are 2026-11-29 01:00-01:20 UTC. */
const FETCHED_AT = Date.UTC(2026, 10, 29, 1, 30, 0);

// --------------------------------------------------------------- NOAA ENC

const encPages = () => [
  { band: 3, kind: 'wreck', payload: fixture('enc-coastal-wreck.json') },
  { band: 4, kind: 'wreck', payload: fixture('enc-approach-wreck.json') },
  {
    band: 3,
    kind: 'obstruction',
    payload: fixture('enc-coastal-obstruction.json'),
  },
];

const encFeature = ({ id, lat, lon, properties }) => ({
  type: 'Feature',
  id,
  geometry: { type: 'Point', coordinates: [lon, lat] },
  properties,
});

test('normalizes a band of charted wrecks with the card values', () => {
  const { records } = normalizeEnc([
    { band: 3, kind: 'wreck', payload: fixture('enc-coastal-wreck.json') },
  ]);
  assert.equal(records.length, 6);
  const wreck = records.find((record) => record.key === 'wreck-3-607532');
  assert.deepEqual(wreck.properties, {
    name: 'Charted wreck',
    kind: 'Wreck',
    category: 'dangerous wreck',
    depth: '82 ft (25 m)',
    waterLevel: 'always under water',
    sourceDate: '2014-09-13',
    __gevChart: 'US3AL1AA.000',
    __gevKind: 'wreck',
    __gevDepthM: 25.1,
    __gevSource: 'noaa-enc',
  });
  assert.deepEqual(wreck.geometry.coordinates, [-87.900367, 29.987111]);
  // A wreck without a charted depth simply has no depth fact.
  const shallow = records.find((record) => record.key === 'wreck-3-607531');
  assert.equal(shallow.properties.depth, undefined);
  assert.equal(shallow.properties.__gevDepthM, null);
});

test('normalizes obstructions, dropping a blank category', () => {
  const { records } = normalizeEnc([
    {
      band: 3,
      kind: 'obstruction',
      payload: fixture('enc-coastal-obstruction.json'),
    },
  ]);
  assert.equal(records.length, 6);
  const named = records.find((record) => record.key === 'obstruction-3-760342');
  assert.deepEqual(named.properties, {
    name: 'CGD8 276-04',
    kind: 'Obstruction',
    waterLevel: 'always under water',
    sourceDate: '2004-12-14',
    __gevChart: 'US3AL1AA.000',
    note: 'Platform',
    __gevKind: 'obstruction',
    __gevDepthM: null,
    __gevSource: 'noaa-enc',
  });
  const unnamed = records.find(
    (record) => record.key === 'obstruction-3-760334',
  );
  assert.equal(unnamed.properties.name, 'Charted obstruction');
  assert.equal(unnamed.properties.category, 'wellhead');
});

test('one object charted in two bands becomes one record from the detailed band', () => {
  const coastal = encFeature({
    id: 700001,
    lat: 30,
    lon: -88.5,
    properties: {
      OBJECTID: 700001,
      CATWRK: 'dangerous wreck',
      OBJNAM: 'Test Wreck',
      VALSOU: 12,
      WATLEV: 3,
      SORDAT: '20230101',
      DSNM: 'US3AL1AA.000',
    },
  });
  // The same wreck half a cable away in the approach band, with neither name
  // nor depth, is still one object.
  const approach = encFeature({
    id: 900002,
    lat: 30.00016,
    lon: -88.5,
    properties: {
      CATWRK: 'dangerous wreck',
      OBJNAM: null,
      VALSOU: null,
      WATLEV: 3,
      SORDAT: '20230701',
      DSNM: 'US4AL1BB.000',
    },
  });
  const { records } = normalizeEnc([
    { band: 3, kind: 'wreck', payload: { features: [coastal] } },
    { band: 4, kind: 'wreck', payload: { features: [approach] } },
  ]);
  assert.equal(records.length, 1);
  assert.equal(records[0].properties.__gevChart, 'US4AL1BB.000');
  assert.equal(records[0].properties.name, 'Test Wreck');
  assert.equal(records[0].properties.depth, '39 ft (12 m)');
  assert.equal(records[0].properties.__gevDepthM, 12);
});

test('two objects a hundred metres apart stay two records', () => {
  const near = encFeature({
    id: 1,
    lat: 30,
    lon: -88.5,
    properties: { OBJECTID: 1, CATWRK: 'dangerous wreck' },
  });
  const far = encFeature({
    id: 2,
    lat: 30.0009,
    lon: -88.5,
    properties: { OBJECTID: 2, CATWRK: 'dangerous wreck' },
  });
  const { records } = normalizeEnc([
    { band: 3, kind: 'wreck', payload: { features: [near, far] } },
  ]);
  assert.equal(records.length, 2);
});

test('a wreck and an obstruction sharing an OBJECTID keep separate ids', () => {
  // OBJECTID is only unique inside one layer, and the wreck and obstruction
  // layers of a band are two layers, so the record key names the kind.
  const wreck = encFeature({
    id: 4242,
    lat: 30,
    lon: -88.5,
    properties: { OBJECTID: 4242, CATWRK: 'dangerous wreck' },
  });
  const obstruction = encFeature({
    id: 4242,
    lat: 30.0005,
    lon: -88.5,
    properties: { OBJECTID: 4242, CATOBS: 'wellhead' },
  });
  const { records } = normalizeEnc([
    { band: 3, kind: 'wreck', payload: { features: [wreck] } },
    { band: 3, kind: 'obstruction', payload: { features: [obstruction] } },
  ]);
  assert.equal(records.length, 2);
  assert.deepEqual(records.map((record) => record.key).sort(), [
    'obstruction-3-4242',
    'wreck-3-4242',
  ]);
});

test('an approach-band page keys records by the FID field it was asked for', () => {
  const feature = encFeature({
    lat: 29.5,
    lon: -88.1,
    properties: {
      'APPROACH.WRECKS_POINT.FID': 812345,
      CATWRK: 'wreck',
      OBJNAM: 'Approach Wreck',
      DSNM: 'US4AL1BB.000',
    },
  });
  const { records } = normalizeEnc([
    {
      band: 4,
      kind: 'wreck',
      idField: 'APPROACH.WRECKS_POINT.FID',
      payload: { features: [feature] },
    },
  ]);
  assert.equal(records.length, 1);
  assert.equal(records[0].key, 'wreck-4-812345');
});

// ------------------------------------------------------------ BOEM platforms

test('joins the platform location and structure files', () => {
  const { records } = normalizePlatforms(
    fixtureText('platloc-sample.DAT'),
    fixtureText('platstru-sample.DAT'),
  );
  assert.equal(records.length, 21, 'every located row becomes a platform');
  const hoover = records.find((record) => record.key === '183:1');
  assert.deepEqual(hoover.properties, {
    name: 'Platform AC 25 A (Hoover)',
    kind: 'Platform',
    status: 'Standing',
    installed: '2000-04-25',
    structureType: 'spar',
    block: 'AC 25',
    complexId: '183',
    __gevKind: 'platform',
    __gevDepthM: null,
    __gevSource: 'boem-platforms',
    __gevStatus: 'standing',
  });
  const removed = records.find((record) => record.key === '26136:1');
  assert.equal(removed.properties.status, 'Removed 2023-08-29');
  assert.equal(removed.properties.__gevStatus, 'removed');
  assert.equal(removed.properties.structureType, 'caisson');
  const unjoined = records.find((record) => record.key === '90245:1');
  assert.equal(unjoined.properties.status, 'Standing');
  assert.equal(unjoined.properties.structureType, undefined);
  assert.equal(
    records.filter((record) => record.properties.__gevStatus === 'standing')
      .length,
    11,
  );
  assert.equal(
    records.filter((record) => record.properties.structureType !== undefined)
      .length,
    19,
    '19 of the 21 located rows join a structure row',
  );
});

// ---------------------------------------------------------------- pipelines

test('normalizes pipeline segments and their geometry', () => {
  const { records } = normalizePipelines(fixture('boem-pipelines.json'));
  assert.equal(records.length, 3);
  assert.deepEqual(records[0].properties, {
    name: 'Pipeline segment 11468',
    kind: 'Pipeline',
    status: 'active',
    product: 'GAS',
    size: '30 in',
    operator: 'TRANSCONTINENTAL GAS PIPE LINE',
    segment: '11468',
    __gevKind: 'pipeline',
    __gevDepthM: null,
    __gevSource: 'boem-pipelines',
    __gevStatus: 'ACT',
  });
  assert.equal(records[0].geometry.type, 'LineString');
  assert.equal(records[0].geometry.coordinates.length, 3);
});

// -------------------------------------------------------------------- reefs

test('skips Alabama navigational aids and keeps the reefs', () => {
  const { records } = normalizeAlReefs([
    fixture('al-reefs.json'),
    { type: 'FeatureCollection', features: [] },
  ]);
  assert.equal(records.length, 2, 'four of the six fixture rows are nav aids');
  assert.deepEqual(
    records.map((record) => record.properties.name),
    ['Battles Wharf Reef', 'Bayou Cour Reef'],
  );
  assert.deepEqual(records[0].properties, {
    name: 'Battles Wharf Reef',
    kind: 'Artificial reef',
    state: 'Alabama',
    material:
      'Concrete pipe and rubble placed inside old pier pilings and 3" X 6" ' +
      'limestone aggregate',
    deployed: '1999',
    zone: 'Inshore',
    modules: '1',
    depth: '5 ft',
    __gevKind: 'reef',
    __gevDepthM: 1.5,
    __gevSource: 'al-adcnr',
    __gevStatus: 'AL',
  });
});

test('normalizes Florida reefs and dates them by the layer edit stamp', () => {
  const { records, dataAsOf } = normalizeFlReefs(fixture('fl-reefs.json'));
  assert.equal(records.length, 5);
  assert.equal(dataAsOf, '2026-05-13');
  assert.deepEqual(records[0].properties, {
    name: 'BC2014-Set#16',
    kind: 'Artificial reef',
    relief: '8 ft',
    material: 'Reefmaker Florida Limestone (1)',
    deployed: '2014-06-26',
    county: 'Bay',
    coast: 'Gulf',
    depth: '77 ft',
    __gevKind: 'reef',
    __gevDepthM: 23.5,
    __gevSource: 'fl-fwc',
    __gevStatus: 'FL',
  });
});

test('parses Mississippi GPX waypoints and decodes their entities', () => {
  const waypoints = parseGpxWaypoints(fixtureText('ms-offshore.gpx'));
  assert.equal(waypoints.length, 7, 'the truncated last waypoint is ignored');
  assert.equal(waypoints[0].lat, 29.992216999621874);
  assert.equal(waypoints[0].lon, -88.51038300020106);
  assert.equal(waypoints[0].name, 'Tugboat "Gerald Corcoran"');
  assert.equal(waypoints[0].desc, 'FH-13');
  assert.equal(
    decodeXmlEntities('A &amp; B &quot;c&quot; &#39;d&#39; &lt;e&gt;'),
    `A & B "c" 'd' <e>`,
  );
  assert.equal(decodeXmlEntities('&#x2019;quoted&#x2019;'), '’quoted’');
  const { records } = normalizeMsReefs([
    { zone: 'Offshore', text: fixtureText('ms-offshore.gpx') },
  ]);
  assert.equal(records.length, 7);
  assert.deepEqual(records[0].properties, {
    name: 'Tugboat "Gerald Corcoran"',
    kind: 'Artificial reef',
    state: 'Mississippi',
    zone: 'Offshore',
    site: 'FH-13',
    __gevKind: 'reef',
    __gevDepthM: null,
    __gevSource: 'ms-dmr',
    __gevStatus: 'MS',
  });
});

test('serves Louisiana permitted areas at the centre of their ring', () => {
  const { records } = normalizeLaReefs(fixture('la-reefs.json'));
  assert.equal(records.length, 3);
  const [lon, lat] = records[0].geometry.coordinates;
  assert.ok(Math.abs(lon - -90.234091) < 1e-4, `longitude ${lon}`);
  assert.ok(Math.abs(lat - 28.779099) < 1e-4, `latitude ${lat}`);
  assert.deepEqual(records[0].properties, {
    name: 'South Timbalier 86',
    kind: 'Artificial reef',
    status: 'Established',
    area: 'permitted reef area (centre point)',
    depth: '97 ft',
    __gevKind: 'reef',
    __gevDepthM: 29.6,
    __gevSource: 'la-ldwf',
    __gevStatus: 'LA',
  });
  assert.deepEqual(
    centroidOfRing([
      [0, 0],
      [2, 0],
      [2, 2],
      [0, 2],
      [0, 0],
    ]),
    [1, 1],
  );
});

test('joins Texas sites to their distinct materials', () => {
  const { records } = normalizeTxReefs(fixture('tx-reefs.json'), {
    features: [
      { attributes: { Site_ID: 1, Str_Type: 'Liberty Ship' } },
      { attributes: { Site_ID: 1, Str_Type: 'Concrete' } },
      { attributes: { Site_ID: 1, Str_Type: 'Concrete' } },
      { attributes: { Site_ID: 2, Str_Type: 'Rubble' } },
    ],
  });
  assert.equal(records.length, 5);
  assert.deepEqual(records[0].properties, {
    name: 'BA-336 - George Vancouver Liberty Ship',
    kind: 'Artificial reef',
    material: 'Liberty Ship, Concrete',
    established: '1996-01-24',
    nearPort: 'Freeport',
    offshore: '8.63 nmi from shore',
    acres: '160 acres',
    depth: '55 ft',
    __gevKind: 'reef',
    __gevDepthM: 16.8,
    __gevSource: 'tx-tpwd',
    __gevStatus: 'TX',
  });
});

// ---------------------------------------------------------------- NDBC buoys

const buoyFixture = () => {
  const stations = parseNdbcStations(fixtureText('ndbc-activestations.xml'));
  return { stations, at: FETCHED_AT };
};

test('reads one station of the latest NDBC observations exactly', () => {
  const { stations } = buoyFixture();
  const { records, dataAsOf } = normalizeNdbcObservations(
    fixtureText('ndbc-latest_obs.txt'),
    ndbcStationMap(stations.records),
    FETCHED_AT,
  );
  assert.equal(records.length, 5);
  assert.equal(dataAsOf, '2026-11-29');
  const orangeBeach = records.find((record) => record.key === '42012');
  assert.deepEqual(orangeBeach.properties, {
    name: 'Orange Beach (42012)',
    kind: 'Weather buoy',
    wind: '170° at 8 kt, gusts 10 kt',
    waves: '1.0 ft (0.3 m)',
    dominantPeriod: '5 s',
    averagePeriod: '3.8 s',
    waveDirection: 'from 205°',
    pressureHpa: '1017.8 hPa',
    airTemp: '65.7 °F (18.7 °C)',
    waterTemp: '70.5 °F (21.4 °C)',
    observed: '2026-11-29 01:20 UTC',
    __gevObservedMs: 1795915200000,
    website: 'https://www.ndbc.noaa.gov/station_page.php?station=42012',
    __gevKind: 'buoy',
    __gevDepthM: null,
    __gevSource: 'noaa-ndbc',
  });
  assert.deepEqual(orangeBeach.geometry.coordinates, [-87.547, 30.061]);
});

test('drops every value the observation marks as missing', () => {
  const { stations } = buoyFixture();
  const { records } = normalizeNdbcObservations(
    fixtureText('ndbc-latest_obs.txt'),
    ndbcStationMap(stations.records),
    FETCHED_AT,
  );
  const midGulf = records.find((record) => record.key === '42001').properties;
  assert.equal(midGulf.waves, undefined, 'WVHT is MM');
  assert.equal(midGulf.dominantPeriod, undefined, 'DPD is MM');
  assert.equal(midGulf.waveDirection, 'from 134°', 'MWD is published');
  assert.equal(midGulf.averagePeriod, '3.5 s');
  assert.equal(midGulf.waterTemp, '77.0 °F (25.0 °C)');
  const coastal = records.find((record) => record.key === 'pcbf1');
  assert.equal(coastal.properties.kind, 'Coastal station');
  assert.equal(coastal.properties.name, '8729210 (PCBF1)');
});

test('a station observation older than three hours is not served', () => {
  const { stations } = buoyFixture();
  const lookup = ndbcStationMap(stations.records);
  const text = fixtureText('ndbc-latest_obs.txt');
  const fresh = normalizeNdbcObservations(text, lookup, FETCHED_AT);
  assert.equal(fresh.records.length, 5);
  const stale = normalizeNdbcObservations(
    text,
    lookup,
    FETCHED_AT + 3 * 60 * 60 * 1000 + 60 * 1000,
  );
  assert.equal(stale.records.length, 0, 'nothing is live after three hours');
});

// ------------------------------------------------------- zip, bbox and rank

/** A single-entry zip, built here so the reader is tested on a known archive. */
function buildZip({ name, body, method = 8, when = [2024, 5, 6, 7, 8, 10] }) {
  const nameBytes = Buffer.from(name, 'utf8');
  const data = method === 8 ? deflateRawSync(body) : body;
  const [year, month, day, hours, minutes, seconds] = when;
  const date = ((year - 1980) << 9) | (month << 5) | day;
  const time = (hours << 11) | (minutes << 5) | (seconds >> 1);
  const local = Buffer.alloc(30);
  local.writeUInt32LE(0x04034b50, 0);
  local.writeUInt16LE(20, 4);
  local.writeUInt16LE(method, 8);
  local.writeUInt16LE(time, 10);
  local.writeUInt16LE(date, 12);
  local.writeUInt32LE(data.length, 18);
  local.writeUInt32LE(body.length, 22);
  local.writeUInt16LE(nameBytes.length, 26);
  const central = Buffer.alloc(46);
  central.writeUInt32LE(0x02014b50, 0);
  central.writeUInt16LE(20, 4);
  central.writeUInt16LE(20, 6);
  central.writeUInt16LE(method, 10);
  central.writeUInt16LE(time, 12);
  central.writeUInt16LE(date, 14);
  central.writeUInt32LE(data.length, 20);
  central.writeUInt32LE(body.length, 24);
  central.writeUInt16LE(nameBytes.length, 28);
  const centralOffset = 30 + nameBytes.length + data.length;
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(1, 8);
  end.writeUInt16LE(1, 10);
  end.writeUInt32LE(46 + nameBytes.length, 12);
  end.writeUInt32LE(centralOffset, 16);
  return Buffer.concat([local, nameBytes, data, central, nameBytes, end]);
}

test('inflates the first zip entry and reads its timestamp', () => {
  const body = Buffer.from('  4     183  1AC    25\r\n', 'latin1');
  const deflated = unzipFirstEntry(
    buildZip({ name: 'platloc.DAT', body, method: 8 }),
  );
  assert.equal(deflated.name, 'platloc.DAT');
  assert.equal(deflated.method, 8);
  assert.equal(deflated.data.toString('latin1'), body.toString('latin1'));
  assert.equal(deflated.modifiedAt, Date.UTC(2024, 4, 6, 7, 8, 10));

  const stored = unzipFirstEntry(
    buildZip({ name: 'stored.DAT', body, method: 0 }),
  );
  assert.equal(stored.method, 0);
  assert.equal(stored.data.toString('latin1'), body.toString('latin1'));
  assert.throws(
    () => unzipFirstEntry(Buffer.from('not a zip')),
    /not a zip archive/,
  );
});

test('filters records to a box, lines by their bounds', () => {
  const inside = {
    key: 'a',
    geometry: { type: 'Point', coordinates: [-88, 30] },
    properties: {},
    rank: 0,
  };
  const outside = {
    key: 'b',
    geometry: { type: 'Point', coordinates: [-80, 30] },
    properties: {},
    rank: 0,
  };
  const crossing = {
    key: 'c',
    geometry: {
      type: 'LineString',
      coordinates: [
        [-89, 29],
        [-87, 31],
      ],
    },
    properties: {},
    rank: 0,
  };
  const kept = bboxFilter(
    [inside, outside, crossing],
    [-88.5, 29.5, -87.5, 30.5],
  );
  assert.deepEqual(
    kept.map((record) => record.key),
    ['a', 'c'],
  );
});

test('ranks before it caps and reports the pre-cap total', () => {
  const records = [
    { key: 'low', properties: {}, rank: 1 },
    { key: 'high', properties: {}, rank: 9 },
    { key: 'middle', properties: {}, rank: 5 },
  ];
  const capped = rankAndCap(records, 2);
  assert.deepEqual(
    capped.records.map((record) => record.key),
    ['high', 'middle'],
  );
  assert.equal(capped.total, 3);
  assert.equal(capped.truncated, true);
  assert.equal(rankAndCap(records, 5).truncated, false);
});

test('an invalid numeric entity reads as nothing instead of failing the file', () => {
  assert.equal(
    decodeXmlEntities('Reef &#x110000; A &#99999999; &#65;'),
    'Reef  A  A',
  );
  assert.equal(decodeXmlEntities('&#x1F41F; fish'), '\u{1F41F} fish');
});
