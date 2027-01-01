import assert from 'node:assert/strict';
import test from 'node:test';
import {
  pointerOwner,
  resetPointerOwnership,
} from '../../data/inputOwnership.js';
import { SITE_DESIGN_POINTER_OWNER, createSiteDesignTools } from './tools.js';

const DEG = Math.PI / 180;

/**
 * A viewer, a Cesium stand-in and a layer of handles. Screen positions for
 * handles are given by `spots`, keyed `lon,lat,heightM`; a click on the canvas
 * becomes a lon/lat through the real pickTerrainLonLat, driven by the fake
 * camera's pickEllipsoid.
 */
function rig(handles = [], spots = {}) {
  const handlers = [];
  const keys = new Map();
  const cesium = {
    ScreenSpaceEventHandler: class {
      constructor(canvas) {
        this.canvas = canvas;
        this.actions = new Map();
        this.destroyed = false;
        handlers.push(this);
      }
      setInputAction(fn, type) {
        this.actions.set(type, fn);
      }
      getInputAction(type) {
        return this.actions.get(type);
      }
      removeInputAction(type) {
        this.actions.delete(type);
      }
      destroy() {
        this.destroyed = true;
      }
    },
    ScreenSpaceEventType: {
      LEFT_DOWN: 'down',
      MOUSE_MOVE: 'move',
      LEFT_UP: 'up',
      LEFT_CLICK: 'click',
      LEFT_DOUBLE_CLICK: 'dblclick',
    },
    Cartesian3: { fromDegrees: (lon, lat, h) => ({ lon, lat, h }) },
    Cartesian2: class {
      constructor(x, y) {
        this.x = x;
        this.y = y;
      }
    },
    Cartographic: {
      fromCartesian: (p) => ({ longitude: p.lon, latitude: p.lat }),
    },
    Math: { toDegrees: (r) => (r * 180) / Math.PI },
    SceneTransforms: {
      worldToWindowCoordinates: (_scene, p) =>
        keys.get(`${p.lon},${p.lat},${p.h}`) ?? null,
    },
  };
  for (const [key, spot] of Object.entries(spots)) keys.set(key, spot);

  const stockHandler = new cesium.ScreenSpaceEventHandler('stock');
  const stockClick = () => 'select';
  const stockDouble = () => 'track';
  stockHandler.setInputAction(stockClick, 'click');
  stockHandler.setInputAction(stockDouble, 'dblclick');
  let renders = 0;
  const viewer = {
    camera: {
      getPickRay: () => ({ origin: {}, direction: {} }),
      pickEllipsoid: (win) => ({
        lon: (-97.8 + (win.x - 500) / 10000) * DEG,
        lat: (30.2 - (win.y - 250) / 10000) * DEG,
      }),
    },
    scene: {
      canvas: { clientWidth: 1000, clientHeight: 500, style: {} },
      globe: { pick: () => null },
      screenSpaceCameraController: { enableInputs: true },
      requestRender: () => {
        renders += 1;
      },
    },
    screenSpaceEventHandler: stockHandler,
  };
  const layer = { handles: () => handles };
  const live = () => handlers.find((h) => h.canvas !== 'stock' && !h.destroyed);
  const fire = (type, event) => live()?.actions.get(type)?.(event);
  const listeners = [];
  const documentRef = {
    listeners,
    addEventListener: (type, fn) => listeners.push([type, fn]),
    removeEventListener: (type, fn) => {
      const i = listeners.findIndex(
        (entry) => entry[1] === fn && entry[0] === type,
      );
      if (i >= 0) listeners.splice(i, 1);
    },
  };
  const key = (name, extra = {}) => {
    const event = {
      key: name,
      prevented: false,
      stopped: false,
      preventDefault() {
        this.prevented = true;
      },
      stopImmediatePropagation() {
        this.stopped = true;
      },
      ...extra,
    };
    for (const [type, fn] of [...listeners]) if (type === 'keydown') fn(event);
    return event;
  };
  return {
    cesium,
    viewer,
    layer,
    documentRef,
    handlers,
    live,
    fire,
    key,
    listeners,
    stockHandler,
    stockClick,
    stockDouble,
    renders: () => renders,
    // The same radians -> degrees round trip the fake camera makes.
    screenOf: (x, y) => ({
      lon: (-97.8 + (x - 500) / 10000) * DEG * (180 / Math.PI),
      lat: (30.2 - (y - 250) / 10000) * DEG * (180 / Math.PI),
    }),
  };
}

