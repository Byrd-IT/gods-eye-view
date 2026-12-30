/** Fixed upstream request URLs; callers own validation, credentials and transport. */
export function celestrakTleUrl(group) {
  const url = new URL('https://celestrak.org/NORAD/elements/gp.php');
  url.searchParams.set('GROUP', group);
  // FORMAT=tle is dead: objects cataloged after 2026-07-11 carry 6-digit
  // NORAD numbers that cannot fit the fixed-width TLE format. CSV (GP/OMM
  // columns) is CelesTrak's replacement; the client parses it with
  // satellite.js' json2satrec().
  url.searchParams.set('FORMAT', 'csv');
  return url;
}

/** CelesTrak OMM JSON, the only GP format that carries six-digit catalog numbers. */
export function celestrakOmmUrl(group) {
  const url = celestrakTleUrl(group);
  url.searchParams.set('FORMAT', 'json');
  return url;
}

/**
 * CelesTrak SATCAT records (object type, status, owner) for a GP group, as
 * CSV (documented query form, https://celestrak.org/satcat/satcat-format.php).
 * With no group it is the active payloads, which the Byrd-IT Sky view RCS
 * cache reads. Verified once on 2026-10-12 01:17 UTC from S4: HTTP 200, 17,210
 * rows, 1.52 MB, RCS column present (filled for 880 rows only; null for
 * Starlink and most new objects). The satellites layer's classes read the
 * per-group form (upstream).
 */
export function celestrakSatcatUrl(group = 'ACTIVE') {
  const url = new URL('https://celestrak.org/satcat/records.php');
  url.searchParams.set('GROUP', group);
  url.searchParams.set('FORMAT', 'CSV');
  return url;
}

/**
 * One of Mike McCants' zipped three-line element-set files, kept from SeeSat-L
 * amateur visual observations: `classfd` (every object observed) or
 * `inttles` (the objects followed now, propagated to the current day).
 */
export function amateurElementSetsUrl(file) {
  return new URL(
    `https://www.mmccants.org/tles/${encodeURIComponent(file)}.zip`,
  );
}

export function launchLibraryRecentUrl(end) {
  // Stable minute boundaries let different installations share LL2's cache.
  const roundedEnd = new Date(Math.floor(end.getTime() / 60000) * 60000);
  const start = new Date(roundedEnd.getTime() - 30 * 86400000);
  const url = new URL('https://ll.thespacedevs.com/2.3.0/launches/');
  url.searchParams.set('net__gte', start.toISOString());
  url.searchParams.set('net__lte', roundedEnd.toISOString());
  url.searchParams.set('limit', '100');
  url.searchParams.set('mode', 'detailed');
  return url;
}

/** The launches planned for the 30 days from `start`, soonest first. */
export function launchLibraryUpcomingUrl(start) {
  const roundedStart = new Date(Math.floor(start.getTime() / 60000) * 60000);
  const end = new Date(roundedStart.getTime() + 30 * 86400000);
  const url = new URL('https://ll.thespacedevs.com/2.3.0/launches/');
  url.searchParams.set('net__gte', roundedStart.toISOString());
  url.searchParams.set('net__lte', end.toISOString());
  url.searchParams.set('ordering', 'net');
  url.searchParams.set('limit', '100');
  url.searchParams.set('mode', 'normal');
  return url;
}
