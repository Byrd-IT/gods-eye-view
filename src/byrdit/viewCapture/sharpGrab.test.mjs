// The sharp grab (card t_640afb38): a finer image of the selected area, a
// clean copy with the overlays hidden, the corners picked on the clean frame,
// and everything (pixel ratio, overlays) back as it was, whatever happens.
import test from 'node:test';
import assert from 'node:assert/strict';
import { fromDegrees } from '../../geo/ellipsoid.js';
import {
  MAX_BUFFER_PIXELS,
  MAX_GRAB_SCALE,
  TARGET_LONG_SIDE_PX,
  enhanceCapture,
  grabScale,
  samePose,
} from './sharpGrab.js';

const VIEW = { width: 2270, height: 1130 };
const POSE = {
  position: { x: -540_000, y: -5_350_000, z: 3_430_000 },
  direction: { x: 0.1, y: 0.8, z: -0.59 },
};

/** A scene: one overlay, a quality port, a camera, a query, a canvas. */
function scene({
  pixelRatio = 0,
  ignorePixelRatio = false,
  captureFails = null,
  moveAfterCaptures = Infinity,
  settle = 'settled',
} = {}) {
  const state = {
    ratio: pixelRatio,
    applied: pixelRatio || 1,
    captures: [],
    sets: [],
    pose: structuredClone(POSE),
    renders: 0,
  };
  const overlay = { show: true };
  const quality = {
    get: () => ({ pixelRatio: state.ratio }),
    set(patch) {
      if (ignorePixelRatio) return ['pixelRatio'];
      state.sets.push(patch.pixelRatio);
      state.ratio = patch.pixelRatio;
      return [];
    },
    device: () => ({ maxTextureSize: 16384 }),
  };
  const renderer = {
    quality,
    async capture(options) {
      state.captures.push({
        ...options,
        overlay: overlay.show,
        buffer: state.applied,
      });
      if (captureFails && captureFails(state.captures.length)) throw new Error('GPU lost');
      if (state.captures.length >= moveAfterCaptures) state.pose.position.x += 5;
      const bytes = new Uint8Array([0xff, 0xd8, 0xff, state.captures.length]);
      return { arrayBuffer: async () => bytes.buffer };
    },
    async whenSettled({ timeoutMs }) {
      state.settleTimeout = timeoutMs;
      return { state: settle, blockers: [] };
    },
  };
  const canvas = {
    get clientWidth() {
      return state.cssWidth ?? VIEW.width;
    },
    get clientHeight() {
      return VIEW.height;
    },
    get width() {
      return VIEW.width * state.applied;
    },
  };
  const at = (x, y) =>
    fromDegrees(-95.16 + (x / VIEW.width) * 0.01, 32.692 - (y / VIEW.height) * 0.008, 110);
  const query = {
    pickPosition(x, y) {
      state.picksWithOverlay = overlay.show;
      return at(x, y);
    },
    pickRay: () => null,
    pickGlobe: () => null,
  };
  const camera = { pose: () => state.pose };
  const deps = {
    rendererFor: () => renderer,
    queryFor: () => query,
    cameraFor: () => camera,
    canvasFor: () => canvas,
    hide: () => {
      overlay.show = false;
      return {
        hidden: ['photo-coverage-ranch-2'],
        restore: () => {
          overlay.show = true;
        },
      };
    },
    renderFresh: async () => {
      state.renders += 1;
      state.applied = state.ratio || 1;
      return true;
    },
    crop: async ({ dataUrl, region }) => ({
      dataUrl: `${dataUrl}#outlined`,
      width: Math.round(region.view.width * 2.7),
      height: Math.round(region.view.height * 2.7),
    }),
    dpr: 1,
  };
  return { state, overlay, deps };
}

const BOX = { mode: 'box', box: { x: 962, y: 207, w: 593, h: 422 }, view: VIEW };

