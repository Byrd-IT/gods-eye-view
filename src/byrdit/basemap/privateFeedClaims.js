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
 * 2. A teardown clears the row only while it is still the newest claim: an
 *    older phase's cleanup never removes a newer phase's handle.
 * 3. Claims are monotonic per (hub, feed), so a claim made after a release
 *    can never be mistaken for the released one — the id is never reused.
 */

/** Newest claim token per hub, then per feed id. */
const claims = new WeakMap();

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
        try {
          next?.destroy?.();
        } catch {
          // Nothing further of ours to let go.
        }
        return false;
      }
      return hub.settle(id, next);
    },
    /** Clear the row, but only if this claim is still the newest one. */
    release() {
      if (!current()) {
        released = true;
        return false;
      }
      released = true;
      hub.destroy(id);
      return true;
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
  register(() => {
    tornDown = true;
  });
  mount.then(
    (handle) => {
      if (!handle) {
        claim.settle(null);
        return;
      }
      if (tornDown) {
        // The phase left while the mount was in flight: never publish it.
        try {
          handle.destroy?.();
        } catch {
          // Already gone with the phase.
        }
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
      register(() => {
        if (win[key] === handle) delete win[key];
        // Our own layer goes either way; the row only when it is still ours.
        try {
          handle.destroy?.();
        } catch {
          // A layer that cannot destroy has nothing left to clear.
        }
        claim.release();
      });
    },
    () => {
      // A rejected mount is a row that never appeared, not a broken page.
      claim.settle(null);
    },
  );
}
