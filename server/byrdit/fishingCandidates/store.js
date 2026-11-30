// Byrd-IT: the fishing candidates file, read and nothing else.
//
// One JSON file holds the whole feature:
//
//   { "enabled": true,
//     "points": [ { "id": "fc_0001", "lat": 1.0, "lon": 2.0,
//                    "boats": [ { "name": "...", "mmsi": "...", "days_seen": 12 } ],
//                    "distance_to_nearest_feature_ft": 10018,
//                    "nearest_feature": "optional free text",
//                    "confidence_note": "candidate - not proof of structure, AIS boats only" } ] }
//   Optional per point (card t_b1458923): "label": "pin + card title" and
//   "details": ["card line", ...] (max 6 lines of 48 chars) replace the
//   boat-name label and the two boats/distance lines on the map.
//
// The file lives OUTSIDE the git checkout (GEV_FISHING_CANDIDATES_FILE, default
// ~/gev-data/fishing-candidates/points.json) the same way the saved trips do,
// so a deploy never touches it and a backup job can copy it.
//
// This module NEVER writes: the app has no route that changes this data, the
// owner edits the file (and can re-run whatever produced it) on the host.
//
// Everything here is soft. A missing file, an unreadable file, bad JSON, or a
// shape we do not recognise reads as `{ enabled: false, points: [] }`; nothing
// throws up to the caller and nothing about the file (its path, its contents)
// is ever logged. Only lat/lon/id are guarded, because a bad coordinate would
// corrupt the map; boats, distances and notes pass through untouched and the
// client decides how to display them.
//
// The file is re-read on EVERY call, never cached. It is tiny and rarely read,
// and freshness is the feature's off switch: the owner sets `"enabled": false`
// and the very next request answers with nothing, no restart.

import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';

export const DATA_FILE_ENV = 'GEV_FISHING_CANDIDATES_FILE';
/** Sanity bound on the number of points a single answer may carry. */
export const MAX_POINTS = 500;

/** The data file: the env var when absolute, else ~/gev-data/fishing-candidates/points.json. */
export function defaultDataFile(env = process.env) {
  const set = env?.[DATA_FILE_ENV];
  return set && path.isAbsolute(set)
    ? set
    : path.join(homedir(), 'gev-data', 'fishing-candidates', 'points.json');
}

/** A finite number inside [min, max]. */
function isFiniteIn(value, min, max) {
  return (
    typeof value === 'number' &&
    Number.isFinite(value) &&
    value >= min &&
    value <= max
  );
}

/**
 * The points this feature may serve right now.
 * @param {{ file?: string, fs?: { readFileSync: Function } }} [deps]
 * @returns {{ enabled: boolean, points: object[] }}
 */
export function readCandidates({
  file = defaultDataFile(),
  fs = { readFileSync },
} = {}) {
  const off = () => ({ enabled: false, points: [] });

  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (error) {
    // ENOENT is the normal state of a brand new deploy: not an error at all.
    if (error?.code !== 'ENOENT') {
      // Only the error's code or name: the path and the contents would both
      // say something about what the owner is watching.
      console.error(
        `fishing-candidates: ${error?.code ?? error?.name ?? 'read-failed'}`,
      );
    }
    return off();
  }

  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    console.error(`fishing-candidates: ${error?.name ?? 'parse-failed'}`);
    return off();
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed))
    return off();
  if (parsed.enabled !== true || !Array.isArray(parsed.points)) return off();

  const points = [];
  for (const point of parsed.points) {
    // Silently truncate: a runaway file is a bug, not a reason to fail a map.
    if (points.length >= MAX_POINTS) break;
    if (!point || typeof point !== 'object' || Array.isArray(point)) continue;
    if (typeof point.id !== 'string' || !point.id.trim()) continue;
    if (!isFiniteIn(point.lat, -90, 90) || !isFiniteIn(point.lon, -180, 180))
      continue;
    points.push(point);
  }
  return { enabled: true, points };
}
