/**
 * Byrd-IT: the map's clean-view eye can be dragged anywhere on screen
 * (card t_71d008a7). A press that moves less than the drag threshold stays a
 * plain click, so the eye still toggles clean view exactly as before; a drag
 * moves it and eats the click that follows. Where it was left is remembered
 * per browser (localStorage, fork-owned key), measured from the nearest
 * horizontal and vertical edge so it keeps its corner when the window
 * changes size, and every placement is clamped inside the window. A
 * long-press (touch or mouse) puts it back on its default spot (the CSS
 * position). No double-click reset: its two clicks would toggle clean view
 * twice and flash every panel. Keyboard use is untouched: no key listener
 * lives here.
 */

/** Fork-owned key, outside upstream's versioned `godsEyeView.vN.*` space. */
export const EYE_PLACEMENT_STORAGE_KEY = 'gev.cleanViewEye.position';
/** A press moving less than this (CSS px) is a click, not a drag. */
export const EYE_DRAG_THRESHOLD_PX = 8;
/** Holding the eye this long without moving puts it back on its default spot. */
export const EYE_LONG_PRESS_MS = 650;
/** Closest the eye may sit to a window edge (CSS px). */
export const EYE_EDGE_MARGIN_PX = 4;
/** The click arriving this soon after a drag or long-press is swallowed. */
const SWALLOW_CLICK_MS = 600;
const FALLBACK_SIZE = 44;

/** True once a press has moved far enough to count as a drag. */
export function isDragMove(dx, dy, threshold = EYE_DRAG_THRESHOLD_PX) {
  return Math.hypot(Number(dx) || 0, Number(dy) || 0) >= threshold;
}

/** The top-left corner that keeps a `width` x `height` box inside the view. */
export function clampEyePosition(
  { left, top },
  { width, height },
  { width: viewWidth, height: viewHeight },
  margin = EYE_EDGE_MARGIN_PX,
) {
  const clamp = (value, size, view) => {
    const max = Math.max(margin, view - size - margin);
    const v = Number.isFinite(value) ? value : margin;
    return Math.round(Math.min(max, Math.max(margin, v)));
  };
  return {
    left: clamp(left, width, viewWidth),
    top: clamp(top, height, viewHeight),
  };
}

/**
 * A box position as distances from its nearest edges: `{ h: 'left'|'right',
 * x, v: 'top'|'bottom', y }`, with x / y the gap between that edge and the box.
 */
export function anchorFromPosition({ left, top }, { width, height }, view) {
  const right = view.width - left - width;
  const bottom = view.height - top - height;
  const centreX = left + width / 2;
  const centreY = top + height / 2;
  return {
    h: centreX > view.width / 2 ? 'right' : 'left',
    x: Math.round(centreX > view.width / 2 ? right : left),
    v: centreY > view.height / 2 ? 'bottom' : 'top',
    y: Math.round(centreY > view.height / 2 ? bottom : top),
  };
}

/** The clamped top-left corner for a stored anchor in the current view. */
export function positionFromAnchor(anchor, size, view, margin) {
  const left =
    anchor.h === 'right' ? view.width - size.width - anchor.x : anchor.x;
  const top =
    anchor.v === 'bottom' ? view.height - size.height - anchor.y : anchor.y;
  return clampEyePosition({ left, top }, size, view, margin);
}

function validAnchor(value) {
  return (
    value &&
    typeof value === 'object' &&
    (value.h === 'left' || value.h === 'right') &&
    (value.v === 'top' || value.v === 'bottom') &&
    Number.isFinite(value.x) &&
    Number.isFinite(value.y)
  );
}

/** The remembered anchor for `key`, or null (none, broken, or storage blocked). */
export function readEyePlacement(storage, key = EYE_PLACEMENT_STORAGE_KEY) {
  try {
    const raw = storage?.getItem?.(key);
    if (!raw) return null;
    const value = JSON.parse(raw);
    return validAnchor(value)
      ? { h: value.h, x: value.x, v: value.v, y: value.y }
      : null;
  } catch {
    return null;
  }
}

