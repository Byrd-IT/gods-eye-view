// Region select for the capture button: the box a drag makes, the outline a
// free draw makes, the line the summary adds, and the image cut itself. Pure
// geometry plus a recording canvas, so no Cesium, no viewer and no DOM.
import test from 'node:test';
import assert from 'node:assert/strict';
import * as regionModule from './region.js';
import {
  DIM_ALPHA,
  MAX_PATH_POINTS,
  MIN_REGION_PX,
  OUTLINE_COLOR,
  cropToRegion,
  describeRegion,
  normalizeBox,
  pathBounds,
  regionFromBox,
  regionFromPath,
  simplifyPath,
} from './region.js';
import { signedArea } from '../dronePlan/polygon.js';
import { MAX_IMAGE_BYTES } from './frame.js';

const VIEW = { width: 640, height: 400 };
const DATA_URL = 'data:image/jpeg;base64,AAAA';
const FRAME = 'data:image/jpeg;base64,FRAME';

/** A 2D context that records what the cut draws, in order. */
function recordingContext(log) {
  return {
    fillStyle: '',
    strokeStyle: '',
    lineWidth: 0,
    save() {},
    restore() {},
    drawImage(...args) {
      log.push({ op: 'drawImage', args });
    },
    beginPath() {
      log.push({ op: 'beginPath' });
    },
    rect(...args) {
      log.push({ op: 'rect', args });
    },
    moveTo(...args) {
      log.push({ op: 'moveTo', args });
    },
    lineTo(...args) {
      log.push({ op: 'lineTo', args });
    },
    closePath() {
      log.push({ op: 'closePath' });
    },
    fill(rule) {
      log.push({ op: 'fill', rule, style: this.fillStyle });
    },
    stroke() {
      log.push({
        op: 'stroke',
        style: this.strokeStyle,
        width: this.lineWidth,
      });
    },
  };
}

/**
 * A crop with a fake image and a fake canvas: `log` is every context call in
 * order, `made` the canvases asked for, and `makeCanvas`/`loadImage` the
 * injectables cropToRegion takes.
 */
function harness({
  imageWidth = 1280,
  imageHeight = 800,
  encode = DATA_URL,
  loads = true,
} = {}) {
  const log = [];
  const ctx = recordingContext(log);
  const made = [];
  const makeCanvas = (width, height) => {
    const canvas = {
      width,
      height,
      getContext: () => ctx,
      toDataURL(type, quality) {
        log.push({ op: 'toDataURL', type, quality });
        return encode;
      },
    };
    made.push(canvas);
    return canvas;
  };
  const loadImage = async () => {
    if (!loads) throw new Error('decode failed');
    return { naturalWidth: imageWidth, naturalHeight: imageHeight };
  };
  return { log, made, makeCanvas, loadImage };
}

const opsOf = (log, op) => log.filter((entry) => entry.op === op);
const pointKey = (p) => `${Math.round(p[0])},${Math.round(p[1])}`;

test('the module exports exactly the constants and functions the contract names', () => {
  assert.deepEqual(Object.keys(regionModule).sort(), [
    'DIM_ALPHA',
    'MAX_PATH_POINTS',
    'MIN_REGION_PX',
    'OUTLINE_COLOR',
    'cropToRegion',
    'describeRegion',
    'normalizeBox',
    'pathBounds',
    'regionFromBox',
    'regionFromPath',
    'simplifyPath',
  ]);
  assert.equal(MIN_REGION_PX, 12);
  assert.equal(MAX_PATH_POINTS, 400);
  assert.equal(DIM_ALPHA, 0.6);
  assert.equal(OUTLINE_COLOR, '#36bfff');
});

test('a drag normalises to the same box whichever way it was dragged', () => {
  const expected = { x: 100, y: 50, w: 200, h: 100 };
  const corners = [
    [
      { x: 100, y: 50 },
      { x: 300, y: 150 },
    ],
    [
      { x: 300, y: 150 },
      { x: 100, y: 50 },
    ],
    [
      { x: 300, y: 50 },
      { x: 100, y: 150 },
    ],
    [
      { x: 100, y: 150 },
      { x: 300, y: 50 },
    ],
  ];
  corners.forEach(([a, b]) => {
    assert.deepEqual(normalizeBox(a, b, VIEW), expected);
  });
});

