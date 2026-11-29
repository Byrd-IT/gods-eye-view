import assert from 'node:assert/strict';
import test from 'node:test';
import {
  DOCK_SHRINK_DEFAULT,
  DOCK_SHRINK_STORAGE_KEY,
  readDockShrink,
  writeDockShrink,
} from './dockShrinkState.js';

function fakeStorage(initial = {}) {
  const map = new Map(Object.entries(initial));
  return {
    map,
    getItem: (key) => (map.has(key) ? map.get(key) : null),
    setItem: (key, value) => map.set(key, String(value)),
    removeItem: (key) => map.delete(key),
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

test('the default is both halves expanded, on its own fork key', () => {
  assert.deepEqual({ ...DOCK_SHRINK_DEFAULT }, {
    search: false,
    assistant: false,
  });
  assert.equal(DOCK_SHRINK_STORAGE_KEY, 'gev.dockShrink.state');
  assert.equal(readDockShrink(undefined).search, false);
  assert.equal(readDockShrink(undefined).assistant, false);
  assert.deepEqual(readDockShrink(fakeStorage()), {
    search: false,
    assistant: false,
  });
});

test('the state round-trips through storage', () => {
  const storage = fakeStorage();
  assert.equal(writeDockShrink(storage, { search: true, assistant: false }), true);
  assert.equal(
    storage.map.get(DOCK_SHRINK_STORAGE_KEY),
    '{"search":true,"assistant":false}',
  );
  assert.deepEqual(readDockShrink(storage), {
    search: true,
    assistant: false,
  });
  writeDockShrink(storage, { search: false, assistant: true });
  assert.deepEqual(readDockShrink(storage), {
    search: false,
    assistant: true,
  });
});

test('broken or foreign JSON reads as the default', () => {
  for (const raw of [
    'not json',
    'null',
    '"search"',
    '[]',
    '42',
    '{"search":"yes","assistant":1}',
    '{}',
  ]) {
    assert.deepEqual(
      readDockShrink(
        fakeStorage({ [DOCK_SHRINK_STORAGE_KEY]: raw }),
      ),
      { search: false, assistant: false },
      raw,
    );
  }
});

test('blocked storage never throws and keeps the default', () => {
  assert.deepEqual(readDockShrink(blockedStorage), {
    search: false,
    assistant: false,
  });
  assert.equal(
    writeDockShrink(blockedStorage, { search: true, assistant: true }),
    false,
  );
  // A storage object without its methods is the same as none.
  assert.deepEqual(readDockShrink({}), { search: false, assistant: false });
  assert.equal(writeDockShrink({}, { search: true, assistant: false }), false);
  assert.equal(writeDockShrink(null, { search: true, assistant: false }), false);
});

test('only a stored true shrinks a half', () => {
  assert.deepEqual(
    readDockShrink(
      fakeStorage({ [DOCK_SHRINK_STORAGE_KEY]: '{"search":1,"assistant":"true"}' }),
    ),
    { search: false, assistant: false },
  );
  // Writing normalizes whatever it is handed.
  const storage = fakeStorage();
  writeDockShrink(storage, { search: 'yes', assistant: true });
  assert.equal(
    storage.map.get(DOCK_SHRINK_STORAGE_KEY),
    '{"search":false,"assistant":true}',
  );
});
