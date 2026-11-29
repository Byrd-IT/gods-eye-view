import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { arrowsAlong, buildFeatureCollection, featureKinds } from './exportGeoJson.js';

const fixture = JSON.parse(
  readFileSync(
    new URL('./fixtures/Orange_Beach_Dec1_2026_Baker40_RunA_GEV.geojson', import.meta.url),
    'utf8',
  ),
);
const vertices = fixture.features
  .slice(0, 12)
  .map((feature, index) => ({
    seq: index + 1,
    name: feature.properties.name.replace(/^\d+\. /, ''),
    short: ['Dock', 'DB8', 'mid5-6', 'btw3-4', 'DB2', 'S-B1', 'SR182', 'btwP6-7', 'W-P4', 'btwP1-2', 'PP', 'Clear'][index],
    kind: feature.properties.kind,
    coord: feature.geometry.coordinates,
  }));
const primaries = fixture.features
  .filter((feature) => feature.properties.kind === 'primary')
  .slice(0, 2)
  .map((feature) => ({
    name: feature.properties.name.replace(/^P\d+ /, ''),
    coord: feature.geometry.coordinates,
    depthFt: feature.properties.depth_ft,
    struct: feature.properties.struct,
  }));

const outPath = [
  ...vertices.map((vertex) => ({ label: vertex.short, coord: vertex.coord })),
  ...primaries.map((mark, index) => ({ label: `P${index + 1}`, coord: mark.coord })),
];
const returnPath = [
  { label: 'P2', coord: primaries[1].coord },
  ...vertices
    .slice(0, 11)
    .reverse()
    .map((vertex) => ({ label: vertex.short, coord: vertex.coord })),
];

const collection = buildFeatureCollection({
  vertices,
  gateIndex: 10,
  primaries,
  scouts: [
    {
      mark: { name: 'Tank 39', coord: [-87.72985, 29.99525] },
      leg: 'Tank 55->Pmid 16-27',
    },
  ],
  outPath,
  returnPath,
});

test('the features are in draw order, with the example’s kinds', () => {
  assert.deepEqual(featureKinds(collection), [
    'launch',
    'via-aton',
    'via-aton',
    'via-aton',
    'via-aton',
    'via-aton',
    'via-pass',
    'via-pass',
    'via-pass',
    'via-pass',
    'via-pass',
    'via-gulf',
    'primary',
    'primary',
    'leg-scout',
    'track-out',
    'track-return',
    ...Array.from({ length: outPath.length - 1 }, () => 'arrow-out'),
    ...Array.from({ length: returnPath.length - 1 }, () => 'arrow-ret'),
  ]);
  assert.equal(collection.type, 'FeatureCollection');
  assert.equal(collection.crs, undefined);
  assert.equal(collection.bbox, undefined);
});

test('points carry the example’s property keys in its order', () => {
  const launch = collection.features[0];
  assert.deepEqual(Object.keys(launch.properties), ['name', 'kind', 'color', 'seq']);
  assert.equal(launch.properties.color, '#00ff00');
  assert.equal(launch.properties.name, '1. Barrancas Key dock (Baker start)');
  const primary = collection.features[12];
  assert.deepEqual(Object.keys(primary.properties), [
    'name',
    'kind',
    'fish_order',
    'color',
    'marker-color',
    'depth_ft',
    'struct',
  ]);
  assert.equal(primary.properties.name, 'P1 Pmid 16-3');
  assert.equal(primary.properties.fish_order, 1);
  assert.equal(primary.properties.depth_ft, 92);
  assert.equal(primary.properties.seq, undefined);
  const scout = collection.features[14];
  assert.deepEqual(Object.keys(scout.properties), ['name', 'kind', 'color', 'marker-color', 'leg']);
  assert.equal(scout.properties.name, 'Scout Tank 39');
  assert.equal(scout.properties.leg, 'Tank 55->Pmid 16-27');
});

test('the gate is the one orange via, as the example draws it', () => {
  assert.equal(collection.features[10].properties.color, '#ff9900');
  assert.equal(collection.features[10].properties.seq, 11);
  assert.equal(collection.features[1].properties.color, '#ffffff');
});

test('tracks hold the plan’s own vertices, return reversed to the dock', () => {
  const out = collection.features.find((f) => f.properties.kind === 'track-out');
  const back = collection.features.find((f) => f.properties.kind === 'track-return');
  assert.equal(out.properties.name, 'Outbound');
  assert.equal(out.properties.color, '#ff9600');
  assert.equal(out.geometry.coordinates.length, 12 + 2);
  assert.equal(back.properties.name, 'Return via PP');
  assert.equal(back.properties.color, '#666666');
  assert.equal(back.geometry.coordinates.length, 12);
  assert.deepEqual(back.geometry.coordinates[1], vertices[10].coord);
  assert.deepEqual(back.geometry.coordinates[11], vertices[0].coord);
});

test('arrows are named, numbered across both tracks, and headed to 0.1°', () => {
  const arrows = collection.features.filter((f) => f.properties.kind.startsWith('arrow-'));
  assert.equal(arrows.length, outPath.length - 1 + (returnPath.length - 1));
  assert.equal(arrows[0].properties.name, 'OUT 1. Dock → DB8');
  assert.equal(arrows[0].properties.heading, 304.3);
  assert.equal(arrows[0].properties.seq, 1);
  const firstReturn = arrows[outPath.length - 1];
  assert.equal(firstReturn.properties.name, 'RET 14. P2 → PP');
  assert.equal(firstReturn.properties.seq, 14);
  assert.equal(
    arrows[arrows.length - 1].properties.seq,
    arrows.length,
    'one continuous leg index',
  );
  assert.equal(firstReturn.properties.color, '#666666');
  assert.equal(arrows[0].properties.color, '#ff9600');
});

test('an arrow sits at the arithmetic mean of its leg', () => {
  const arrow = collection.features.find((f) => f.properties.name === 'OUT 1. Dock → DB8');
  // The example prints -87.53460045, 30.284768800000002: same mean, same float
  // noise, so compare as numbers.
  assert.ok(Math.abs(arrow.geometry.coordinates[0] + 87.53460045) < 1e-9);
  assert.ok(Math.abs(arrow.geometry.coordinates[1] - 30.2847688) < 1e-9);
});

test('arrowsAlong numbers from wherever it is told to start', () => {
  const path = [
    { label: 'A', coord: [-87.5, 30.0] },
    { label: 'B', coord: [-87.5, 30.1] },
  ];
  const arrows = arrowsAlong(path, {
    kind: 'arrow-ret',
    firstSeq: 19,
    tag: 'RET',
    color: '#666666',
  });
  assert.equal(arrows.length, 1);
  assert.equal(arrows[0].properties.name, 'RET 19. A → B');
  assert.equal(arrows[0].properties.heading, 0);
});
