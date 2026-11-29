/**
 * Saved trips, the module the planner and the shell both use.
 *
 *   initSavedTrips({geoImport})   the Import list's saved-trip section
 *   saveTripFromGeoJSON(name, geojson, meta)   save a GeoJSON as a trip
 *   listTrips()                   the trips this caller may see (own + shared)
 *   openTrip(id)                  draw a saved trip through the file import
 *
 * See README.md in this directory.
 */
import { createTripsClient } from './client.js';
import { createTripsSession, fileForTrip } from './session.js';

export {
  API_PREFIX,
  MAX_TRIP_BYTES,
  TRIP_FORMATS,
  TripsError,
  createTripsClient,
} from './client.js';
export {
  createTripsSession,
  errorText,
  fileForTrip,
  storedForm,
  tripFileName,
  tripFormatOfName,
} from './session.js';

/**
 * Attach the saved-trip section to the page's file import.
 * @param {{ geoImport: object, client?: object, present?: Function,
 *   ask?: Function, confirm?: Function, load?: boolean }} deps
 * @returns {ReturnType<typeof createTripsSession>|null}
 */
export function initSavedTrips({
  geoImport,
  client = createTripsClient(),
  present = () => {},
  ask,
  confirm,
  load = true,
} = {}) {
  if (!geoImport) return null;
  const session = createTripsSession({
    client,
    geoImport,
    present,
    ...(ask ? { ask } : {}),
    ...(confirm ? { confirm } : {}),
  });
  if (load) void session.load();
  return session;
}

/**
 * The trips this caller may see (their own and the ones shared with them),
 * newest update first.
 * @returns {Promise<object[]>}
 */
export function listTrips({ client = createTripsClient() } = {}) {
  return client.list();
}

/**
 * Save a GeoJSON as a trip, for the planner to call when a plan is finished.
 * @param {string} name 1..120 characters
 * @param {object|string} geojson the FeatureCollection (or its text)
 * @param {object} [meta] the planner's own inputs, kept with the trip
 * @returns {Promise<object>} the stored trip record
 */
export function saveTripFromGeoJSON(
  name,
  geojson,
  meta,
  { client = createTripsClient() } = {},
) {
  const content =
    typeof geojson === 'string' ? geojson : JSON.stringify(geojson);
  return client.create({
    name,
    format: 'geojson',
    content,
    ...(meta === undefined ? {} : { meta }),
  });
}

/**
 * Draw a saved trip through the same import pipeline as a dropped file, so
 * show/hide, fly to and remove behave as they do for an import.
 * @param {string} id
 * @param {{ geoImport?: object, client?: object }} [deps]
 */
export async function openTrip(
  id,
  {
    geoImport = globalThis.window?.__gevGeoImport,
    client = createTripsClient(),
  } = {},
) {
  if (!geoImport) throw new Error('The file import is not on this page');
  const { trip, content } = await client.get(id);
  const { file } = fileForTrip(trip, content);
  const outcomes = await geoImport.importFiles([file]);
  return outcomes[0] ?? null;
}