/** Remember an anchor under `key`; a failing write is ignored. */
export function writeEyePlacement(
  storage,
  anchor,
  key = EYE_PLACEMENT_STORAGE_KEY,
) {
  if (!storage?.setItem) return false;
  try {
    storage.setItem(
      key,
      JSON.stringify({ h: anchor.h, x: anchor.x, v: anchor.v, y: anchor.y }),
    );
    return true;
  } catch {
    return false;
  }
}

/** Forget the remembered spot under `key`; a failing remove is ignored. */
export function clearEyePlacement(storage, key = EYE_PLACEMENT_STORAGE_KEY) {
  try {
    storage?.removeItem?.(key);
  } catch {
    // storage unavailable
  }
}

function storageOf(windowRef) {
  try {
    return windowRef?.localStorage ?? null;
  } catch {
    return null;
  }
}

/**
 * Make the eye button movable.
 * @param {object} options
 * @param {HTMLElement} options.button The eye button.
 * @param {Window} options.windowRef Window: size, resize events, click guard.
 * @param {Storage|null} [options.storage] Defaults to windowRef.localStorage.
 * @param {{setTimeout: Function, clearTimeout: Function}} [options.timers]
 * @param {() => number} [options.now] Clock in ms.
 * @param {string} [options.storageKey] Where the spot is remembered
 *   (default the eye's own key; the dock-shrink buttons pass their own).
 * @returns {{apply(): void, reset(): void, destroy(): void}}
 */
