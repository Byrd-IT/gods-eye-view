import { openAqProxy } from './openAq.js';
import { airQualityFieldProxy } from './airQualityField.js';
import { openSkyProxy } from './aircraft/opensky.js';
import {
  amateurSatellitesProxy,
  celestrakProxy,
  rocketLaunchesProxy,
} from './space.js';
import { issTelemetryProxy } from './space/issTelemetry.js';
import { tomtomProxy } from './traffic.js';
import { firmsProxy } from './firms.js';
import {
  getHistoryRecorder,
  historyRecorderLifecycle,
  historyResponseTee,
} from '../history/runtime.js';
import { terrainHeightsProxy } from './terrain.js';
import { adsbdbProxy } from './aircraft/enrichment.js';
import { overpassProxy } from './overpass.js';
import { militaryInstallationsProxy } from './military-installations.js';
import { regionalBriefProxy } from './regional/briefing.js';
import { geocodeProxy, NOMINATIM_CACHE_DIR } from './regional/place.js';
import { weatherEffectsProxy } from './regional/weather-effects.js';
import { airQualityModelProxy } from './regional/air-quality-model.js';
import { cctvProxy } from './cctv.js';
import { defaultSourceRoot } from './common/source-root.js';
import { radioBrowserProxy } from './radio.js';
import { gbfsProxy } from './gbfs.js';
import { localReceiversProxy } from './local-receivers.js';
import { transitProxy } from './transit.js';
import { railProxy } from './rail.js';
import { adsbLolProxy } from './aircraft/adsb-lol.js';
import { aisLiveProxy } from './vessels/ais-live.js';
import { trackBackfillProxies } from './aircraft/tracks.js';
import { openAiRealtimeProxy } from './openai.js';
import { geminiLiveProxy } from './gemini.js';
import { googlePlacesContextProxy } from './places.js';
import { mapillaryProxy } from './mapillary.js';
import { keySetupEndpoint } from '../standalone/key-setup.js';
import { weatherProxy } from './weather.js';
import { firePerimetersProxy } from './firePerimeters.js';
import { obstaclesProxy } from './obstacles.js';
import { gnssIntegrityProxy } from './gnssIntegrity.js';
import { ghostMapsProxy } from './ghostMaps.js';
import { shipwrecksProxy } from './shipwrecks.js';
import { droneAirspaceProxy } from './droneAirspace.js';
import { usTfrProxy } from './usTfr.js';
import { newsProxy } from './news.js';
import { inaturalistProxy } from './inaturalist/observations.js';
import { acartiaProxy } from './acartia.js';
import { cycloneProxy } from './cyclones.js';
import { windProxy } from './wind.js';
import { keyIsolationProxy } from '../byrdit/keyIsolation/plugin.js';
import { byrditOceanProxy } from '../byrdit/ocean/plugin.js';
import { libraryProxy } from './library.js';
import { layerCountsEndpoint } from './common/layerCounts.js';
import { bridgeConfigFromEnv } from '../../src/byrdit/history/collectorBridge.js';
import {
  bridgeOwns,
  createBridgedCountSource,
} from '../../src/byrdit/history/bridgedLayerCounts.js';

/**
 * Construct the local provider plugins in their established order.
 * `realtime` configures OpenAI; `gemini` explicitly opts into Gemini Live.
 * `nominatimStorageDir` is the absolute geocode cache directory; it defaults
 * to NOMINATIM_CACHE_DIR. `layerCountWarmup: false` keeps `/api/layer-counts`
 * to cached data only.
 */
function localProviderPlugins({
  realtime,
  gemini,
  nominatimStorageDir = NOMINATIM_CACHE_DIR,
  layerCountWarmup = true,
  env = process.env,
  fetchImpl,
} = {}) {
  const countReaders = {};
  const bridge = bridgeConfigFromEnv(env);
  /**
   * `bridgeFeed`: the BRIDGE_FEEDS name that owns this layer. With its flag on
   * the provider below never sees a request and its own cache goes stale, so
   * the count is read from the collector snapshot the bridge serves instead
   * (t_918dddef); the provider's reader and warm-up are not used then (a
   * provider warm-up would call the upstream the bridge forbids).
   */
  function withCount(layerId, provider, bridgeFeed) {
    if (
      bridgeFeed &&
      bridgeOwns(env, bridgeFeed) &&
      provider.api.bridgedCount
    ) {
      const source = createBridgedCountSource({
        ...provider.api.bridgedCount,
        urls: bridge.urls,
        timeoutMs: bridge.timeoutMs,
        fetchImpl,
      });
      countReaders[layerId] = {
        read: source.read,
        warm: layerCountWarmup ? source.warm : undefined,
      };
      return provider;
    }
    const { readLayerCount: read, warmLayerCount: warm } = provider.api;
    countReaders[layerId] = { read, warm: layerCountWarmup ? warm : undefined };
    return provider;
  }
  return [
    // First, so it sees every answer the providers below send.
    historyResponseTee(),
    withCount('flights', openSkyProxy(), 'flights'),
    withCount('satellites', celestrakProxy(), 'celestrak'),
    amateurSatellitesProxy(),
    issTelemetryProxy(),
    tomtomProxy(),
    // Byrd-IT history tee: same request, the recorder is passed in.
    withCount('local-firms', firmsProxy({ recorder: getHistoryRecorder() })),
    historyRecorderLifecycle(),
    rocketLaunchesProxy(),
    terrainHeightsProxy(),
    adsbdbProxy(),
    overpassProxy(),
    militaryInstallationsProxy(),
    regionalBriefProxy(),
    geocodeProxy({ storageDir: nominatimStorageDir }),
    weatherEffectsProxy(),
    withCount('cctv', cctvProxy({ sourceRoot: defaultSourceRoot })),
    radioBrowserProxy(),
    gbfsProxy(),
    localReceiversProxy(),
    transitProxy(),
    railProxy(),
    adsbLolProxy(),
    withCount('ais-live-vessels', aisLiveProxy()),
    trackBackfillProxies(),
    openAiRealtimeProxy({ realtime }),
    ...(gemini ? [geminiLiveProxy({ realtime: gemini })] : []),
    googlePlacesContextProxy(),
    windProxy(),
    weatherProxy(),
    cycloneProxy(),
    openAqProxy(),
    airQualityFieldProxy(),
    airQualityModelProxy(),
    mapillaryProxy(),
    keyIsolationProxy(),
    firePerimetersProxy(),
    obstaclesProxy(),
    gnssIntegrityProxy(),
    libraryProxy(),
    ghostMapsProxy(),
    shipwrecksProxy(),
    // Fill the ocean cache at start-up, but never from inside a test run.
    byrditOceanProxy({ prewarm: !process.env.NODE_TEST_CONTEXT }),
    droneAirspaceProxy(),
    usTfrProxy(),
    newsProxy(),
    inaturalistProxy(),
    acartiaProxy(),
    layerCountsEndpoint(countReaders),
    keySetupEndpoint(),
  ];
}

export { localProviderPlugins };
