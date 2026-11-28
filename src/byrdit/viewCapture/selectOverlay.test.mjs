// Region select overlay (helper B): the frozen-frame picker between CAPTURE
// and Send. happy-dom supplies the DOM and both region builders are injected
// fakes, so this file never imports region.js and proves the overlay's own
// contract: what it mounts, where drags are read from, what refuses a pick,
// every way out, and that nothing is left behind.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { Window } from 'happy-dom';
import { OVERLAY_CLASS, selectRegion } from './selectOverlay.js';

const DATA_URL = 'data:image/jpeg;base64,/9j/4AAQSkZJRg==';
const RECT = { left: 20, top: 30, width: 300, height: 200 };
const VIEW = { width: 300, height: 200 };
const HINT_BOX = 'Drag a box around what you want to send';
const HINT_FREE =
  'Draw around what you want to send; let go to close the shape';
const HINT_SMALL = 'Too small - drag a larger area';

const source = readFileSync(
  new URL('./selectOverlay.js', import.meta.url),
  'utf8',
);
const css = readFileSync(new URL('./viewCapture.css', import.meta.url), 'utf8');

/** Let the overlay's promise settle before asserting on it. */
const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

/** A promise's outcome, readable without awaiting inside a sync assertion. */
function track(promise) {
  const state = { settled: false, value: undefined };
  promise.then((value) => {
    state.settled = true;
    state.value = value;
  });
  return state;
}

/**
 * Mounts the overlay with recording fakes. `box` and `path` stand in for
 * region.js; returning null is the "too small" refusal.
 */
function harness({
  initialMode,
  box = (a, b, view) => ({ mode: 'box', box: a, view }),
  path = (points, view) => ({ mode: 'free', points, view }),
} = {}) {
  const dom = new Window({ url: 'https://gev.example/' });
  const doc = dom.document;
  const boxCalls = [];
  const pathCalls = [];
  const handle = selectRegion({
    doc,
    win: dom,
    imageUrl: DATA_URL,
    rect: RECT,
    initialMode,
    regionFromBox: (a, b, view) => {
      const region = box(a, b, view);
      boxCalls.push({ a, b, view, region });
      return region;
    },
    regionFromPath: (points, view) => {
      const region = path(points, view);
      pathCalls.push({ points, view, region });
      return region;
    },
  });
  const root = doc.querySelector(`.${OVERLAY_CLASS}`);
  const q = (selector) => root?.querySelector(selector) ?? null;
  const stage = q(`.${OVERLAY_CLASS}-stage`);
  return {
    dom,
    doc,
    handle,
    root,
    q,
    stage,
    boxCalls,
    pathCalls,
    outcome: track(handle.result),
  };
}

/** happy-dom may key PointerEvent off MouseEvent; keep both working. */
function fire(h, target, type, { x = 0, y = 0, id = 1, button = 0 } = {}) {
  const Ctor = h.dom.PointerEvent ?? h.dom.MouseEvent;
  const event = new Ctor(type, {
    bubbles: true,
    cancelable: true,
    clientX: x,
    clientY: y,
    button,
  });
  for (const [name, value] of [
    ['pointerId', id],
    ['pointerType', 'mouse'],
  ]) {
    if (event[name] !== value) {
      Object.defineProperty(event, name, { value, configurable: true });
    }
  }
  target.dispatchEvent(event);
  return event;
}

function press(h, keyName = 'Escape') {
  h.doc.dispatchEvent(
    new h.dom.KeyboardEvent('keydown', {
      key: keyName,
      bubbles: true,
      cancelable: true,
    }),
  );
}

// ── Mount ──────────────────────────────────────────────────────────────────

