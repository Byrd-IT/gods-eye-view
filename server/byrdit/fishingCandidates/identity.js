// Byrd-IT: who may see the fishing candidates layer?
//
// "/api/byrdit/fishing-candidates" serves a small, read-only set of map points
// the owner keeps in a JSON file OUTSIDE the git checkout (see store.js). The
// points say where commercial fishing boats linger near bottom structure, so
// the set is deliberately not for every GEV login.
//
// The allow-list below is HARDCODED: exactly three logins (phil added by card
// t_a29f4a2b, owner go 2026-11-30), and adding another takes a code change
// and a review. It is not read from an env var or a config
// file on purpose -- a file can be edited in a hurry, a commit cannot.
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

/**
 * The only logins this feature answers to. Hardcoded on purpose: this is the
 * access control, not a default that a config file may widen.
 */
export const ALLOWED_USERS = Object.freeze(['audis', 'byrdit', 'phil']);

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
    allowed:
      ALLOWED_USERS.includes(who.user) || isQaViewer(who.user, env),
  };
}
