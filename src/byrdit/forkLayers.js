/**
 * Byrd-IT fork: layer ids this fork registers on top of upstream God's Eye View.
 * Upstream tests assert exact layer counts; they add this count so a new
 * upstream layer still fails loudly instead of being masked by a ">=" check.
 */
export const BYRDIT_FORK_LAYER_TOKENS = Object.freeze({
  // 'local-usgs-water' is Rivers & Streams (kept id/token so old links still work).
  'local-usgs-water': 'zz',
  'local-usgs-wells': 'zy',
  'local-usgs-lakes': 'zx',
  'local-usgs-springs': 'zw',
  // Ocean layers (src/byrdit/ocean/oceanLayers.js) continue downward from 'zv'.
  'byrdit-ocean-wrecks': 'zv',
  'byrdit-ocean-reefs': 'zu',
  'byrdit-ocean-platforms': 'zt',
  'byrdit-ocean-pipelines': 'zs',
  'byrdit-ocean-buoys': 'zr',
  // Ocean map layers (deploy 2: depth, charted depth, sea temperature,
  // water colour, currents) continue the same run downward.
  'byrdit-ocean-depth': 'zq',
  'byrdit-ocean-charted-depth': 'zp',
  'byrdit-ocean-sst': 'zo',
  'byrdit-ocean-chlorophyll': 'zn',
  'byrdit-ocean-currents': 'zm',
});
export const BYRDIT_FORK_LAYER_IDS = Object.freeze(
  Object.keys(BYRDIT_FORK_LAYER_TOKENS),
);
/** Characters the fork adds to a fully-enabled `l=` share field ('.' + token each). */
export const BYRDIT_FORK_L_FIELD_CHARS = Object.values(
  BYRDIT_FORK_LAYER_TOKENS,
).reduce((n, token) => n + 1 + token.length, 0);
export const BYRDIT_FORK_LAYER_COUNT = BYRDIT_FORK_LAYER_IDS.length;
