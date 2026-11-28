// Frame capture: the scale asked of the renderer, the retry when the image is
// too large, and the short reasons it fails with. No Cesium, no viewer
// internals — only the renderer's capture port and canvasOf.
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_MAX_SIDE,
  MAX_IMAGE_BYTES,
  bytesToBase64,
  captureFrame,
  captureScale,
  outputSize,
  renderFreshFrame,
} from './frame.js';

const bytesOf = (n, start = 0x41) => {
  const bytes = new Uint8Array(n);
  bytes.fill(start);
  return bytes;
};

/** A viewer whose renderer captures the bytes it is told to. */
function fakeViewer({
  cssWidth = 3840,
  cssHeight = 2160,
  sizes = null,
  throws = null,
  dpr = 1,
} = {}) {
  const calls = [];
  let attempt = 0;
  const canvas = { clientWidth: cssWidth, clientHeight: cssHeight };
  const renderer = {
    async capture(options) {
      calls.push(options);
      if (throws) throw throws;
      const size = sizes ? sizes[Math.min(attempt, sizes.length - 1)] : 1024;
      attempt += 1;
      return new Blob([bytesOf(size)]);
    },
  };
  return {
    calls,
    viewer: { renderer },
    renderFresh: async () => true,
    rendererFor: () => renderer,
    canvasFor: () => canvas,
    dpr,
  };
}

function optionsOf(fake, extra = {}) {
  return {
    viewer: fake.viewer,
    renderFresh: fake.renderFresh,
    rendererFor: fake.rendererFor,
    canvasFor: fake.canvasFor,
    ...extra,
  };
}

test('the scale is the long side capped, never above the device pixel ratio', () => {
  assert.equal(
    captureScale(3840, 2160, { maxSide: DEFAULT_MAX_SIDE, dpr: 1 }),
    0.5,
  );
  assert.equal(
    captureScale(800, 600, { maxSide: DEFAULT_MAX_SIDE, dpr: 2 }),
    2,
    'a small canvas is not upscaled past the device pixel ratio',
  );
  assert.equal(
    captureScale(400, 300, { maxSide: 1920, dpr: 3 }),
    3,
    'a retina phone keeps its own density under the cap',
  );
  assert.equal(captureScale(0, 0, { maxSide: 1920, dpr: 1 }), 0);
});

test('the output size follows the scale, never below one pixel', () => {
  assert.deepEqual(outputSize(3840, 2160, 0.5), { width: 1920, height: 1080 });
  assert.deepEqual(outputSize(10, 10, 0.01), { width: 1, height: 1 });
});

test('a capture asks the renderer for a JPEG at the capped scale', async () => {
  const fake = fakeViewer({ cssWidth: 3840, cssHeight: 2160 });
  const shot = await captureFrame(optionsOf(fake));
  assert.equal(fake.calls.length, 1);
  assert.deepEqual(fake.calls[0], { type: 'jpeg', quality: 0.85, scale: 0.5 });
  assert.deepEqual(
    { width: shot.width, height: shot.height },
    { width: 1920, height: 1080 },
  );
  assert.match(shot.dataUrl, /^data:image\/jpeg;base64,/);
  assert.equal(
    shot.dataUrl,
    `data:image/jpeg;base64,${bytesToBase64(bytesOf(1024))}`,
  );
});

test('a fresh frame is drawn before the renderer is asked', async () => {
  const fake = fakeViewer();
  const order = [];
  fake.renderFresh = async () => {
    order.push('render');
    return true;
  };
  const renderer = fake.rendererFor();
  fake.rendererFor = () => ({
    capture: (options) => {
      order.push('capture');
      return renderer.capture(options);
    },
  });
  await captureFrame(optionsOf(fake));
  assert.deepEqual(order, ['render', 'capture']);
});

test('a fresh frame that answers false still captures the last presented one', async () => {
  const fake = fakeViewer();
  fake.renderFresh = async () => false;
  const shot = await captureFrame(optionsOf(fake));
  assert.match(shot.dataUrl, /^data:image\/jpeg;base64,/);
});

test('no renderer is a short reason, not a crash', async () => {
  const fake = fakeViewer();
  fake.rendererFor = () => null;
  await assert.rejects(captureFrame(optionsOf(fake)), /renderer unavailable/);
});

test('a renderer with no capture port is the same reason', async () => {
  const fake = fakeViewer();
  fake.rendererFor = () => ({ id: 'renderer' });
  await assert.rejects(captureFrame(optionsOf(fake)), /renderer unavailable/);
});

test('a canvas with no size is a short reason', async () => {
  const fake = fakeViewer({ cssWidth: 0, cssHeight: 0 });
  await assert.rejects(captureFrame(optionsOf(fake)), /no view to capture/);
});

test('an image over 6 MiB is retried once, smaller and coarser', async () => {
  const fake = fakeViewer({
    cssWidth: 3840,
    cssHeight: 2160,
    sizes: [7 * 1024 * 1024, 2 * 1024 * 1024],
  });
  const shot = await captureFrame(optionsOf(fake));
  assert.equal(fake.calls.length, 2);
  assert.deepEqual(fake.calls[1], {
    type: 'jpeg',
    quality: 0.7,
    scale: 0.375,
  });
  assert.match(shot.dataUrl, /^data:image\/jpeg;base64,/);
  assert.equal(shot.width, 1440);
  assert.ok(MAX_IMAGE_BYTES === 6 * 1024 * 1024);
});

