import test from 'node:test';
import assert from 'node:assert/strict';
import { claimPrivateFeed, publishClaimedFeed } from './privateFeedClaims.js';

/** The hub contract these guards rely on: settle(id, handle) and destroy(id). */
function fakeHub() {
  const feeds = new Map();
  return {
    settled: [],
    cleared: [],
    settle(id, handle) {
      this.settled.push(handle);
      feeds.set(id, handle);
      return true;
    },
    destroy(id) {
      this.cleared.push(id);
      feeds.set(id, null);
    },
    handle(id) {
      return feeds.get(id) ?? null;
    },
  };
}

const mountHandle = () => {
  const handle = { mountedAt: 1, destroyed: 0 };
  handle.destroy = () => {
    handle.destroyed += 1;
  };
  return handle;
};

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const tick = () => new Promise((resolve) => setImmediate(resolve));

test('a late settle after release never publishes; it lets the layer go', () => {
  const hub = fakeHub();
  const claim = claimPrivateFeed(hub, 'fishing-candidates');
  const late = mountHandle();
  claim.release();
  assert.equal(claim.settle(late), false);
  assert.deepEqual(hub.settled, [], 'nothing was published after release');
  assert.equal(hub.cleared.length, 1);
  assert.equal(late.destroyed, 1, 'the superseded layer is not left running');
  assert.equal(claim.isCurrent(), false);
});

test('an older claim never clears the handle a remount published', () => {
  const hub = fakeHub();
  const first = claimPrivateFeed(hub, 'fishing-candidates');
  const older = mountHandle();
  assert.equal(first.settle(older), true);
  // The page remounts before the first phase's teardown lands.
  const second = claimPrivateFeed(hub, 'fishing-candidates');
  const newer = mountHandle();
  assert.equal(second.settle(newer), true);
  assert.equal(
    first.release(),
    false,
    'an older teardown is not the row owner',
  );
  assert.equal(hub.cleared.length, 0);
  assert.equal(hub.handle('fishing-candidates'), newer);
  assert.equal(newer.destroyed, 0);
  // The newest phase still owns the row it published.
  assert.equal(second.isCurrent(), true);
  assert.equal(second.release(), true);
});

test('a claim made after a release is never the released one', () => {
  const hub = fakeHub();
  const released = claimPrivateFeed(hub, 'loiter-candidates');
  released.release();
  const fresh = claimPrivateFeed(hub, 'loiter-candidates');
  const stale = mountHandle();
  // The released claim's token can never equal the fresh claim's.
  assert.equal(released.settle(stale), false);
  assert.equal(stale.destroyed, 1);
  assert.equal(hub.settled.length, 0);
  assert.equal(fresh.isCurrent(), true);
});

test('a refused mount leaves the row unavailable, never an unhandled rejection', async () => {
  const hub = fakeHub();
  const win = {};
  publishClaimedFeed({
    claim: claimPrivateFeed(hub, 'loiter-candidates'),
    mount: Promise.reject(new Error('gated route refused')),
    win,
    key: '__gevLoiterCandidates',
    defer: () => {},
  });
  await tick();
  assert.deepEqual(hub.settled, [null]);
  assert.equal(win.__gevLoiterCandidates, undefined);
});

test('a mount that answers after the phase tore down publishes nothing', async () => {
  const hub = fakeHub();
  const win = {};
  const held = deferred();
  const teardown = [];
  publishClaimedFeed({
    claim: claimPrivateFeed(hub, 'loiter-candidates'),
    mount: held.promise,
    win,
    key: '__gevLoiterCandidates',
    defer: (fn) => teardown.push(fn),
  });
  // The phase leaves while the fetch is still in flight.
  teardown[0]();
  const late = mountHandle();
  held.resolve(late);
  await tick();
  assert.deepEqual(hub.settled, [], 'the late mount was never published');
  assert.equal(late.destroyed, 1);
  assert.equal(win.__gevLoiterCandidates, undefined);
  assert.equal(
    hub.cleared.length,
    1,
    'the row was left as the teardown set it',
  );
});

test('a remounted phase keeps its handle when the older cleanup runs late', async () => {
  const hub = fakeHub();
  const win = {};
  const firstTeardown = [];
  const first = deferred();
  publishClaimedFeed({
    claim: claimPrivateFeed(hub, 'loiter-candidates'),
    mount: first.promise,
    win,
    key: '__gevLoiterCandidates',
    defer: (fn) => firstTeardown.push(fn),
  });
  const firstHandle = mountHandle();
  first.resolve(firstHandle);
  await tick();
  assert.equal(win.__gevLoiterCandidates, firstHandle);

  // Remount: a new tools phase takes the row before the old one is let go.
  const secondTeardown = [];
  publishClaimedFeed({
    claim: claimPrivateFeed(hub, 'loiter-candidates'),
    mount: Promise.resolve(mountHandle()),
    win,
    key: '__gevLoiterCandidates',
    defer: (fn) => secondTeardown.push(fn),
  });
  await tick();
  const secondHandle = win.__gevLoiterCandidates;
  assert.notEqual(secondHandle, firstHandle);

  for (const fn of firstTeardown) fn();
  assert.equal(
    firstHandle.destroyed,
    1,
    'the old phase still destroys its own layer',
  );
  assert.equal(secondHandle.destroyed, 0);
  assert.equal(
    win.__gevLoiterCandidates,
    secondHandle,
    'the new handle survives',
  );
  assert.equal(hub.handle('loiter-candidates'), secondHandle);
  assert.equal(
    hub.cleared.length,
    0,
    'the old cleanup never cleared the new row',
  );

  for (const fn of secondTeardown) fn();
  assert.equal(secondHandle.destroyed, 1);
  assert.equal(win.__gevLoiterCandidates, undefined);
  assert.equal(hub.cleared.length, 1);
});
