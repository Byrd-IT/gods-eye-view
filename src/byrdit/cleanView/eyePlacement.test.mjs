import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  EYE_DRAG_THRESHOLD_PX,
  EYE_EDGE_MARGIN_PX,
  EYE_LONG_PRESS_MS,
  EYE_PLACEMENT_STORAGE_KEY,
  anchorFromPosition,
  bindEyePlacement,
  clampEyePosition,
  clearEyePlacement,
  isDragMove,
  positionFromAnchor,
  readEyePlacement,
  writeEyePlacement,
} from './eyePlacement.js';
import { bindCleanViewEye } from '../../ui/cleanViewEye.js';

const ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../../..',
);
const SIZE = { width: 44, height: 44 };

function fakeStorage(initial = {}) {
  const map = new Map(Object.entries(initial));
  return {
    map,
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => map.set(k, String(v)),
    removeItem: (k) => map.delete(k),
  };
}

const blockedStorage = {
  getItem() {
    throw new Error('blocked');
  },
  setItem() {
    throw new Error('blocked');
  },
  removeItem() {
    throw new Error('blocked');
  },
};

function fakeTimers() {
  let now = 0;
  let nextId = 1;
  const pending = new Map();
  return {
    now: () => now,
    setTimeout(fn, ms) {
      const id = nextId++;
      pending.set(id, { fn, at: now + ms });
      return id;
    },
    clearTimeout(id) {
      pending.delete(id);
    },
    advance(ms) {
      now += ms;
      for (const [id, t] of [...pending])
        if (t.at <= now) {
          pending.delete(id);
          t.fn();
        }
    },
  };
}

class FakeStyle {
  constructor() {
    this.props = new Map();
  }
  removeProperty(name) {
    this.props.delete(name);
  }
}
for (const side of ['left', 'top', 'right', 'bottom'])
  Object.defineProperty(FakeStyle.prototype, side, {
    get() {
      return this.props.get(side) ?? '';
    },
    set(v) {
      this.props.set(side, v);
    },
  });

/** A 44 px eye whose CSS default spot is (defaultLeft, defaultTop). */
class FakeButton extends EventTarget {
  constructor(win, defaultLeft, defaultTop) {
    super();
    this.win = win;
    this.defaultLeft = defaultLeft;
    this.defaultTop = defaultTop;
    this.style = new FakeStyle();
    this.attributes = new Map();
    this.offsetWidth = 44;
    this.offsetHeight = 44;
    this.captured = [];
    this.held = new Set(); // pointers the test says are still captured
    this.icon = { tagName: 'SPAN', className: 'clean-view-eye-icon' };
    this.clicks = 0;
    // The shell's own click (toggleCleanView) on the button itself.
    this.addEventListener('click', () => this.clicks++);
  }
  getBoundingClientRect() {
    const left = this.style.left
      ? parseFloat(this.style.left)
      : this.defaultLeft;
    const top = this.style.top ? parseFloat(this.style.top) : this.defaultTop;
    return { left, top, width: 44, height: 44 };
  }
  setPointerCapture(id) {
    this.captured.push(id);
  }
  hasPointerCapture(id) {
    return this.held.has(id);
  }
  contains(node) {
    return node === this || node === this.icon;
  }
  setAttribute(n, v) {
    this.attributes.set(n, String(v));
  }
  getAttribute(n) {
    return this.attributes.has(n) ? this.attributes.get(n) : null;
  }
  removeAttribute(n) {
    this.attributes.delete(n);
  }
}

class FakeWindow extends EventTarget {
  constructor(width, height) {
    super();
    this.innerWidth = width;
    this.innerHeight = height;
  }
}

function pointer(type, props = {}) {
  const event = new Event(type, { bubbles: true, cancelable: true });
  Object.assign(event, {
    pointerId: 1,
    pointerType: 'mouse',
    button: 0,
    clientX: 0,
    clientY: 0,
    ...props,
  });
  return event;
}

