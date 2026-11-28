/**
 * The region a capture is cut down to (contract §4-5). Everything here is CSS
 * px relative to the map canvas's top-left corner, the same space the select
 * overlay draws in, so the geometry is pure and unit-testable in node:
 *
 *   regionFromBox(a, b, view)     // a drag rectangle, in any direction
 *   regionFromPath(points, view)  // a free-drawn outline, closed on release
 *   cropToRegion({ dataUrl, region })
 *
 * `normalizeBox` clamps a drag into the view, and `regionFrom*` answer null for
 * anything too small to be worth sending, so the overlay can refuse it and stay
 * open. A free outline keeps its ring (open, counter-clockwise, the same
 * helpers the drone plan tools use) and the crop dims everything outside it.
 *
 * No Cesium and no DOM globals at import time: the image and canvas defaults
 * read `globalThis` only when a crop actually runs, and both are injectable.
 */
import {
  normalizeRing,
  signedArea,
} from '../dronePlan/polygon.js';
import { MAX_IMAGE_BYTES } from './frame.js';

/** The smallest selection worth sending, in CSS px on either side. */
export const MIN_REGION_PX = 12;
/** A free outline is decimated evenly to this many points. */
export const MAX_PATH_POINTS = 400;
/** How dark everything outside a free outline is drawn. */
export const DIM_ALPHA = 0.6;
/** The colour of the line drawn on a free outline's edge. */
export const OUTLINE_COLOR = '#36bfff';
/** Width of that line, in image px. */
const OUTLINE_WIDTH = 2;

const finite = (value, fallback = 0) =>
  Number.isFinite(Number(value)) ? Number(value) : fallback;

const clamp = (value, lo, hi) => Math.min(hi, Math.max(lo, value));

/** The view's size, with a missing or broken size read as zero. */
function viewSize(view) {
  return {
    width: Math.max(0, finite(view?.width)),
    height: Math.max(0, finite(view?.height)),
  };
}

/**
 * A drag from `a` to `b` as {x, y, w, h}, whichever way it was dragged, with
 * every edge clamped into the view.
 * @param {{x: number, y: number}} a
 * @param {{x: number, y: number}} b
 * @param {{width: number, height: number}} view
 * @returns {{x: number, y: number, w: number, h: number}}
 */
export function normalizeBox(a, b, view) {
  const { width, height } = viewSize(view);
  const x1 = clamp(finite(a?.x), 0, width);
  const y1 = clamp(finite(a?.y), 0, height);
  const x2 = clamp(finite(b?.x), 0, width);
  const y2 = clamp(finite(b?.y), 0, height);
  const left = Math.min(x1, x2);
  const top = Math.min(y1, y2);
  return {
    x: left,
    y: top,
    w: Math.max(x1, x2) - left,
    h: Math.max(y1, y2) - top,
  };
}

/**
 * Drop the points closer than `minStep` to the last one kept, then decimate
 * evenly so the ring never carries more than MAX_PATH_POINTS of them.
 * @param {Array<{x: number, y: number}>} points
 * @param {number} [minStep] CSS px between kept points.
 * @returns {Array<{x: number, y: number}>}
 */
export function simplifyPath(points, minStep = 3) {
  const step = Math.max(0, finite(minStep, 0));
  const kept = [];
  for (const point of points ?? []) {
    if (!Number.isFinite(point?.x) || !Number.isFinite(point?.y)) continue;
    const last = kept[kept.length - 1];
    if (last && Math.hypot(point.x - last.x, point.y - last.y) < step) {
      continue;
    }
    kept.push({ x: point.x, y: point.y });
  }
  if (kept.length <= MAX_PATH_POINTS) return kept;
  const even = [];
  const span = kept.length - 1;
  for (let i = 0; i < MAX_PATH_POINTS; i += 1) {
    even.push(kept[Math.round((i * span) / (MAX_PATH_POINTS - 1))]);
  }
  return even;
}

/**
 * The bounding box of a path, or null when it has no usable point.
 * @param {Array<{x: number, y: number}>} points
 * @returns {{x: number, y: number, w: number, h: number} | null}
 */
