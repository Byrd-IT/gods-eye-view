/**
 * Byrd-IT: while a box or drag-shape tool is armed, the tool owns the pointer
 * from press to release and the map never moves (card t_482c0d7e).
 *
 * Why it exists. The box tools (TOOLS > Draw with the Box or Freehand shape,
 * SPLAT TOOLS > Draw box, Recent imagery and drone-plan "draw an area") each
 * hold the camera themselves, but only AFTER a successful ground pick on the
 * press and only until the release. Measured on the live build 2026-12-20 with
 * a real drag: (1) the held camera replays the last unconsumed pointer move on
 * the release, so every box drawn with TOOLS > Draw nudged the map about 97 m
 * (mouse and touch); (2) a press that misses the ground (sky, horizon) takes no
 * hold at all, so the whole drag pans the map and no box appears.
 *
 * This guard takes its own, counted camera hold on the PRESS (capture phase on
 * the window, so it runs before the map sees the event) whenever one of those
 * tools is armed, and gives it back a few frames after the release so the
 * map's last queued move is discarded while the camera is still held. It adds
 * no other behaviour: unarmed drags, the Area/Line/Point shapes (click
 * tools) and the capture overlay are not touched.
 *
 * The shell binds it once (src/ui/applicationShell.js, beside viewCapture);
 * `npm test` covers it (boxDragGuard.test.mjs) and the live real-drag gate
 * scripts/qa-byrdit-box-drag.mjs fails when it is missing.
 */
import { inputFor } from '../../input/dispatcher.js';
import { canvasOf } from '../../render/rendererOf.js';

/** Body classes the box tools set while armed (drawTool sets gev-drawing). */
export const BOX_TOOL_BODY_CLASSES = Object.freeze([
  'gev-drone-box',
  'gev-imagery-box',
]);
/** Draw shapes that are drawn by dragging (the others are click tools). */
export const DRAG_SHAPES = Object.freeze(['rect', 'free']);
/** Frames that must draw, with the camera held, after the release. */
export const RELEASE_FRAMES = 2;
/** Longest the hold is kept after the release when no frame draws (a stalled scene). */
export const RELEASE_DELAY_MS = 500;

/**
 * Whether a drag-drawn tool is armed right now.
 * @param {Document} doc
 * @returns {boolean}
 */
export function isBoxToolArmed(doc) {
  const classes = doc?.body?.classList;
  if (!classes) return false;
  if (BOX_TOOL_BODY_CLASSES.some((name) => classes.contains(name))) return true;
  if (!classes.contains('gev-drawing')) return false;
  const shape = doc
    .querySelector?.('#draw-mode-row [role="radio"][aria-checked="true"]')
    ?.getAttribute?.('data-shape');
  return DRAG_SHAPES.includes(shape);
}

const END_EVENTS = ['pointerup', 'pointercancel', 'touchend', 'touchcancel'];

/**
 * @param {object} options
 * @param {object} options.viewer The map viewer (for the camera hold).
 * @param {Document} [options.documentRef]
 * @param {Window} [options.windowRef]
 * @param {{suspendCamera: (reason: string) => () => void}} [options.input]
 * @param {number} [options.releaseDelayMs]
 * @param {Function} [options.setTimer]
 * @param {Function} [options.clearTimer]
 * @returns {{destroy: () => void, held: () => boolean}}
 */
export function bindBoxDragGuard({
  viewer,
  documentRef = globalThis.document,
  windowRef = globalThis.window,
  input,
  releaseDelayMs = RELEASE_DELAY_MS,
  setTimer = (fn, ms) => globalThis.setTimeout(fn, ms),
  clearTimer = (id) => globalThis.clearTimeout(id),
} = {}) {
  let release = null;
  let pressId; // the pointer that took the hold
  let timer = null;
  let stopFrames = null; // the postRender listener of a release in progress
  let destroyed = false;

  const cancelTimer = () => {
    if (timer !== null) clearTimer(timer);
    timer = null;
  };
  const letGo = () => {
    cancelTimer();
    stopFrames?.();
    stopFrames = null;
    const done = release;
    release = null;
    try {
      done?.();
    } catch {
      // A hold that cannot be returned is already gone.
    }
  };
  // Only the map's own canvas counts; with none known, no hold is taken.
  const isMapCanvas = (target) => {
    const canvas = canvasOf(viewer);
    return Boolean(canvas) && target === canvas;
  };
  const onDown = (event) => {
    if (destroyed || event?.isPrimary === false) return;
    if (event?.pointerType === 'mouse' && event.button !== 0) return;
    const armed = isBoxToolArmed(documentRef);
    // A tool that disarmed (or a press anywhere else) must not keep the map
    // held or swallow an ordinary drag.
    if (release && !armed) letGo();
    if (!armed || !isMapCanvas(event?.target)) return;
    cancelTimer(); // a new press during the tail keeps the same hold
    stopFrames?.();
    stopFrames = null;
    if (release) {
      pressId = event?.pointerId;
      return;
    }
    try {
      release = (input ?? inputFor(viewer)).suspendCamera('byrdit-box-drag');
      pressId = event?.pointerId;
    } catch {
      release = null;
    }
  };
  const onEnd = (event) => {
    if (!release || timer !== null) return;
    // Only the pressing pointer ends the hold: a second finger lifting while
    // the first is still down must not hand the map back mid-drag (touchend
    // waits for the last finger; the pressing pointer's own pointerup ends it).
    if (String(event?.type).startsWith('touch')) {
      if ((event.touches?.length ?? 0) > 0) return;
    } else if (event?.pointerId !== pressId) return;
    // Frames must draw while the camera is held, so the map drops the last
    // move it queued instead of replaying it on the release. The hold goes
    // back after RELEASE_FRAMES frames; the timer is only the cap for a scene
    // that draws nothing.
    const scene = viewer?.scene;
    let frames = 0;
    const onFrame = () => {
      frames += 1;
      if (frames >= RELEASE_FRAMES) letGo();
      else scene?.requestRender?.();
    };
    const listen = scene?.postRender?.addEventListener?.(onFrame);
    if (typeof listen === 'function') stopFrames = listen;
    scene?.requestRender?.();
    timer = setTimer(letGo, releaseDelayMs);
  };

  windowRef?.addEventListener?.('pointerdown', onDown, true);
  for (const name of END_EVENTS)
    windowRef?.addEventListener?.(name, onEnd, true);
  windowRef?.addEventListener?.('blur', letGo);

  return {
    held: () => release !== null,
    destroy() {
      if (destroyed) return;
      destroyed = true;
      windowRef?.removeEventListener?.('pointerdown', onDown, true);
      for (const name of END_EVENTS)
        windowRef?.removeEventListener?.(name, onEnd, true);
      windowRef?.removeEventListener?.('blur', letGo);
      letGo();
    },
  };
}
