/**
 * GEV_NO_DIRECT_ADSBLOL=1 (card t_c3225889, owner "gev should be pulled from
 * es", 2026-12-22; owner rule 2026-11-08): the GEV app never calls
 * api.adsb.lol itself. The gev-collector is the ONLY adsb.lol poller; the
 * app reads what it recorded (collector bridge, then Elasticsearch).
 * Guards the three direct callers: the /api/military proxy, the OpenSky
 * regional point fallback and the GNSS integrity proxy. Rollback: unset the
 * flag and restart; every caller then behaves exactly as before.
 */
export const NO_DIRECT_ADSBLOL_FLAG = 'GEV_NO_DIRECT_ADSBLOL';

export function directAdsbLolBlocked(env = globalThis.process?.env ?? {}) {
  return String(env?.[NO_DIRECT_ADSBLOL_FLAG] ?? '').trim() === '1';
}