/**
 * A click as the browser sends it: through the window's capture first. The
 * target is the eye's icon span, as in the real DOM (the hit-tested element).
 */
function click(win, button, target = button.icon, detail = 1) {
  const event = new Event('click', { bubbles: true, cancelable: true });
  Object.defineProperty(event, 'target', { value: target });
  Object.defineProperty(event, 'detail', { value: detail });
  let stopped = false;
  event.stopImmediatePropagation = () => {
    stopped = true;
  };
  win.dispatchEvent(event); // the capture listener lives on the window
  if (!stopped) button.dispatchEvent(new Event('click'));
  return !stopped;
}

function setup({ storage = fakeStorage(), w = 1600, h = 900 } = {}) {
  const timers = fakeTimers();
  const win = new FakeWindow(w, h);
  const button = new FakeButton(win, w - 56, 78);
  const placement = bindEyePlacement({
    button,
    windowRef: win,
    storage,
    timers,
    now: timers.now,
  });
  return { timers, win, button, placement, storage };
}

function drag(button, from, to, steps = 4, props = {}) {
  button.dispatchEvent(
    pointer('pointerdown', { clientX: from[0], clientY: from[1], ...props }),
  );
  const moves = [];
  for (let i = 1; i <= steps; i++) {
    const e = pointer('pointermove', {
      clientX: from[0] + ((to[0] - from[0]) * i) / steps,
      clientY: from[1] + ((to[1] - from[1]) * i) / steps,
      ...props,
    });
    button.dispatchEvent(e);
    moves.push(e);
  }
  const up = pointer('pointerup', { clientX: to[0], clientY: to[1], ...props });
  button.dispatchEvent(up);
  return { moves, up };
}

// ── pure helpers ─────────────────────────────────────────────────────────

test('drag threshold: a small wobble is a click, a real move is a drag', () => {
  assert.equal(EYE_DRAG_THRESHOLD_PX, 8);
  assert.equal(isDragMove(0, 0), false);
  assert.equal(isDragMove(5, 5), false); // 7.1 px
  assert.equal(isDragMove(7, 0), false);
  assert.equal(isDragMove(8, 0), true);
  assert.equal(isDragMove(-6, -6), true); // 8.5 px
  assert.equal(isDragMove(NaN, undefined), false);
});

test('clamp keeps the whole eye inside the window', () => {
  const view = { width: 400, height: 800 };
  const m = EYE_EDGE_MARGIN_PX;
  assert.deepEqual(clampEyePosition({ left: 100, top: 200 }, SIZE, view), {
    left: 100,
    top: 200,
  });
  assert.deepEqual(clampEyePosition({ left: 999, top: 9999 }, SIZE, view), {
    left: 400 - 44 - m,
    top: 800 - 44 - m,
  });
  assert.deepEqual(clampEyePosition({ left: -50, top: -1 }, SIZE, view), {
    left: m,
    top: m,
  });
  assert.deepEqual(clampEyePosition({ left: NaN, top: null }, SIZE, view), {
    left: m,
    top: m,
  });
  // a window smaller than the eye still pins it to the top-left margin
  assert.deepEqual(
    clampEyePosition({ left: 30, top: 30 }, SIZE, { width: 20, height: 20 }),
    { left: m, top: m },
  );
});

test('anchors: measured from the nearest edges, so a corner stays a corner', () => {
  const big = { width: 1600, height: 900 };
  const a = anchorFromPosition({ left: 1500, top: 800 }, SIZE, big);
  assert.deepEqual(a, { h: 'right', x: 56, v: 'bottom', y: 56 });
  const b = anchorFromPosition({ left: 20, top: 30 }, SIZE, big);
  assert.deepEqual(b, { h: 'left', x: 20, v: 'top', y: 30 });
  // the same bottom-right spot on a phone, 56 px in from both edges
  assert.deepEqual(positionFromAnchor(a, SIZE, { width: 390, height: 844 }), {
    left: 390 - 44 - 56,
    top: 844 - 44 - 56,
  });
  // an anchor too far in for a small window is clamped back on screen
  const far = { h: 'left', x: 1400, v: 'top', y: 850 };
  assert.deepEqual(positionFromAnchor(far, SIZE, { width: 360, height: 640 }), {
    left: 360 - 44 - EYE_EDGE_MARGIN_PX,
    top: 640 - 44 - EYE_EDGE_MARGIN_PX,
  });
});

