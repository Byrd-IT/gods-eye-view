import assert from 'node:assert/strict';
import test from 'node:test';
import {
  bindBoxDragGuard,
  isBoxToolArmed,
  RELEASE_DELAY_MS,
  RELEASE_FRAMES,
} from './boxDragGuard.js';

function rig({ classes = [], shape = null } = {}) {
  const bodyClasses = new Set(classes);
  const doc = {
    body: { classList: { contains: (n) => bodyClasses.has(n) } },
    querySelector: (selector) => {
      assert.equal(
        selector,
        '#draw-mode-row [role="radio"][aria-checked="true"]',
      );
      return shape
        ? { getAttribute: (a) => (a === 'data-shape' ? shape : null) }
        : null;
    },
  };
  const listeners = new Map();
  const win = {
    addEventListener: (n, fn) => listeners.set(n, fn),
    removeEventListener: (n) => listeners.delete(n),
  };
  const timers = [];
  const holds = { taken: 0, returned: 0 };
  const input = {
    suspendCamera: () => {
      holds.taken += 1;
      return () => {
        holds.returned += 1;
      };
    },
  };
  let renders = 0;
  const frameListeners = new Set();
  const canvas = { tagName: 'CANVAS' };
  const guard = bindBoxDragGuard({
    viewer: {
      canvas,
      scene: {
        requestRender: () => (renders += 1),
        postRender: {
          addEventListener: (fn) => {
            frameListeners.add(fn);
            return () => frameListeners.delete(fn);
          },
        },
      },
    },
    documentRef: doc,
    windowRef: win,
    input,
    setTimer: (fn, ms) => timers.push({ fn, ms }) - 1,
    clearTimer: (id) => {
      if (timers[id]) timers[id].fn = null;
    },
  });
  const fire = (n, e = {}) => listeners.get(n)?.(e);
  const press = (e = {}) =>
    fire('pointerdown', {
      target: canvas,
      button: 0,
      pointerType: 'mouse',
      isPrimary: true,
      ...e,
    });
  const runTimers = () => timers.splice(0).forEach((t) => t.fn?.());
  const frame = () => [...frameListeners].forEach((fn) => fn());
  return {
    frame,
    canvas,
    frameListeners,
    guard,
    holds,
    fire,
    press,
    runTimers,
    timers,
    bodyClasses,
    renders: () => renders,
    listeners,
  };
}

test('isBoxToolArmed: box classes, and Draw only in a drag shape', () => {
  const doc = (classes, shape) => ({
    body: { classList: { contains: (n) => classes.includes(n) } },
    querySelector: (selector) => {
      assert.equal(
        selector,
        '#draw-mode-row [role="radio"][aria-checked="true"]',
      );
      return shape
        ? { getAttribute: (a) => (a === 'data-shape' ? shape : null) }
        : null;
    },
  });
  assert.equal(isBoxToolArmed(doc(['gev-drone-box'])), true);
  assert.equal(isBoxToolArmed(doc(['gev-imagery-box'])), true);
  assert.equal(isBoxToolArmed(doc(['gev-drawing'], 'rect')), true);
  assert.equal(isBoxToolArmed(doc(['gev-drawing'], 'free')), true);
  assert.equal(isBoxToolArmed(doc(['gev-drawing'], 'area')), false);
  assert.equal(isBoxToolArmed(doc(['gev-drawing'], 'line')), false);
  assert.equal(isBoxToolArmed(doc([], 'rect')), false);
  assert.equal(isBoxToolArmed(null), false);
});

test('a press on the map with a box tool armed takes a hold before the map reacts', () => {
  const r = rig({ classes: ['gev-drone-box'] });
  r.press();
  assert.equal(r.holds.taken, 1);
  assert.equal(r.guard.held(), true);
});

test('unarmed, click-shape, non-canvas, secondary-button and second-finger presses take no hold', () => {
  const unarmed = rig();
  unarmed.press();
  assert.equal(unarmed.holds.taken, 0);
  const area = rig({ classes: ['gev-drawing'], shape: 'area' });
  area.press();
  assert.equal(area.holds.taken, 0);
  const armed = rig({ classes: ['gev-drawing'], shape: 'rect' });
  armed.press({ target: { tagName: 'BUTTON' } });
  armed.press({ button: 2 });
  armed.press({ pointerType: 'touch', isPrimary: false });
  assert.equal(armed.holds.taken, 0);
  armed.press({ pointerType: 'touch', button: 0 });
  assert.equal(armed.holds.taken, 1);
});

