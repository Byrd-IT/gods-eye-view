/**
 * Captures what the renderer is showing, as a JPEG data URL (contract §3
 * `image`). Nothing here asks the browser for a screen-capture permission: the
 * frame comes from the renderer's own capture port, the same pixels it
 * presented.
 *
 *   await renderFreshFrame(viewer)         // draw the current view once
 *   rendererOf(viewer).capture({ type: 'jpeg', quality, scale })
 *
 * `scale` is relative to the canvas's CSS size, so the output is capped by
 * `maxSide` on its long side and never upscaled past the device pixel ratio.
 * A result over 6 MiB is re-encoded once, smaller and coarser, and dropped
 * with a short reason if it is still too large.
 *
 * The viewer is only ever touched through rendererOf/canvasOf (the
 * viewer-access ratchet counts direct scene/camera/canvas reads).
 */
import { canvasOf, findFrame, rendererOf } from '../../render/rendererOf.js';

/** How long to wait for the requested frame before reading the last one. */
export const FRESH_FRAME_WAIT_MS = 400;

/**
 * Ask the renderer for one frame and wait (bounded) until it is presented, so
 * the capture shows the view as it is now. Resolves true when that frame was
 * drawn, false otherwise (no frame port, hidden tab, timeout); never throws.
 * The same steps as the voice viewport capture, kept here so the capture
 * control does not pull the voice package into the shell bundle.
 * @param {object} viewer
 * @returns {Promise<boolean>}
 */
export async function renderFreshFrame(
  viewer,
  { wait = FRESH_FRAME_WAIT_MS, find = findFrame } = {},
) {
  let frame = null;
  try {
    frame = find(viewer);
  } catch {
    return false;
  }
  if (!frame || typeof frame.on !== 'function') return false;
  if (typeof document !== 'undefined' && document.hidden) return false;
  try {
    return await new Promise((resolve) => {
      let settled = false;
      let remove = () => {};
      const done = (value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        try {
          remove();
        } catch {
          // A port that cannot remove its listener changes nothing here.
        }
        resolve(value);
      };
      const timer = setTimeout(() => done(false), wait);
      remove = frame.on('postRender', () => done(true)) ?? (() => {});
      frame.requestRender?.('view-capture');
    });
  } catch {
    return false;
  }
}

/** The largest decoded JPEG the server accepts (contract §2). */
export const MAX_IMAGE_BYTES = 6 * 1024 * 1024;
/** The long side of the captured frame, in pixels. */
export const DEFAULT_MAX_SIDE = 1920;
/** JPEG quality of the first try. */
export const DEFAULT_QUALITY = 0.85;

const BASE64 =
  'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

/** Base64 of bytes, without pulling in a DOM or Node-specific API. */
export function bytesToBase64(bytes) {
  let out = '';
  let i = 0;
  const n = bytes.length;
  for (; i + 2 < n; i += 3) {
    const word = (bytes[i] << 16) | (bytes[i + 1] << 8) | bytes[i + 2];
    out +=
      BASE64[(word >> 18) & 63] +
      BASE64[(word >> 12) & 63] +
      BASE64[(word >> 6) & 63] +
      BASE64[word & 63];
  }
  const left = n - i;
  if (left === 1) {
    const word = bytes[i] << 16;
    out += `${BASE64[(word >> 18) & 63]}${BASE64[(word >> 12) & 63]}==`;
  } else if (left === 2) {
    const word = (bytes[i] << 16) | (bytes[i + 1] << 8);
    out += `${BASE64[(word >> 18) & 63]}${BASE64[(word >> 12) & 63]}${BASE64[(word >> 6) & 63]}=`;
  }
  return out;
}

/**
 * Where the canvas sits in the viewport, for the select overlay's stage. A
 * canvas that cannot measure itself (or answers nonsense) is treated as
 * filling the viewport from its top-left corner.
 * @param {object} canvas
 * @param {number} cssWidth
 * @param {number} cssHeight
 * @returns {{left: number, top: number, width: number, height: number}}
 */
export function viewportRect(canvas, cssWidth, cssHeight) {
  const fallback = { left: 0, top: 0, width: cssWidth, height: cssHeight };
  let raw = null;
  try {
    raw = canvas?.getBoundingClientRect?.();
  } catch {
    return fallback;
  }
  if (!raw || typeof raw !== 'object') return fallback;
  const rect = {
    left: Number(raw.left),
    top: Number(raw.top),
    width: Number(raw.width),
    height: Number(raw.height),
  };
  const finite = Object.values(rect).every((value) => Number.isFinite(value));
  return finite ? rect : fallback;
}

