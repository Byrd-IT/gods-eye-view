/**
 * @module byrdit/viewCapture/sharpGrab
 * @description The sharp grab of a selected area (card t_640afb38). Once the
 * owner has drawn his box on the frozen frame, and only while the view is
 * still exactly the one he captured:
 *
 *   1. the scene is drawn at a higher pixel ratio (the renderer's quality
 *      port), so the box itself has at least its native on-screen pixels and
 *      a long side of TARGET_LONG_SIDE_PX where the caps allow it (the
 *      renderer's 4x ratio: a box of at least 400 CSS px; the drawing
 *      buffer's size); what came into view at that detail is waited for
 *      (bounded);
 *   2. the box is read at that resolution: the image that is sent;
 *   3. every registered overlay is hidden (`cleanView.js`), one frame drawn,
 *      the four corners picked on the scene under them (`geoRegion.js`), and
 *      the same box read again: the clean copy, base map only;
 *   4. the overlays and the pixel ratio go back to exactly what they were,
 *      whatever happened above (finally blocks).
 *
 * If the camera moved (or the view was resized) since the capture, nothing
 * is grabbed or picked: the frozen frame stays the image and the region says
 * why it has no corners.
 * Any other failure falls back the same way, step by step, with a reason.
 * Never throws.
 */
import {
  canvasOf as defaultCanvasOf,
  findCamera as defaultFindCamera,
  findQuery as defaultFindQuery,
  rendererOf as defaultRendererOf,
} from '../../render/rendererOf.js';
import { bytesToBase64, renderFreshFrame } from './frame.js';
import { buildRegionGeo, pickRegionCorners } from './geoRegion.js';
import { hideForCleanCapture } from './cleanView.js';
import { cropToRegion } from './region.js';
import { samePose, snapshotPose } from './poseMatch.js';

/** The long side the selected area is grabbed at, where the view allows. */
export const TARGET_LONG_SIDE_PX = 1600;
/** The highest pixel ratio asked of the renderer (its own quality cap). */
export const MAX_GRAB_SCALE = 4;
/** The most drawing-buffer pixels a grab may ask for (8192 × 4096). */
export const MAX_BUFFER_PIXELS = 8192 * 4096;
/** The longest drawing-buffer side asked for when the GPU does not say. */
export const DEFAULT_MAX_BUFFER_SIDE = 8192;
/** How long the finer tiles may take to arrive before the grab goes ahead. */
export const SETTLE_TIMEOUT_MS = 8000;
/** JPEG quality of each grab. */
export const GRAB_QUALITY = 0.9;
/** One grab larger than this is re-encoded smaller (server cap is 6 MiB). */
export const MAX_GRAB_BYTES = 5.5 * 1024 * 1024;

const finite = (value) => typeof value === 'number' && Number.isFinite(value);
const round2 = (value) => Math.round(value * 100) / 100;

/**
 * The pixel ratio to draw the scene at for a box: its device pixels at least,
 * TARGET_LONG_SIDE_PX on its long side if more, capped by MAX_GRAB_SCALE and
 * by what the drawing buffer may be.
 * @param {{w: number, h: number}} box CSS px.
 * @param {{width: number, height: number}} view CSS px.
 * @param {{dpr?: number, maxBufferSide?: number}} [limits]
 * @returns {number}
 */
export function grabScale(box, view, { dpr = 1, maxBufferSide = 0 } = {}) {
  const native = dpr > 0 && finite(dpr) ? dpr : 1;
  const long = Math.max(Number(box?.w) || 0, Number(box?.h) || 0);
  const width = Math.max(1, Number(view?.width) || 0);
  const height = Math.max(1, Number(view?.height) || 0);
  if (!(long > 0)) return round2(native);
  const want = Math.max(native, TARGET_LONG_SIDE_PX / long);
  const side =
    maxBufferSide > 0
      ? Math.min(maxBufferSide, 16384)
      : DEFAULT_MAX_BUFFER_SIDE;
  const cap = Math.min(
    MAX_GRAB_SCALE,
    side / width,
    side / height,
    Math.sqrt(MAX_BUFFER_PIXELS / (width * height)),
  );
  // Never below the native ratio: a view too big for the cap keeps today's
  // pixels. The wish is rounded up (it reaches 1,600 px), the cap down (it
  // is never passed).
  const up = Math.ceil(want * 100) / 100;
  const down = Math.floor(cap * 100) / 100;
  return Math.max(Math.min(up, down), Math.min(native, down), 1);
}

export { samePose, snapshotPose };

function readPose(camera) {
  try {
    return snapshotPose(camera?.pose?.());
  } catch {
    return null;
  }
}

