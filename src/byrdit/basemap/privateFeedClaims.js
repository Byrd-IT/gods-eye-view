/**
 * @module byrdit/basemap/privateFeedClaims
 * @description Ownership claims for the one shared private-feed row per feed.
 *
 * The Fishing block's rows are published on a hub that is per page
 * (`privateFeedHubFor(window)`), while the mounts behind them belong to a
 * phase: the basemap attach owns the fishing candidates, the tools phase owns
 * the AIS loiter candidates. Those mounts are asynchronous, so a phase can be
 * torn down, and the page remounted, before the first mount's promise
 * settles. Three rules keep that race from lying about the map:
 *
 * 1. A mount publishes its row only while it is the NEWEST claim on that
 *    feed. A late answer from a superseded mount is let go (its layer is
 *    destroyed) instead of being settled into the row.
 * 2. A teardown clears the row only while the row still holds the handle that
 *    claim published: an older phase's cleanup never removes a newer phase's
 *    handle, and a remount that has claimed but is still pending reads as
 *    pending and unavailable instead of keeping a layer that was destroyed.
 * 3. Claims are monotonic per (hub, feed), so a claim made after a release
 *    can never be mistaken for the released one — the id is never reused.
 */

/** Newest claim token per hub, then per feed id. */
const claims = new WeakMap();

/**
 * Layers already torn down. Every path that releases a mount — the hub
 * replacing a handle, a superseded claim, a phase's own cleanup — goes through
 * this, so a layer is destroyed exactly once even when two of them run for the
 * same handle (a row that was already cleared, plus the phase that published it).
 */
const tornDown = new WeakSet();

/**
 * Destroy one mount's layer, once.
 * @param {object|null} handle
 * @returns {boolean} true when this call did the teardown.
 */
export function tearDownMount(handle) {
  if (!handle || typeof handle !== 'object') return false;
  if (tornDown.has(handle)) return false;
  tornDown.add(handle);
  try {
    handle.destroy?.();
  } catch {
    // A layer that cannot destroy has nothing left to clear.
  }
  return true;
}

/**
 * Claim the feed row `id` on `hub` for one mount.
 * @returns {{
 *   isCurrent: () => boolean,
 *   settle: (handle: object|null) => boolean,
 *   release: () => boolean,
 * }}
 */
export function claimPrivateFeed(hub, id) {
  let ids = claims.get(hub);
  if (!ids) {
    ids = new Map();
    claims.set(hub, ids);
  }
  const token = (ids.get(id) ?? 0) + 1;
  ids.set(id, token);
  let released = false;
  // The handle THIS claim actually published, kept so its teardown can tell
  // its own row from a remount's (see release).
  let published = null;
  const current = () => !released && ids.get(id) === token;
  return {
    isCurrent: current,
    /**
     * Publish this mount's own answer (null = the server refused it). A
     * superseded or released claim destroys what it brought instead.
     */
    settle(handle) {
      const next = handle && typeof handle === 'object' ? handle : null;
      if (!current()) {
        tearDownMount(next);
        return false;
      }
      const settled = hub.settle(id, next);
      if (settled === true) published = next;
      return settled;
    },
    /**
     * Clear the row. The clear is scoped to the handle this claim published:
     * it lands only while the row still holds it. So a remount that has
     * already published a newer handle keeps that handle — and a remount that
     * has claimed but is still pending loses the row, because the layer this
     * claim published is being destroyed and the row must read as pending and
     * unavailable, never as a live layer.
     *
     * A claim that published nothing (a refused mount, or one that never
     * settled) has no row of its own to clear: clearing on its behalf would
     * wipe a newer claim's refused row and make it read as pending instead.
     * Repeated releases are no-ops, and the layer is torn down exactly once,
     * whichever path gets there first.
     */
    release() {
      const owner = current();
      if (released) return false;
      released = true;
      const handle = published;
      published = null;
      if (!handle) return false;
      // The hub clears the row only while it still holds our handle; the layer
      // itself goes either way, and exactly once (the hub may have torn it
      // down already, which is what the once-guard is for).
      hub.destroy(id, handle);
      tearDownMount(handle);
      return owner;
    },
  };
}

/**
 * Wire one phase's mount promise to its claimed feed row: publish on success,
 * mark the row unavailable on a refusal or a rejected mount, and clear only
 * our own handle when the phase tears down.
 *
 * The claim is taken synchronously, before the mount settles, so a remount
 * that starts later always outranks it. A teardown that lands while the
 * mount is still in flight never publishes: the layer is destroyed and the
 * row stays as the teardown left it.
 *
 * @param {{
 *   claim: ReturnType<typeof claimPrivateFeed>,
 *   mount: Promise<object|null>,
 *   win: object,
 *   key: string,
 *   defer?: (fn: () => void) => void,
 * }} options
 */
export function publishClaimedFeed({ claim, mount, win, key, defer }) {
  const register = typeof defer === 'function' ? defer : () => {};
  let tornDown = false;
  // The handle this call put on win[key]; the one cleanup clears only that.
  let published = null;
  // The ONE cleanup, registered synchronously while the phase is still being
  // built. The phase guard in app/application.js throws on a defer() made
  // after the factory returned, and the mount settles after that, so nothing
  // may be registered from the promise callbacks below.
  register(() => {
    tornDown = true;
    if (published && win[key] === published) delete win[key];
    published = null;
    // Our own layer goes either way, exactly once: release() clears the row
    // while it still holds our handle and tears the layer down. A claim that
    // never published has nothing to clear, but is marked released so a late
    // answer is let go instead of published.
    claim.release();
  });
  mount.then(
    (handle) => {
      if (!handle) {
        claim.settle(null);
        return;
      }
      if (tornDown) {
        // The phase left while the mount was in flight: never publish it.
        tearDownMount(handle);
        claim.release();
        return;
      }
      // Publish only what the hub actually took: a refused settle has already
      // destroyed this layer, and a global pointing at it would outlive it.
      if (claim.settle(handle) !== true) {
        if (win[key] === handle) delete win[key];
        return;
      }
      win[key] = handle;
      published = handle;
    },
    () => {
      // A rejected mount is a row that never appeared, not a broken page.
      claim.settle(null);
    },
  );
}