test('persistence: fork-owned key, broken or blocked storage gives no spot', () => {
  assert.equal(EYE_PLACEMENT_STORAGE_KEY, 'gev.cleanViewEye.position');
  assert.doesNotMatch(EYE_PLACEMENT_STORAGE_KEY, /^godsEyeView\./);
  const s = fakeStorage();
  assert.equal(readEyePlacement(s), null);
  assert.equal(writeEyePlacement(s, { h: 'left', x: 9, v: 'top', y: 7 }), true);
  assert.deepEqual(JSON.parse(s.getItem(EYE_PLACEMENT_STORAGE_KEY)), {
    h: 'left',
    x: 9,
    v: 'top',
    y: 7,
  });
  assert.deepEqual(readEyePlacement(s), { h: 'left', x: 9, v: 'top', y: 7 });
  clearEyePlacement(s);
  assert.equal(readEyePlacement(s), null);
  for (const raw of [
    '{',
    '[]',
    '"x"',
    '{"h":"up","x":1,"v":"top","y":1}',
    '{"h":"left","x":"1","v":"top","y":1}',
  ])
    assert.equal(
      readEyePlacement(fakeStorage({ [EYE_PLACEMENT_STORAGE_KEY]: raw })),
      null,
      raw,
    );
  assert.equal(readEyePlacement(blockedStorage), null);
  assert.equal(
    writeEyePlacement(null, { h: 'left', x: 1, v: 'top', y: 1 }),
    false,
  );
  assert.equal(
    writeEyePlacement(blockedStorage, { h: 'left', x: 1, v: 'top', y: 1 }),
    false,
  );
  assert.doesNotThrow(() => clearEyePlacement(blockedStorage));
  assert.equal(readEyePlacement(null), null);
});

// ── the binder ───────────────────────────────────────────────────────────

test('a plain click (or a wobble under the threshold) still toggles and moves nothing', () => {
  const { win, button, storage } = setup();
  drag(button, [1566, 100], [1569, 104], 2); // 5 px
  assert.equal(click(win, button), true);
  assert.equal(button.clicks, 1);
  assert.equal(button.style.left, '');
  assert.equal(button.getAttribute('data-moved'), null);
  assert.equal(storage.getItem(EYE_PLACEMENT_STORAGE_KEY), null);
  // a keyboard click (no pointer at all) is untouched too
  assert.equal(click(win, button), true);
  assert.equal(button.clicks, 2);
});

test('a drag moves the eye, remembers it and eats the click that follows', () => {
  const { win, button, storage, timers } = setup();
  const { moves, up } = drag(button, [1566, 100], [866, 500]);
  assert.equal(button.style.left, `${1544 - 700}px`);
  assert.equal(button.style.top, `${78 + 400}px`);
  assert.equal(button.style.right, 'auto');
  assert.equal(button.style.bottom, 'auto');
  assert.equal(button.getAttribute('data-moved'), 'true');
  assert.equal(
    button.getAttribute('data-dragging'),
    null,
    'cleared on release',
  );
  assert.deepEqual(button.captured, [1]);
  // the map underneath never sees the drag
  const dragMoves = moves.filter((e) => e.defaultPrevented);
  assert.ok(dragMoves.length >= 3);
  assert.ok(dragMoves.every((e) => e.cancelBubble));
  assert.equal(up.cancelBubble, true);
  assert.deepEqual(readEyePlacement(storage), {
    h: 'right',
    x: 1600 - 844 - 44,
    v: 'bottom',
    y: 900 - 478 - 44,
  });
  // the click the browser sends after the release does not toggle
  assert.equal(click(win, button), false);
  assert.equal(button.clicks, 0);
  // the next real click does
  timers.advance(700);
  assert.equal(click(win, button), true);
  assert.equal(button.clicks, 1);
});