test('mounts a modal dialog over the frozen frame at the canvas rect', () => {
  const h = harness();
  try {
    assert.equal(h.doc.body.lastElementChild, h.root);
    assert.equal(h.root.getAttribute('role'), 'dialog');
    assert.equal(h.root.getAttribute('aria-modal'), 'true');
    assert.equal(h.root.getAttribute('aria-label'), 'Choose what to send');
    const image = h.q('img');
    assert.equal(image.getAttribute('src'), DATA_URL);
    assert.equal(image.getAttribute('draggable'), 'false');
    assert.equal(
      [
        h.stage.style.left,
        h.stage.style.top,
        h.stage.style.width,
        h.stage.style.height,
      ].join(' '),
      '20px 30px 300px 200px',
    );
    assert.equal(h.q('svg').getAttribute('aria-hidden'), 'true');
  } finally {
    h.handle.close();
  }
});

test('offers the four contract buttons and the box hint by default', () => {
  const h = harness();
  try {
    const box = h.q('.gev-capture-select-box');
    const free = h.q('.gev-capture-select-free');
    const whole = h.q('.gev-capture-select-whole');
    const cancel = h.q('.gev-capture-select-cancel');
    assert.equal(box.textContent, 'Box');
    assert.equal(free.textContent, 'Free draw');
    assert.equal(whole.textContent, 'Whole view');
    assert.equal(cancel.textContent, 'Cancel');
    assert.equal(box.getAttribute('aria-pressed'), 'true');
    assert.equal(free.getAttribute('aria-pressed'), 'false');
    assert.equal(whole.hasAttribute('aria-pressed'), false);
    const hint = h.q('.gev-capture-select-hint');
    assert.equal(hint.getAttribute('role'), 'status');
    assert.equal(hint.textContent, HINT_BOX);
  } finally {
    h.handle.close();
  }
});

test('starts in free mode when asked, with the free hint', () => {
  const h = harness({ initialMode: 'free' });
  try {
    assert.equal(
      h.q('.gev-capture-select-free').getAttribute('aria-pressed'),
      'true',
    );
    assert.equal(
      h.q('.gev-capture-select-box').getAttribute('aria-pressed'),
      'false',
    );
    assert.equal(h.q('.gev-capture-select-hint').textContent, HINT_FREE);
  } finally {
    h.handle.close();
  }
});

// ── Box ────────────────────────────────────────────────────────────────────

test('a box drag reads stage-local points and resolves with a region', async () => {
  const h = harness();
  fire(h, h.stage, 'pointerdown', { x: 30, y: 40 });
  fire(h, h.stage, 'pointermove', { x: 80, y: 65 });
  const rect = h.q(`.${OVERLAY_CLASS}-rect`);
  assert.equal(rect.style.display, '');
  assert.deepEqual(
    ['x', 'y', 'width', 'height'].map((n) => rect.getAttribute(n)),
    ['10', '10', '50', '25'],
  );
  fire(h, h.stage, 'pointerup', { x: 130, y: 90 });
  await tick();
  assert.equal(h.boxCalls.length, 1);
  assert.deepEqual(h.boxCalls[0].a, { x: 10, y: 10 });
  assert.deepEqual(h.boxCalls[0].b, { x: 110, y: 60 });
  assert.deepEqual(h.boxCalls[0].view, VIEW);
  assert.equal(h.outcome.settled, true);
  assert.equal(h.outcome.value.kind, 'region');
  assert.equal(h.outcome.value.region, h.boxCalls[0].region);
  assert.equal(h.root.isConnected, false);
});

test('a refused box shows the too-small hint and lets a bigger one through', async () => {
  let accept = false;
  const h = harness({ box: () => (accept ? { mode: 'box' } : null) });
  fire(h, h.stage, 'pointerdown', { x: 30, y: 40 });
  fire(h, h.stage, 'pointerup', { x: 33, y: 42 });
  await tick();
  assert.equal(h.boxCalls.length, 1);
  assert.equal(h.q('.gev-capture-select-hint').textContent, HINT_SMALL);
  assert.equal(h.outcome.settled, false);
  assert.equal(h.root.isConnected, true);
  assert.equal(h.q(`.${OVERLAY_CLASS}-rect`).style.display, 'none');

  accept = true;
  fire(h, h.stage, 'pointerdown', { x: 30, y: 40 });
  fire(h, h.stage, 'pointermove', { x: 130, y: 90 });
  fire(h, h.stage, 'pointerup', { x: 130, y: 90 });
  await tick();
  assert.equal(h.boxCalls.length, 2);
  assert.deepEqual(h.outcome.value, {
    kind: 'region',
    region: { mode: 'box' },
  });
});