test('a drag that runs outside the view is clamped into it', () => {
  assert.deepEqual(normalizeBox({ x: -50, y: -20 }, { x: 700, y: 500 }, VIEW), {
    x: 0,
    y: 0,
    w: 640,
    h: 400,
  });
  assert.deepEqual(normalizeBox({ x: 600, y: 350 }, { x: 900, y: 900 }, VIEW), {
    x: 600,
    y: 350,
    w: 40,
    h: 50,
  });
});

test('a missing or broken point reads as zero rather than NaN', () => {
  assert.deepEqual(
    normalizeBox({ x: NaN, y: undefined }, { x: 100, y: 100 }, VIEW),
    { x: 0, y: 0, w: 100, h: 100 },
  );
});

test('a box of 12 px on both sides is a region, and the view comes back', () => {
  const region = regionFromBox({ x: 0, y: 0 }, { x: 12, y: 12 }, VIEW);
  assert.equal(region.mode, 'box');
  assert.deepEqual(region.box, { x: 0, y: 0, w: 12, h: 12 });
  assert.deepEqual(region.view, VIEW);
});

test('a box under 12 px on either side is refused', () => {
  assert.equal(
    regionFromBox({ x: 100, y: 100 }, { x: 111, y: 200 }, VIEW),
    null,
  );
  assert.equal(
    regionFromBox({ x: 100, y: 100 }, { x: 200, y: 111 }, VIEW),
    null,
  );
  assert.notEqual(
    regionFromBox({ x: 100, y: 100 }, { x: 112, y: 112 }, VIEW),
    null,
  );
});

test('a free path of fewer than three points is refused', () => {
  assert.equal(regionFromPath([], VIEW), null);
  assert.equal(regionFromPath([{ x: 10, y: 10 }], VIEW), null);
  assert.equal(
    regionFromPath(
      [
        { x: 100, y: 50 },
        { x: 300, y: 150 },
      ],
      VIEW,
    ),
    null,
  );
});

test('a straight line has no area and is refused', () => {
  const line = [
    { x: 100, y: 50 },
    { x: 200, y: 100 },
    { x: 300, y: 150 },
    { x: 400, y: 200 },
    { x: 500, y: 250 },
  ];
  assert.equal(pathBounds(line).h, 200, 'its box is big enough to pass');
  assert.equal(regionFromPath(line, VIEW), null);
});

test('a free outline is open, counter-clockwise and clamped into the view', () => {
  const region = regionFromPath(
    [
      { x: 100, y: 50 },
      { x: 300, y: 50 },
      { x: 900, y: 150 },
      { x: 100, y: 150 },
    ],
    VIEW,
  );
  assert.equal(region.mode, 'free');
  assert.deepEqual(region.box, { x: 100, y: 50, w: 540, h: 100 });
  assert.equal(region.ring.length, 4);
  assert.ok(signedArea(region.ring) > 0, 'wound counter-clockwise');
  const first = region.ring[0];
  const last = region.ring[region.ring.length - 1];
  assert.notDeepEqual(first, last, 'open: the first point is not repeated');
  assert.ok(
    region.ring.every((p) => p.x <= VIEW.width && p.y <= VIEW.height),
    'every point is inside the view',
  );
  assert.deepEqual(region.view, VIEW);
});

test('a small free scribble is refused by its bounding box', () => {
  const scribble = [
    { x: 100, y: 50 },
    { x: 108, y: 50 },
    { x: 108, y: 58 },
    { x: 100, y: 58 },
  ];
  assert.equal(regionFromPath(scribble, VIEW), null);
});

