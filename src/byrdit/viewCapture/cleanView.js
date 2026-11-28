/**
 * @module byrdit/viewCapture/cleanView
 * @description What a capture hides for its clean copy (card t_640afb38):
 * the analysis drawn over the map (photo coverage colours, camera markers,
 * a projected photo), so the second image shows the base map alone.
 *
 * Like the describers, the capture names no layer: a module that draws an
 * overlay registers one hider while its panel is attached. A hider runs
 * synchronously, hides what it draws, and returns the function that puts it
 * back exactly as it was. `hideForCleanCapture()` asks every hider and
 * returns one `restore()` that undoes them all (newest first); neither call
 * ever throws, and `restore()` is safe to call more than once.
 */

/**
 * @returns {{register: (source: string, hide: () => (() => void)|null) => () => void,
 *   hideAll: () => {hidden: string[], restore: () => void}}}
 */
export function createCleanViewRegistry() {
  /** Source name -> hider, in registration order. */
  const hiders = new Map();

  function register(source, hide) {
    const name = typeof source === 'string' ? source.trim().slice(0, 60) : '';
    if (!name || typeof hide !== 'function') return () => {};
    hiders.set(name, hide);
    return () => {
      if (hiders.get(name) === hide) hiders.delete(name);
    };
  }

  function hideAll() {
    const undo = [];
    const hidden = [];
    for (const [source, hide] of hiders) {
      let back = null;
      try {
        back = hide();
      } catch {
        continue;
      }
      if (typeof back === 'function') {
        undo.push(back);
        hidden.push(source);
      }
    }
    let restored = false;
    return {
      hidden,
      restore() {
        if (restored) return;
        restored = true;
        for (const back of undo.reverse()) {
          try {
            back();
          } catch {
            // One overlay that cannot come back must not keep the others hidden.
          }
        }
      },
    };
  }

  return { register, hideAll };
}

const pageRegistry = createCleanViewRegistry();

/**
 * Teach the capture how to hide one module's overlay for the clean copy.
 * @param {string} source The module's own name.
 * @param {() => ((() => void)|null)} hide Hides it now; returns the undo, or
 *   null when there was nothing on screen to hide.
 * @returns {() => void} Unregister: call from the module's detach.
 */
export const registerCleanViewHider = pageRegistry.register;

/** Hide every registered overlay now; `restore()` puts them all back. */
export const hideForCleanCapture = pageRegistry.hideAll;

/**
 * Hide a list of draw sets (anything with a `show` flag) and answer the undo
 * that gives each back its own earlier `show`, or null when none was shown.
 * @param {Array<{show: boolean}>} sets
 */
export function hideDrawSets(sets) {
  const was = [];
  for (const set of sets ?? []) {
    if (!set) continue;
    try {
      if (set.show === false) continue;
      was.push(set);
      set.show = false;
    } catch {
      // A set that cannot be hidden is left as it is.
    }
  }
  if (!was.length) return null;
  return () => {
    for (const set of was) {
      try {
        set.show = true;
      } catch {
        // A set disposed in the meantime has nothing to show.
      }
    }
  };
}
