// Byrd-IT: the trusted QA viewers, read live from one file.
//
// GEV_QA_VIEWERS_FILE names an ABSOLUTE path to a JSON array of login names
// (names only, like <root>/users.json). The names on it may READ every
// other user's trips and plans — existing and future ones — and may change
// nothing. The file is read on every request (no cache), so removing a name
// revokes access on the next call.
//
// Fail closed, always: no variable, a relative path, an unreadable or empty
// file, JSON that is not an array, or ANY entry that is not a valid login
// name yields the empty list. A half-understood allowlist is not an
// allowlist, and ignoring one bad entry would leave a name on the list that
// nobody meant to grant. Nothing here ever throws: a broken file means QA
// reads nobody, and normal users are unaffected.

import { readFileSync } from 'node:fs';
import path from 'node:path';
import { cleanUserName } from './identity.js';

/** Environment variable naming the QA viewers file (absolute path). */
export const QA_VIEWERS_ENV = 'GEV_QA_VIEWERS_FILE';
/** A viewers file is a short list of names; a larger one is not ours. */
export const MAX_VIEWERS_FILE_BYTES = 64 * 1024;

/**
 * The QA viewer names, lower-cased and deduplicated. Empty (never an error)
 * when unconfigured, missing, malformed or larger than the cap.
 * @param {Record<string, string|undefined>} [env]
 * @returns {string[]}
 */
export function qaViewers(env = process.env) {
  const file = env?.[QA_VIEWERS_ENV];
  if (typeof file !== 'string' || !file || !path.isAbsolute(file)) return [];
  let text;
  try {
    text = readFileSync(file, 'utf8');
  } catch {
    // Missing, unreadable, a directory: nobody is a QA viewer.
    return [];
  }
  if (text.length > MAX_VIEWERS_FILE_BYTES) return [];
  let value;
  try {
    value = JSON.parse(text);
  } catch {
    return [];
  }
  if (!Array.isArray(value)) return [];
  const out = [];
  for (const entry of value) {
    // A name that is malformed voids the whole file: never repaired, and
    // never a partial grant.
    const name = cleanUserName(entry);
    if (!name) return [];
    if (!out.includes(name)) out.push(name);
  }
  return out;
}

/**
 * Whether this login is a trusted QA viewer right now (the file is read here,
 * on every call).
 * @param {unknown} user  an already-cleaned login name
 * @param {Record<string, string|undefined>} [env]
 * @returns {boolean}
 */
export function isQaViewer(user, env = process.env) {
  if (typeof user !== 'string' || !user) return false;
  return qaViewers(env).includes(user.toLowerCase());
}
