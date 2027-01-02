import { createDefaultMapSources } from '../../maps/defaultSources.js';
import { mapEngineFor } from '../../maps/engine.js';
import {
  loadGooglePortHandle,
  releaseGooglePortHandle,
} from './googleHandle.js';
// The photo coverage layer draws through `drawOf(viewer)`; load the Cesium
// adapter's unbound draw factory with the scene that reaches it, as the
// render/unboundCamera ratchet requires of every entry with a findDraw caller.
import '../../render/cesium/draw.js';
import { basemapFlagOn, loadBasemapConfig } from './config.js';
import {
  createBasemapMapSource,
  BASEMAP_FALLBACK_ID,
  BYRDIT_OPEN_STACK_ID,
} from './stack.js';
import { createGoogleSession } from './googleSession.js';
import { attachBasemapSwitching, createSwitchMachine } from './autoSwitch.js';
import { attachBuildings } from './buildings.js';
import { attachNaip } from './naip.js';
import {
  createImageryVoice,
  ensureByrditOpen,
  flyToImageryBounds,
} from './imageryVoice.js';
import { createNaipMenuSlider, createNaipSplit } from './naipSlider.js';
import { attachOverlays } from './overlays.js';
import { createOverlaysMenuPanel } from './overlaysPanel.js';
import { ensureTimeTravelMenu } from '../timeTravel/menu.js';
import { createBasemapHealthMonitor, loadBasemapHealth } from './health.js';
import { cesiumViewerFor } from '../cesiumViewer.js';
import { ensureMapLayersCard } from './mapLayersCard.js';
import { ensureSplatToolsCard } from '../splatTools/splatToolsCard.js';
import { ensureRanchMapsCard } from '../ranchMaps/ranchMapsCard.js';
import { attachRanchMapsPanel } from '../ranchMaps/panel.js';
import { attachCoveragePanel } from '../photoCoverage/panel.js';
import { createCoverageStore } from '../photoCoverage/store.js';
import { attachSplatAreasPanel } from '../splatAreas/panel.js';
import { attachFishingCandidatesLayer } from '../fishingCandidates/mount.js';
import { privateFeedHubFor } from './fishingSection.js';
import { claimPrivateFeed, tearDownMount } from './privateFeedClaims.js';

/**
 * Entry point used by src/app/scene.js (BASEMAP.md 4.3).
 *
 *   flag OFF (no <meta name="gev-basemap" content="1">): returns null and makes
 *     no request; scene.js runs its existing path unchanged (Google created
 *     eagerly, Esri when it fails).
 *   flag ON, /basemap up: `{lazy: true}`. Startup stack is byrdit-open. Google
 *     is created only by the switch (close-up, or the user pins it). Chain:
 *     Google -> byrdit-open -> Esri.
 *   flag ON, /basemap down: `{lazy: true}` as well, with Esri as the base (the
 *     last resort of 4.3 item 6) and a greyed-out "Byrd-IT Open" chip with the
 *     reason. Google stays lazy and auto-switched: 0 roots at global view,
 *     1 for a close-up, the same retry limits. Chain: Google -> Esri.
 *
 *   The buildings layer (buildings.js, P6) is attached only when the stack
 *   is available and the config offers buildings; it lives inside the open
 *   stack and follows the switch (never shown with Google, destroyed on any
 *   stack switch away from Byrd-IT Open).
 *
 *   NAIP year slider (naip.js, N6): only when the server's config carries
 *   an available `naip` block (GEV_BASEMAP_NAIP=1). Its layers live inside
 *   the open stack like buildings and are destroyed on any switch away.
 *
 *   Health (health.js, P9 follow-up): only when the stack is available,
 *   /basemap/health.json is polled in the background (never awaited). When
 *   the edge reports degraded (or down) the Byrd-IT Open chip reads
 *   "(degraded)" with the first warning as its tooltip. A failed health
 *   fetch counts as unknown (no badge): it never blocks or greys out the
 *   chip, and after a degraded poll it clears the badge rather than keeping
 *   a stale warning. Availability still comes only from config.json.
 */

