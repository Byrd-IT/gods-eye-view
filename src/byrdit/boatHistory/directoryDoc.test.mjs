import assert from 'node:assert/strict';
import test from 'node:test';
import {
  MMSI,
  aisTypeName,
  cleanMmsi,
  normalizeDirectoryDoc,
} from './directoryDoc.js';

const PRIMARY = {
  mmsi: '369112000',
  name: 'Annie Girl',
  names: [
    { name: 'ANNIE GIRL', first_seen: '2024-10-01', last_seen: '2026-06-01' },
    { name: 'ANNIE G', first_seen: '2024-10-01', last_seen: '2025-01-01' },
  ],
  call_sign: 'WDF1234',
  imo: '1234567',
  type_code: 30,
  length_m: 12.19,
  width_m: 4.2,
  flag: 'United States',
  transceiver_class: 'A',
  first_seen: '2024-10-01T00:00:00.000Z',
  last_seen: '2026-06-01T12:00:00.000Z',
  days_seen: 412,
  last_position: { lat: 30.27593, lon: -87.56916 },
};

test('normalizeDirectoryDoc: the primary shape', () => {
  const boat = normalizeDirectoryDoc(PRIMARY);
  assert.equal(boat.mmsi, '369112000');
  assert.equal(boat.name, 'Annie Girl');
  assert.deepEqual(
    boat.names.map((entry) => entry.name),
    ['ANNIE GIRL', 'ANNIE G'],
  );
  assert.deepEqual(boat.names[0], {
    name: 'ANNIE GIRL',
    firstSeen: '2024-10-01',
    lastSeen: '2026-06-01',
  });
  assert.equal(boat.callSign, 'WDF1234');
  assert.equal(boat.imo, '1234567');
  assert.equal(boat.typeCode, 30);
  assert.equal(boat.typeName, 'Fishing', 'falls back to aisTypeName');
  assert.equal(boat.lengthM, 12.19);
  assert.equal(boat.lengthFt, 40, 'length_m * 3.28084, 1 decimal');
  assert.equal(boat.widthM, 4.2);
  assert.equal(boat.flag, 'United States');
  assert.equal(boat.transceiverClass, 'A');
  assert.equal(boat.firstSeen, '2024-10-01T00:00:00.000Z');
  assert.equal(boat.lastSeen, '2026-06-01T12:00:00.000Z');
  assert.equal(boat.daysSeen, 412);
  assert.deepEqual(boat.lastPosition, { lat: 30.27593, lon: -87.56916 });
});

test('normalizeDirectoryDoc: an ES hit wrapper reads the same as its source', () => {
  assert.deepEqual(
    normalizeDirectoryDoc({ _id: '369112000', _source: PRIMARY }),
    normalizeDirectoryDoc(PRIMARY),
  );
  assert.equal(normalizeDirectoryDoc(null), null);
  assert.equal(normalizeDirectoryDoc('nope'), null);
});

test('normalizeDirectoryDoc: names[] only, flag_country and width', () => {
  const boat = normalizeDirectoryDoc({
    mmsi: 369112000,
    names: [
      { name: 'SEA PEARL', first_seen: '2024-11-01', last_seen: '2024-12-01' },
      { name: 'SEA PEARL II', first_seen: '2025-01-01', last_seen: '2026-02-01' },
    ],
    type_code: 70,
    length_m: 30.48,
    width: 8,
    flag_country: 'Panama',
  });
  assert.equal(boat.mmsi, '369112000');
  assert.equal(boat.name, 'SEA PEARL II', 'the newest name wins');
  assert.equal(boat.names.length, 2);
  assert.equal(boat.typeName, 'Cargo');
  assert.equal(boat.widthM, 8);
  assert.equal(boat.flag, 'Panama');
  assert.equal(boat.lengthFt, 100);
  assert.equal(boat.transceiverClass, null);
  assert.equal(boat.imo, null);
  assert.equal(boat.lastPosition, null);
});