test('grabScale: the box gets 1,600 px on its long side where the view allows', () => {
  const s = grabScale(BOX.box, VIEW, { dpr: 1, maxBufferSide: 16384 });
  assert.ok(Math.round(BOX.box.w * s) >= TARGET_LONG_SIDE_PX - 5, `scale ${s}`);
  assert.equal(grabScale({ w: VIEW.width, h: VIEW.height }, VIEW, { dpr: 1 }), 1);
  assert.equal(grabScale({ w: VIEW.width, h: VIEW.height }, VIEW, { dpr: 2 }), 2);
  // A tiny box is capped (renderer max and drawing-buffer size), never huge.
  const tiny = grabScale({ w: 40, h: 30 }, VIEW, { dpr: 1, maxBufferSide: 16384 });
  assert.ok(
    tiny <= MAX_GRAB_SCALE && VIEW.width * VIEW.height * tiny * tiny <= MAX_BUFFER_PIXELS,
    `tiny ${tiny}`,
  );
  // A GPU that allows only 4096 px keeps the buffer within it.
  const small = grabScale(BOX.box, VIEW, { dpr: 1, maxBufferSide: 4096 });
  assert.ok(VIEW.width * small <= 4096 + 1, `small ${small}`);
});

test('samePose: a centimetre or a 1e-7 turn is a move', () => {
  assert.equal(samePose(POSE, structuredClone(POSE)), true);
  const moved = structuredClone(POSE);
  moved.position.z += 0.02;
  assert.equal(samePose(POSE, moved), false);
  const turned = structuredClone(POSE);
  turned.direction.x += 1e-6;
  assert.equal(samePose(POSE, turned), false);
  assert.equal(samePose(null, POSE), false);
});

test('a box: sharp image with overlays, clean copy without, corners, all restored', async () => {
  const { state, overlay, deps } = scene();
  const out = await enhanceCapture({ viewer: {}, region: BOX, view: VIEW, pose: POSE, ...deps });
  assert.equal(state.captures.length, 2);
  const [sharp, clean] = state.captures;
  assert.equal(sharp.overlay, true, 'the sent image shows what the owner saw');
  assert.equal(clean.overlay, false, 'the clean copy has the overlays hidden');
  assert.deepEqual(sharp.crop, { x: 962, y: 207, width: 593, height: 422 });
  assert.ok(sharp.scale > 2.6 && sharp.scale < 2.8, `scale ${sharp.scale}`);
  assert.ok(sharp.buffer > 2.6, 'the scene really was drawn finer');
  assert.equal(sharp.type, 'jpeg');
  assert.ok(out.image.width >= 1600, `width ${out.image.width}`);
  assert.equal(out.clean.width, out.image.width);
  assert.equal(out.clean.height, out.image.height);
  assert.equal(state.picksWithOverlay, false, 'corners picked on the clean frame');
  // Everything back.
  assert.equal(overlay.show, true);
  assert.deepEqual(state.sets, [state.sets[0], 0], 'pixel ratio raised, then back to 0');
  assert.equal(state.ratio, 0);
  assert.equal(state.settleTimeout, 8000);
  // The region.
  assert.equal(out.geo.status, 'ok');
  assert.equal(out.geo.pick_method, 'depth');
  assert.ok(out.geo.width_ft > 0 && out.geo.area_acres > 0);
  assert.deepEqual(out.geo.images.hidden, ['photo-coverage-ranch-2']);
  assert.equal(out.geo.images.settled, 'settled');
  assert.deepEqual(out.hidden, ['photo-coverage-ranch-2']);
});

