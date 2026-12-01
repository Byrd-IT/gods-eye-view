import { LayerLifecycle } from '../data/lifecycle.js';
import { LayerPresentation } from './layerPresentation.js';
import { createCyberSonarScene } from '../cyberSonarScene.js';
import { panelAwareVisibility } from './embed.js';
import { createLayerOpacity } from '../byrdit/layerOpacity/index.js';

/**
 * The page event fired when the application layer catalog is published or
 * withdrawn. Panels that mount before this phase (the Map layers Fishing
 * block) listen for it, so an already open panel follows the catalog the
 * moment it arrives instead of waiting for its next paint.
 */
const LAYER_CATALOG_EVENT = 'gev-layer-catalog';

/** Tell the page a catalog appeared (or went away); detail is the live one. */
function announceLayerCatalog(window) {
  if (!window || typeof window.dispatchEvent !== 'function') return;
  const EventCtor = window.CustomEvent ?? globalThis.CustomEvent;
  try {
    window.dispatchEvent(
      typeof EventCtor === 'function'
        ? new EventCtor(LAYER_CATALOG_EVENT, {
            detail: window.__gevLayerCatalog ?? null,
          })
        : new window.Event(LAYER_CATALOG_EVENT),
    );
  } catch {
    // A page that cannot carry the event still reads the handle directly.
  }
}

/** Register the application layer catalog before allowing state restoration. */
export function createApplicationData({
  scene: { viewer, mapStackController },
  controls: { styleManager },
  catalog,
  allowQaRegistration,
  onData,
  defer,
}) {
  // Initialize data layer manager
  const dataManager = new LayerLifecycle(viewer, {
    allowQaRegistration,
    // A panel's host may report it hidden while it is on screen; its layers
    // keep polling (see keepPanelRendering in app/panelRendering.js).
    visibilityTarget: panelAwareVisibility(document),
    getSourceAvailability: catalog?.getSourceAvailability,
  });
  defer(async () => {
    await dataManager.destroyAll();
    if (dataManager.layers.size)
      throw new Error(
        `Data layers could not be destroyed: ${[...dataManager.layers.keys()].join(', ')}`,
      );
  });
  const presentation = new LayerPresentation(dataManager, {
    weatherClock: catalog?.weatherClock,
  });
  defer(() => presentation.destroy());
  // the History menu drives the shared weather clock through this handle
  dataManager.weatherClock = catalog?.weatherClock ?? null;
  onData?.(dataManager);
  if (!catalog?.layers || !catalog?.metadata)
    throw new TypeError('An application layer catalog is required');
  for (const layer of catalog.layers) dataManager.register(layer);
  for (const layer of catalog.layers) layer.attachDataManager?.(dataManager);
  for (const layer of catalog.layers)
    layer.attachMapStackController?.(mapStackController);
  // Restoration starts only after the caller's complete registry is sealed.
  dataManager.finalizeRegistrations(catalog.metadata);
  if (allowQaRegistration) {
    window.__gevQaRegisterLayer = (targetManager, layerModule) => {
      if (targetManager !== dataManager)
        throw new Error('QA layer manager mismatch');
      return dataManager.registerForQa(layerModule);
    };
    window.__gevQaUnregisterLayer = (targetManager, layerId) => {
      if (targetManager !== dataManager)
        throw new Error('QA layer manager mismatch');
      return dataManager.unregisterForQa(layerId);
    };
    const register = window.__gevQaRegisterLayer;
    const unregister = window.__gevQaUnregisterLayer;
    defer(() => {
      if (window.__gevQaRegisterLayer === register)
        delete window.__gevQaRegisterLayer;
      if (window.__gevQaUnregisterLayer === unregister)
        delete window.__gevQaUnregisterLayer;
    });
  }
  // Byrd-IT fork: per-layer opacity sliders (default 100 %, additive).
  const layerOpacity = createLayerOpacity({ viewer, dataManager });
  styleManager.setLayerOpacityModel?.(layerOpacity.model);
  // Byrd-IT fork: publish the layer catalog the basemap panels read — the data
  // manager (owner of enable state) and the per-layer opacity model (owner of
  // the Data Layers sliders). The Map layers Fishing block mounts BEFORE this
  // data phase runs, so it resolves this handle on every read instead of
  // capturing it once; publishing here, after every registration is sealed, is
  // what makes the catalog arrive late but complete. Cleanup deletes the handle
  // only while it is still this one, so a replacement is never clobbered.
  const publishedCatalog = { dataManager, opacity: layerOpacity.model };
  if (typeof window !== 'undefined')
    window.__gevLayerCatalog = publishedCatalog;
  // Announced, not just stored: a block that mounted before this phase hears
  // the catalog arrive and repaints its own rows now.
  if (typeof window !== 'undefined') announceLayerCatalog(window);
  defer(() => {
    const stillOurs =
      typeof window !== 'undefined' &&
      window.__gevLayerCatalog === publishedCatalog;
    if (stillOurs) {
      delete window.__gevLayerCatalog;
      // A withdrawal is news too: the rows go back to their catalog-less
      // fallback instead of showing a layer nothing owns any more.
      announceLayerCatalog(window);
    }
    styleManager.setLayerOpacityModel?.(null);
    layerOpacity.destroy();
  });
  presentation.panel.attachOpacity(layerOpacity.model);
  presentation.mount(document.getElementById('data-toggles'));
  styleManager.attachDataManager(dataManager);
  defer(createCyberSonarScene(viewer, dataManager));

  return { dataManager, catalog, presentation, layerOpacity };
}