export function pathBounds(points) {
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  let count = 0;
  for (const point of points ?? []) {
    if (!Number.isFinite(point?.x) || !Number.isFinite(point?.y)) continue;
    count += 1;
    if (point.x < minX) minX = point.x;
    if (point.y < minY) minY = point.y;
    if (point.x > maxX) maxX = point.x;
    if (point.y > maxY) maxY = point.y;
  }
  if (!count) return null;
  return { x: minX, y: minY, w: maxX - minX, h: maxY - minY };
}

/** Too small to bother with, on either side of its bounding box. */
function tooSmall(box) {
  return !box || box.w < MIN_REGION_PX || box.h < MIN_REGION_PX;
}

/**
 * The box a drag selects, or null when either side is under MIN_REGION_PX.
 * @param {{x: number, y: number}} a
 * @param {{x: number, y: number}} b
 * @param {{width: number, height: number}} view
 * @returns {{mode: 'box', box: object, view: object} | null}
 */
export function regionFromBox(a, b, view) {
  const box = normalizeBox(a, b, view);
  if (tooSmall(box)) return null;
  return { mode: 'box', box, view: viewSize(view) };
}

/**
 * The outline a free draw selects: clamped into the view, simplified, closed
 * counter-clockwise and open (the first point is not repeated). Null when it
 * has fewer than 3 points, a bounding box side under MIN_REGION_PX, or no
 * real area (a straight line).
 * @param {Array<{x: number, y: number}>} points
 * @param {{width: number, height: number}} view
 * @returns {{mode: 'free', box: object, ring: Array, view: object} | null}
 */
export function regionFromPath(points, view) {
  const size = viewSize(view);
  const clamped = [];
  for (const point of points ?? []) {
    if (!Number.isFinite(point?.x) || !Number.isFinite(point?.y)) continue;
    clamped.push({
      x: clamp(point.x, 0, size.width),
      y: clamp(point.y, 0, size.height),
    });
  }
  const ring = normalizeRing(simplifyPath(clamped));
  if (ring.length < 3) return null;
  const box = pathBounds(ring);
  if (tooSmall(box)) return null;
  const floor = (MIN_REGION_PX * MIN_REGION_PX) / 2;
  if (Math.abs(signedArea(ring)) < floor) return null;
  return { mode: 'free', box, ring, view: size };
}

const whole = (n) => Math.round(finite(n));

/**
 * The one line the capture summary adds for the selection, in English (it goes
 * to Hermes, not through t()).
 * @param {object | null} region
 * @param {{width: number, height: number}} view
 * @returns {{source: string, title: string, text: string}}
 */
export function describeRegion(region, view) {
  const size = viewSize(region?.view ?? view);
  const ofView = `the ${whole(size.width)}\u00d7${whole(size.height)} px view`;
  const box = region?.box ?? { x: 0, y: 0, w: size.width, h: size.height };
  const at = `px at left ${whole(box.x)}, top ${whole(box.y)} of ${ofView}`;
  let text;
  if (!region || region.mode === 'whole') {
    text = `Whole view (${whole(size.width)}\u00d7${whole(size.height)} px)`;
  } else if (region.mode === 'box') {
    const w = whole(box.w);
    const h = whole(box.h);
    text = `Box ${w}\u00d7${h} ${at}`;
  } else {
    const points = region.ring?.length ?? 0;
    const w = whole(box.w);
    const h = whole(box.h);
    text =
      `Free-drawn outline (${points} points), ${w}\u00d7${h} ${at}; ` +
      'outside the outline dimmed';
  }
  return { source: 'capture-region', title: 'Selected area', text };
}

/** A decode of an image data URL, on load, rejecting on error. */
function defaultLoadImage(dataUrl) {
  return new Promise((resolve, reject) => {
    const image = new globalThis.Image();
    image.onload = () => resolve(image);
    image.onerror = () => reject(new Error('image could not be loaded'));
    image.src = dataUrl;
  });
}

/** A canvas of the given size, through the document. */
function defaultMakeCanvas(width, height) {
  const canvas = globalThis.document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  return canvas;
}

/** The bytes a base64 payload decodes to, without decoding it. */
function base64Bytes(dataUrl) {
  const comma = dataUrl.indexOf(',');
  if (comma < 0) return 0;
  const payload = dataUrl.slice(comma + 1);
  const padding = payload.endsWith('==') ? 2 : payload.endsWith('=') ? 1 : 0;
  return Math.floor((payload.length * 3) / 4) - padding;
}

