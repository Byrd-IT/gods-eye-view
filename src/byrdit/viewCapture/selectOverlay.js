/**
 * Region select overlay for the CAPTURE button (card t_b5fa742a, helper B).
 *
 * After a frame is captured the caller shows this full-screen overlay with
 * the FROZEN frame, so what is picked is exactly what was captured: drag a
 * box, free-draw an outline (closed automatically on release), take the
 * whole view, or cancel.
 *
 * The overlay is self-contained: it takes the frame and the canvas rect, and
 * resolves with either a region built by region.js (injectable for tests) or
 * a whole-view / cancel outcome. It never touches the viewer, the capture
 * pipeline or the network. Every node is built with createElement, never
 * from an HTML string, and every user-visible string goes through t()
 * (src/i18n); styles live in viewCapture.css.
 */
import { t } from '../../i18n/index.js';
import {
  regionFromBox as defaultRegionFromBox,
  regionFromPath as defaultRegionFromPath,
} from './region.js';

/** Root class of the overlay (viewCapture.css styles it). */
export const OVERLAY_CLASS = 'gev-capture-select';

const SVG_NS = 'http://www.w3.org/2000/svg';
/** The two drag modes, in toolbar order. */
const MODES = Object.freeze(['box', 'free']);

/** The hint under the toolbar for a mode (exact contract strings). */
function hintFor(mode) {
  return mode === 'free'
    ? t('Draw around what you want to send; let go to close the shape')
    : t('Drag a box around what you want to send');
}

/** A pointer position relative to the stage (the contract's space). */
function pointIn(event, rect) {
  return {
    x: Number(event.clientX) - rect.left,
    y: Number(event.clientY) - rect.top,
  };
}

/** SVG geometry is text; keep one place that stringifies it. */
function attr(node, name, value) {
  node.setAttribute(name, String(value));
}

/** 'x,y x,y …' for a polyline / polygon. */
function pointsText(points) {
  return points.map((point) => `${point.x},${point.y}`).join(' ');
}

/**
 * Shows the region picker and waits for the owner's choice.
 *
 * @param {object} options
 * @param {Document} options.doc The document to mount into.
 * @param {Window} options.win The window (fallback document owner).
 * @param {string} options.imageUrl The frozen frame to select on.
 * @param {{left:number, top:number, width:number, height:number}} options.rect
 *   Where the canvas sat in the viewport (CSS px); also the stage.
 * @param {'box'|'free'} [options.initialMode] The starting mode.
 * @param {Function} [options.regionFromBox] region.js builder (injectable).
 * @param {Function} [options.regionFromPath] region.js builder (injectable).
 * @returns {{result: Promise<object>, close: Function}} `result` resolves
 *   with `{kind:'region', region}`, `{kind:'whole'}` or `{kind:'cancel'}`;
 *   `close()` cancels while still open and is safe to call twice.
 */
