import test from 'node:test';
import assert from 'node:assert/strict';
import {
  AREAS_FILL_SET,
  AREAS_LINE_SET,
  DRAFT_RGB,
  FILL_ALPHA,
  SAVED_RGB,
  areaDrawItems,
  createSplatAreasLayer,
  flyDestination,
} from './layer.js';
import { shapeFromBox } from './geometry.js';

const BOX = { west: -94.96, south: 32.6, east: -94.95, north: 32.61 };
const area = (id) => ({ id, name: id, shape: shapeFromBox(BOX) });

function fakeDraw() {
  const sets = [];
  const make = (kind) => (spec) => {
    const set = {
      kind,
      spec,
      items: [],
      disposed: false,
      set(items) {
        this.items = items;
      },
      dispose() {
        this.disposed = true;
      },
    };
    sets.push(set);
    return set;
  };
  return { sets, shapes: make('shapes'), lines: make('lines') };
}

test('areaDrawItems: see-through fill + outline per area, a dashed draft', () => {
  const items = areaDrawItems([area('a'), area('b')], {
    draft: [
      { lon: 0, lat: 0 },
      { lon: 1, lat: 0 },
    ],
  });
  assert.equal(items.fills.length, 2); // a two-point draft has no fill
  assert.equal(items.lines.length, 3);
  const fill = items.fills[0];
  assert.equal(fill.id, 'area:a');
  assert.equal(fill.geometry.kind, 'polygon');
  assert.equal(fill.geometry.rings[0].length, 4);
  assert.deepEqual(fill.fill, [...SAVED_RGB, FILL_ALPHA]);
  // Light enough for the imagery and splat to show through.
  assert(fill.fill[3] <= 0.2);
  assert.equal(fill.height, 'clampGround');
  const line = items.lines[0];
  assert.equal(line.mode, 'draped');
  assert.equal(line.positions.length, 5); // closed
  assert.equal(line.style.kind, 'solid');
  const draft = items.lines[2];
  assert.equal(draft.id, 'draft');
  assert.equal(draft.style.kind, 'dash');
  assert.deepEqual(draft.style.color.slice(0, 3), [...DRAFT_RGB]);
});

test('areaDrawItems skips areas without a ring', () => {
  const items = areaDrawItems([{ id: 'x', shape: {} }, null]);
  assert.deepEqual(items, { fills: [], lines: [] });
});

test('flyDestination frames the area with a margin; null without a ring', () => {
  const d = flyDestination(shapeFromBox(BOX).ring);
  assert(d.rect.west < BOX.west && d.rect.east > BOX.east);
  assert(d.rect.south < BOX.south && d.rect.north > BOX.north);
  assert.equal(flyDestination([]), null);
  // A tiny area still gets a usable frame.
  const tiny = flyDestination([
    { lon: 1, lat: 1 },
    { lon: 1.000001, lat: 1 },
    { lon: 1.000001, lat: 1.000001 },
  ]);
  assert(tiny.rect.east - tiny.rect.west >= 0.001);
  // Across the antimeridian the frame keeps west > east and is padded.
  const across = flyDestination([
    { lon: 179.99, lat: 0 },
    { lon: -179.99, lat: 0 },
    { lon: -179.99, lat: 0.02 },
    { lon: 179.99, lat: 0.02 },
  ]);
  assert(across.rect.west > 179 && across.rect.west < 179.985);
  assert(across.rect.east > -179.985 && across.rect.east < -179);
});

test('layer: draws through the ports, flies, and gives the sets back', () => {
  const draw = fakeDraw();
  const flights = [];
  const camera = { flyTo: (d, o) => flights.push({ d, o }) };
  const layer = createSplatAreasLayer({ viewer: {}, draw, camera });
  layer.show([area('a')], { draft: null });
  assert.equal(draw.sets.length, 2);
  const [fills, lines] = draw.sets;
  assert.equal(fills.spec.id, AREAS_FILL_SET);
  assert.equal(fills.spec.blend, 'translucent');
  assert.equal(fills.spec.pickable, false);
  assert.equal(lines.spec.id, AREAS_LINE_SET);
  assert.equal(fills.items.length, 1);
  layer.show([], {});
  assert.equal(fills.items.length, 0);
  assert.equal(draw.sets.length, 2, 'sets are reused');
  assert.equal(layer.flyTo(shapeFromBox(BOX).ring), true);
  assert.equal(flights.length, 1);
  assert.ok(flights[0].d.rect);
  assert.equal(layer.flyTo([]), false);
  layer.destroy();
  assert(fills.disposed && lines.disposed);
  layer.show([area('a')]);
  assert.equal(draw.sets.length, 2, 'nothing drawn after destroy');
  assert.equal(layer.flyTo(shapeFromBox(BOX).ring), false);
});

test('layer: a renderer without shape sets throws a plain error', () => {
  const layer = createSplatAreasLayer({ viewer: {}, draw: {} });
  assert.throws(() => layer.show([]), /Build areas map unavailable/);
});

test('layer: hideForCapture hides both sets for a clean copy and gives them back', () => {
  const draw = fakeDraw();
  const layer = createSplatAreasLayer({ viewer: {}, draw });
  assert.equal(layer.hideForCapture(), null, 'nothing drawn yet: nothing to hide');
  layer.show([area('a')], { draft: null });
  const [fills, lines] = draw.sets;
  fills.show = true;
  lines.show = true;
  const undo = layer.hideForCapture();
  assert.equal(fills.show, false);
  assert.equal(lines.show, false);
  assert.equal(layer.hideForCapture(), null, 'already hidden: nothing more to undo');
  undo();
  assert.equal(fills.show, true);
  assert.equal(lines.show, true);
  layer.destroy();
  assert.equal(layer.hideForCapture(), null);
});
