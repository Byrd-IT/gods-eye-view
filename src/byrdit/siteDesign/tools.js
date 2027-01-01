/**
 * The pointer for the site design panel: drag a camera, its aim point or a
 * building corner; place a camera; draw a building footprint.
 *
 * Same ownership rules as the drone planner's tools: a drawing mode claims the
 * pointer for the whole session, the viewer's own click actions are borrowed
 * and given back exactly, the camera is frozen only while a handle is actually
 * being dragged, Escape cancels a draw, and destroy() returns everything even
 * from the middle of a drag.
 *
 * Clicks become lon/lat through obstacleLayer's `pickTerrainLonLat`: the terrain
 * globe only. Never a depth pick, so nothing here measures the Google
 * Photorealistic 3D Tiles (the terms forbid it).
 */
import * as Cesium from 'cesium';
import {
  claimPointer,
  isPointerFree,
  releasePointer,
} from '../../data/inputOwnership.js';
import { pickTerrainLonLat } from '../dronePlan/obstacleLayer.js';

export const SITE_DESIGN_POINTER_OWNER = 'byrdit-site-design';
/** A press this close (canvas pixels) to a handle grabs it. */
export const DEFAULT_HANDLE_PX = 16;
/** The pointer must travel this far before a press becomes a drag. */
export const DRAG_START_PX = 4;

const HANDLE_ORDER = { aim: 0, corner: 1, camera: 2 };

/** True when the key event came from somewhere the user is typing text. */
function isTypingTarget(event) {
  const node = event?.target;
  if (!node || typeof node !== 'object') return false;
  const tag = String(node.tagName ?? '').toLowerCase();
  return (
    tag === 'textarea' ||
    tag === 'select' ||
    node.isContentEditable === true ||
    (tag === 'input' &&
      !['button', 'checkbox', 'radio', 'range'].includes(
        String(node.type ?? '').toLowerCase(),
      ))
  );
}

/**
 * @param {{ viewer: object, cesium?: object,
 *   layer: { handles: () => object[] }, handlePx?: number|(() => number),
 *   groundHintM?: () => number, documentRef?: object,
 *   owner?: string,
 *   on?: { place?: Function, drawPoint?: Function, drawClose?: Function,
 *     drawCancel?: Function, select?: Function, dragCamera?: Function,
 *     dragAim?: Function, dragCorner?: Function, dragEnd?: Function,
 *     mode?: (mode: string, reason: 'escape'|'lost'|'refused') => void } }} deps
 * @returns {{ setMode: (mode: string) => boolean, mode: () => string,
 *   destroy: () => void } | null}
 */