/** The ring in the crop's own pixels, as a path on `ctx`. */
function ringPath(ctx, ring, box, width, height) {
  const sx = box.w > 0 ? width / box.w : 1;
  const sy = box.h > 0 ? height / box.h : 1;
  ring.forEach((point, index) => {
    const x = (point.x - box.x) * sx;
    const y = (point.y - box.y) * sy;
    if (index === 0) ctx.moveTo(x, y);
    else ctx.lineTo(x, y);
  });
  ctx.closePath();
}

/**
 * Cut the selected area out of a captured frame.
 *
 * The frame is in device px and the region in CSS px, so both axes are scaled
 * by the image's size over the view's. A free outline draws the crop first,
 * dims everything outside the ring, then traces the ring.
 *
 * @param {object} options
 * @param {string} options.dataUrl The whole captured frame.
 * @param {object | null} options.region From regionFromBox/regionFromPath.
 * @param {number} [options.quality] JPEG quality, 0..1.
 * @param {Function} [options.loadImage] Image loader, injectable for tests.
 * @param {Function} [options.makeCanvas] Canvas factory, injectable.
 * @returns {Promise<{dataUrl: string, width: number, height: number}>}
 *   Rejects with an Error whose message is a short, fixed reason.
 */
export async function cropToRegion({
  dataUrl,
  region,
  quality = 0.9,
  loadImage = defaultLoadImage,
  makeCanvas = defaultMakeCanvas,
} = {}) {
  if (!region || !region.box) throw new Error('nothing to cut');
  const size = viewSize(region.view);
  if (!(size.width > 0 && size.height > 0)) throw new Error('nothing to cut');

  let image;
  try {
    image = await loadImage(dataUrl);
  } catch {
    throw new Error('image could not be loaded');
  }
  const imageWidth = finite(image?.naturalWidth);
  const imageHeight = finite(image?.naturalHeight);
  if (!(imageWidth > 0 && imageHeight > 0)) {
    throw new Error('image could not be loaded');
  }

  const box = normalizeBox(
    { x: region.box.x, y: region.box.y },
    { x: region.box.x + region.box.w, y: region.box.y + region.box.h },
    size,
  );
  const scaleX = imageWidth / size.width;
  const scaleY = imageHeight / size.height;
  const sourceX = clamp(box.x * scaleX, 0, imageWidth);
  const sourceY = clamp(box.y * scaleY, 0, imageHeight);
  const sourceW = clamp(box.w * scaleX, 0, imageWidth - sourceX);
  const sourceH = clamp(box.h * scaleY, 0, imageHeight - sourceY);
  if (!(sourceW > 0 && sourceH > 0)) throw new Error('nothing to cut');

  const width = Math.max(1, Math.min(imageWidth, Math.round(sourceW)));
  const height = Math.max(1, Math.min(imageHeight, Math.round(sourceH)));

  let canvas;
  try {
    canvas = makeCanvas(width, height);
  } catch {
    throw new Error('could not encode the image');
  }
  const ctx = canvas?.getContext?.('2d');
  if (!ctx) throw new Error('could not encode the image');

  ctx.drawImage(
    image,
    sourceX,
    sourceY,
    sourceW,
    sourceH,
    0,
    0,
    width,
    height,
  );

  const ring = region.mode === 'free' ? region.ring ?? [] : [];
  if (ring.length >= 3) {
    ctx.fillStyle = `rgba(0, 0, 0, ${DIM_ALPHA})`;
    ctx.beginPath();
    ctx.rect(0, 0, width, height);
    ringPath(ctx, ring, box, width, height);
    ctx.fill('evenodd');
    ctx.lineWidth = OUTLINE_WIDTH;
    ctx.strokeStyle = OUTLINE_COLOR;
    ctx.beginPath();
    ringPath(ctx, ring, box, width, height);
    ctx.stroke();
  }

  let cut;
  try {
    cut = canvas.toDataURL('image/jpeg', quality);
  } catch {
    throw new Error('could not encode the image');
  }
  if (typeof cut !== 'string' || !cut.startsWith('data:image/jpeg')) {
    throw new Error('could not encode the image');
  }
  if (base64Bytes(cut) > MAX_IMAGE_BYTES) throw new Error('image too large');

  return { dataUrl: cut, width, height };
}