test('dragging is clamped: the eye cannot be pushed off screen', () => {
  const { button, storage } = setup();
  drag(button, [1566, 100], [3000, -400]);
  assert.equal(button.style.left, `${1600 - 44 - EYE_EDGE_MARGIN_PX}px`);
  assert.equal(button.style.top, `${EYE_EDGE_MARGIN_PX}px`);
  assert.deepEqual(readEyePlacement(storage), {
    h: 'right',
    x: EYE_EDGE_MARGIN_PX,
    v: 'top',
    y: EYE_EDGE_MARGIN_PX,
  });
});

test('touch drags work the same way', () => {
  const { win, button, storage } = setup({ w: 390, h: 844 });
  drag(button, [356, 172], [60, 400], 4, { pointerType: 'touch' });
  assert.ok(readEyePlacement(storage));
  assert.equal(click(win, button), false);
});

test('a remembered spot is restored on load and clamped on resize / rotation', () => {
  const storage = fakeStorage({
    [EYE_PLACEMENT_STORAGE_KEY]: JSON.stringify({
      h: 'left',
      x: 700,
      v: 'bottom',
      y: 30,
    }),
  });
  const { win, button } = setup({ storage });
  assert.equal(button.style.left, '700px');
  assert.equal(button.style.top, `${900 - 44 - 30}px`);
  win.innerWidth = 390;
  win.innerHeight = 844;
  win.dispatchEvent(new Event('resize'));
  assert.equal(button.style.left, `${390 - 44 - EYE_EDGE_MARGIN_PX}px`);
  assert.equal(button.style.top, `${844 - 44 - 30}px`);
  win.innerWidth = 844;
  win.innerHeight = 390;
  win.dispatchEvent(new Event('orientationchange'));
  assert.equal(button.style.left, '700px');
  assert.equal(button.style.top, `${390 - 44 - 30}px`);
  // nothing stored: the CSS default spot, no inline position
  const plain = setup();
  assert.equal(plain.button.style.left, '');
  assert.equal(plain.button.getAttribute('data-moved'), null);
});

test('long-press puts the eye back on its default spot without toggling', () => {
  const { win, button, storage, timers } = setup();
  drag(button, [1566, 100], [800, 400]);
  timers.advance(700);
  assert.ok(readEyePlacement(storage));
  button.dispatchEvent(
    pointer('pointerdown', {
      clientX: 822,
      clientY: 400,
      pointerType: 'touch',
    }),
  );
  const menu = new Event('contextmenu', { cancelable: true });
  button.dispatchEvent(menu);
  assert.equal(menu.defaultPrevented, true, 'no touch callout / context menu');
  timers.advance(EYE_LONG_PRESS_MS);
  // still under the finger until the release, so the release's click is the
  // eye's (and swallowed), never the dock's or the chat's underneath
  assert.equal(button.style.left, '778px');
  assert.equal(button.getAttribute('data-reset-pending'), 'true');
  button.dispatchEvent(
    pointer('pointermove', {
      clientX: 900,
      clientY: 500,
      pointerType: 'touch',
    }),
  );
  assert.equal(button.style.left, '778px', 'no drag once the reset is armed');
  button.dispatchEvent(
    pointer('pointerup', { clientX: 822, clientY: 400, pointerType: 'touch' }),
  );
  assert.equal(button.getAttribute('data-reset-pending'), null);
  assert.equal(readEyePlacement(storage), null);
  assert.equal(button.style.left, '');
  assert.equal(button.style.right, '');
  assert.equal(button.getAttribute('data-moved'), null);
  assert.equal(click(win, button), false, 'the release is not a toggle');
  assert.equal(button.clicks, 0);
});