export function createSiteDesignTools({
  viewer,
  cesium = Cesium,
  layer,
  handlePx = DEFAULT_HANDLE_PX,
  groundHintM = () => 0,
  documentRef = globalThis.document,
  owner = SITE_DESIGN_POINTER_OWNER,
  on = {},
} = {}) {
  if (!viewer?.scene || !layer || typeof layer.handles !== 'function')
    return null;

  let mode = 'idle';
  let destroyed = false;
  let handler = null;
  let lease = null;
  let savedSingleClick = null;
  let savedDoubleClick = null;
  let borrowed = false;
  let savedCameraInputs = null;
  /** @type {null|{handle: object, startPos: {x:number,y:number}, moved: boolean}} */
  let drag = null;
  /** The corners this draw session has added, for the click-on-first-corner close. */
  let draft = [];

  const requestRender = () => viewer.scene.requestRender?.();
  /**
   * The handle radius in pixels: a number, or a getter so a settings override
   * that arrives after the tools were created still reaches the pointer.
   */
  const handlePxNow = () => {
    const value = typeof handlePx === 'function' ? handlePx() : handlePx;
    return Number.isFinite(value) && value > 0
      ? Number(value)
      : DEFAULT_HANDLE_PX;
  };
  const cameraController = () => viewer.scene.screenSpaceCameraController;

  function freezeCamera() {
    const controller = cameraController();
    if (!controller || savedCameraInputs !== null) return;
    savedCameraInputs = controller.enableInputs;
    controller.enableInputs = false;
  }
  function thawCamera() {
    const controller = cameraController();
    if (controller && savedCameraInputs !== null) {
      controller.enableInputs = savedCameraInputs;
    }
    savedCameraInputs = null;
  }

  /**
   * The terrain height under a canvas position, for projecting a corner back
   * to the screen: the pick that answered the click's lon/lat answers this too.
   * The tiles are never read. null when the globe cannot say.
   */
  function pickedHeightAt(position) {
    try {
      const ray = viewer.camera?.getPickRay?.(
        new cesium.Cartesian2(position.x, position.y),
      );
      const hit = ray ? viewer.scene.globe.pick(ray, viewer.scene) : null;
      const carto = hit ? cesium.Cartographic.fromCartesian(hit) : null;
      const height = Number(carto?.height);
      return Number.isFinite(height) ? height : null;
    } catch {
      return null;
    }
  }

  /** The lon/lat under a canvas position: the terrain globe, never the tiles. */
  function worldAt(position) {
    if (!position) return null;
    const canvas = viewer.scene.canvas;
    const w = canvas?.clientWidth || canvas?.width || 1;
    const h = canvas?.clientHeight || canvas?.height || 1;
    let hint = 0;
    try {
      hint = Number(groundHintM());
    } catch {
      hint = 0;
    }
    const point = pickTerrainLonLat(
      viewer,
      position.x / w,
      position.y / h,
      cesium,
      Number.isFinite(hint) ? hint : 0,
    );
    const lon = Number(point?.lon);
    const lat = Number(point?.lat);
    if (!Number.isFinite(lon) || !Number.isFinite(lat)) return null;
    // Keep the height the pick landed on: on ground well above sea level,
    // projecting the corner at the panel's hint alone put it far from the
    // pointer, so clicking the first corner never closed the footprint.
    return { lon, lat, heightM: pickedHeightAt(position) };
  }

  const project = (handle) => {
    const transform = cesium.SceneTransforms?.worldToWindowCoordinates;
    if (typeof transform !== 'function') return null;
    const position = cesium.Cartesian3.fromDegrees(
      handle.lon,
      handle.lat,
      Number.isFinite(handle.heightM) ? handle.heightM : 0,
    );
    try {
      return transform(viewer.scene, position);
    } catch {
      return null;
    }
  };

  /** The handle under a canvas position: aim first, then corner, then camera. */
  function hitHandle(position) {
    if (!position) return null;
    let best = null;
    for (const handle of layer.handles()) {
      if (HANDLE_ORDER[handle?.kind] === undefined) continue;
      const spot = project(handle);
      if (!spot) continue;
      const distance = Math.hypot(position.x - spot.x, position.y - spot.y);
      if (distance > handlePxNow()) continue;
      if (
        !best ||
        HANDLE_ORDER[handle.kind] < HANDLE_ORDER[best.handle.kind] ||
        (HANDLE_ORDER[handle.kind] === HANDLE_ORDER[best.handle.kind] &&
          distance < best.distance)
      ) {
        best = { handle, distance };
      }
    }
    return best?.handle ?? null;
  }

  /** The first corner of the footprint being drawn, if the pointer is on it. */
  function onFirstCorner(position) {
    if (draft.length < 3 || !position) return false;
    const spot = project({
      ...draft[0],
      // The corner's own picked height first: the hint is the panel's average
      // of the finished buildings, and a footprint on high ground has none yet.
      heightM: Number.isFinite(draft[0].heightM)
        ? Number(draft[0].heightM)
        : Number(groundHintM?.() ?? 0),
    });
    if (!spot) return false;
    return (
      Math.hypot(position.x - spot.x, position.y - spot.y) <= handlePxNow()
    );
  }

  // --------------------------------------------------------------- drags --
  const onDocumentUp = () => endDrag(null);

  function beginDrag(handle, position) {
    if (!isPointerFree()) return;
    lease = claimPointer(owner);
    if (!lease) return;
    drag = { handle, startPos: { x: position.x, y: position.y }, moved: false };
    freezeCamera();
    documentRef?.addEventListener?.('pointerup', onDocumentUp);
    documentRef?.addEventListener?.('pointercancel', onDocumentUp);
    if (viewer.scene.canvas?.style)
      viewer.scene.canvas.style.cursor = 'grabbing';
  }

  /** Hand the pointer's world position to the panel for whatever is dragged. */
  function dragTo(position) {
    if (!drag) return;
    const world = worldAt(position);
    if (!world) return;
    const { handle } = drag;
    if (handle.kind === 'camera') on.dragCamera?.(handle.id, world);
    else if (handle.kind === 'aim') on.dragAim?.(handle.id, world);
    else if (handle.kind === 'corner')
      on.dragCorner?.(handle.id, handle.index ?? 0, world);
  }

  function selectOf(handle) {
    if (!handle) return null;
    if (handle.kind === 'corner') return { kind: 'building', id: handle.id };
    return { kind: 'camera', id: handle.id };
  }

  function endDrag(position) {
    const finished = drag;
    if (!finished) return;
    drag = null;
    documentRef?.removeEventListener?.('pointerup', onDocumentUp);
    documentRef?.removeEventListener?.('pointercancel', onDocumentUp);
    thawCamera();
    if (viewer.scene.canvas?.style) viewer.scene.canvas.style.cursor = '';
    if (finished.moved && position) dragTo(position);
    if (finished.moved) on.dragEnd?.();
    else on.select?.(selectOf(finished.handle));
    releasePointer(lease);
    lease = null;
  }

  // -------------------------------------------------------------- events --
  const onDown = (event) => {
    if (destroyed || drag || mode !== 'idle' || !event?.position) return;
    const handle = hitHandle(event.position);
    if (!handle) return;
    beginDrag(handle, event.position);
  };

  const onMove = (event) => {
    if (destroyed) return;
    const position = event?.endPosition ?? event?.position;
    if (!drag || !position) return;
    if (!drag.moved) {
      const travelled = Math.hypot(
        position.x - drag.startPos.x,
        position.y - drag.startPos.y,
      );
      if (travelled < DRAG_START_PX) return;
      drag.moved = true;
    }
    dragTo(position);
  };

  const onUp = (event) => endDrag(event?.position);

  const onClick = (event) => {
    if (destroyed || !event?.position) return;
    const point = worldAt(event.position);
    if (mode === 'place') {
      if (point) on.place?.(point);
      return;
    }
    if (mode !== 'draw' || !point) return;
    if (onFirstCorner(event.position)) {
      closeDraw();
      return;
    }
    draft = [...draft, point];
    on.drawPoint?.(point);
  };

  const onDoubleClick = (event) => {
    if (destroyed || mode !== 'draw') return;
    event?.preventDefault?.();
    // The single click of the pair has already added its corner.
    closeDraw();
  };

  function closeDraw() {
    draft = [];
    on.drawClose?.();
    requestRender();
  }

  const onKey = (event) => {
    if (destroyed || mode === 'idle') return;
    if (event?.key !== 'Escape') return;
    if (isTypingTarget(event)) return;
    event.preventDefault?.();
    event.stopImmediatePropagation?.();
    if (mode === 'draw') {
      draft = [];
      on.drawCancel?.();
    }
    setMode('idle');
    on.mode?.('idle', 'escape');
  };

  // ----------------------------------------------------------- lifecycle --
  function bindScene() {
    if (handler) return;
    handler = new cesium.ScreenSpaceEventHandler(viewer.scene.canvas);
    handler.setInputAction(onDown, cesium.ScreenSpaceEventType.LEFT_DOWN);
    handler.setInputAction(onMove, cesium.ScreenSpaceEventType.MOUSE_MOVE);
    handler.setInputAction(onUp, cesium.ScreenSpaceEventType.LEFT_UP);
    handler.setInputAction(onClick, cesium.ScreenSpaceEventType.LEFT_CLICK);
    handler.setInputAction(
      onDoubleClick,
      cesium.ScreenSpaceEventType.LEFT_DOUBLE_CLICK,
    );
  }

  /** Borrow the viewer's own click actions, exactly as pointTool does. */
  function suppressStockClicks() {
    const stock = viewer.screenSpaceEventHandler;
    if (!stock || borrowed) return;
    borrowed = true;
    savedSingleClick =
      stock.getInputAction(cesium.ScreenSpaceEventType.LEFT_CLICK) || null;
    savedDoubleClick =
      stock.getInputAction(cesium.ScreenSpaceEventType.LEFT_DOUBLE_CLICK) ||
      null;
    stock.removeInputAction(cesium.ScreenSpaceEventType.LEFT_CLICK);
    stock.removeInputAction(cesium.ScreenSpaceEventType.LEFT_DOUBLE_CLICK);
  }

  function restoreStockClicks() {
    const stock = viewer.screenSpaceEventHandler;
    if (stock && savedSingleClick) {
      stock.setInputAction(
        savedSingleClick,
        cesium.ScreenSpaceEventType.LEFT_CLICK,
      );
    }
    if (stock && savedDoubleClick) {
      stock.setInputAction(
        savedDoubleClick,
        cesium.ScreenSpaceEventType.LEFT_DOUBLE_CLICK,
      );
    }
    savedSingleClick = null;
    savedDoubleClick = null;
    borrowed = false;
  }

  const isDrawingMode = (next) => next === 'draw' || next === 'place';

  function setMode(next) {
    if (destroyed) return false;
    const wanted = next === 'draw' || next === 'place' ? next : 'idle';
    if (wanted === mode) return true;
    if (isDrawingMode(wanted)) {
      if (mode !== 'idle') return true;
      const claimed = claimPointer(owner, {
        onLost: () => {
          // Another owner has taken the pointer: the panel must hear about
          // it, or its buttons keep offering to cancel a mode that has ended.
          lease = null;
          const was = mode;
          setMode('idle');
          if (was !== 'idle') on.mode?.('idle', 'lost');
        },
      });
      if (!claimed) {
        on.mode?.(mode, 'refused');
        return false;
      }
      lease = claimed;
      mode = wanted;
      draft = [];
      bindScene();
      suppressStockClicks();
      documentRef?.addEventListener?.('keydown', onKey, true);
      if (viewer.scene.canvas?.style)
        viewer.scene.canvas.style.cursor = 'crosshair';
      return true;
    }
    // Back to idle: give the pointer and the stock clicks back.
    draft = [];
    mode = 'idle';
    endDrag(null);
    releasePointer(lease);
    lease = null;
    restoreStockClicks();
    documentRef?.removeEventListener?.('keydown', onKey, true);
    if (viewer.scene.canvas?.style) viewer.scene.canvas.style.cursor = '';
    return true;
  }

  bindScene();

  return {
    setMode,
    mode: () => mode,
    /** The corners added to the footprint being drawn. */
    draft: () => draft.slice(),
    destroy() {
      if (destroyed) return;
      endDrag(null);
      destroyed = true;
      draft = [];
      releasePointer(lease);
      lease = null;
      restoreStockClicks();
      documentRef?.removeEventListener?.('keydown', onKey, true);
      documentRef?.removeEventListener?.('pointerup', onDocumentUp);
      documentRef?.removeEventListener?.('pointercancel', onDocumentUp);
      thawCamera();
      handler?.destroy();
      handler = null;
      mode = 'idle';
      if (viewer.scene?.canvas?.style) viewer.scene.canvas.style.cursor = '';
    },
  };
}