test('simplifyPath drops points closer than the step to the last kept', () => {
  const points = [
    { x: 10, y: 10 },
    { x: 11, y: 10 },
    { x: 12, y: 11 },
    { x: 20, y: 10 },
    { x: 21, y: 10 },
  ];
  assert.deepEqual(simplifyPath(points, 3), [
    { x: 10, y: 10 },
    { x: 20, y: 10 },
  ]);
  assert.equal(simplifyPath(points, 20).length, 1, 'a coarse step keeps one');
  assert.equal(simplifyPath([], 3).length, 0);
  assert.equal(
    simplifyPath(
      [
        { x: NaN, y: 1 },
        { x: 5, y: 5 },
      ],
      3,
    ).length,
    1,
    'a broken point is dropped',
  );
});

test('simplifyPath caps a long path at 400 points, ends kept', () => {
  const points = [];
  for (let i = 0; i < 5000; i += 1) {
    points.push({ x: i * 4, y: i % 7 });
  }
  const out = simplifyPath(points, 3);
  assert.equal(out.length, MAX_PATH_POINTS);
  assert.deepEqual(out[0], points[0]);
  assert.deepEqual(out[out.length - 1], points[points.length - 1]);
});

test('pathBounds answers the box of a path, or null for none', () => {
  assert.equal(pathBounds([]), null);
  assert.equal(pathBounds(null), null);
  assert.deepEqual(pathBounds([{ x: 1, y: 2 }]), { x: 1, y: 2, w: 0, h: 0 });
  assert.deepEqual(
    pathBounds([
      { x: 30, y: 10 },
      { x: 10, y: 40 },
      { x: 20, y: 20 },
    ]),
    { x: 10, y: 10, w: 20, h: 30 },
  );
});

test('describeRegion names the whole view when nothing was selected', () => {
  assert.deepEqual(describeRegion(null, { width: 1280, height: 800 }), {
    source: 'capture-region',
    title: 'Selected area',
    text: 'Whole view (1280\u00d7800 px)',
  });
});

test('describeRegion describes a box exactly', () => {
  const region = regionFromBox(
    { x: 200, y: 120 },
    { x: 840, y: 480 },
    { width: 1280, height: 800 },
  );
  assert.equal(
    describeRegion(region, VIEW).text,
    'Box 640\u00d7360 px at left 200, top 120 of the 1280\u00d7800 px view',
  );
});

test('describeRegion describes a free outline exactly', () => {
  const ring = [];
  for (let i = 0; i < 42; i += 1) {
    const angle = (i / 42) * Math.PI * 2;
    ring.push({
      x: 200 + 320 * Math.cos(angle),
      y: 120 + 180 * Math.sin(angle),
    });
  }
  const region = {
    mode: 'free',
    box: { x: 200, y: 120, w: 640, h: 360 },
    ring,
    view: { width: 1280, height: 800 },
  };
  assert.equal(
    describeRegion(region, VIEW).text,
    'Free-drawn outline (42 points), 640\u00d7360 px at left 200, top 120 ' +
      'of the 1280\u00d7800 px view; outside the outline dimmed',
  );
});

test('describeRegion rounds a selection to integers', () => {
  const region = regionFromBox(
    { x: 200.4, y: 120.6 },
    { x: 840.2, y: 480.5 },
    { width: 1280, height: 800 },
  );
  assert.equal(
    describeRegion(region, VIEW).text,
    'Box 640\u00d7360 px at left 200, top 121 of the 1280\u00d7800 px view',
  );
});

test('a box crop scales the source rect by image over view', async () => {
  const region = regionFromBox({ x: 100, y: 50 }, { x: 300, y: 150 }, VIEW);
  const fake = harness();
  const cut = await cropToRegion({
    dataUrl: FRAME,
    region,
    loadImage: fake.loadImage,
    makeCanvas: fake.makeCanvas,
  });
  assert.deepEqual(cut, { dataUrl: DATA_URL, width: 400, height: 200 });
  assert.equal(fake.made.length, 1);
  assert.deepEqual(
    { width: fake.made[0].width, height: fake.made[0].height },
    { width: 400, height: 200 },
  );
  const [draw] = opsOf(fake.log, 'drawImage');
  assert.deepEqual(draw.args.slice(1), [200, 100, 400, 200, 0, 0, 400, 200]);
  assert.equal(opsOf(fake.log, 'fill').length, 0, 'no dimming for a box');
  assert.equal(opsOf(fake.log, 'stroke').length, 0, 'no outline for a box');
});

