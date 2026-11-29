/**
 * Saved trips, from the planner's side: save a plan, list them, open one back
 * into the form.
 *
 * It is a thin wrapper over `src/byrdit/trips` — the store that already owns
 * saving, sharing and drawing. Every form input goes into the trip's `meta`,
 * so opening a saved trip puts the exact numbers back in the form and the
 * plan can be rebuilt, not just re-drawn. Nothing here writes a second store.
 */
import {
  listTrips,
  openTrip,
  saveTripFromGeoJSON,
  createTripsClient,
} from '../trips/index.js';
import { readInputs } from './inputs.js';

/** Bumped when the meta shape changes; older trips still open. */
export const META_VERSION = 1;

/**
 * What is stored beside the file: the planner's own inputs, so a trip can be
 * re-opened into the form. The plan itself is the file.
 * @param {object} inputs
 * @param {{ score?: object, summary?: object }} [extra]
 */
export function tripMeta(inputs, extra = {}) {
  return {
    planner: 'trip-planner',
    version: META_VERSION,
    inputs,
    ...(extra.score ? { score: extra.score } : {}),
    ...(extra.summary ? { summary: extra.summary } : {}),
  };
}

/**
 * The form values a saved trip carries, or null when it was not planned here.
 * @param {object} trip a stored trip record
 */
export function formFromTrip(trip) {
  const inputs = trip?.meta?.inputs;
  if (!inputs || typeof inputs !== 'object') return null;
  return { ...readInputs(inputs), planTitle: String(inputs.planTitle ?? '') };
}

/**
 * Save a built plan as a trip.
 * @param {string} name
 * @param {{ geoJson: object, inputs: object, score?: object }} plan
 * @param {{ save?: Function }} [deps]
 */
export function savePlan(name, plan, { save = saveTripFromGeoJSON } = {}) {
  return save(name, plan.geoJson, tripMeta(plan.inputs, plan));
}

/**
 * Every trip the person may see.
 * @param {{ client?: object }} [deps]
 */
export function listPlans({ client = createTripsClient() } = {}) {
  return listTrips({ client });
}

/**
 * Open a saved trip: draw it, and (when it was planned here) hand the form its
 * inputs back.
 * @param {string} id
 * @param {{ open?: Function, client?: object }} [deps]
 * @returns {Promise<{ form: object|null, trip: object, outcome: object|null }>}
 */
export async function openPlan(
  id,
  { open = openTrip, client = createTripsClient(), draw = null } = {},
) {
  const { trip, content } = await client.get(id);
  const outcome = draw ? await draw(trip, content) : await open(id, { client });
  return { form: formFromTrip(trip), trip, outcome };
}
