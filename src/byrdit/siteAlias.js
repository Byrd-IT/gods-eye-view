// Byrd-IT: aliases for private names (owner rule 2026-12-21: private information stays out of public repos).
//
// This repository is public. The real site name, the private splat group, the account site and the secure
// address of the live viewer are NOT written in the code. The code carries a neutral alias; the real value is
// read from the private settings file (`.env`, never committed) when it is set:
//
//   VITE_GEV_SITE_NAME           alias "Ranch"               group titles "<name> builds" and "<name> splats"
//   VITE_GEV_SPLAT_GROUP_NAME    alias "Example"             group title "<name> splats"
//   VITE_GEV_SPLAT_GROUP_PREFIX  alias "odm-sp-example-"     layer id prefix that selects that group
//   VITE_GEV_ACCOUNT_SITE        alias "the main site"       "Sign in through <site> to ..." messages
//   VITE_GEV_SECURE_URL          alias "https://gev.example.com"  address the sensor message asks for
//
// A change needs a restart of the service when it runs the dev server (vite reads `.env` once at start) and a
// rebuild when the page is served from a build (`vite preview`). The same names are read from
// process.env on the server and in tests, so one setting serves both sides.

const META =
  typeof import.meta !== 'undefined' && import.meta.env ? import.meta.env : {};
const PROC = typeof process !== 'undefined' && process.env ? process.env : {};

function clean(value, max = 80) {
  if (typeof value !== 'string') return '';
  // Only plain label characters: the value ends up in the page text and in a regular expression.
  const text = value.trim();
  return text && text.length <= max && /^[\p{L}\p{N} ._:/@-]+$/u.test(text)
    ? text
    : '';
}

const siteName =
  clean(META.VITE_GEV_SITE_NAME) || clean(PROC.VITE_GEV_SITE_NAME);
const groupName =
  clean(META.VITE_GEV_SPLAT_GROUP_NAME) ||
  clean(PROC.VITE_GEV_SPLAT_GROUP_NAME);
// Lower-cased: layer ids are compared lower-case (overlayGroups' groupOfOverlay), so a prefix written
// in capitals in the settings file still selects its group.
const groupPrefix = (
  clean(META.VITE_GEV_SPLAT_GROUP_PREFIX) ||
  clean(PROC.VITE_GEV_SPLAT_GROUP_PREFIX) ||
  ''
).toLowerCase();
const accountSiteName =
  clean(META.VITE_GEV_ACCOUNT_SITE) || clean(PROC.VITE_GEV_ACCOUNT_SITE);
const secureUrl =
  clean(META.VITE_GEV_SECURE_URL, 200) || clean(PROC.VITE_GEV_SECURE_URL, 200);

/** The alias word the code and tests use for the site; the real name replaces it when set. */
export const SITE_ALIAS = 'Ranch';
export const SPLAT_GROUP_ALIAS = 'Example';
export const SPLAT_GROUP_PREFIX_ALIAS = 'odm-sp-example-';
export const ACCOUNT_SITE_ALIAS = 'the main site';
export const SECURE_URL_ALIAS = 'https://gev.example.com';

export const SITE_NAME = siteName;
export const SPLAT_GROUP_NAME = groupName;
export const SPLAT_GROUP_PREFIX = groupPrefix || SPLAT_GROUP_PREFIX_ALIAS;
export const ACCOUNT_SITE = accountSiteName || ACCOUNT_SITE_ALIAS;
export const SECURE_URL = secureUrl.startsWith('https://')
  ? secureUrl
  : SECURE_URL_ALIAS;

/**
 * The account site as it stands when the server asks: the same setting the page reads, taken from the
 * environment at call time rather than at import time, so a server started or tested with the value set
 * later still words its message with it. Lazy on purpose: server code that mounts this module early
 * (server/byrdit/viewCapture/api.js) must not freeze the alias in place.
 * @param {Record<string, string|undefined>} [env]
 * @returns {string} The account site, or its alias when nothing usable is set.
 */
export function accountSite(
  env = typeof process !== 'undefined' && process.env ? process.env : {},
) {
  return clean(env.VITE_GEV_ACCOUNT_SITE) || ACCOUNT_SITE_ALIAS;
}

/** A regular expression that matches ids starting with `prefix` (the prefix is matched literally). */
export function idPrefixRegExp(prefix) {
  return new RegExp(
    `^${String(prefix).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`,
  );
}