test('a box crop clamps to the image at the view edge', async () => {
  const region = regionFromBox({ x: 600, y: 350 }, { x: 900, y: 900 }, VIEW);
  const fake = harness();
  const cut = await cropToRegion({
    dataUrl: FRAME,
    region,
    loadImage: fake.loadImage,
    makeCanvas: fake.makeCanvas,
  });
  assert.deepEqual(cut, { dataUrl: DATA_URL, width: 80, height: 100 });
  const [draw] = opsOf(fake.log, 'drawImage');
  assert.deepEqual(draw.args.slice(1), [1200, 700, 80, 100, 0, 0, 80, 100]);
});

test('a whole-view box copies the whole image', async () => {
  const region = regionFromBox({ x: 0, y: 0 }, { x: 640, y: 400 }, VIEW);
  const fake = harness();
  const cut = await cropToRegion({
    dataUrl: FRAME,
    region,
    loadImage: fake.loadImage,
    makeCanvas: fake.makeCanvas,
  });
  assert.deepEqual(cut, { dataUrl: DATA_URL, width: 1280, height: 800 });
  const [draw] = opsOf(fake.log, 'drawImage');
  assert.deepEqual(draw.args.slice(1), [0, 0, 1280, 800, 0, 0, 1280, 800]);
});

test('a crop is never smaller than one pixel', async () => {
  const region = {
    mode: 'box',
    box: { x: 990, y: 990, w: 10, h: 10 },
    view: { width: 1000, height: 1000 },
  };
  const fake = harness({ imageWidth: 100, imageHeight: 100 });
  const cut = await cropToRegion({
    dataUrl: FRAME,
    region,
    loadImage: fake.loadImage,
    makeCanvas: fake.makeCanvas,
  });
  assert.deepEqual(cut, { dataUrl: DATA_URL, width: 1, height: 1 });
});

test('a free crop dims outside the outline, then traces it', async () => {
  const region = regionFromPath(
    [
      { x: 100, y: 50 },
      { x: 300, y: 50 },
      { x: 300, y: 150 },
      { x: 100, y: 150 },
    ],
    VIEW,
  );
  const fake = harness();
  const cut = await cropToRegion({
    dataUrl: FRAME,
    region,
    loadImage: fake.loadImage,
    makeCanvas: fake.makeCanvas,
  });
  assert.deepEqual(cut, { dataUrl: DATA_URL, width: 400, height: 200 });

  const drawAt = fake.log.findIndex((entry) => entry.op === 'drawImage');
  const fillAt = fake.log.findIndex((entry) => entry.op === 'fill');
  const strokeAt = fake.log.findIndex((entry) => entry.op === 'stroke');
  assert.ok(fillAt > drawAt, 'the dim fill comes after the crop is drawn');
  assert.ok(strokeAt > fillAt, 'the outline is traced on top of the dim');

  const fill = fake.log[fillAt];
  assert.equal(fill.rule, 'evenodd');
  assert.equal(fill.style, 'rgba(0, 0, 0, 0.6)');
  const [rect] = opsOf(fake.log, 'rect');
  assert.deepEqual(rect.args, [0, 0, 400, 200], 'the whole crop is filled');
  assert.equal(fake.log[fillAt - 1].op, 'closePath', 'rect plus a closed ring');

  const stroke = fake.log[strokeAt];
  assert.equal(stroke.style, '#36bfff');
  assert.equal(stroke.width, 2);

  const paths = [];
  let path = null;
  for (const entry of fake.log) {
    if (entry.op === 'beginPath') {
      path = [];
      paths.push(path);
    } else if (path && (entry.op === 'moveTo' || entry.op === 'lineTo')) {
      path.push(pointKey(entry.args));
    }
  }
  assert.equal(paths.length, 2, 'a fill path and a stroke path');
  const corners = [...paths[0]].sort();
  assert.deepEqual(corners, ['0,0', '0,200', '400,0', '400,200']);
  assert.deepEqual([...paths[1]].sort(), corners, 'the same ring is traced');
});