export function selectRegion({
  doc,
  win,
  imageUrl,
  rect,
  initialMode = 'box',
  regionFromBox = defaultRegionFromBox,
  regionFromPath = defaultRegionFromPath,
}) {
  const page = doc ?? win?.document;
  const view = { width: rect.width, height: rect.height };
  let mode = MODES.includes(initialMode) ? initialMode : 'box';
  /** The drag in progress: one pointer, one mode, its points. */
  let draft = null;
  let settled = false;
  let resolveResult = null;
  const result = new Promise((resolve) => {
    resolveResult = resolve;
  });

  // ── Elements ────────────────────────────────────────────────────────────
  const root = page.createElement('div');
  root.className = OVERLAY_CLASS;
  root.setAttribute('role', 'dialog');
  root.setAttribute('aria-modal', 'true');
  root.setAttribute('aria-label', t('Choose what to send'));

  const stage = page.createElement('div');
  stage.className = `${OVERLAY_CLASS}-stage`;
  Object.assign(stage.style, {
    left: `${rect.left}px`,
    top: `${rect.top}px`,
    width: `${rect.width}px`,
    height: `${rect.height}px`,
  });

  const image = page.createElement('img');
  image.className = `${OVERLAY_CLASS}-image`;
  image.setAttribute('src', imageUrl);
  image.setAttribute('draggable', 'false');
  image.setAttribute('alt', '');

  const shapes = page.createElementNS(SVG_NS, 'svg');
  shapes.setAttribute('class', `${OVERLAY_CLASS}-shapes`);
  shapes.setAttribute('aria-hidden', 'true');
  shapes.setAttribute('focusable', 'false');
  const boxShape = page.createElementNS(SVG_NS, 'rect');
  boxShape.setAttribute('class', `${OVERLAY_CLASS}-rect`);
  const pathShape = page.createElementNS(SVG_NS, 'polyline');
  pathShape.setAttribute('class', `${OVERLAY_CLASS}-path`);
  const closedShape = page.createElementNS(SVG_NS, 'polygon');
  closedShape.setAttribute('class', `${OVERLAY_CLASS}-shape`);
  for (const shape of [boxShape, pathShape, closedShape]) {
    shape.style.display = 'none';
  }
  shapes.append(boxShape, pathShape, closedShape);
  stage.append(image, shapes);

  const toolbar = page.createElement('div');
  toolbar.className = `${OVERLAY_CLASS}-toolbar`;
  const hint = page.createElement('p');
  hint.className = `${OVERLAY_CLASS}-hint`;
  hint.setAttribute('role', 'status');
  hint.setAttribute('aria-live', 'polite');

  /** A toolbar button; `name` is its contract class suffix, `label` is
   *  already translated (literal t() calls keep the i18n scan complete). */
  function toolbarButton(name, label) {
    const button = page.createElement('button');
    button.type = 'button';
    button.className = `${OVERLAY_CLASS}-button ${OVERLAY_CLASS}-${name}`;
    button.textContent = label;
    return button;
  }

  function modeButton(name, label) {
    const button = toolbarButton(name, label);
    button.setAttribute('aria-pressed', 'false');
    button.addEventListener('click', () => setMode(name));
    return button;
  }

  const boxButton = modeButton('box', t('Box'));
  const freeButton = modeButton('free', t('Free draw'));
  const wholeButton = toolbarButton('whole', t('Whole view'));
  const cancelButton = toolbarButton('cancel', t('Cancel'));
  toolbar.append(boxButton, freeButton, wholeButton, cancelButton, hint);

  // ── Draft drawing ───────────────────────────────────────────────────────
  function clearShapes() {
    boxShape.style.display = 'none';
    for (const name of ['x', 'y', 'width', 'height']) {
      boxShape.removeAttribute(name);
    }
    pathShape.style.display = 'none';
    pathShape.setAttribute('points', '');
    closedShape.style.display = 'none';
    closedShape.setAttribute('points', '');
  }

  /** Give the pointer back; engines without capture throw here. */
  function releaseCapture(pointerId) {
    try {
      stage.releasePointerCapture?.(pointerId);
    } catch {
      /* the pointer was never captured on this stage */
    }
  }

  function dropDraft() {
    if (!draft) return;
    const { pointerId } = draft;
    draft = null;
    releaseCapture(pointerId);
    clearShapes();
  }

  function paint() {
    if (!draft) return;
    if (draft.mode === 'box') {
      const { start, points } = draft;
      const end = points[points.length - 1];
      attr(boxShape, 'x', Math.min(start.x, end.x));
      attr(boxShape, 'y', Math.min(start.y, end.y));
      attr(boxShape, 'width', Math.abs(end.x - start.x));
      attr(boxShape, 'height', Math.abs(end.y - start.y));
      boxShape.style.display = '';
      return;
    }
    pathShape.setAttribute('points', pointsText(draft.points));
    pathShape.style.display = '';
  }

  /** A refused pick keeps the overlay open and says why. */
  function finishRegion(region) {
    if (!region) {
      clearShapes();
      hint.textContent = t('Too small - drag a larger area');
      return;
    }
    settle({ kind: 'region', region });
  }

  // ── Pointer ─────────────────────────────────────────────────────────────
  function onPointerDown(event) {
    if (draft || (event.button ?? 0) !== 0) return;
    event.preventDefault?.();
    const point = pointIn(event, rect);
    draft = {
      pointerId: event.pointerId,
      mode,
      start: point,
      points: [point],
    };
    hint.textContent = hintFor(mode);
    try {
      stage.setPointerCapture?.(event.pointerId);
    } catch {
      /* not every engine captures; the stage still receives the moves */
    }
    paint();
  }

  function onPointerMove(event) {
    if (!draft || event.pointerId !== draft.pointerId) return;
    event.preventDefault?.();
    draft.points.push(pointIn(event, rect));
    paint();
  }

  function onPointerUp(event) {
    if (!draft || event.pointerId !== draft.pointerId) return;
    event.preventDefault?.();
    draft.points.push(pointIn(event, rect));
    const finished = draft;
    draft = null;
    releaseCapture(finished.pointerId);
    if (finished.mode === 'box') {
      const points = finished.points;
      const end = points[points.length - 1];
      finishRegion(regionFromBox(finished.start, end, view));
      return;
    }
    // The outline closes on release: show the closed shape, then hand it on.
    closedShape.setAttribute('points', pointsText(finished.points));
    closedShape.style.display = '';
    pathShape.style.display = 'none';
    finishRegion(regionFromPath(finished.points, view));
  }

  function onPointerCancel(event) {
    if (!draft || event.pointerId !== draft.pointerId) return;
    dropDraft();
  }

  // ── Toolbar, keys, teardown ─────────────────────────────────────────────
  function setMode(next) {
    if (!MODES.includes(next)) return;
    if (draft) dropDraft();
    mode = next;
    applyMode();
    hint.textContent = hintFor(mode);
  }

  function applyMode() {
    const pressed = (name) => (mode === name ? 'true' : 'false');
    boxButton.setAttribute('aria-pressed', pressed('box'));
    freeButton.setAttribute('aria-pressed', pressed('free'));
  }

  function onKeyDown(event) {
    if (event.key !== 'Escape') return;
    event.preventDefault?.();
    settle({ kind: 'cancel' });
  }

  const listeners = [
    [stage, 'pointerdown', onPointerDown],
    [stage, 'pointermove', onPointerMove],
    [stage, 'pointerup', onPointerUp],
    [stage, 'pointercancel', onPointerCancel],
    [stage, 'lostpointercapture', onPointerCancel],
  ];

  /** Resolve once, drop every listener and the root; later calls do nothing. */
  function settle(value) {
    if (settled) return;
    settled = true;
    dropDraft();
    for (const [target, type, handler] of listeners) {
      target.removeEventListener(type, handler);
    }
    page.removeEventListener('keydown', onKeyDown, true);
    root.remove();
    resolveResult(value);
  }

  function close() {
    settle({ kind: 'cancel' });
  }

  wholeButton.addEventListener('click', () => settle({ kind: 'whole' }));
  cancelButton.addEventListener('click', () => settle({ kind: 'cancel' }));
  for (const [target, type, handler] of listeners) {
    target.addEventListener(type, handler);
  }
  page.addEventListener('keydown', onKeyDown, true);
  applyMode();
  hint.textContent = hintFor(mode);

  root.append(stage, toolbar);
  page.body.append(root);

  return { result, close };
}