test('an image still too large after the retry is image too large', async () => {
  const fake = fakeViewer({
    sizes: [7 * 1024 * 1024, 7 * 1024 * 1024],
  });
  await assert.rejects(captureFrame(optionsOf(fake)), /image too large/);
  assert.equal(fake.calls.length, 2);
});

test('an empty blob is a short reason', async () => {
  const fake = fakeViewer({ sizes: [0] });
  await assert.rejects(captureFrame(optionsOf(fake)), /empty image/);
});

test('a renderer that throws keeps its own short reason', async () => {
  const fake = fakeViewer({ throws: new Error('renderer destroyed') });
  await assert.rejects(captureFrame(optionsOf(fake)), /renderer destroyed/);
});

test('base64 of bytes matches the platform encoder', () => {
  for (const n of [0, 1, 2, 3, 4, 57]) {
    const bytes = bytesOf(n, 0x2e);
    assert.equal(
      bytesToBase64(bytes),
      Buffer.from(bytes).toString('base64'),
      `length ${n}`,
    );
  }
});

/** A frame port that records its listener and whether it was asked to draw. */
function fakeFrame({ draws = true } = {}) {
  const port = { asked: [], listeners: 0, removed: 0 };
  port.on = (event, fn) => {
    assert.equal(event, 'postRender');
    port.listeners += 1;
    port.fire = fn;
    return () => {
      port.removed += 1;
    };
  };
  port.requestRender = (why) => {
    port.asked.push(why);
    if (draws) queueMicrotask(() => port.fire());
  };
  return port;
}

test('renderFreshFrame waits for the requested frame and removes its listener', async () => {
  const port = fakeFrame();
  assert.equal(await renderFreshFrame({}, { find: () => port }), true);
  assert.deepEqual(port.asked, ['view-capture']);
  assert.equal(port.removed, 1);
});

test('renderFreshFrame gives up after the bounded wait instead of hanging', async () => {
  const port = fakeFrame({ draws: false });
  const started = Date.now();
  assert.equal(await renderFreshFrame({}, { find: () => port, wait: 20 }), false);
  assert.ok(Date.now() - started < 1000);
  assert.equal(port.removed, 1);
});

test('renderFreshFrame never throws: no frame port, or a port that throws', async () => {
  assert.equal(await renderFreshFrame({}, { find: () => null }), false);
  assert.equal(
    await renderFreshFrame({}, {
      find: () => {
        throw new Error('gone');
      },
    }),
    false,
  );
  const broken = {
    on() {
      throw new Error('no events');
    },
  };
  assert.equal(await renderFreshFrame({}, { find: () => broken }), false);
});

test('a capture says what the canvas measured and where it sits', async () => {
  const fake = fakeViewer({ cssWidth: 1280, cssHeight: 800 });
  fake.canvasFor = () => ({
    clientWidth: 1280,
    clientHeight: 800,
    getBoundingClientRect: () => ({
      left: 12,
      top: 24,
      width: 1280,
      height: 800,
      right: 1292,
      bottom: 824,
    }),
  });
  const shot = await captureFrame(optionsOf(fake));
  assert.deepEqual(shot.view, { width: 1280, height: 800 });
  assert.deepEqual(shot.rect, {
    left: 12,
    top: 24,
    width: 1280,
    height: 800,
  });
});

test('a canvas that cannot measure itself falls back to its CSS size at 0,0', async () => {
  const noRect = fakeViewer({ cssWidth: 640, cssHeight: 480 });
  noRect.canvasFor = () => ({ clientWidth: 640, clientHeight: 480 });
  const first = await captureFrame(optionsOf(noRect));
  assert.deepEqual(first.rect, {
    left: 0,
    top: 0,
    width: 640,
    height: 480,
  });
  assert.deepEqual(first.view, { width: 640, height: 480 });

  const nonsense = fakeViewer({ cssWidth: 640, cssHeight: 480 });
  nonsense.canvasFor = () => ({
    clientWidth: 640,
    clientHeight: 480,
    getBoundingClientRect: () => ({
      left: Number.NaN,
      top: 0,
      width: 640,
      height: 480,
    }),
  });
  const second = await captureFrame(optionsOf(nonsense));
  assert.deepEqual(second.rect, {
    left: 0,
    top: 0,
    width: 640,
    height: 480,
  });
  assert.deepEqual(second.view, { width: 640, height: 480 });

  const throwing = fakeViewer({ cssWidth: 640, cssHeight: 480 });
  throwing.canvasFor = () => ({
    clientWidth: 640,
    clientHeight: 480,
    getBoundingClientRect() {
      throw new Error('detached');
    },
  });
  const third = await captureFrame(optionsOf(throwing));
  assert.deepEqual(third.rect, {
    left: 0,
    top: 0,
    width: 640,
    height: 480,
  });
});