test('the crop asks for a JPEG at the quality it was given', async () => {
  const region = regionFromBox({ x: 100, y: 50 }, { x: 300, y: 150 }, VIEW);
  const fake = harness();
  await cropToRegion({
    dataUrl: FRAME,
    region,
    quality: 0.5,
    loadImage: fake.loadImage,
    makeCanvas: fake.makeCanvas,
  });
  const [encode] = opsOf(fake.log, 'toDataURL');
  assert.deepEqual(encode, {
    op: 'toDataURL',
    type: 'image/jpeg',
    quality: 0.5,
  });
});

test('nothing to cut is refused before any image is loaded', async () => {
  const fake = harness();
  let loads = 0;
  const loadImage = async () => {
    loads += 1;
    return fake.loadImage();
  };
  await assert.rejects(
    cropToRegion({
      dataUrl: FRAME,
      region: null,
      loadImage,
      makeCanvas: fake.makeCanvas,
    }),
    { message: 'nothing to cut' },
  );
  assert.equal(loads, 0);
});

test('a view with no size is nothing to cut', async () => {
  const fake = harness();
  await assert.rejects(
    cropToRegion({
      dataUrl: FRAME,
      region: { mode: 'box', box: { x: 0, y: 0, w: 20, h: 20 } },
      loadImage: fake.loadImage,
      makeCanvas: fake.makeCanvas,
    }),
    { message: 'nothing to cut' },
  );
});

test('an image that will not load is a short reason', async () => {
  const region = regionFromBox({ x: 100, y: 50 }, { x: 300, y: 150 }, VIEW);
  const fake = harness({ loads: false });
  await assert.rejects(
    cropToRegion({
      dataUrl: FRAME,
      region,
      loadImage: fake.loadImage,
      makeCanvas: fake.makeCanvas,
    }),
    { message: 'image could not be loaded' },
  );
});

test('an image with no size is the same short reason', async () => {
  const region = regionFromBox({ x: 100, y: 50 }, { x: 300, y: 150 }, VIEW);
  const fake = harness({ imageWidth: 0, imageHeight: 0 });
  await assert.rejects(
    cropToRegion({
      dataUrl: FRAME,
      region,
      loadImage: fake.loadImage,
      makeCanvas: fake.makeCanvas,
    }),
    { message: 'image could not be loaded' },
  );
});

test('a canvas that encodes nothing is a short reason', async () => {
  const region = regionFromBox({ x: 100, y: 50 }, { x: 300, y: 150 }, VIEW);
  const fake = harness({ encode: 'data:,' });
  await assert.rejects(
    cropToRegion({
      dataUrl: FRAME,
      region,
      loadImage: fake.loadImage,
      makeCanvas: fake.makeCanvas,
    }),
    { message: 'could not encode the image' },
  );
});

test('a cut over 6 MiB of base64 is image too large', async () => {
  const region = regionFromBox({ x: 100, y: 50 }, { x: 300, y: 150 }, VIEW);
  const huge =
    'data:image/jpeg;base64,' +
    'A'.repeat(Math.ceil((MAX_IMAGE_BYTES * 4) / 3) + 8);
  const fake = harness({ encode: huge });
  await assert.rejects(
    cropToRegion({
      dataUrl: FRAME,
      region,
      loadImage: fake.loadImage,
      makeCanvas: fake.makeCanvas,
    }),
    { message: 'image too large' },
  );
  const justUnder = 'data:image/jpeg;base64,AAAA';
  const ok = harness({ encode: justUnder });
  const cut = await cropToRegion({
    dataUrl: FRAME,
    region,
    loadImage: ok.loadImage,
    makeCanvas: ok.makeCanvas,
  });
  assert.equal(cut.dataUrl, justUnder);
});
