/**
 * The fork's LOCATION bar: what its pills and readout show.
 *
 * Upstream's Omnibar rebuild replaced the dock trays, and the presentation
 * LocationControls publishes now carries only what the Omnibar needs
 * (`poiCity`, the lookup's error and whether it runs). This module derives the
 * bar's rows from that presentation and from the controls' own public `cities`
 * (CITY_POIS), so the fork owns the bar's data without editing upstream's
 * files. Selection is NOT re-implemented here: a pill calls
 * `LocationControls.chooseCity()` and `LocationControls.choosePoi()`, the same
 * methods the Omnibar's place chips call.
 *
 * Pure apart from the i18n import in `trackPoiChoice`'s callers: no DOM and no
 * stores.
 */

/** The landmark shortcut keys LocationControls listens for, in pill order. */
export const POI_KEYS = Object.freeze(['Q', 'W', 'E', 'R', 'T']);

/**
 * A phone touch target, set as `--locbar-touch` on the bar and used by its
 * buttons' `min-height`. 44px is the smallest comfortable target.
 */
export const TOUCH_TARGET_PX = 44;

/**
 * The city pills: every preset city, the one whose landmarks are shown marked
 * active.
 * @param {object|null|undefined} cities The controls' `cities` (CITY_POIS).
 * @param {?string} activeCityId `poiCity` as LocationControls publishes it.
 * @returns {{id: string, label: string, active: boolean}[]}
 */
export function cityPills(cities, activeCityId) {
  return Object.entries(cities || {}).map(([id, city]) => ({
    id,
    label: String(city?.name ?? ''),
    active: id === activeCityId,
  }));
}

/**
 * The landmark pills of the city whose landmarks are shown, the framed one
 * marked active.
 * @param {object|null|undefined} cities The controls' `cities` (CITY_POIS).
 * @param {?string} poiCity The city whose landmarks are shown.
 * @param {?number} activeIndex The landmark last chosen, or null.
 * @returns {{index: number, key: string, name: string, active: boolean}[]}
 */
export function poiPills(cities, poiCity, activeIndex) {
  const city = poiCity ? cities?.[poiCity] : null;
  if (!city) return [];
  return (city.pois || []).map((poi, index) => ({
    index,
    key: POI_KEYS[index] || String(index + 1),
    name: String(poi?.name ?? ''),
    active: index === activeIndex,
  }));
}

/**
 * The two readout lines: the city whose landmarks are shown (its English data
 * name, which the view localizes) and the landmark framed in it. `null` where
 * there is nothing to show, so the view can use its own placeholder text.
 * @param {object|null|undefined} cities The controls' `cities` (CITY_POIS).
 * @param {?string} poiCity The city whose landmarks are shown.
 * @param {?number} activeIndex The landmark last chosen, or null.
 * @returns {{city: ?string, poi: ?string}}
 */
export function readoutLines(cities, poiCity, activeIndex) {
  const city = poiCity ? cities?.[poiCity] : null;
  if (!city?.name) return { city: null, poi: null };
  const pois = city.pois || [];
  // No landmark chosen yet: the city's first is where its pills start.
  const framed =
    Number.isInteger(activeIndex) && activeIndex >= 0
      ? pois[activeIndex]
      : pois[0];
  return {
    city: String(city.name),
    poi: framed?.name ? String(framed.name) : null,
  };
}

/**
 * Follow landmark choices so the bar can mark and read out the framed one.
 *
 * LocationControls publishes `poiCity` but not which landmark was picked, and
 * its own Q-W-E-R-T listener calls the shell directly. Everything that goes
 * through `choosePoi()` — this bar and the Omnibar's landmark chips — is
 * recorded by wrapping that one method on the instance; the call still runs the
 * original, so selection stays LocationControls' own.
 * @param {object|null|undefined} controls A LocationControls instance.
 * @param {(index: number) => void} onChange Called with the chosen index.
 * @returns {() => void} Stops following, restoring the instance.
 */
export function trackPoiChoice(controls, onChange) {
  if (!controls || typeof controls.choosePoi !== 'function') return () => {};
  const own = Object.hasOwn(controls, 'choosePoi');
  const original = controls.choosePoi;
  const wrapper = function trackedChoosePoi(...args) {
    const result = original.apply(this, args);
    onChange?.(args[0]);
    return result;
  };
  controls.choosePoi = wrapper;
  return () => {
    if (controls.choosePoi !== wrapper) return;
    if (own) controls.choosePoi = original;
    else delete controls.choosePoi;
  };
}