// ── Free draw ──────────────────────────────────────────────────────────────

test('a free draw passes every point, in order, and resolves', async () => {
  const h = harness({ initialMode: 'free' });
  const input = [
    [30, 40],
    [50, 45],
    [70, 55],
    [90, 75],
    [80, 110],
    [60, 100],
    [40, 70],
  ];
  fire(h, h.stage, 'pointerdown', { x: input[0][0], y: input[0][1] });
  for (const [x, y] of input.slice(1, -1)) {
    fire(h, h.stage, 'pointermove', { x, y });
  }
  assert.equal(
    h.q(`.${OVERLAY_CLASS}-path`).getAttribute('points'),
    '10,10 30,15 50,25 70,45 60,80 40,70',
  );
  fire(h, h.stage, 'pointerup', {
    x: input.at(-1)[0],
    y: input.at(-1)[1],
  });
  await tick();
  assert.equal(h.pathCalls.length, 1);
  assert.deepEqual(
    h.pathCalls[0].points,
    input.map(([x, y]) => ({ x: x - RECT.left, y: y - RECT.top })),
  );
  assert.deepEqual(h.pathCalls[0].view, VIEW);
  assert.equal(h.outcome.value.kind, 'region');
  assert.equal(h.outcome.value.region, h.pathCalls[0].region);
});

test('a refused free draw keeps the overlay and does not resolve', async () => {
  const h = harness({ initialMode: 'free', path: () => null });
  fire(h, h.stage, 'pointerdown', { x: 30, y: 40 });
  fire(h, h.stage, 'pointermove', { x: 40, y: 40 });
  fire(h, h.stage, 'pointerup', { x: 30, y: 40 });
  await tick();
  assert.equal(h.pathCalls.length, 1);
  assert.equal(h.q('.gev-capture-select-hint').textContent, HINT_SMALL);
  assert.equal(h.outcome.settled, false);
  assert.equal(h.root.isConnected, true);
  h.handle.close();
});

test('switching modes updates aria-pressed and the hint', () => {
  const h = harness();
  try {
    const hint = () => h.q('.gev-capture-select-hint').textContent;
    h.q('.gev-capture-select-free').click();
    assert.equal(
      h.q('.gev-capture-select-free').getAttribute('aria-pressed'),
      'true',
    );
    assert.equal(
      h.q('.gev-capture-select-box').getAttribute('aria-pressed'),
      'false',
    );
    assert.equal(hint(), HINT_FREE);
    h.q('.gev-capture-select-box').click();
    assert.equal(
      h.q('.gev-capture-select-box').getAttribute('aria-pressed'),
      'true',
    );
    assert.equal(hint(), HINT_BOX);
  } finally {
    h.handle.close();
  }
});

// ── Ways out ───────────────────────────────────────────────────────────────

test('Whole view resolves whole and removes the overlay', async () => {
  const h = harness();
  h.q('.gev-capture-select-whole').click();
  await tick();
  assert.deepEqual(h.outcome.value, { kind: 'whole' });
  assert.equal(h.root.isConnected, false);
});

test('the Cancel button resolves cancel', async () => {
  const h = harness();
  h.q('.gev-capture-select-cancel').click();
  await tick();
  assert.deepEqual(h.outcome.value, { kind: 'cancel' });
  assert.equal(h.root.isConnected, false);
});

test('Escape cancels; any other key does not', async () => {
  const h = harness();
  press(h, 'Enter');
  await tick();
  assert.equal(h.outcome.settled, false);
  press(h);
  await tick();
  assert.deepEqual(h.outcome.value, { kind: 'cancel' });
  assert.equal(h.root.isConnected, false);
});

test('close() resolves cancel and is safe to call twice', async () => {
  const h = harness();
  h.handle.close();
  await tick();
  assert.deepEqual(h.outcome.value, { kind: 'cancel' });
  assert.equal(h.root.isConnected, false);
  assert.doesNotThrow(() => h.handle.close());
  assert.deepEqual(h.outcome.value, { kind: 'cancel' });
});

