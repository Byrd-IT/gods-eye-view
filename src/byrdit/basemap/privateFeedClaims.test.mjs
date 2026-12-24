import test from 'node:test';
import assert from 'node:assert/strict';
import { claimPrivateFeed, publishClaimedFeed } from './privateFeedClaims.js';
import { createPrivateFeedHub } from './fishingSection.js';

/** The hub contract these guards rely on: settle(id, handle) and destroy(id, only?). */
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
    destroy(id, only = null) {
      // Handle-scoped like the real hub: a clear lands only while the row
      // still holds the handle the releasing phase published.
      if (only != null && feeds.get(id) !== only) return false;
      this.cleared.push(id);
      feeds.set(id, null);
      return true;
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

/** A handle that records every non-destructive show, like a real mount. */
const showHandle = () => {
  const handle = mountHandle();
  handle.shown = [];
  handle.setShow = (visible) => {
    handle.shown.push(Boolean(visible));
    return true;
  };
  return handle;
};

test('a real hub installs the newest claim and lets the settled handle go', () => {
  const hub = createPrivateFeedHub();
  const first = claimPrivateFeed(hub, 'fishing-candidates');
  const older = showHandle();
  assert.equal(first.settle(older), true);
  // A remount claims before the previous phase released: the older handle is
  // still on the hub when the newer mount answers.
  const second = claimPrivateFeed(hub, 'fishing-candidates');
  const newer = showHandle();
  assert.equal(second.settle(newer), true, 'the newer mount is the row');
  assert.equal(older.destroyed, 1, 'the replaced layer is not left running');
  assert.equal(newer.destroyed, 0);
  assert.equal(hub.status('fishing-candidates').available, true);
  // The row drives the live handle, not the dead one.
  assert.equal(hub.setEnabled('fishing-candidates', false), true);
  assert.deepEqual(newer.shown, [true, false]);
  assert.deepEqual(older.shown, [true], 'the dead handle is never switched');
  // The older claim's teardown still never clears the newer row.
  assert.equal(first.release(), false);
  assert.equal(hub.status('fishing-candidates').available, true);
  assert.equal(second.release(), true);
  assert.equal(hub.status('fishing-candidates').available, false);
});

test('a refused settle never leaves the global pointing at a dead handle', async () => {
  const hub = {
    settle: () => false,
    destroy: () => {},
  };
  const win = {};
  const handle = showHandle();
  publishClaimedFeed({
    claim: claimPrivateFeed(hub, 'loiter-candidates'),
    mount: Promise.resolve(handle),
    win,
    key: '__gevLoiterCandidates',
    defer: () => {},
  });
  await tick();
  assert.equal(win.__gevLoiterCandidates, undefined);
});

test('two real claims publish through the hub in order', async () => {
  const hub = createPrivateFeedHub();
  const win = {};
  const firstTeardown = [];
  publishClaimedFeed({
    claim: claimPrivateFeed(hub, 'fishing-candidates'),
    mount: Promise.resolve(showHandle()),
    win,
    key: '__gevFishingCandidates',
    defer: (fn) => firstTeardown.push(fn),
  });
  await tick();
  const firstHandle = win.__gevFishingCandidates;
  assert.ok(firstHandle);

  // The remount settles while the old phase's teardown has not run yet.
  const secondTeardown = [];
  publishClaimedFeed({
    claim: claimPrivateFeed(hub, 'fishing-candidates'),
    mount: Promise.resolve(showHandle()),
    win,
    key: '__gevFishingCandidates',
    defer: (fn) => secondTeardown.push(fn),
  });
  await tick();
  const secondHandle = win.__gevFishingCandidates;
  assert.notEqual(secondHandle, firstHandle);
  assert.equal(firstHandle.destroyed, 1, 'the replaced layer is torn down');
  assert.equal(hub.status('fishing-candidates').available, true);
  // The stale phase's cleanup never removes the live publication.
  for (const fn of firstTeardown) fn();
  assert.equal(win.__gevFishingCandidates, secondHandle);
  assert.equal(hub.status('fishing-candidates').available, true);
  for (const fn of secondTeardown) fn();
  assert.equal(win.__gevFishingCandidates, undefined);
  assert.equal(hub.status('fishing-candidates').available, false);
});

test('a late settle after release never publishes; it lets the layer go', () => {
  const hub = fakeHub();
  const claim = claimPrivateFeed(hub, 'fishing-candidates');
  const late = mountHandle();
  claim.release();
  assert.equal(claim.settle(late), false);
  assert.deepEqual(hub.settled, [], 'nothing was published after release');
  assert.equal(
    hub.cleared.length,
    0,
    'a release before any publish has no row of its own to clear',
  );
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
    0,
    'a claim that never published has no row of its own to clear',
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

// ---- A release while a newer claim is still pending ------------------------

test('a settled mount released while a newer claim is pending reads as pending', () => {
  const hub = createPrivateFeedHub();
  const first = claimPrivateFeed(hub, 'fishing-candidates');
  const older = showHandle();
  assert.equal(first.settle(older), true);
  assert.equal(hub.status('fishing-candidates').available, true);

  // A remount claims the row before it has a mount of its own.
  const second = claimPrivateFeed(hub, 'fishing-candidates');
  assert.equal(hub.status('fishing-candidates').available, true);

  // The older phase lets go: its layer is gone, so the row must not keep
  // advertising it while the newer mount is still in flight.
  assert.equal(first.release(), false, 'the older claim is not the owner');
  const pending = hub.status('fishing-candidates');
  assert.equal(pending.available, false, 'no dead layer is advertised');
  assert.equal(pending.pending, true, 'the row reads as pending');

  // The newer mount still settles its own handle into the row it claimed.
  const newer = showHandle();
  assert.equal(second.settle(newer), true);
  assert.equal(hub.status('fishing-candidates').available, true);
  assert.equal(hub.setEnabled('fishing-candidates', false), true);
  assert.deepEqual(newer.shown, [true, false]);
  assert.deepEqual(
    older.shown,
    [true],
    'the released handle is never switched',
  );
  assert.equal(second.release(), true);
  assert.equal(hub.status('fishing-candidates').available, false);
});

test('a release never clears a newer handle the remount already published', () => {
  const hub = createPrivateFeedHub();
  const first = claimPrivateFeed(hub, 'fishing-candidates');
  const older = showHandle();
  assert.equal(first.settle(older), true);
  const second = claimPrivateFeed(hub, 'fishing-candidates');
  const newer = showHandle();
  assert.equal(second.settle(newer), true);
  // The older teardown lands after the remount already owns the row.
  assert.equal(first.release(), false);
  assert.equal(hub.status('fishing-candidates').available, true);
  assert.equal(hub.setEnabled('fishing-candidates', true), true);
  assert.deepEqual(newer.shown, [true, true], 'the newer handle is preserved');
  assert.equal(second.isCurrent(), true);
});

test('the publisher path marks the row pending when the older phase tears down', async () => {
  // Both publisher paths go through the same claim: the basemap's own mount
  // promise and the tools phase's publishClaimedFeed.
  const hub = createPrivateFeedHub();
  const win = {};
  const held = deferred();
  const firstTeardown = [];
  publishClaimedFeed({
    claim: claimPrivateFeed(hub, 'loiter-candidates'),
    mount: Promise.resolve(showHandle()),
    win,
    key: '__gevLoiterCandidates',
    defer: (fn) => firstTeardown.push(fn),
  });
  await tick();
  const firstHandle = win.__gevLoiterCandidates;
  assert.equal(hub.status('loiter-candidates').available, true);

  // A remount is in flight: it has claimed the row, nothing has settled.
  const secondTeardown = [];
  publishClaimedFeed({
    claim: claimPrivateFeed(hub, 'loiter-candidates'),
    mount: held.promise,
    win,
    key: '__gevLoiterCandidates',
    defer: (fn) => secondTeardown.push(fn),
  });
  for (const fn of firstTeardown) fn();
  assert.equal(
    firstHandle.destroyed,
    1,
    'the old phase destroys its own layer exactly once',
  );
  const pending = hub.status('loiter-candidates');
  assert.equal(pending.available, false);
  assert.equal(pending.pending, true);

  const secondHandle = showHandle();
  held.resolve(secondHandle);
  await tick();
  assert.equal(hub.status('loiter-candidates').available, true);
  assert.equal(win.__gevLoiterCandidates, secondHandle);
  for (const fn of secondTeardown) fn();
  assert.equal(secondHandle.destroyed, 1, 'destroyed once, not twice');
  assert.equal(hub.status('loiter-candidates').available, false);
});

// ---- Round four: release is idempotent and never clears another row -------

test('releasing twice is a no-op and tears the layer down once', () => {
  const hub = createPrivateFeedHub();
  const claim = claimPrivateFeed(hub, 'fishing-candidates');
  const handle = showHandle();
  assert.equal(claim.settle(handle), true);
  assert.equal(claim.release(), true);
  assert.equal(handle.destroyed, 1, 'the released layer is torn down');
  assert.equal(hub.status('fishing-candidates').available, false);
  // A teardown that runs twice (two defers, a retried cleanup) must not
  // destroy the layer again or republish the row.
  const notifications = [];
  hub.subscribe('fishing-candidates', (status) => notifications.push(status));
  assert.equal(claim.release(), false, 'the second release is not a release');
  assert.equal(handle.destroyed, 1, 'no second teardown');
  assert.equal(notifications.length, 1, 'and no second publish of the row');
});

test('a claim that published nothing never clears a newer refused mount', () => {
  const hub = createPrivateFeedHub();
  // The first phase claimed, but its mount never settled.
  const first = claimPrivateFeed(hub, 'fishing-candidates');
  // A remount claimed and the server refused its mount: the row is denied.
  const second = claimPrivateFeed(hub, 'fishing-candidates');
  assert.equal(second.settle(null), true);
  const denied = hub.status('fishing-candidates');
  assert.equal(denied.available, false);
  assert.equal(denied.pending, false, 'the denial is settled, not pending');

  // The older phase tears down last. It published nothing, so the refusal is
  // not its row to rewrite as pending.
  assert.equal(first.release(), false);
  const after = hub.status('fishing-candidates');
  assert.equal(after.available, false);
  assert.equal(after.pending, false, 'the newer denial still stands');
});

/** A defer() with the phase guard of app/application.js: closed once built. */
function guardedDefer() {
  const cleanups = [];
  let open = true;
  return {
    cleanups,
    defer(fn) {
      if (!open)
        throw new TypeError('Register cleanup during component construction');
      cleanups.push(fn);
    },
    close() {
      open = false;
    },
  };
}

test('defer is called once, during construction, and a late mount never registers', async () => {
  const hub = createPrivateFeedHub();
  const win = {};
  const phase = guardedDefer();
  const held = deferred();
  let registrations = 0;
  const countingDefer = (fn) => {
    registrations += 1;
    phase.defer(fn);
  };
  const unhandled = [];
  const onUnhandled = (err) => unhandled.push(err);
  process.on('unhandledRejection', onUnhandled);
  try {
    publishClaimedFeed({
      claim: claimPrivateFeed(hub, 'loiter-candidates'),
      mount: held.promise,
      win,
      key: '__gevLoiterCandidates',
      defer: countingDefer,
    });
    assert.equal(
      registrations,
      1,
      'registered synchronously, before the mount settles',
    );
    phase.close(); // the factory returned; later defer() throws
    const handle = showHandle();
    held.resolve(handle);
    await tick();
    await tick();
    assert.equal(
      registrations,
      1,
      'nothing registered from the promise callback',
    );
    assert.equal(win.__gevLoiterCandidates, handle, 'the layer is published');
    assert.equal(hub.status('loiter-candidates').available, true);
    // The single construction-time cleanup removes it.
    for (const fn of phase.cleanups) fn();
    assert.equal(win.__gevLoiterCandidates, undefined);
    assert.equal(hub.status('loiter-candidates').available, false);
    assert.equal(handle.destroyed, 1, 'the layer is torn down exactly once');
    for (const fn of phase.cleanups) fn();
    assert.equal(handle.destroyed, 1, 'a repeated cleanup is a no-op');
  } finally {
    await tick();
    process.off('unhandledRejection', onUnhandled);
  }
  assert.deepEqual(unhandled, [], 'no TypeError escapes the promise callback');
});

test('the cleanup leaves a newer remount handle on the window alone', async () => {
  const hub = createPrivateFeedHub();
  const win = {};
  const first = guardedDefer();
  publishClaimedFeed({
    claim: claimPrivateFeed(hub, 'loiter-candidates'),
    mount: Promise.resolve(showHandle()),
    win,
    key: '__gevLoiterCandidates',
    defer: first.defer,
  });
  first.close();
  await tick();
  const second = guardedDefer();
  publishClaimedFeed({
    claim: claimPrivateFeed(hub, 'loiter-candidates'),
    mount: Promise.resolve(showHandle()),
    win,
    key: '__gevLoiterCandidates',
    defer: second.defer,
  });
  second.close();
  await tick();
  const newer = win.__gevLoiterCandidates;
  for (const fn of first.cleanups) fn();
  assert.equal(win.__gevLoiterCandidates, newer);
  assert.equal(hub.status('loiter-candidates').available, true);
});
