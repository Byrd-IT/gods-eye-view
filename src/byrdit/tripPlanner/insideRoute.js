/**
 * The inside route: a fixed named channel from the dock out through the pass.
 *
 * It is stored waypoints, not a computed path (spec rule R10, taken from
 * `Orange_Beach_Dock_to_PP_Audis_v7.kml`). A launch is the dock; a pass is
 * the channel out of it. Return uses these vertices reversed, which is what
 * makes "no reef backtrack" work: the return never passes a reef again.
 *
 * Pure data plus lookups: no DOM, no network.
 */

/**
 * @typedef {object} InsideVertex
 * @property {number} seq 1-based order on the way out (1 = the dock)
 * @property {string} name the point's label in the plan, without its "n. " prefix
 * @property {string} short label used in leg names ("Dock → DB8")
 * @property {string} kind launch | via-aton | via-pass | via-gulf
 * @property {number[]} coord [longitude, latitude]
 */

/** Perdido Pass, Orange Beach (Barrancas Key dock to clear of the pass). */
export const PERDIDO_PASS_INSIDE = Object.freeze([
  Object.freeze({
    seq: 1,
    name: 'Barrancas Key dock (Baker start)',
    short: 'Dock',
    kind: 'launch',
    coord: Object.freeze([-87.5344779, 30.2846966]),
  }),
  Object.freeze({
    seq: 2,
    name: 'ATON Daybeacon 8 (route start)',
    short: 'DB8',
    kind: 'via-aton',
    coord: Object.freeze([-87.534723, 30.284841]),
  }),
  Object.freeze({
    seq: 3,
    name: 'VIA midway between Daybeacon 5 and 6',
    short: 'mid5-6',
    kind: 'via-aton',
    coord: Object.freeze([-87.541582, 30.2829705]),
  }),
  Object.freeze({
    seq: 4,
    name: 'VIA between Daybeacon 3 and 4',
    short: 'btw3-4',
    kind: 'via-aton',
    coord: Object.freeze([-87.54403, 30.281983]),
  }),
  Object.freeze({
    seq: 5,
    name: 'VIA by Daybeacon 2',
    short: 'DB2',
    kind: 'via-aton',
    coord: Object.freeze([-87.5471, 30.280455]),
  }),
  Object.freeze({
    seq: 6,
    name: 'VIA south of Buoy 1 half to docks',
    short: 'S-B1',
    kind: 'via-aton',
    coord: Object.freeze([-87.550518, 30.2788575]),
  }),
  Object.freeze({
    seq: 7,
    name: 'VIA under middle of SR 182 bridge',
    short: 'SR182',
    kind: 'via-pass',
    coord: Object.freeze([-87.55313, 30.277551]),
  }),
  Object.freeze({
    seq: 8,
    name: 'VIA between Pass 6 and 7',
    short: 'btwP6-7',
    kind: 'via-pass',
    coord: Object.freeze([-87.557293, 30.273875]),
  }),
  Object.freeze({
    seq: 9,
    name: 'VIA just west of Pass 4',
    short: 'W-P4',
    kind: 'via-pass',
    coord: Object.freeze([-87.557412, 30.270538]),
  }),
  Object.freeze({
    seq: 10,
    name: 'VIA between Pass 1 and 2',
    short: 'btwP1-2',
    kind: 'via-pass',
    coord: Object.freeze([-87.5574105, 30.269705]),
  }),
  Object.freeze({
    seq: 11,
    name: 'ATON Perdido Pass Entrance Lighted Buoy PP',
    short: 'PP',
    kind: 'via-pass',
    coord: Object.freeze([-87.556766, 30.258541]),
  }),
  Object.freeze({
    seq: 12,
    name: 'VIA clear of pass (Gulf)',
    short: 'Clear',
    kind: 'via-gulf',
    coord: Object.freeze([-87.575, 30.25]),
  }),
]);

/** The launches and passes a plan can start from. */
export const INSIDE_ROUTES = Object.freeze({
  perdido: {
    id: 'perdido',
    label: 'Perdido Pass',
    vertices: PERDIDO_PASS_INSIDE,
  },
});

/** Every launch id the form offers. Pensacola Pass is not surveyed here yet. */
export const INSIDE_ROUTE_IDS = Object.freeze(Object.keys(INSIDE_ROUTES));

/**
 * The vertices for a launch id, defaulting to Perdido Pass so an older saved
 * trip's meta (which may not name one) still opens.
 * @param {string} [id]
 * @returns {InsideVertex[]}
 */
export function insideRoute(id = 'perdido') {
  return [...(INSIDE_ROUTES[id] ?? INSIDE_ROUTES.perdido).vertices];
}

/** Index of the return gate (Lighted Buoy PP) inside the route. */
export const RETURN_GATE_INDEX = 10;

/**
 * The gate a return leg runs to: the last vertex before open water, which is
 * Lighted Buoy PP for Perdido Pass.
 * @param {InsideVertex[]} vertices
 * @returns {{ name: string, short: string, coord: number[] }}
 */
export function returnGate(vertices) {
  const at = Math.min(RETURN_GATE_INDEX, vertices.length - 2);
  const vertex = vertices[at];
  return { name: vertex.name, short: vertex.short, coord: [...vertex.coord] };
}

/** The gulf vertex: the point the outbound offshore legs start from. */
export function gulfVertex(vertices) {
  return vertices[vertices.length - 1];
}
