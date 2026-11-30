// Byrd-IT: who may see the AIS loiter-point candidate layer.
//
// Card t_7224d971 (owner go, Brandon, Telegram DM 2026-11-29): "mark them
// with the boat name on the map under audis's login and make it where I can
// see them under my login also". This is a FIXED 2-account allow-list, not a
// general sharing feature like trips/sharedWith — the data never belongs to
// a user, so there is no owner/recipient split, only "can see it or not".
//
// Identity is the same rule as planLibrary/boats/trips: the X-GEV-User header
// NPM sets from the basic-auth login, honoured only from a trusted proxy
// (libraryIdentity()). A caller with no identity (direct LAN address) is
// NEVER allowed, however GEV_LOITER_USERS is set.
//
// QA viewers (qaViewers.js) may READ this private layer too, but only after
// that same identity check, and only through the GET-only handler: no QA
// name widens the mutation surface, because there is none.

import { isQaViewer } from '../planLibrary/qaViewers.js';

const USER_NAME = /^[a-z0-9][a-z0-9_-]{0,31}$/;

/** Env var naming the allowed logins (comma list). Unset = the default two. */
export const ALLOWED_USERS_ENV = 'GEV_LOITER_USERS';
/** Brandon's own login (byrdit) and Audis's login — the owner's exact ask. */
export const DEFAULT_ALLOWED_USERS = Object.freeze(['byrdit', 'audis']);

/**
 * The configured allow-list, lower-cased and validated. A malformed entry in
 * the env override is dropped (never widens access by accident); an override
 * that leaves zero valid names falls back to the default two, so a typo in
 * the env cannot accidentally make the layer unreachable by everyone either
 * way round — it simply does not take effect.
 * @param {Record<string, string|undefined>} [env]
 * @returns {Set<string>}
 */
export function allowedUsers(env = process.env) {
  const raw = env?.[ALLOWED_USERS_ENV];
  if (typeof raw !== 'string' || !raw.trim()) {
    return new Set(DEFAULT_ALLOWED_USERS);
  }
  const names = raw
    .split(',')
    .map((part) => part.trim().toLowerCase())
    .filter((name) => USER_NAME.test(name));
  return names.length ? new Set(names) : new Set(DEFAULT_ALLOWED_USERS);
}

/**
 * Whether this request's identity is one of the allowed logins. `who` is the
 * result of `libraryIdentity()` (null when there is no trusted-proxy login).
 * @param {{ user: string, admin: boolean } | null} who
 * @param {Record<string, string|undefined>} [env]
 * @returns {boolean}
 */
export function isAllowedCaller(who, env = process.env) {
  if (!who || typeof who.user !== 'string') return false;
  if (allowedUsers(env).has(who.user)) return true;
  // `who.user` is already the normalised login from libraryIdentity(); a QA
  // viewer gets read access only, never a write path (the handler is GET-only).
  return isQaViewer(who.user, env);
}
