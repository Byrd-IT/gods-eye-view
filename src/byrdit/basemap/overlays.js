import { BYRDIT_OPEN_STACK_ID } from './stack.js';
import { USER_INTENT, cameraHeight } from './autoSwitch.js';
import {
  createNaipImageryProvider,
  layerOnScreen,
  viewBoundsOf,
  zoomForHeight,
} from './naip.js';
import { createVectorOverlayProvider } from './overlaysVector.js';
// Namespace import so phone-mode wiring keeps working whether or not this
// build already carries the odm3d phone-mode methods (they land together).
import * as odm3d from './odm3d.js';
import { SPLAT_DETAIL_FACTORS } from './splatDetail.js';

export { normalizeOverlays } from './overlaysConfig.js';

const { Odm3dLayer, terrainSampler } = odm3d;
/** True on a phone: 3D builds start with softer tile caching to save memory. */
const phoneDevice = odm3d.isPhoneEnvironment ?? (() => false);

/** Reserve a share for every offered model, even before it is enabled. */
export function phoneLimitsForCount(count) {
  const n = Math.max(1, count);
  if (!Number.isInteger(n) || n > odm3d.PHONE_LIMITS.inFlightCap) return null;
  return {
    ...odm3d.PHONE_LIMITS,
    cacheBytes: Math.floor(odm3d.PHONE_LIMITS.cacheBytes / n),
    inFlightCap: Math.floor(odm3d.PHONE_LIMITS.inFlightCap / n),
    loadedTileCap: Math.floor(odm3d.PHONE_LIMITS.loadedTileCap / n),
  };
}

/**
 * Map overlay layers for the Byrd-IT Open stack (BASEMAP M2 follow-up):
 * raster (US Topo, hillshade, colour relief, terrain-RGB) and vector
 * (contours, TWDB lake depth) layers, each with its own on/off toggle and
 * opacity. Layers, zooms and bounds come from the `overlays` block of
 * /basemap/config.json (overlaysProxy.js), never from this file.
 *
 * Every overlay is OFF until the user turns it on and is drawn only inside
 * its own bounds (the lake corridors): the imagery rectangle clips the layer
 * and tiles outside are transparent. Stacking starts as rasters in manifest
 * order, vectors above them, all above the NAIP imagery; the user can raise
 * or lower any overlay (moveLayer) and the choice is kept for the session.
 *
 * Visibility follows the NAIP layers (naip.js): only while the controller
 * shows Byrd-IT Open and the Google 3D tileset is not drawn. Any other stack
 * removes the layers (the user's toggles and opacities are kept).
 */

const CREDIT_ZOOM_SLACK = 2;

/**
 * Raster first, then vector; manifest order inside each group, except the
 * Gaussian-splat 3D entries: they are sorted oldest build first among the
 * slots they already hold (the manifest's finished_at), so the panel — which
 * lists the top of the stack first — shows the newest build at the top. A
 * splat with no valid finish time counts as the oldest, and equal times keep
 * manifest order. Newly enabled layers are raised to the top of the imagery
 * stack, so overlays sit above every other imagery layer (by design: they are
 * the user's explicit choice).
 */
export function stackOrder(overlays) {
  const layers = overlays?.layers ?? [];
  const order = [
    ...layers.filter((l) => l.kind !== 'vector'),
    ...layers.filter((l) => l.kind === 'vector'),
  ];
  // Sort only the splats, and only into the slots they already occupy: every
  // other entry keeps its exact index, so a raised/lowered raster or vector is
  // never displaced by a build time. The index tie-break makes the sort
  // manifest-stable without relying on the engine's sort being stable.
  const isSplat = (entry) =>
    entry?.kind === '3d' && entry?.model?.splat === true;
  const buildTime = (entry) => {
    const raw = entry?.model?.finishedAt;
    const t = typeof raw === 'string' ? Date.parse(raw) : NaN;
    return Number.isFinite(t) ? t : -Infinity;
  };
  const splats = order
    .map((entry, index) => ({ entry, index }))
    .filter(({ entry }) => isSplat(entry))
    .sort((a, b) => {
      const ta = buildTime(a.entry);
      const tb = buildTime(b.entry);
      if (ta === tb) return a.index - b.index;
      return ta < tb ? -1 : 1;
    })
    .map(({ entry }) => entry);
  let next = 0;
  return order.map((entry) => (isSplat(entry) ? splats[next++] : entry));
}