/** A picked point, compared to a canvas position within a rounding hair. */
function assertPicked(actual, expected) {
  assert.ok(
    Math.abs(actual.lon - expected.lon) < 1e-9,
    `${actual.lon} ~ ${expected.lon}`,
  );
  assert.ok(
    Math.abs(actual.lat - expected.lat) < 1e-9,
    `${actual.lat} ~ ${expected.lat}`,
  );
}

function toolsOn(r, extra = {}) {
  const calls = [];
  const tools = createSiteDesignTools({
    viewer: r.viewer,
    cesium: r.cesium,
    layer: r.layer,
    documentRef: r.documentRef,
    handlePx: 16,
    groundHintM: () => 0,
    on: {
      place: (p) => calls.push(['place', p]),
      drawPoint: (p) => calls.push(['drawPoint', p]),
      drawClose: () => calls.push(['drawClose']),
      drawCancel: () => calls.push(['drawCancel']),
      select: (s) => calls.push(['select', s]),
      dragCamera: (id, p) => calls.push(['dragCamera', id, p]),
      dragAim: (id, p) => calls.push(['dragAim', id, p]),
      dragCorner: (id, index, p) => calls.push(['dragCorner', id, index, p]),
      dragEnd: () => calls.push(['dragEnd']),
    },
    ...extra,
  });
  return { tools, calls };
}

test.afterEach(() => resetPointerOwnership());

test('draw mode claims the pointer, borrows the stock clicks and gives both back', () => {
  const r = rig();
  const { tools } = toolsOn(r);
  assert.equal(tools.mode(), 'idle');
  assert.equal(r.stockHandler.getInputAction('click'), r.stockClick);
  assert.equal(tools.setMode('draw'), true);
  assert.equal(tools.mode(), 'draw');
  assert.equal(pointerOwner(), SITE_DESIGN_POINTER_OWNER);
  assert.equal(r.stockHandler.getInputAction('click'), undefined, 'borrowed');
  assert.equal(r.stockHandler.getInputAction('dblclick'), undefined);
  assert.equal(tools.setMode('idle'), true);
  assert.equal(pointerOwner(), null);
  assert.equal(
    r.stockHandler.getInputAction('click'),
    r.stockClick,
    'given back',
  );
  assert.equal(r.stockHandler.getInputAction('dblclick'), r.stockDouble);
});

test('a click in draw mode adds a corner, a double-click closes the footprint', () => {
  const r = rig();
  const { tools, calls } = toolsOn(r);
  tools.setMode('draw');
  r.fire('click', { position: { x: 400, y: 200 } });
  assert.equal(calls.length, 1);
  assert.equal(calls[0][0], 'drawPoint');
  assertPicked(calls[0][1], r.screenOf(400, 200));
  assert.equal(tools.draft().length, 1);
  r.fire('click', { position: { x: 500, y: 200 } });
  r.fire('click', { position: { x: 500, y: 260 } });
  assert.equal(tools.draft().length, 3);
  assert.ok(!calls.some((c) => c[0] === 'drawClose'));
  r.fire('dblclick', { position: { x: 500, y: 260 } });
  assert.equal(calls[calls.length - 1][0], 'drawClose');
  assert.deepEqual(tools.draft(), []);
});