test('after a result the overlay ignores later pointers and keys', async () => {
  const h = harness();
  h.q('.gev-capture-select-whole').click();
  await tick();
  assert.doesNotThrow(() => {
    fire(h, h.stage, 'pointerdown', { x: 30, y: 40 });
    fire(h, h.stage, 'pointerup', { x: 130, y: 90 });
    press(h);
  });
  await tick();
  assert.equal(h.boxCalls.length, 0);
  assert.equal(h.pathCalls.length, 0);
  assert.deepEqual(h.outcome.value, { kind: 'whole' });
});

// ── Pointer rules ──────────────────────────────────────────────────────────

test('a second pointer during a drag is ignored', async () => {
  const h = harness();
  fire(h, h.stage, 'pointerdown', { x: 30, y: 40 });
  fire(h, h.stage, 'pointermove', { x: 200, y: 150, id: 2 });
  const rect = h.q(`.${OVERLAY_CLASS}-rect`);
  assert.equal(rect.getAttribute('width'), '0');
  assert.equal(rect.getAttribute('height'), '0');
  fire(h, h.stage, 'pointerup', { x: 250, y: 180, id: 2 });
  await tick();
  assert.equal(h.outcome.settled, false);
  assert.equal(h.boxCalls.length, 0);
  fire(h, h.stage, 'pointerup', { x: 130, y: 90 });
  await tick();
  assert.equal(h.boxCalls.length, 1);
  assert.deepEqual(h.boxCalls[0].b, { x: 110, y: 60 });
});

test('pointercancel drops the draft without resolving', async () => {
  const h = harness();
  fire(h, h.stage, 'pointerdown', { x: 30, y: 40 });
  fire(h, h.stage, 'pointermove', { x: 130, y: 90 });
  fire(h, h.stage, 'pointercancel', { x: 130, y: 90 });
  await tick();
  assert.equal(h.outcome.settled, false);
  assert.equal(h.boxCalls.length, 0);
  assert.equal(h.q(`.${OVERLAY_CLASS}-rect`).style.display, 'none');
  fire(h, h.stage, 'pointerdown', { x: 30, y: 40 });
  fire(h, h.stage, 'pointerup', { x: 130, y: 90 });
  await tick();
  assert.equal(h.boxCalls.length, 1);
  assert.equal(h.outcome.value.kind, 'region');
});

test('a non-primary mouse button does not start a drag', async () => {
  const h = harness();
  fire(h, h.stage, 'pointerdown', { x: 30, y: 40, button: 2 });
  fire(h, h.stage, 'pointermove', { x: 130, y: 90, button: 2 });
  fire(h, h.stage, 'pointerup', { x: 130, y: 90, button: 2 });
  await tick();
  assert.equal(h.outcome.settled, false);
  assert.equal(h.boxCalls.length, 0);
  assert.equal(h.q(`.${OVERLAY_CLASS}-rect`).style.display, 'none');
});

// ── House rules ────────────────────────────────────────────────────────────

test('builds every node without innerHTML', () => {
  assert.equal(/innerHTML|outerHTML|insertAdjacentHTML/.test(source), false);
});

test('viewCapture.css carries the appended overlay block', () => {
  const at = css.lastIndexOf(`.${OVERLAY_CLASS} {`);
  assert.ok(at > 0, 'the overlay block is appended');
  const block = css.slice(at);
  for (const rule of [
    'position: fixed',
    'inset: 0',
    'z-index: 2100',
    'rgba(0, 0, 0, 0.55)',
    'position: absolute',
    'cursor: crosshair',
    'touch-action: none',
    'user-select: none',
    'pointer-events: none',
    'stroke: #36bfff',
    'stroke-width: 2',
    'rgba(54, 191, 255, 0.12)',
    'env(safe-area-inset-top)',
    'min-height: 44px',
    "aria-pressed='true'",
    '@media (max-width: 767.98px)',
  ]) {
    assert.ok(block.includes(rule), `the block has ${rule}`);
  }
});