function shortReason(error, fallback) {
  const text = typeof error?.message === 'string' ? error.message.trim() : '';
  if (!text) return fallback;
  return text.length > 80 ? `${text.slice(0, 77)}...` : text;
}

async function blobToDataUrl(blob) {
  const bytes = new Uint8Array(await blob.arrayBuffer());
  if (!bytes.length) throw new Error('empty image');
  return {
    bytes: bytes.length,
    dataUrl: `data:image/jpeg;base64,${bytesToBase64(bytes)}`,
  };
}

/**
 * Read `box` off the renderer at `scale`, re-encoding once smaller and once
 * coarser when it is over MAX_GRAB_BYTES.
 */
export async function grabBox(renderer, box, scale) {
  const crop = { x: box.x, y: box.y, width: box.w, height: box.h };
  const tries = [
    { quality: GRAB_QUALITY, scale },
    { quality: 0.8, scale },
    { quality: 0.75, scale: scale * 0.75 },
  ];
  let last = null;
  for (const attempt of tries) {
    const blob = await renderer.capture({
      type: 'jpeg',
      quality: attempt.quality,
      crop,
      scale: attempt.scale,
    });
    if (!blob || typeof blob.arrayBuffer !== 'function')
      throw new Error('empty image');
    last = await blobToDataUrl(blob);
    if (last.bytes <= MAX_GRAB_BYTES)
      return {
        ...last,
        width: Math.max(1, Math.round(box.w * attempt.scale)),
        height: Math.max(1, Math.round(box.h * attempt.scale)),
        scale: round2(attempt.scale),
      };
  }
  throw new Error('image too large');
}

/** The free outline drawn on the sharp cut, as on the frozen-frame cut. */
async function outlineFree(crop, shot, region) {
  const box = region.box;
  const ring = (region.ring ?? []).map((p) => ({
    x: p.x - box.x,
    y: p.y - box.y,
  }));
  const cut = await crop({
    dataUrl: shot.dataUrl,
    region: {
      mode: 'free',
      box: { x: 0, y: 0, w: box.w, h: box.h },
      ring,
      view: { width: box.w, height: box.h },
    },
  });
  return {
    ...shot,
    dataUrl: cut.dataUrl,
    width: cut.width,
    height: cut.height,
  };
}

/**
 * @param {object} options
 * @param {object} options.viewer
 * @param {object|null} options.region From the select overlay; null = whole view.
 * @param {{width: number, height: number}} options.view The captured CSS size.
 * @param {object|null} options.pose snapshotPose() at capture time.
 * @returns {Promise<{image: object|null, clean: object|null, geo: object,
 *   hidden: string[]}>} `image`/`clean` are `{dataUrl, width, height, scale}`.
 */
