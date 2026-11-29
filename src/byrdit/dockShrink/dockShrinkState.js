/**
 * Byrd-IT: whether the search + AI bar is shrunk to a button (card
 * t_bc751834). One fork-owned key holds both halves of the dock's shrunk
 * state, so a reload (or a deploy) brings the buttons back exactly as the
 * user left them:
 *
 *   { "search": true, "assistant": false }
 *
 * Defaults are both false: everyone sees the full bar until they shrink it.
 * Missing, broken or blocked storage reads as the default and never throws —
 * the dock keeps working with the buttons expanded rather than failing.
 */

/** Fork-owned key, outside upstream's versioned `godsEyeView.vN.*` space. */
export const DOCK_SHRINK_STORAGE_KEY = 'gev.dockShrink.state';

/** Both halves expanded. Frozen: callers get their own copy. */
export const DOCK_SHRINK_DEFAULT = Object.freeze({
  search: false,
  assistant: false,
});

/**
 * The remembered shrunk state: both false when nothing (or nothing usable)
 * is stored.
 * @param {Storage|null} storage
 * @returns {{search: boolean, assistant: boolean}}
 */
export function readDockShrink(storage) {
  const fallback = { ...DOCK_SHRINK_DEFAULT };
  try {
    const raw = storage?.getItem?.(DOCK_SHRINK_STORAGE_KEY);
    if (!raw) return fallback;
    const value = JSON.parse(raw);
    if (!value || typeof value !== 'object' || Array.isArray(value))
      return fallback;
    // Only a stored `true` shrinks a half; anything else is expanded.
    return {
      search: value.search === true,
      assistant: value.assistant === true,
    };
  } catch {
    return fallback;
  }
}

/**
 * Remember the shrunk state; a failing write is ignored (the in-memory
 * state still applies for this session).
 * @param {Storage|null} storage
 * @param {{search: boolean, assistant: boolean}} state
 * @returns {boolean} Whether it was stored.
 */
export function writeDockShrink(storage, state) {
  if (!storage?.setItem) return false;
  try {
    storage.setItem(
      DOCK_SHRINK_STORAGE_KEY,
      JSON.stringify({
        search: state?.search === true,
        assistant: state?.assistant === true,
      }),
    );
    return true;
  } catch {
    return false;
  }
}