test('a short press does not reset, and a drag cancels the long-press', () => {
  const { button, storage, timers } = setup();
  drag(button, [1566, 100], [800, 400]);
  timers.advance(700);
  button.dispatchEvent(pointer('pointerdown', { clientX: 822, clientY: 400 }));
  timers.advance(200);
  button.dispatchEvent(pointer('pointerup', { clientX: 822, clientY: 400 }));
  timers.advance(EYE_LONG_PRESS_MS);
  assert.ok(readEyePlacement(storage), 'short press kept the spot');
  button.dispatchEvent(pointer('pointerdown', { clientX: 822, clientY: 400 }));
  button.dispatchEvent(pointer('pointermove', { clientX: 900, clientY: 400 }));
  timers.advance(EYE_LONG_PRESS_MS + 50);
  button.dispatchEvent(pointer('pointerup', { clientX: 900, clientY: 400 }));
  assert.ok(readEyePlacement(storage), 'a held drag is not a reset');
});

test('a mouse long-press resets too; a double-click is just two toggles', () => {
  const { win, button, storage, timers } = setup();
  drag(button, [1566, 100], [800, 400]);
  timers.advance(700);
  button.dispatchEvent(new Event('dblclick'));
  assert.ok(
    readEyePlacement(storage),
    'no double-click reset (it would flash every panel)',
  );
  button.dispatchEvent(pointer('pointerdown', { clientX: 800, clientY: 400 }));
  timers.advance(EYE_LONG_PRESS_MS);
  button.dispatchEvent(pointer('pointerup', { clientX: 800, clientY: 400 }));
  assert.equal(readEyePlacement(storage), null);
  assert.equal(button.style.left, '');
  assert.equal(click(win, button), false);
  assert.equal(button.clicks, 0);
});

test('a drag whose click never arrives does not eat the next tap', () => {
  const { win, button, timers } = setup({ w: 390, h: 844 });
  drag(button, [356, 172], [100, 400], 4, { pointerType: 'touch' });
  // no click came for that drag; 250 ms later a plain tap
  timers.advance(250);
  button.dispatchEvent(
    pointer('pointerdown', {
      clientX: 120,
      clientY: 420,
      pointerType: 'touch',
    }),
  );
  button.dispatchEvent(
    pointer('pointerup', { clientX: 121, clientY: 421, pointerType: 'touch' }),
  );
  assert.equal(click(win, button), true);
  assert.equal(button.clicks, 1);
});

test('a keyboard click right after a drag still toggles', () => {
  const { win, button } = setup();
  drag(button, [1566, 100], [800, 400]);
  assert.equal(click(win, button, button.icon, 0), true); // Enter / Space
  assert.equal(button.clicks, 1);
});

test('a press whose release never reached the eye does not latch', () => {
  const { win, button, storage } = setup();
  // pointerdown, then the release is lost (no pointerup / cancel arrives)
  button.dispatchEvent(pointer('pointerdown', { clientX: 1566, clientY: 100 }));
  // a fresh press later starts from where the eye really is
  drag(button, [1566, 100], [1066, 300]);
  assert.equal(button.style.left, `${1544 - 500}px`);
  assert.equal(button.style.top, `${78 + 200}px`);
  assert.ok(readEyePlacement(storage));
  assert.equal(click(win, button), false);
});

test('a second finger is ignored while the first still holds the eye', () => {
  const { button } = setup({ w: 390, h: 844 });
  button.dispatchEvent(
    pointer('pointerdown', {
      pointerType: 'touch',
      clientX: 356,
      clientY: 172,
    }),
  );
  button.held.add(1);
  button.dispatchEvent(
    pointer('pointerdown', {
      pointerId: 2,
      pointerType: 'touch',
      clientX: 300,
      clientY: 300,
    }),
  );
  button.dispatchEvent(
    pointer('pointermove', {
      pointerType: 'touch',
      clientX: 200,
      clientY: 400,
    }),
  );
  assert.equal(
    button.style.left,
    `${334 - 156}px`,
    'the first finger still drags',
  );
});

