import './ui/pageTheme.js';
import { createStandaloneApplication } from './standalone/application.js';
import { startPageLocale } from './i18n/page.js';
import { describeError } from './app/errors.js';
import { fetchGoogleKey, fetchIonCredential } from './byrdit/serverKeys.js';
import { t } from './i18n/index.js';
import { installEsLiveFetch } from './byrdit/esLive/clientRedirect.js';
import { PHOTON_SETTING as photonSetting } from './search/photonSetting.js';
import { watchIconFont } from './ui/iconFont.js';

// The icons wait under `<html data-icons-pending>` for their font, and stay
// empty boxes where it cannot load.
void watchIconFont(document);

// GEV_ES_LIVE_*: send the USGS quake and ECCC air-quality requests to this
// server (our Elasticsearch copy). First, so the history router wraps it.
installEsLiveFetch();

// No third-party key is injected into this bundle. Cesium ion and Mapillary
// credentials stay on the server (server/byrdit/keyIsolation); the browser only
// learns whether the server holds an ion token. The Google Maps key is fetched
// at runtime from a same-origin endpoint in obfuscated form and decoded in
// memory (Google 3D Tiles are requested by the browser itself). No top-level
// await: the production build targets es2020, which rejects it.
//
// Upstream loads the page's language before any view renders; that gate runs
// beside the two credential fetches, so the catalog is in place before the
// application is created.
const application = Promise.all([
  startPageLocale(document),
  fetchIonCredential(),
  fetchGoogleKey(),
]).then(([, cesiumToken, googleApiKey]) => {
  const app = createStandaloneApplication({
    googleApiKey,
    cesiumToken,
    geospatial:
      photonSetting === undefined
        ? {}
        : { endpoints: { photon: photonSetting } },
    allowQaRegistration: import.meta.env.DEV,
  });
  app.start().catch((error) => {
    console.error("God's Eye View initialization failed:", error);
    const loaderStatus = document.querySelector(
      '#loading-screen .loader-status',
    );
    loaderStatus.textContent = t('Error: {message}', {
      message: describeError(error),
    });
    loaderStatus.classList.add('loader-status--error');
  });
  return app;
});

export { application };
