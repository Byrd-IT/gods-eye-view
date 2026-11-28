// What a capture hides for its clean copy, and that it all comes back.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createCleanViewRegistry, hideDrawSets } from './cleanView.js';

test('hideDrawSets hides the shown sets and gives each its own show back', () => {
  const a = { show: true };
  const b = { show: false };
  const c = { show: true };
  const undo = hideDrawSets([a, b, null, c]);
  assert.equal(a.show, false);
  assert.equal(b.show, false);
  assert.equal(c.show, false);
  undo();
  assert.equal(a.show, true);
  assert.equal(b.show, false, 'a set the user had hidden stays hidden');
  assert.equal(c.show, true);
  assert.equal(hideDrawSets([b]), null, 'nothing shown: nothing to undo');
  assert.equal(hideDrawSets([]), null);
});

test('hideAll asks every hider, restore undoes them all once, newest first', () => {
  const registry = createCleanViewRegistry();
  const order = [];
  registry.register('first', () => {
    order.push('hide first');
    return () => order.push('show first');
  });
  registry.register('nothing-on-screen', () => null);
  registry.register('broken', () => {
    throw new Error('boom');
  });
  registry.register('second', () => {
    order.push('hide second');
    return () => {
      order.push('show second');
      throw new Error('a failing undo must not stop the rest');
    };
  });
  const hidden = registry.hideAll();
  assert.deepEqual(hidden.hidden, ['first', 'second']);
  hidden.restore();
  hidden.restore();
  assert.deepEqual(order, ['hide first', 'hide second', 'show second', 'show first']);
});

test('unregister removes only its own hider', () => {
  const registry = createCleanViewRegistry();
  const off = registry.register('x', () => () => {});
  registry.register('x', () => () => {});
  off();
  assert.deepEqual(registry.hideAll().hidden, ['x'], 'the newer one stays');
  assert.equal(typeof registry.register('', () => {}), 'function');
  assert.deepEqual(createCleanViewRegistry().hideAll().hidden, []);
});