test('destroy during an armed long-press leaves no marker behind', () => {
  const { button, placement, timers } = setup();
  button.dispatchEvent(pointer('pointerdown', { clientX: 1566, clientY: 100 }));
  timers.advance(EYE_LONG_PRESS_MS);
  assert.equal(button.getAttribute('data-reset-pending'), 'true');
  placement.destroy();
  assert.equal(button.getAttribute('data-reset-pending'), null);
});

test('clicks elsewhere are never swallowed, even right after a drag', () => {
  const { win, button } = setup();
  drag(button, [1566, 100], [800, 400]);
  const other = { tagName: 'INPUT' };
  assert.equal(click(win, button, other), true);
  // the eye's own click is still the one eaten
  assert.equal(click(win, button), false);
});

test('a right-click or a second finger never starts a drag', () => {
  const { button, storage } = setup();
  button.dispatchEvent(
    pointer('pointerdown', { button: 2, clientX: 1566, clientY: 100 }),
  );
  button.dispatchEvent(
    pointer('pointermove', { button: 2, clientX: 900, clientY: 300 }),
  );
  button.dispatchEvent(
    pointer('pointerup', { button: 2, clientX: 900, clientY: 300 }),
  );
  assert.equal(button.style.left, '');
  button.dispatchEvent(
    pointer('pointerdown', {
      pointerType: 'touch',
      clientX: 1566,
      clientY: 100,
    }),
  );
  button.dispatchEvent(
    pointer('pointermove', {
      pointerId: 2,
      pointerType: 'touch',
      clientX: 900,
      clientY: 300,
    }),
  );
  assert.equal(button.style.left, '');
  button.dispatchEvent(pointer('pointercancel', { pointerType: 'touch' }));
  assert.equal(readEyePlacement(storage), null);
});

test('blocked storage: the eye still drags, it just is not remembered', () => {
  const { win, button } = setup({ storage: blockedStorage });
  drag(button, [1566, 100], [800, 400]);
  assert.equal(button.style.left, `${1544 - 766}px`);
  assert.equal(click(win, button), false);
  win.dispatchEvent(new Event('resize'));
  assert.equal(button.style.left, '778px', 'a resize keeps the dragged spot');
  assert.equal(button.style.top, '378px');
});

test('destroy removes every listener', () => {
  const { win, button, placement, storage } = setup();
  placement.destroy();
  drag(button, [1566, 100], [800, 400]);
  assert.equal(button.style.left, '');
  assert.equal(readEyePlacement(storage), null);
  win.dispatchEvent(new Event('resize'));
  assert.equal(click(win, button), true);
});

test('a custom storageKey keeps another button’s spot apart from the eye’s', () => {
  const storage = fakeStorage();
  const key = 'gev.dockShrink.searchButton.position';
  const anchor = { h: 'left', x: 120, v: 'top', y: 300 };
  assert.equal(writeEyePlacement(storage, anchor, key), true);
  assert.deepEqual(readEyePlacement(storage, key), anchor);
  // The eye's own key is untouched by a write under another key…
  assert.equal(readEyePlacement(storage), null);
  // …and the default argument still means the eye's key.
  writeEyePlacement(storage, { h: 'right', x: 10, v: 'bottom', y: 20 });
  assert.deepEqual(readEyePlacement(storage), {
    h: 'right',
    x: 10,
    v: 'bottom',
    y: 20,
  });
  assert.deepEqual(readEyePlacement(storage, key), anchor);
  // Clearing one key leaves the other alone.
  clearEyePlacement(storage, key);
  assert.equal(readEyePlacement(storage, key), null);
  assert.deepEqual(readEyePlacement(storage), {
    h: 'right',
    x: 10,
    v: 'bottom',
    y: 20,
  });
  clearEyePlacement(storage);
  assert.equal(readEyePlacement(storage), null);
});