test('the hold is given back only after frames have drawn, with the timer as a cap', () => {
  const r = rig({ classes: ['gev-imagery-box'] });
  r.press();
  r.fire('pointerup');
  assert.equal(r.holds.returned, 0);
  assert.equal(r.timers[0].ms, RELEASE_DELAY_MS);
  assert.equal(r.renders(), 1);
  // No frame has run yet: nothing is handed back, however late the clock is.
  for (let i = 0; i < RELEASE_FRAMES - 1; i++) {
    r.frame();
    assert.equal(r.holds.returned, 0);
  }
  r.frame();
  assert.equal(r.holds.returned, 1);
  assert.equal(r.guard.held(), false);
  assert.equal(r.frameListeners.size, 0);

  const stalled = rig({ classes: ['gev-imagery-box'] });
  stalled.press();
  stalled.fire('pointerup');
  stalled.runTimers();
  assert.equal(stalled.holds.returned, 1);
  assert.equal(stalled.frameListeners.size, 0);
});

test('a new press during the tail keeps one hold; cancel and touch end also release', () => {
  const r = rig({ classes: ['gev-drone-box'] });
  r.press();
  r.fire('pointerup');
  r.press();
  r.runTimers();
  r.frame();
  r.frame();
  assert.equal(r.holds.taken, 1);
  assert.equal(r.holds.returned, 0);
  r.fire('touchcancel', { type: 'touchcancel', touches: [] });
  r.runTimers();
  assert.equal(r.holds.returned, 1);
});

test('destroy returns the hold and removes the listeners', () => {
  const r = rig({ classes: ['gev-drone-box'] });
  r.press();
  r.guard.destroy();
  assert.equal(r.holds.returned, 1);
  assert.equal(r.listeners.size, 0);
  r.guard.destroy();
  assert.equal(r.holds.returned, 1);
});

test('a hold that throws on return or on take does not break the page', () => {
  const r = rig({ classes: ['gev-drone-box'] });
  r.press();
  r.guard.destroy();
  let down;
  const bad = bindBoxDragGuard({
    viewer: {},
    documentRef: {
      body: { classList: { contains: (n) => n === 'gev-drone-box' } },
    },
    windowRef: {
      addEventListener: (n, fn) => n === 'pointerdown' && (down = fn),
      removeEventListener() {},
    },
    input: {
      suspendCamera: () => {
        throw new Error('x');
      },
    },
  });
  assert.doesNotThrow(() =>
    down({ target: { tagName: 'CANVAS' }, button: 0, pointerType: 'mouse' }),
  );
  assert.equal(bad.held(), false);
  assert.doesNotThrow(() => bad.destroy());
});

test('a second finger lifting while the first is down keeps the hold', () => {
  const r = rig({ classes: ['gev-drone-box'] });
  r.press({ pointerType: 'touch', pointerId: 1 });
  r.fire('pointerup', { type: 'pointerup', pointerId: 2 });
  r.fire('touchend', { type: 'touchend', touches: [{}] });
  assert.equal(r.timers.length, 0);
  r.fire('pointerup', { type: 'pointerup', pointerId: 1 });
  r.fire('touchend', { type: 'touchend', touches: [] });
  r.runTimers();
  assert.equal(r.holds.returned, 1);
});

test('a press on another canvas, or on a panel after a stuck hold, never keeps the map held', () => {
  const r = rig({ classes: ['gev-drone-box'] });
  r.press({ target: { tagName: 'CANVAS' } });
  assert.equal(r.holds.taken, 0);
  r.press();
  assert.equal(r.holds.taken, 1);
  r.bodyClasses.delete('gev-drone-box');
  r.fire('pointerdown', {
    target: { tagName: 'BUTTON' },
    button: 0,
    pointerType: 'mouse',
  });
  assert.equal(r.holds.returned, 1);
});

test('a press after the tool disarmed in the tail gives the map back at once', () => {
  const r = rig({ classes: ['gev-drone-box'] });
  r.press({ pointerId: 1 });
  r.fire('pointerup', { type: 'pointerup', pointerId: 1 });
  r.bodyClasses.delete('gev-drone-box');
  r.press({ pointerId: 2 });
  assert.equal(r.holds.returned, 1);
  assert.equal(r.guard.held(), false);
});

test('losing window focus mid-drag gives the map back', () => {
  const r = rig({ classes: ['gev-drone-box'] });
  r.press({ pointerId: 1 });
  assert.equal(r.guard.held(), true);
  r.fire('blur');
  assert.equal(r.holds.returned, 1);
  assert.equal(r.guard.held(), false);
});

test('with no map canvas known no hold is taken', () => {
  let down;
  const none = bindBoxDragGuard({
    viewer: {},
    documentRef: {
      body: { classList: { contains: (n) => n === 'gev-drone-box' } },
    },
    windowRef: {
      addEventListener: (n, fn) => {
        if (n === 'pointerdown') down = fn;
      },
      removeEventListener() {},
    },
    input: { suspendCamera: () => assert.fail('must not hold') },
  });
  down({ target: { tagName: 'CANVAS' }, button: 0, pointerType: 'mouse' });
  assert.equal(none.held(), false);
});