test('a free outline: the sharp image is outlined, the clean copy is not', async () => {
  const { deps } = scene();
  const region = {
    mode: 'free',
    box: { x: 100, y: 100, w: 400, h: 300 },
    ring: [
      { x: 100, y: 100 },
      { x: 500, y: 100 },
      { x: 300, y: 400 },
    ],
    view: VIEW,
  };
  const out = await enhanceCapture({ viewer: {}, region, view: VIEW, pose: POSE, ...deps });
  assert.match(out.image.dataUrl, /#outlined$/);
  assert.doesNotMatch(out.clean.dataUrl, /#outlined$/);
  assert.equal(out.geo.of, 'bounding box of the free-drawn outline');
});

test('the view moved since the capture: nothing grabbed, nothing changed, said why', async () => {
  const { state, overlay, deps } = scene();
  const moved = structuredClone(POSE);
  moved.position.x += 3;
  const out = await enhanceCapture({ viewer: {}, region: BOX, view: VIEW, pose: moved, ...deps });
  assert.equal(out.image, null);
  assert.equal(out.clean, null);
  assert.equal(state.captures.length, 0);
  assert.deepEqual(state.sets, []);
  assert.equal(overlay.show, true);
  assert.equal(out.geo.status, 'unavailable');
  assert.match(out.geo.reason, /view moved after the capture/);
});

test('the view moving during the grab discards the grabs and the corners', async () => {
  const { state, overlay, deps } = scene({ moveAfterCaptures: 1 });
  const out = await enhanceCapture({ viewer: {}, region: BOX, view: VIEW, pose: POSE, ...deps });
  assert.equal(out.image, null);
  assert.equal(out.clean, null);
  assert.equal(out.geo.status, 'unavailable');
  assert.match(out.geo.reason, /moved during the capture/);
  assert.equal(overlay.show, true);
  assert.equal(state.ratio, 0, 'pixel ratio back');
});

test('a resized view refuses the grab: the box no longer sits on those pixels', async () => {
  const { state, deps } = scene();
  state.cssWidth = 1900;
  const out = await enhanceCapture({ viewer: {}, region: BOX, view: VIEW, pose: POSE, ...deps });
  assert.equal(out.image, null);
  assert.equal(state.captures.length, 0);
  assert.match(out.geo.reason, /resized/);
});

test('no pose (the camera was moving at capture time): no grab, said so', async () => {
  const { state, deps } = scene();
  const out = await enhanceCapture({ viewer: {}, region: BOX, view: VIEW, pose: null, ...deps });
  assert.equal(out.image, null);
  assert.equal(state.captures.length, 0);
  assert.match(out.geo.reason, /moving during the capture/);
});

test('a roll is a move too', () => {
  const a = { ...structuredClone(POSE), up: { x: 0, y: 0, z: 1 } };
  const b = { ...structuredClone(POSE), up: { x: 0, y: 0.01, z: 1 } };
  assert.equal(samePose(a, b), false);
  assert.equal(samePose(a, structuredClone(a)), true);
});

test('a grab that throws still puts the overlays and the pixel ratio back', async () => {
  const { state, overlay, deps } = scene({ captureFails: (n) => n === 2, pixelRatio: 1.5 });
  const out = await enhanceCapture({ viewer: {}, region: BOX, view: VIEW, pose: POSE, ...deps });
  assert.ok(out.image, 'the sharp image itself was grabbed');
  assert.equal(out.clean, null);
  assert.equal(out.geo.images.clean, 'GPU lost');
  assert.equal(out.geo.status, 'ok', 'the corners were still picked');
  assert.equal(overlay.show, true);
  assert.equal(state.ratio, 1.5, 'back to the user’s own pixel ratio');
});

test('a renderer that refuses the pixel ratio grabs at today’s resolution', async () => {
  const { state, deps } = scene({ ignorePixelRatio: true });
  const out = await enhanceCapture({ viewer: {}, region: BOX, view: VIEW, pose: POSE, ...deps });
  assert.equal(state.captures[0].scale, 1);
  assert.equal(out.image.width, 593);
  assert.equal(out.geo.images.scale, 1, 'the scale really used is reported');
});

test('no renderer: the frozen frame stays, and the region says why', async () => {
  const out = await enhanceCapture({
    viewer: {},
    region: BOX,
    view: VIEW,
    pose: POSE,
    rendererFor: () => null,
    cameraFor: () => null,
    queryFor: () => null,
  });
  assert.equal(out.image, null);
  assert.equal(out.geo.status, 'unavailable');
  assert.match(out.geo.reason, /renderer/);
});

test('the whole view is grabbed and measured from the view corners', async () => {
  const { state, deps } = scene();
  const out = await enhanceCapture({ viewer: {}, region: null, view: VIEW, pose: POSE, ...deps });
  assert.deepEqual(state.captures[0].crop, { x: 0, y: 0, width: 2270, height: 1130 });
  assert.equal(state.captures[0].scale, 1, 'already over 1,600 px: native pixels');
  assert.deepEqual(state.sets, [], 'nothing to raise');
  assert.equal(out.geo.mode, 'whole');
  assert.equal(out.geo.status, 'ok');
});