test('bindCleanViewEye wires the placement to the window of its document', () => {
  const timers = fakeTimers();
  const win = new FakeWindow(1600, 900);
  const storage = fakeStorage();
  Object.defineProperty(win, 'localStorage', { get: () => storage });
  const documentRef = new EventTarget();
  documentRef.defaultView = win;
  const button = new FakeButton(win, 1544, 78);
  const eye = bindCleanViewEye({ button, documentRef, timers });
  drag(button, [1566, 100], [800, 400]);
  const stored = readEyePlacement(storage);
  assert.deepEqual(stored, { h: 'left', x: 778, v: 'top', y: 378 });
  eye.destroy();
  timers.advance(700);
  drag(button, [822, 400], [100, 100]);
  assert.deepEqual(readEyePlacement(storage), stored, 'unbound on destroy');
  // no window (unit fakes, SSR): the eye binds without placement
  assert.doesNotThrow(() =>
    bindCleanViewEye({ button, documentRef: new EventTarget() }).destroy(),
  );
});

// ── styles: default spots and drag affordances ───────────────────────────

const own = fs.readFileSync(
  path.join(ROOT, 'src/byrdit/cleanView/cleanView.css'),
  'utf8',
);
const block = (media, selector) => {
  const at = own.indexOf(media);
  assert.ok(at >= 0, media);
  const rest = own.slice(at + media.length);
  const from = rest.indexOf(selector + ' {');
  assert.ok(from >= 0, selector);
  return rest.slice(from, rest.indexOf('}', from));
};

test('styles: the eye takes pointer events itself (no pan, zoom, selection, callout)', () => {
  const m = own.match(/\n#clean-view-eye \{([^}]*)\}/);
  assert.ok(m, 'fork #clean-view-eye rule');
  assert.match(m[1], /touch-action: none/);
  assert.match(m[1], /user-select: none/);
  assert.match(m[1], /-webkit-touch-callout: none/);
  assert.match(
    own,
    /#clean-view-eye\[data-dragging='true'\] \{[^}]*cursor: grabbing/,
  );
  // same selector as upstream's touch-action: manipulation in controls.css,
  // so the fork sheet must load after it
  const app = fs.readFileSync(path.join(ROOT, 'style.css'), 'utf8');
  const controls = app.indexOf("@import './src/ui/styles/controls.css';");
  const fork = app.indexOf("@import './src/byrdit/cleanView/cleanView.css';");
  assert.ok(
    controls >= 0 && fork > controls,
    'cleanView.css after controls.css',
  );
});

test('styles: phone defaults sit off the search dock and the top row', () => {
  const portrait = block(
    '@media (max-width: 720px) and (min-height: 521px) {',
    'body.mobile-shell #clean-view-eye',
  );
  assert.match(
    portrait,
    /top: calc\(env\(safe-area-inset-top, 0px\) \+ 150px\)/,
  );
  assert.match(portrait, /bottom: auto/);
  assert.doesNotMatch(portrait, /mobile-tab-space/);
  const landscape = block(
    '@media (max-width: 720px) and (max-height: 520px) {',
    'body.mobile-shell #clean-view-eye',
  );
  assert.match(
    landscape,
    /top: calc\(env\(safe-area-inset-top, 0px\) \+ 62px\)/,
  );
  assert.match(landscape, /right: auto/);
  assert.match(landscape, /left: max\(12px/);
  // wide screens keep the top-right corner
  assert.match(
    block(
      '@media (min-width: 901px) and (min-height: 521px) {',
      '#clean-view-eye',
    ),
    /top: max\(78px/,
  );
});