export function bindEyePlacement({
  button,
  windowRef,
  storage = storageOf(windowRef),
  timers = globalThis,
  now = () => Date.now(),
  threshold = EYE_DRAG_THRESHOLD_PX,
  longPressMs = EYE_LONG_PRESS_MS,
  margin = EYE_EDGE_MARGIN_PX,
  storageKey = EYE_PLACEMENT_STORAGE_KEY,
} = {}) {
  const noop = { apply() {}, reset() {}, destroy() {} };
  if (!button || !windowRef) return noop;
  let press = null;
  let swallowUntil = 0;
  let destroyed = false;

  const view = () => ({
    width: windowRef.innerWidth,
    height: windowRef.innerHeight,
  });
  const size = () => ({
    width: button.offsetWidth || FALLBACK_SIZE,
    height: button.offsetHeight || FALLBACK_SIZE,
  });
  const place = ({ left, top }) => {
    button.style.left = `${left}px`;
    button.style.top = `${top}px`;
    button.style.right = 'auto';
    button.style.bottom = 'auto';
    button.setAttribute('data-moved', 'true');
  };
  const unplace = () => {
    for (const side of ['left', 'top', 'right', 'bottom'])
      button.style.removeProperty(side);
    button.removeAttribute('data-moved');
  };
  // The spot this binding last placed the eye on: kept even when storage
  // refuses the write, so a resize never throws a dragged eye back.
  let current = readEyePlacement(storage, storageKey);
  const apply = () => {
    if (destroyed) return;
    const anchor = current ?? readEyePlacement(storage, storageKey);
    if (!anchor) {
      unplace();
      return;
    }
    place(positionFromAnchor(anchor, size(), view(), margin));
  };
  const reset = () => {
    if (destroyed) return;
    current = null;
    clearEyePlacement(storage, storageKey);
    unplace();
  };
  const remember = () => {
    const rect = button.getBoundingClientRect();
    current = anchorFromPosition(
      { left: rect.left, top: rect.top },
      size(),
      view(),
    );
    writeEyePlacement(storage, current, storageKey);
  };
  const cancelLongPress = () => {
    if (press?.timer == null) return;
    timers.clearTimeout(press.timer);
    press.timer = null;
  };
  const endPress = () => {
    cancelLongPress();
    if (press?.dragging) button.removeAttribute('data-dragging');
    button.removeAttribute('data-reset-pending');
    press = null;
  };

  const onPointerDown = (event) => {
    if (destroyed) return;
    if (press) {
      // A press still holding the pointer (a second finger): ignore. One
      // whose release never reached the eye: drop it and start afresh.
      if (button.hasPointerCapture?.(press.id)) return;
      endPress();
    }
    if (event.pointerType === 'mouse' && event.button !== 0) return;
    // A gesture whose click never came must not eat this press's click: the
    // click that follows a drag always arrives before the next pointerdown.
    swallowUntil = 0;
    const rect = button.getBoundingClientRect();
    press = {
      id: event.pointerId,
      x: event.clientX,
      y: event.clientY,
      left: rect.left,
      top: rect.top,
      dragging: false,
      resetPending: false,
      touch: event.pointerType !== 'mouse',
      timer: null,
    };
    try {
      button.setPointerCapture?.(event.pointerId);
    } catch {
      // the pointer is already gone
    }
    // The reset itself waits for the release: moving the eye away while the
    // finger is still down would send the release's click to whatever lies
    // under it (the search dock, the chat).
    press.timer = timers.setTimeout(() => {
      if (!press || press.dragging) return;
      press.timer = null;
      press.resetPending = true;
      button.setAttribute('data-reset-pending', 'true');
    }, longPressMs);
  };
  const onPointerMove = (event) => {
    if (!press || event.pointerId !== press.id || press.resetPending) return;
    const dx = event.clientX - press.x;
    const dy = event.clientY - press.y;
    if (!press.dragging) {
      if (!isDragMove(dx, dy, threshold)) return;
      press.dragging = true;
      cancelLongPress();
      button.setAttribute('data-dragging', 'true');
    }
    // A drag is the eye's own: nothing underneath (the map) sees it.
    event.preventDefault?.();
    event.stopPropagation?.();
    place(
      clampEyePosition(
        { left: press.left + dx, top: press.top + dy },
        size(),
        view(),
        margin,
      ),
    );
  };
  const finish = (event, released) => {
    if (!press || event.pointerId !== press.id) return;
    if (press.dragging) {
      event.stopPropagation?.();
      remember(); // a cancelled drag keeps the spot reached so far
      if (released) swallowUntil = now() + SWALLOW_CLICK_MS;
    } else if (press.resetPending) {
      reset();
      if (released) swallowUntil = now() + SWALLOW_CLICK_MS;
    }
    endPress();
  };
  const onPointerUp = (event) => finish(event, true);
  const onPointerCancel = (event) => finish(event, false);
  // Capture on the window runs before the button's own click handler.
  const onClickCapture = (event) => {
    if (event.target !== button && !button.contains?.(event.target)) return;
    // A keyboard click (Enter / Space: detail 0) is never a drag's click.
    if (event.detail === 0) return;
    if (!swallowUntil || now() > swallowUntil) return;
    swallowUntil = 0;
    event.preventDefault?.();
    event.stopImmediatePropagation?.();
  };
  // A touch long-press is the reset gesture, not the browser's context menu.
  const onContextMenu = (event) => {
    if (press?.touch || (swallowUntil && now() <= swallowUntil))
      event.preventDefault?.();
  };
  const onResize = () => apply();

  button.addEventListener('pointerdown', onPointerDown);
  button.addEventListener('pointermove', onPointerMove);
  button.addEventListener('pointerup', onPointerUp);
  button.addEventListener('pointercancel', onPointerCancel);
  button.addEventListener('lostpointercapture', onPointerCancel);
  button.addEventListener('contextmenu', onContextMenu);
  windowRef.addEventListener('click', onClickCapture, true);
  windowRef.addEventListener('resize', onResize);
  windowRef.addEventListener('orientationchange', onResize);
  apply();

  return {
    apply,
    reset,
    destroy() {
      if (destroyed) return;
      endPress();
      destroyed = true;
      button.removeEventListener('pointerdown', onPointerDown);
      button.removeEventListener('pointermove', onPointerMove);
      button.removeEventListener('pointerup', onPointerUp);
      button.removeEventListener('pointercancel', onPointerCancel);
      button.removeEventListener('lostpointercapture', onPointerCancel);
      button.removeEventListener('contextmenu', onContextMenu);
      windowRef.removeEventListener('click', onClickCapture, true);
      windowRef.removeEventListener('resize', onResize);
      windowRef.removeEventListener('orientationchange', onResize);
    },
  };
}