export function attachOverlays({
  Cesium,
  viewer,
  controller,
  overlays,
  session = null,
  heightOf = () => cameraHeight(viewer),
  viewOf = () => ({
    viewBounds: viewBoundsOf(viewer, Cesium),
    lat: Cesium?.Math?.toDegrees
      ? Cesium.Math.toDegrees(
          viewer?.camera?.positionCartographic?.latitude ?? 0,
        )
      : 0,
  }),
  createProvider = (entry) =>
    entry.kind === 'vector'
      ? createVectorOverlayProvider(Cesium, entry)
      : createNaipImageryProvider(Cesium, entry),
  createPanel = null,
  create3d = (entry, phoneLimits) =>
    new Odm3dLayer({
      Cesium,
      viewer,
      entry,
      phoneLimits: phoneLimits ?? { ...odm3d.PHONE_LIMITS, unavailable: true },
      sampleTerrain: terrainSampler(Cesium, viewer),
    }),
}) {
  const scene = viewer.scene;
  const collection = viewer.imageryLayers;
  const defaultOrder = stackOrder(overlays);
  const phoneLimits = phoneLimitsForCount(
    defaultOrder.filter((entry) => entry.kind === '3d').length,
  );
  /** Entries bottom -> top. The user's raise/lower choices live here. */
  const order = [...defaultOrder];
  let orderChanged = false;
  /** id -> {enabled, opacity} for every offered overlay. */
  const state = new Map(
    order.map((entry) => [
      entry.id,
      {
        enabled: false,
        opacity: entry.defaultOpacity,
        // 3D builds only: canopy cut in feet above local ground (null = off).
        // A splat row has no canopy control at all.
        canopyFt:
          entry.kind === '3d' && entry.model.splat !== true
            ? entry.model.canopyDefaultFt
            : null,
        // Splat rows only: detail factor (1 = the layer's own budget).
        detail: 1,
      },
    ]),
  );
  const layers = new Map(); // id -> Cesium imagery layer
  const models = new Map(); // id -> Odm3dLayer (3D builds)
  const credits = new Map();
  const creditObjects = new Map();
  let created = 0;
  let destroyed = 0;
  let detached = false;
  let googleWasShown = false;
  let panel = null;
  const removers = [];

  // One switch for every 3D build: device detection to start with, then the
  // user's choice wins (the panel's Phone mode chip). setPhoneMode must reach
  // a layer BEFORE its tileset is created, or the softer cache never applies.
  let phoneMode = phoneDevice();

  const googleShown = () => session?.tileset?.show === true;
  const openShown = () => controller.getActiveId() === BYRDIT_OPEN_STACK_ID;

  function removeLayer(id) {
    const layer = layers.get(id);
    if (!layer) return;
    layers.delete(id);
    destroyed += 1;
    if (!layer.isDestroyed?.()) collection.remove(layer, true);
  }
  function removeModel(id) {
    const model = models.get(id);
    if (!model) return;
    models.delete(id);
    destroyed += 1;
    model.destroy();
  }
  const removeAll = () => {
    for (const id of [...layers.keys()]) removeLayer(id);
    for (const id of [...models.keys()]) removeModel(id);
  };

  function syncModel(entry, s) {
    let model = models.get(entry.id);
    if (!model) {
      model = create3d(entry, phoneLimits);
      models.set(entry.id, model);
      created += 1;
      // Applied before load(): the tileset is built with the phone cache.
      model.setPhoneMode?.(phoneMode);
      model.setOpacity(s.opacity);
      model.setCut(s.canopyFt);
      if (entry.model.splat === true) model.setDetail?.(s.detail);
      // Loading is async; the panel re-reads the status when it is done.
      Promise.resolve(model.load()).then(() => {
        if (!detached) evaluate();
      });
    }
    model.setOpacity(s.opacity);
    model.setCut(s.canopyFt);
    model.setPhoneMode?.(phoneMode);
    if (entry.model.splat === true) model.setDetail?.(s.detail);
  }

  function syncLayers() {
    let added = false;
    for (const entry of order) {
      const s = state.get(entry.id);
      if (entry.kind === '3d') {
        if (s.enabled) syncModel(entry, s);
        else removeModel(entry.id);
        continue;
      }
      if (!s.enabled) {
        removeLayer(entry.id);
        continue;
      }
      let layer = layers.get(entry.id);
      if (!layer) {
        layer = new Cesium.ImageryLayer(createProvider(entry), {
          show: true,
          alpha: s.opacity,
        });
        layers.set(entry.id, layer);
        created += 1;
        collection.add(layer);
        added = true;
      }
      if (layer.alpha !== s.opacity) layer.alpha = s.opacity;
      if (layer.show !== true) layer.show = true;
    }
    // New layers land on top; restore the chosen bottom -> top order.
    if (added || orderChanged) {
      orderChanged = false;
      for (const entry of order) {
        const layer = layers.get(entry.id);
        if (layer) collection.raiseToTop?.(layer);
      }
    }
  }

  function setCredits(texts) {
    const display = scene?.frameState?.creditDisplay;
    if (!display) return;
    for (const [t, credit] of [...credits]) {
      if (texts.has(t)) continue;
      try {
        display.removeStaticCredit(credit);
        credits.delete(t);
      } catch {
        /* retried on the next change */
      }
    }
    for (const t of texts) {
      if (credits.has(t)) continue;
      try {
        let credit = creditObjects.get(t);
        if (!credit)
          creditObjects.set(t, (credit = new Cesium.Credit(t, true)));
        display.addStaticCredit(credit);
        credits.set(t, credit);
      } catch {
        /* retried on the next change */
      }
    }
  }

  // Panel rows are listed top of the stack first.
  const uiState = () => ({
    layers: [...order].reverse().map((entry) => ({
      id: entry.id,
      name: entry.name,
      kind: entry.kind,
      enabled: state.get(entry.id).enabled,
      opacity: state.get(entry.id).opacity,
      minzoom: entry.minzoom,
      ...(entry.kind === '3d'
        ? {
            canopyFt: state.get(entry.id).canopyFt,
            canopyOptionsFt: entry.model.canopyOptionsFt,
            // Splat rows hide the canopy and opacity controls.
            splat: entry.model.splat === true,
            ...(entry.model.splat === true
              ? { detail: state.get(entry.id).detail }
              : {}),
            phoneMode,
            status: models.get(entry.id)?.status ?? 'idle',
            alignedM: models.get(entry.id)?.alignedM ?? 0,
            // Phone pressure, surfaced from the layer every refresh: the
            // panel can show a paused / stalled build instead of one that
            // merely stopped making progress, and the gate failure the
            // layer recorded in place of an unspecific load error.
            pressurePaused: models.get(entry.id)?.pressurePaused ?? false,
            pressureStalled: models.get(entry.id)?.pressureStalled ?? false,
            gateError: models.get(entry.id)?.gateError ?? null,
            phoneVariantMissing: [
              'Phone 3D variant unavailable',
              'Phone 3D budget unavailable',
            ].includes(models.get(entry.id)?.error),
          }
        : {}),
    })),
  });

  // The 3D rows' transient state (loading done, pressure paused/stalled,
  // gate errors) changes on the layers' own pump ticks, which request
  // frames but carry no other signal a controller/camera subscription would
  // see. Remember what the rows last said; the preUpdate hook re-evaluates
  // when a layer's state moved on (a few fields over a handful of models,
  // no re-render of anything else).
  let lastModelState = '';
  const modelState = () =>
    [...models.entries()]
      .map(
        ([id, m]) =>
          `${id}:${m?.status}|${m?.pressurePaused}|${m?.pressureStalled}|${m?.gateError ?? ''}|${m?.error === 'Phone 3D variant unavailable' || m?.error === 'Phone 3D budget unavailable'}`,
      )
      .join(';');

  function evaluate() {
    if (detached) return;
    lastModelState = modelState();
    if (!openShown() || googleShown()) {
      removeAll();
      setCredits(new Set());
      panel?.setVisible?.(openShown());
      panel?.update?.(uiState());
      scene?.requestRender?.();
      return;
    }
    syncLayers();
    const texts = new Set();
    const { viewBounds, lat } = viewOf();
    const zoom = zoomForHeight(heightOf(), lat);
    for (const entry of order)
      // zoomForHeight is only an estimate of the level Cesium draws; credit a
      // little early rather than draw tiles with no attribution.
      if (
        models.has(entry.id) ||
        (layers.has(entry.id) &&
          layerOnScreen(
            { ...entry, minzoom: entry.minzoom - CREDIT_ZOOM_SLACK },
            { viewBounds, zoom },
          ))
      )
        texts.add(entry.credit);
    setCredits(texts);
    panel?.setVisible?.(true);
    panel?.update?.(uiState());
    scene?.requestRender?.();
  }

  const api = {
    setEnabled(id, on) {
      const s = state.get(id);
      if (!s) return false;
      s.enabled = Boolean(on);
      evaluate();
      return true;
    },
    setOpacity(id, value) {
      const s = state.get(id);
      const v = Number(value);
      if (!s || !Number.isFinite(v)) return false;
      s.opacity = Math.min(1, Math.max(0, v));
      evaluate();
      return true;
    },
    /** 3D builds: canopy cut in feet above local ground; null/0 = off. */
    setCanopy(id, feet) {
      const s = state.get(id);
      const entry = order.find((e) => e.id === id);
      if (!s || entry?.kind !== '3d' || entry.model.splat === true)
        return false;
      const ft = Number(feet);
      if (feet === null || ft === 0) s.canopyFt = null;
      else if (entry.model.canopyOptionsFt.includes(ft)) s.canopyFt = ft;
      else return false;
      evaluate();
      return true;
    },
    /** Splat rows: detail factor 0.5, 1, 2 or 4 (budget = default / it). */
    setDetail(id, factor) {
      const s = state.get(id);
      const entry = order.find((e) => e.id === id);
      const f = Number(factor);
      if (
        !s ||
        entry?.kind !== '3d' ||
        entry.model.splat !== true ||
        !SPLAT_DETAIL_FACTORS.includes(f)
      )
        return false;
      s.detail = f;
      evaluate();
      return true;
    },
    /** Phone cache for every 3D build; both directions re-apply at once. */
    setPhoneMode(on) {
      const entry = order.find((e) => e.kind === '3d');
      if (!entry) return false;
      phoneMode = Boolean(on);
      for (const model of models.values()) model.setPhoneMode?.(phoneMode);
      evaluate();
      return true;
    },
    /**
     * 3D builds: fly the camera to the build. Close in, the Auto map would
     * switch to Google 3D within seconds and take the model away, so Byrd-IT
     * Open is selected first (as if the Open chip had been pressed; Auto comes
     * back with the Auto chip).
     */
    flyTo(id) {
      const entry = order.find((e) => e.id === id);
      if (entry?.kind !== '3d' || !state.get(id)?.enabled) return false;
      Promise.resolve()
        .then(() =>
          controller.setStack?.(BYRDIT_OPEN_STACK_ID, { intent: USER_INTENT }),
        )
        .catch(() => {})
        .then(() => {
          if (detached || !state.get(id)?.enabled) return;
          // Whatever the map switch did (a Google reveal can still be
          // finishing), look at the model that exists now, building it if the
          // layer is on but was taken away; without one, fly to the footprint.
          if (!models.get(id)) evaluate();
          const model = models.get(id);
          if (model) model.flyTo();
          else {
            const [w, s, e, n] = entry.bounds;
            viewer.camera?.flyTo?.({
              destination: Cesium.Rectangle.fromDegrees(w, s, e, n),
              duration: 1.5,
            });
          }
        });
      return true;
    },
    /** direction 'up' = toward the top of the stack. false at the ends. */
    moveLayer(id, direction) {
      const i = order.findIndex((entry) => entry.id === id);
      // 3D builds are not in the imagery stack: neither moved nor swapped with.
      if (i < 0 || order[i].kind === '3d') return false;
      const step = direction === 'up' ? 1 : direction === 'down' ? -1 : 0;
      let j = i + step;
      while (step && order[j]?.kind === '3d') j += step;
      if (!step || j < 0 || j >= order.length) return false;
      [order[i], order[j]] = [order[j], order[i]];
      orderChanged = true;
      evaluate();
      return true;
    },
  };

  if (createPanel)
    panel = createPanel({
      container: viewer.container,
      state: uiState(),
      onEnabled: (id, on) => api.setEnabled(id, on),
      onOpacity: (id, value) => api.setOpacity(id, value),
      onMove: (id, direction) => api.moveLayer(id, direction),
      onCanopy: (id, feet) => api.setCanopy(id, feet),
      onDetail: (id, factor) => api.setDetail(id, factor),
      onPhone: (id, on) => api.setPhoneMode(on),
      onFlyTo: (id) => api.flyTo(id),
    });

  removers.push(controller.subscribe?.(() => evaluate()));
  const camera = viewer?.camera;
  if (camera?.moveEnd?.addEventListener)
    removers.push(camera.moveEnd.addEventListener(() => evaluate()));
  if (scene?.preUpdate?.addEventListener)
    removers.push(
      scene.preUpdate.addEventListener(() => {
        const shown = googleShown();
        if (shown !== googleWasShown) {
          googleWasShown = shown;
          evaluate();
          return;
        }
        // A 3D build's pressure / gate state moved (it flips on the layer's
        // own pump tick and asks for frames): re-evaluate so the panel row
        // follows without waiting for a camera move or stack change.
        const state = modelState();
        if (state !== lastModelState) {
          lastModelState = state;
          evaluate();
        }
      }),
    );
  evaluate();

  const detach = () => {
    if (detached) return;
    detached = true;
    removeAll();
    setCredits(new Set());
    panel?.destroy?.();
    panel = null;
    for (const remove of removers) remove?.();
  };
  Object.assign(detach, api, {
    evaluate,
    state: () => ({
      ...uiState(),
      active: [...layers.keys(), ...models.keys()],
      stack: order.map((entry) => entry.id),
      credits: [...credits.keys()],
      created,
      destroyed,
    }),
  });
  return detach;
}