/** The output size a capture at `scale` over the canvas's CSS size asks for. */
export function outputSize(cssWidth, cssHeight, scale) {
  return {
    width: Math.max(1, Math.round(cssWidth * scale)),
    height: Math.max(1, Math.round(cssHeight * scale)),
  };
}

/** `maxSide / longSide`, never above the device pixel ratio, never upscaling. */
export function captureScale(cssWidth, cssHeight, { maxSide, dpr }) {
  const longSide = Math.max(cssWidth, cssHeight);
  if (!(longSide > 0)) return 0;
  return Math.min(dpr > 0 ? dpr : 1, maxSide / longSide);
}

async function asDataUrl(blob) {
  const bytes = new Uint8Array(await blob.arrayBuffer());
  return { bytes, dataUrl: `data:image/jpeg;base64,${bytesToBase64(bytes)}` };
}

/**
 * @param {object} options
 * @param {object} options.viewer The viewer the renderer is bound to.
 * @param {number} [options.maxSide] Long side of the output, in pixels.
 * @param {number} [options.quality] JPEG quality, 0..1.
 * @returns {Promise<{dataUrl: string, width: number, height: number}>}
 *   Rejects with an Error whose message is a short reason.
 */
export async function captureFrame({
  viewer,
  maxSide = DEFAULT_MAX_SIDE,
  quality = DEFAULT_QUALITY,
  renderFresh = renderFreshFrame,
  rendererFor = rendererOf,
  canvasFor = canvasOf,
} = {}) {
  // A fresh frame, so the image is what is on screen now rather than whatever
  // the idle loop last drew. It answers false (hidden tab, no frame port) and
  // never throws; the last presented frame is still worth capturing.
  try {
    await renderFresh(viewer);
  } catch {
    // Fall through: the renderer's last presented frame is still an answer.
  }

  const renderer = rendererFor(viewer);
  if (!renderer || typeof renderer.capture !== 'function')
    throw new Error('renderer unavailable');

  const canvas = canvasFor(viewer);
  const cssWidth = Number(canvas?.clientWidth ?? canvas?.width ?? 0);
  const cssHeight = Number(canvas?.clientHeight ?? canvas?.height ?? 0);
  if (!(cssWidth > 0 && cssHeight > 0)) throw new Error('no view to capture');

  const dpr = Number(globalThis.devicePixelRatio ?? 1);
  const first = captureScale(cssWidth, cssHeight, { maxSide, dpr });
  if (!(first > 0)) throw new Error('no view to capture');

  const grab = async (scale, jpegQuality) => {
    const blob = await renderer.capture({
      type: 'jpeg',
      quality: jpegQuality,
      scale,
    });
    if (!blob || typeof blob.arrayBuffer !== 'function')
      throw new Error('empty image');
    const { bytes, dataUrl } = await asDataUrl(blob);
    if (!bytes.length) throw new Error('empty image');
    return { bytes: bytes.length, dataUrl, scale };
  };

  let shot;
  try {
    shot = await grab(first, quality);
  } catch (error) {
    throw new Error(shortReason(error, 'capture failed'));
  }
  // Over the server's ceiling: one smaller, coarser try, then give up.
  if (shot.bytes > MAX_IMAGE_BYTES) {
    try {
      shot = await grab(first * 0.75, 0.7);
    } catch (error) {
      throw new Error(shortReason(error, 'capture failed'));
    }
    if (shot.bytes > MAX_IMAGE_BYTES) throw new Error('image too large');
  }

  return {
    dataUrl: shot.dataUrl,
    ...outputSize(cssWidth, cssHeight, shot.scale),
    // Where the pixels came from: the CSS size the region tools measure in,
    // and the canvas's place in the viewport for the select overlay.
    view: { width: cssWidth, height: cssHeight },
    rect: viewportRect(canvas, cssWidth, cssHeight),
  };
}

/** A short, log-safe reason from whatever the renderer threw. */
function shortReason(error, fallback) {
  const text = typeof error?.message === 'string' ? error.message.trim() : '';
  if (!text) return fallback;
  return text.length > 80 ? `${text.slice(0, 77)}...` : text;
}