test('normalizeDirectoryDoc: length_ft and type_name win when present', () => {
  const boat = normalizeDirectoryDoc({
    mmsi: '367162710',
    name: 'Lady D',
    type_code: 36,
    type_name: 'Sailing vessel',
    length_m: 10,
    length_ft: 34.5,
    last_location: { lat: 30.1, lon: -88.2 },
  });
  assert.equal(boat.typeName, 'Sailing vessel', 'type_name is used as given');
  assert.equal(boat.lengthFt, 34.5, 'length_ft is not recomputed');
  assert.equal(boat.lengthM, 10);
  assert.deepEqual(boat.lastPosition, { lat: 30.1, lon: -88.2 });
});

test('normalizeDirectoryDoc: every tolerated geo_point shape', () => {
  const at = { lat: 30.27593, lon: -87.56916 };
  const shapes = [
    { last_position: { lat: 30.27593, lon: -87.56916 } },
    { last_location: { lat: 30.27593, lon: -87.56916 } },
    { position: { lat: 30.27593, lon: -87.56916 } },
    { position: [-87.56916, 30.27593] },
    { position: '30.27593,-87.56916' },
    { position: 'POINT (-87.56916 30.27593)' },
    { position: 'point(-87.56916 30.27593)' },
  ];
  for (const shape of shapes) {
    const boat = normalizeDirectoryDoc({ mmsi: '369112000', ...shape });
    assert.deepEqual(
      boat.lastPosition,
      at,
      `geo shape ${JSON.stringify(shape)}`,
    );
  }
  const broken = [
    { position: { lat: 30 } },
    { position: [-87.5] },
    { position: 'not a point' },
    { position: 'POINT (x y)' },
    { position: '' },
    { position: [] },
  ];
  for (const shape of broken) {
    assert.equal(
      normalizeDirectoryDoc({ mmsi: '369112000', ...shape }).lastPosition,
      null,
      `broken geo shape ${JSON.stringify(shape)}`,
    );
  }
});

test('cleanMmsi: nine digits, as a string or a number', () => {
  assert.equal(cleanMmsi('369112000'), '369112000');
  assert.equal(cleanMmsi(369112000), '369112000');
  assert.equal(cleanMmsi(' 369112000 '), '369112000');
  assert.equal(cleanMmsi('303421000'), '303421000');
  assert.equal(cleanMmsi('36911200'), null);
  assert.equal(cleanMmsi('abc'), null);
  assert.equal(cleanMmsi('3691120001'), null);
  assert.equal(cleanMmsi('36911200a'), null);
  assert.equal(cleanMmsi(369112000.5), null);
  assert.equal(cleanMmsi(-369112000), null);
  assert.equal(cleanMmsi(''), null);
  assert.equal(cleanMmsi(null), null);
  assert.equal(cleanMmsi(undefined), null);
  assert.ok(MMSI.test('369112000'));
  assert.ok(!MMSI.test('36911200'));
});

test('aisTypeName: the AIS ship type table', () => {
  const table = [
    [30, 'Fishing'],
    [31, 'Towing'],
    [32, 'Towing'],
    [33, 'Dredging'],
    [34, 'Diving'],
    [35, 'Military'],
    [36, 'Sailing'],
    [37, 'Pleasure craft'],
    [40, 'High-speed craft'],
    [45, 'High-speed craft'],
    [49, 'High-speed craft'],
    [50, 'Pilot'],
    [51, 'Search and rescue'],
    [52, 'Tug'],
    [53, 'Port tender'],
    [55, 'Law enforcement'],
    [60, 'Passenger'],
    [69, 'Passenger'],
    [70, 'Cargo'],
    [79, 'Cargo'],
    [80, 'Tanker'],
    [89, 'Tanker'],
    [90, 'Other'],
    [99, 'Other'],
  ];
  for (const [code, name] of table) {
    assert.equal(aisTypeName(code), name, String(code));
  }
  assert.equal(aisTypeName('30'), 'Fishing');
  for (const code of [0, 1, 29, 38, 39, 54, 56, 59, 100, -1, null, undefined]) {
    assert.equal(aisTypeName(code), null, String(code));
  }
});