test('clicking the first corner closes the footprint', () => {
  const r = rig();
  // Every handle projects to the first corner's spot: the click lands on it.
  r.cesium.SceneTransforms.worldToWindowCoordinates = () => ({
    x: 400,
    y: 200,
  });
  const { tools, calls } = toolsOn(r);
  tools.setMode('draw');
  r.fire('click', { position: { x: 400, y: 200 } });
  r.fire('click', { position: { x: 500, y: 200 } });
  r.fire('click', { position: { x: 500, y: 260 } });
  assert.equal(tools.draft().length, 3);
  // Back onto the first corner: the projection says the pointer is on it.
  r.fire('click', { position: { x: 400, y: 200 } });
  assert.equal(calls[calls.length - 1][0], 'drawClose');
});

test('clicking the first corner closes on ground far above sea level', () => {
  const r = rig();
  // A rural site 800 m above the ellipsoid, a new design so the panel's hint
  // (the average of finished buildings' ground) is still 0. Projecting the
  // first corner at the hint alone put it ~0.5 km of pixels away from the
  // pointer and the footprint could never be closed by clicking it.
  const GROUND = 800;
  r.viewer.scene.globe.pick = () => 'hit';
  r.cesium.Cartographic.fromCartesian = () => ({
    longitude: 0,
    latitude: 0,
    height: GROUND,
  });
  r.cesium.SceneTransforms.worldToWindowCoordinates = (_scene, p) =>
    Math.abs(Number(p.h) - GROUND) < 0.001
      ? { x: 400, y: 200 }
      : { x: 40, y: 20 };
  const { tools, calls } = toolsOn(r);
  tools.setMode('draw');
  r.fire('click', { position: { x: 400, y: 200 } });
  r.fire('click', { position: { x: 500, y: 200 } });
  r.fire('click', { position: { x: 500, y: 260 } });
  assert.equal(tools.draft().length, 3);
  r.fire('click', { position: { x: 400, y: 200 } });
  assert.equal(calls[calls.length - 1][0], 'drawClose');
});

test('Escape cancels a draw, but not while the person is typing in a field', () => {
  const r = rig();
  const { tools, calls } = toolsOn(r);
  tools.setMode('draw');
  const typed = r.key('Escape', { target: { tagName: 'INPUT', type: 'text' } });
  assert.equal(typed.prevented, false);
  assert.equal(calls.length, 0);
  assert.equal(tools.mode(), 'draw');
  const escaped = r.key('Escape', { target: { tagName: 'CANVAS' } });
  assert.equal(escaped.prevented, true);
  assert.deepEqual(calls, [['drawCancel']]);
  assert.equal(tools.mode(), 'idle');
  assert.equal(pointerOwner(), null);
});

test('place mode hands the clicked terrain point to the panel', () => {
  const r = rig();
  const { tools, calls } = toolsOn(r);
  tools.setMode('place');
  r.fire('click', { position: { x: 700, y: 300 } });
  assert.equal(calls.length, 1);
  assert.equal(calls[0][0], 'place');
  assertPicked(calls[0][1], r.screenOf(700, 300));
  assert.equal(
    tools.mode(),
    'place',
    'stays placing until the panel says otherwise',
  );
  tools.setMode('idle');
  assert.equal(pointerOwner(), null);
});

test('a drag on a camera handle moves it and freezes the camera only while dragging', () => {
  const handles = [
    { kind: 'camera', id: 'c1', lon: -97.8, lat: 30.2, heightM: 203.66 },
  ];
  const r = rig(handles, { '-97.8,30.2,203.66': { x: 400, y: 200 } });
  const { tools, calls } = toolsOn(r);
  r.fire('down', { position: { x: 400, y: 200 } });
  assert.equal(
    pointerOwner(),
    SITE_DESIGN_POINTER_OWNER,
    'claimed for the drag',
  );
  assert.equal(r.viewer.scene.screenSpaceCameraController.enableInputs, false);
  r.fire('move', { endPosition: { x: 410, y: 200 } });
  assert.equal(calls.length, 1);
  assert.equal(calls[0][0], 'dragCamera');
  assert.equal(calls[0][1], 'c1');
  assertPicked(calls[0][2], r.screenOf(410, 200));
  r.fire('up', { position: { x: 412, y: 202 } });
  assert.equal(calls[calls.length - 1][0], 'dragEnd');
  assert.equal(r.viewer.scene.screenSpaceCameraController.enableInputs, true);
  assert.equal(pointerOwner(), null);
});

