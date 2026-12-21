// Byrd-IT: who may see the fishing candidates layer?
//
// "/api/byrdit/fishing-candidates" serves a small, read-only set of map points
// the owner keeps in a JSON file OUTSIDE the git checkout (see store.js). The
// points say where commercial fishing boats linger near bottom structure, so
// the set is deliberately not for every GEV login.
//
// The allow-list is read ONCE per call from the private settings file (`.env`, never committed) under
// GEV_FISHING_USERS (comma list of logins). It is deliberately not widened by anything else: unset or with no
// valid name it is just the owner's own login, so a missing setting can only narrow access, never widen it.
// Adding a person is an edit of the private settings file followed by a service restart, not a code change
// (owner rule 2026-12-21: names of people stay out of the public repository).
//
// Identity itself is not invented here. libraryIdentity() (the plan library's
// rule) is asked, and it honours the X-GEV-User header that Nginx Proxy Manager
// sets from the basic-auth login ONLY when the TCP peer is a configured trusted
// proxy (GEV_TRUSTED_PROXIES, server/byrdit/trustedProxy.js). From a direct LAN
// address, or with no header at all, there is no identity -- so opening
// http://<S4>:4173 by hand, which sets no header, gets nothing but `allowed:
// false`. A malformed name is no identity (libraryIdentity() refuses rather
// than repairs it), and a name it did accept is already lower-cased, so a plain
// membership test is the whole rule.
//
// QA viewers (qaViewers.js) may READ this layer too: they are trusted logins
// named in the live GEV_QA_VIEWERS_FILE, honoured only after the same
// trusted-proxy + normalised-name identity check. They gain nothing else:
// this API is read-only, and api.js refuses every non-GET for every caller.

import { libraryIdentity } from '../planLibrary/identity.js';
import { isQaViewer } from '../planLibrary/qaViewers.js';

const USER_NAME = /^[a-z0-9][a-z0-9_-]{0,31}$/;

/** Env var naming the allowed logins (comma list), set in the private settings file. */
export const ALLOWED_USERS_ENV = 'GEV_FISHING_USERS';
/** What an unset or unusable setting means: the owner's own login only. */
export const DEFAULT_ALLOWED_USERS = Object.freeze(['byrdit']);

/**
 * The configured allow-list, lower-cased and validated. A malformed entry is dropped (never widens access); a
 * setting with no valid name is the default.
 * @param {Record<string, string|undefined>} [env]
 * @returns {readonly string[]}
 */
export function allowedUsers(env = process.env) {
  const raw = env?.[ALLOWED_USERS_ENV];
  if (typeof raw !== 'string' || !raw.trim()) return DEFAULT_ALLOWED_USERS;
  const names = raw
    .split(',')
    .map((part) => part.trim().toLowerCase())
    .filter((name) => USER_NAME.test(name));
  return names.length
    ? Object.freeze([...new Set(names)])
    : DEFAULT_ALLOWED_USERS;
}

/**
 * Who is asking, and whether this feature is offered to them.
 * @param {import('node:http').IncomingMessage} req
 * @param {Record<string, string|undefined>} [env]
 * @returns {{ user: string|null, allowed: boolean }}
 */
export function fishingCandidatesIdentity(req, env = process.env) {
  const who = libraryIdentity(req, env);
  // No identity (untrusted peer, no header, or a malformed name): not allowed,
  // and no name to report. In particular an untrusted caller cannot buy QA
  // access by naming a viewer in the header.
  if (!who) return { user: null, allowed: false };
  return {
    user: who.user,
    allowed: allowedUsers(env).includes(who.user) || isQaViewer(who.user, env),
  };
}