/** Tell the user each distinct status message at most once a minute. */
export function createNotifier(sink, intervalMs = 60_000, now = Date.now) {
  const last = new Map();
  return (message, also = null) => {
    const t = now();
    if (t - (last.get(message) ?? -Infinity) < intervalMs) return false;
    last.set(message, t);
    try {
      sink(message);
      also?.();
    } catch {
      /* status reporting never breaks switching */
    }
    return true;
  };
}

export async function openBasemap({
  Cesium,
  viewer: sceneViewer,
  googleApiKey = '',
  googleTokens = null,
  cesiumToken = '',
  loaderStatus = null,
  signal,
  doc = globalThis.document,
  fetchImpl = globalThis.fetch,
  notify = (message) => console.info('[Basemap]', message),
  createHealthMonitor = createBasemapHealthMonitor,
  attachFishingCandidates = attachFishingCandidatesLayer,
}) {
  const viewer = cesiumViewerFor(sceneViewer);
  if (!basemapFlagOn(doc)) return null;
  // Upstream's scene is Cesium-free (renderer seam): load it here.
  Cesium ??= (await import('../cesiumRuntime.js')).default;
  if (loaderStatus)
    loaderStatus.textContent = 'Loading the Byrd-IT Open map...';
  const config = await loadBasemapConfig({ fetchImpl, signal });
  signal?.throwIfAborted?.();
  // Background only: the first poll starts here and is never awaited.
  const health = config.available
    ? createHealthMonitor({ load: () => loadBasemapHealth({ fetchImpl }) })
    : null;
  health?.start();
  const basemapSource = createBasemapMapSource({
    config,
    // The terrain the open stack opens on when its own cannot be read: the
    // engine the map stacks switch through makes it (a spec for the globe port).
    fallbackTerrain: (request) =>
      mapEngineFor(sceneViewer).terrain.keyless(request),
    health,
  });
  // Base map: the open stack, or Esri while /basemap is down.
  const baseId = config.available ? BYRDIT_OPEN_STACK_ID : BASEMAP_FALLBACK_ID;
  if (!config.available) console.warn('[Basemap]', config.unavailableReason);

  const scene = viewer.scene;
  // Google 3D is a handle of the scene's globe port (upstream's photoreal
  // contract), so the map stack can switch it; see googleHandle.js.
  const session = createGoogleSession({
    hasCredentials: Boolean(String(googleApiKey || '').trim() || googleTokens),
    load: () =>
      loadGooglePortHandle(sceneViewer, { googleApiKey, googleTokens }),
    attach: (handle) => {
      handle.show = false;
    },
    detach: (handle) => releaseGooglePortHandle(sceneViewer, handle),
    reRootAgeMs: config.switch.reRootAgeMs,
    rootAttemptsPerHour: config.switch.rootAttemptsPerHour,
  });
  const registry = createLazyGoogleRegistry(
    createDefaultMapSources({
      googleTileset: null,
      cesiumToken,
      googleApiKey,
      basemapSource,
      // Byrd-IT: the scene's map engine, resolved when a stack switches (the
      // renderer binds after attach). Without it the stacks fall back to
      // mapEngine(), which throws for a viewer with a renderer bound.
      engine: {
        get terrain() {
          return mapEngineFor(sceneViewer).terrain;
        },
        get imagery() {
          return mapEngineFor(sceneViewer).imagery;
        },
      },
    }),
    session,
    baseId,
  );
  const tell = createNotifier(notify);
  return {
    lazy: true,
    config,
    session,
    health,
    initialStack: baseId,
    controllerOptions: { registry, initialStack: baseId },
    attach(controller) {
      // A changed degraded reason re-announces the controller state so the
      // chip row (mapSourceControls) re-reads getStacks().
      if (health)
        health.onChange = () => {
          try {
            controller._emitChange?.();
          } catch {
            /* the chip simply keeps its previous text */
          }
        };
      const machine = createSwitchMachine(config.switch);
      const detachSwitch = attachBasemapSwitching({
        controller,
        viewer,
        session,
        machine,
        notify: (message) =>
          tell(message, () => controller._onError?.(message)),
      });
      const buildings =
        config.available && config.buildings?.available
          ? attachBuildings({
              Cesium,
              viewer,
              controller,
              session,
              config: config.buildings,
            })
          : null;
      // N6: NAIP year slider (only when the server offers a naip block).
      const naip =
        config.available && config.naip?.available
          ? attachNaip({
              Cesium,
              viewer,
              controller,
              session,
              naip: config.naip,
              createSlider: createNaipMenuSlider,
              createSplit: createNaipSplit,
            })
          : null;
      // The RANCH MAPS panel (src/byrdit/ranchMaps) is mounted further down,
      // but the overlay rows it lists are made by attachOverlays, whose menu
      // panel runs update() before the mount can happen. Declared here so the
      // wrapped panel below can forward into it once it exists.
      let ranchMaps = null;
      // M2: overlay layers (only when the server offers an overlays block).
      // The Fishing block's private rows subscribe to the ONE hub below: each
      // row is driven by its own feed's mount, and toggling it never destroys
      // or re-fetches that mount.
      const privateFeedHub = privateFeedHubFor(
        viewer?.container?.ownerDocument?.defaultView ?? null,
      );
      const privateFeeds = {
        subscribe: (id, listener) => privateFeedHub.subscribe(id, listener),
        setEnabled: (id, on) => privateFeedHub.setEnabled(id, on),
      };
      const overlays =
        config.available && config.overlays?.available
          ? attachOverlays({
              Cesium,
              viewer,
              controller,
              session,
              overlays: config.overlays,
              // The NAIP / historic aerial year slider stays in Time Travel;
              // the Map layers card links to it.
              // The MAP LAYERS panel keeps its exact behaviour: the wrapper
              // forwards its three methods and adds the same state to the
              // RANCH MAPS panel (which lists the splat rows) when mounted.
              createPanel: (options) => {
                const panel = createOverlaysMenuPanel({
                  ...options,
                  fishing: { privateFeeds },
                  onOpenAerial: naip
                    ? () => {
                        const menu = ensureTimeTravelMenu(
                          viewer?.container?.ownerDocument ?? undefined,
                        );
                        menu?.setOpen(true);
                        // The Aerial section sits below Imagery: bring it
                        // into view once the card has opened.
                        menu
                          ?.slot('aerial')
                          ?.closest('section')
                          ?.scrollIntoView?.({ block: 'start' });
                      }
                    : null,
                });
                return {
                  element: panel.element,
                  setVisible: (visible) => panel.setVisible?.(visible),
                  update: (state) => {
                    panel.update?.(state);
                    ranchMaps?.update?.(state);
                  },
                  destroy: () => panel.destroy?.(),
                };
              },
            })
          : null;
      const hookWindow = viewer?.container?.ownerDocument?.defaultView ?? null;
      const cardDoc = viewer?.container?.ownerDocument ?? doc;
      const coverageCard = ensureMapLayersCard(cardDoc);
      // SPLAT TOOLS (src/byrdit/splatTools) hosts the Splats list (prepended
      // by ranchMaps/panel.js through splatContainer, below), the Splat build
      // areas section and the Photo coverage section; both sections were
      // unreachable at the bottom of MAP LAYERS. A shell without that card
      // (fake DOMs, embeds) keeps hosting the sections in the Map layers body,
      // as before.
      const splatCard = ensureSplatToolsCard(cardDoc);
      const toolsHost = splatCard?.body ?? coverageCard?.body ?? null;
      // Splat build areas first: it is the tool the owner was looking for.
      // It only stores areas; it never starts a build.
      const detachSplatAreas = toolsHost
        ? attachSplatAreasPanel({
            viewer,
            sceneViewer,
            container: toolsHost,
            fetchImpl,
          })
        : null;
      const detachCoverage = toolsHost
        ? attachCoveragePanel({ viewer, container: toolsHost, fetchImpl })
        : null;
      // Fishing candidates (owner order 2026-11-29, card t_0adc41a7): a private
      // overlay for exactly two logins, server-gated; see
      // src/byrdit/fishingCandidates. Mounted once here, never polled. Its row
      // appears only when THIS mount settles as a real layer, and its toggle
      // calls the mount's own setShow — the layer is never torn down and
      // re-fetched to hide or show it.
      // The AIS loiter candidates are mounted by the tools phase
      // (src/app/tools.js) and published on the same hub; this file never
      // mounts, destroys or replaces that mount.
      // One claim per attach on the shared row: a late answer from a mount
      // this attach no longer owns must not publish (nor clear) anything.
      const fishingClaim = claimPrivateFeed(
        privateFeedHub,
        'fishing-candidates',
      );
      const fishingMount = attachFishingCandidates({
        viewer,
        fetchImpl,
      }).then(
        (handle) => {
          // noLayer() (a login the server turned away) has no mountedAt: it is
          // a refusal, not a mount, and must not produce a row.
          // The claim drops a mount that a detach or a newer attach already
          // superseded, instead of reviving the row with a dead handle.
          fishingClaim.settle(
            Number.isFinite(handle?.mountedAt) ? handle : null,
          );
          return handle;
        },
        () => {
          fishingClaim.settle(null);
          return null;
        },
      );
      if (splatCard) {
        if (detachSplatAreas || detachCoverage) splatCard.show();
      } else if (detachCoverage) {
        // Old shell: the sections are still in MAP LAYERS, so it opens for
        // them exactly as it always did.
        coverageCard?.show();
      }
      // RANCH MAPS (src/byrdit/ranchMaps/panel.js): the COLMAP map builds
      // ONLY, each with a map switch and a cameras switch. The splats list
      // moved to the top of SPLAT TOOLS (owner correction 2026-11-26, separate
      // menus), so the panel prepends it into splatContainer and this card
      // keeps the builds. It mounts whenever the card exists: the COLMAP
      // builds come from the coverage route and never depend on the overlays
      // manifest, so an overlays block the server could not read (it answers
      // unavailable) must not take the whole card away. Without the overlays
      // only the splat rows are empty.
      const ranchCard = ensureRanchMapsCard(cardDoc);
      if (ranchCard) {
        const coverageStore = createCoverageStore({ fetchImpl });
        ranchMaps = attachRanchMapsPanel({
          container: ranchCard.body,
          // The splats list goes to SPLAT TOOLS, above its build-area and
          // coverage sections; a shell without that card keeps it here.
          splatContainer: splatCard?.body ?? ranchCard.body,
          listMaps: () => coverageStore.listMaps(),
          attachCoverage: attachCoveragePanel,
          viewer,
          fetchImpl,
          // Lazy: the panel asks the overlays for a switch or a fly-to long
          // after the mount, and the overlays may already be detached.
          overlays: {
            setEnabled: (id, on) => overlays?.setEnabled(id, on) ?? false,
            flyTo: (id) => overlays?.flyTo(id) ?? false,
          },
        });
        if (ranchMaps) {
          ranchCard.show();
          // The splat list lives in SPLAT TOOLS now: the card must show for it
          // even when neither of its own sections attached.
          splatCard?.show();
          // The first update ran before the mount, and it is what asks for the
          // map list: hand it the current rows, or none when there are no
          // overlays to list (the builds still load).
          ranchMaps.update(overlays ? overlays.state() : { layers: [] });
        }
      }
      // MAP LAYERS now holds only the overlay layers. Its own panel opens the
      // card (createOverlaysMenuPanel -> card.show()) when the rows are on
      // offer, but that first runs on a controller update; claim it here too
      // so the card is on screen from mount, as it was before.
      if (overlays) coverageCard?.show();
      const imageryVoice = createImageryVoice({
        getNaip: () => naip,
        getCatalog: () => config.naip,
        getWayback: () => hookWindow?.__gevWayback ?? null,
        ensureOpen: () => ensureByrditOpen(controller),
        flyTo: (bounds) => flyToImageryBounds(viewer, Cesium, bounds),
      });
      if (hookWindow) hookWindow.__gevImagery = { voice: imageryVoice };
      // the History menu's NAIP row reads the year ticks and sets the year
      if (hookWindow && naip) hookWindow.__gevNaip = naip;
      // Read/drive handle for the overlay layers (QA and the console).
      if (hookWindow && overlays) hookWindow.__gevOverlays = overlays;
      const detach = () => {
        if (hookWindow?.__gevImagery?.voice === imageryVoice) {
          delete hookWindow.__gevImagery;
          // Wayback may still be mounted. Put its voice back; its own
          // detach removes that voice, so it does not stay after Wayback leaves.
          try {
            hookWindow.__gevWayback?.restoreVoice?.();
          } catch {
            /* a failed restore leaves the voice off, which is the old result */
          }
        }
        if (health) health.onChange = null;
        if (hookWindow?.__gevNaip === naip) delete hookWindow.__gevNaip;
        if (hookWindow?.__gevOverlays === overlays)
          delete hookWindow.__gevOverlays;
        ranchMaps?.detach?.();
        ranchMaps = null;
        overlays?.();
        detachCoverage?.();
        detachSplatAreas?.();
        // Fishing candidates mount asynchronously: undo whatever landed, and
        // swallow the refusal (a login the server turned away has nothing).
        // The teardown goes through tearDownMount so it is exactly-once with
        // the claim's own paths: this attach's claim may already have destroyed
        // the layer (a superseded settle) or may destroy it right here in
        // release(), and a layer must never be torn down twice.
        // The loiter candidates belong to the tools phase, which tears its own
        // mount down; this file never destroyed them.
        fishingMount?.then?.(
          (layer) => tearDownMount(layer),
          () => {},
        );
        // Clear the row only while this attach is still its newest claim: a
        // remount that already settled keeps its own handle.
        fishingClaim.release();
        coverageCard?.hide();
        splatCard?.hide();
        ranchCard?.hide();
        naip?.();
        buildings?.();
        detachSwitch();
      };
      detach.evaluate = detachSwitch.evaluate;
      detach.buildings = buildings;
      detach.naip = naip;
      detach.overlays = overlays;
      return detach;
    },
    destroy() {
      health?.stop();
      if (!scene.isDestroyed?.()) session.destroy();
    },
  };
}

/**
 * Replace the eager Google entry of a default registry with a lazy one whose
 * tileset is whatever the session holds (null until the first root request).
 * The controller reads `source.tileset` on every activation and visibility
 * change, so the getter is all it needs. The base stack (the open stack, or
 * Esri while /basemap is down) becomes the default and the recovery stack.
 */
export function createLazyGoogleRegistry(
  registry,
  session,
  baseId = BYRDIT_OPEN_STACK_ID,
) {
  const sources = registry.sources.map((source) => {
    if (source.descriptor.id !== 'photoreal') return source;
    const lazy = { ...source };
    delete lazy.tileset;
    delete lazy.available;
    lazy.createTileset = () => session.ensure();
    return Object.defineProperties(lazy, {
      tileset: { get: () => session.tileset, enumerable: true },
      available: { get: () => session.hasCredentials, enumerable: true },
    });
  });
  return {
    ...registry,
    defaultId: baseId,
    recoveryId: baseId,
    sources,
  };
}