test('a press and release without moving on a corner selects its building', () => {
  const handles = [
    {
      kind: 'corner',
      id: 'b1',
      index: 2,
      lon: -97.79,
      lat: 30.21,
      heightM: 200,
    },
  ];
  const r = rig(handles, { '-97.79,30.21,200': { x: 300, y: 120 } });
  const { tools, calls } = toolsOn(r);
  r.fire('down', { position: { x: 301, y: 121 } });
  r.fire('up', { position: { x: 301, y: 121 } });
  assert.deepEqual(calls, [['select', { kind: 'building', id: 'b1' }]]);
  assert.equal(r.viewer.scene.screenSpaceCameraController.enableInputs, true);
});

test('the aim handle wins over the camera marker under the same pointer', () => {
  const handles = [
    { kind: 'camera', id: 'c1', lon: -97.8, lat: 30.2, heightM: 203.66 },
    { kind: 'aim', id: 'c1', lon: -97.8, lat: 30.2, heightM: 200 },
  ];
  const r = rig(handles, {
    '-97.8,30.2,203.66': { x: 400, y: 200 },
    '-97.8,30.2,200': { x: 402, y: 202 },
  });
  const { tools, calls } = toolsOn(r);
  r.fire('down', { position: { x: 401, y: 201 } });
  r.fire('up', { position: { x: 401, y: 201 } });
  assert.deepEqual(calls, [['select', { kind: 'camera', id: 'c1' }]]);
  assert.equal(pointerOwner(), null);
});

test('destroy in the middle of a drag gives the pointer and the camera back', () => {
  const handles = [
    { kind: 'camera', id: 'c1', lon: -97.8, lat: 30.2, heightM: 203.66 },
  ];
  const r = rig(handles, { '-97.8,30.2,203.66': { x: 400, y: 200 } });
  const { tools } = toolsOn(r);
  tools.setMode('draw');
  r.fire('down', { position: { x: 400, y: 200 } });
  const handler = r.live();
  assert.equal(pointerOwner(), SITE_DESIGN_POINTER_OWNER);
  tools.destroy();
  assert.equal(pointerOwner(), null);
  assert.equal(r.viewer.scene.screenSpaceCameraController.enableInputs, true);
  assert.equal(handler.destroyed, true);
  assert.equal(r.stockHandler.getInputAction('click'), r.stockClick);
  assert.equal(r.listeners.filter(([type]) => type === 'keydown').length, 0);
});

test('destroy during a drawing mode frees it even with a drag in flight', () => {
  const handles = [
    { kind: 'camera', id: 'c1', lon: -97.8, lat: 30.2, heightM: 203.66 },
  ];
  const r = rig(handles, { '-97.8,30.2,203.66': { x: 400, y: 200 } });
  const { tools } = toolsOn(r);
  r.fire('down', { position: { x: 400, y: 200 } });
  assert.equal(r.viewer.scene.screenSpaceCameraController.enableInputs, false);
  tools.destroy();
  assert.equal(r.viewer.scene.screenSpaceCameraController.enableInputs, true);
  assert.equal(tools.mode(), 'idle');
  assert.equal(pointerOwner(), null);
});

test('two tools do not fight: the newest claim ends the draw of the first', () => {
  const r = rig();
  const first = toolsOn(r).tools;
  const second = rig();
  const other = toolsOn(second).tools;
  assert.equal(first.setMode('draw'), true);
  assert.equal(pointerOwner(), SITE_DESIGN_POINTER_OWNER);
  assert.equal(other.setMode('draw'), true);
  assert.equal(first.mode(), 'idle', 'the superseded tool turned itself off');
  assert.equal(pointerOwner(), SITE_DESIGN_POINTER_OWNER);
});