export async function enhanceCapture({
  viewer,
  region = null,
  view,
  pose = null,
  rendererFor = defaultRendererOf,
  queryFor = defaultFindQuery,
  cameraFor = defaultFindCamera,
  canvasFor = defaultCanvasOf,
  hide = hideForCleanCapture,
  renderFresh = renderFreshFrame,
  crop = cropToRegion,
  dpr = Number(globalThis.devicePixelRatio ?? 1),
  settleTimeoutMs = SETTLE_TIMEOUT_MS,
} = {}) {
  const mode =
    region?.mode === 'free' || region?.mode === 'box' ? region.mode : 'whole';
  const size = {
    width: Number(view?.width) || 0,
    height: Number(view?.height) || 0,
  };
  const box = region?.box ?? { x: 0, y: 0, w: size.width, h: size.height };
  const out = (geoArgs, image = null, clean = null, hidden = []) => ({
    image,
    clean,
    hidden,
    geo: buildRegionGeo({ mode, box, view: size, ...geoArgs }),
  });

  let renderer = null;
  let camera = null;
  let query = null;
  try {
    renderer = rendererFor(viewer);
    camera = cameraFor(viewer);
    query = queryFor(viewer);
  } catch {
    renderer = null;
  }
  if (!renderer || typeof renderer.capture !== 'function' || !camera) {
    return out({ corners: null, reason: 'the renderer cannot be read' });
  }
  if (!(box.w > 0 && box.h > 0 && size.width > 0 && size.height > 0)) {
    return out({ corners: null, reason: 'nothing selected' });
  }
  if (!pose || !samePose(readPose(camera), pose)) {
    return out({
      corners: null,
      reason: pose
        ? 'the view moved after the capture; corners not picked'
        : 'the view was moving during the capture; corners not picked',
    });
  }
  // A resized window moved every pixel the box was drawn on.
  const sizeNow = (() => {
    try {
      const canvas = canvasFor(viewer);
      return {
        width: Number(canvas?.clientWidth) || 0,
        height: Number(canvas?.clientHeight) || 0,
      };
    } catch {
      return null;
    }
  })();
  if (
    !sizeNow ||
    !(sizeNow.width > 0 && sizeNow.height > 0) ||
    Math.abs(sizeNow.width - size.width) > 0.5 ||
    Math.abs(sizeNow.height - size.height) > 0.5
  ) {
    return out({
      corners: null,
      reason: 'the view was resized after the capture; corners not picked',
    });
  }

  const quality = renderer.quality ?? null;
  let before = null;
  let maxBufferSide = 0;
  try {
    before = quality?.get?.()?.pixelRatio ?? null;
    maxBufferSide = Number(quality?.device?.()?.maxTextureSize) || 0;
  } catch {
    before = null;
  }
  // The drawing buffer's own ratio to CSS px today (0 = the renderer's 1).
  const current = finite(before) && before > 0 ? before : 1;
  const wanted = grabScale(box, size, {
    dpr: Math.max(dpr, current),
    maxBufferSide,
  });
  let raised = false;
  let scale = current;
  let readScale = current;
  let settled = null;
  let image = null;
  let clean = null;
  let corners = null;
  let hidden = [];
  let cleanReason = '';
  let imageReason = '';
  try {
    if (quality?.set && wanted > current + 0.01) {
      const ignored = quality.set({ pixelRatio: wanted });
      if (!Array.isArray(ignored) || !ignored.includes('pixelRatio')) {
        raised = true;
        scale = wanted;
      }
    }
    try {
      await renderFresh(viewer);
      const answer = await renderer.whenSettled?.({
        timeoutMs: settleTimeoutMs,
      });
      settled = answer?.state ?? null;
      await renderFresh(viewer);
    } catch {
      settled = 'failed';
    }
    // The canvas really is at the new size only once a frame has drawn.
    const canvas = canvasFor(viewer);
    const cssW = Number(canvas?.clientWidth) || size.width;
    const bufferW = Number(canvas?.width) || cssW * scale;
    const real = cssW > 0 ? bufferW / cssW : scale;
    readScale = real > 0 ? Math.min(real, scale) : scale;

    if (!samePose(readPose(camera), pose)) throw new Error('the view moved');
    try {
      image = await grabBox(renderer, box, readScale);
      image.settled = settled;
    } catch (error) {
      imageReason = shortReason(error, 'sharp grab failed');
      image = null;
    }

    const hiding = (() => {
      try {
        return hide();
      } catch {
        return { hidden: [], restore() {} };
      }
    })();
    hidden = hiding.hidden ?? [];
    try {
      await renderFresh(viewer);
      if (samePose(readPose(camera), pose)) {
        corners = pickRegionCorners({ query, box, view: size });
        try {
          clean = await grabBox(renderer, box, readScale);
          clean.settled = settled;
        } catch (error) {
          cleanReason = shortReason(error, 'clean grab failed');
        }
      } else {
        cleanReason = 'the view moved';
      }
    } finally {
      hiding.restore();
    }
  } catch (error) {
    imageReason ||= shortReason(error, 'sharp grab failed');
    image = null;
    clean = null;
  } finally {
    if (raised) {
      try {
        quality.set({ pixelRatio: finite(before) ? before : 0 });
      } catch {
        // Nothing more can be done; the next quality change sets it again.
      }
    }
    try {
      await renderFresh(viewer);
    } catch {
      // The overlays are back either way; the next frame shows them.
    }
  }

  // Moved during the grab: the grabs (and picks) are of another view.
  if (!samePose(readPose(camera), pose)) {
    return out({
      corners: null,
      reason: 'the view moved during the capture; corners not picked',
      images: { sharp: 'the view moved during the capture' },
    });
  }

  if (image && mode === 'free') {
    try {
      image = await outlineFree(crop, image, region);
    } catch (error) {
      imageReason = shortReason(error, 'outline failed');
      image = null;
    }
  }

  const images = {
    // The scale the sent image really has (a too-large grab is re-read
    // smaller), else the one the scene was read at.
    scale: round2(image?.scale ?? clean?.scale ?? readScale),
    settled,
    ...(imageReason ? { sharp: imageReason } : {}),
    ...(cleanReason ? { clean: cleanReason } : {}),
    hidden,
  };
  return out(
    {
      corners,
      reason: corners ? '' : 'the corners could not be picked',
      images,
    },
    image,
    clean,
    hidden,
  );
}
