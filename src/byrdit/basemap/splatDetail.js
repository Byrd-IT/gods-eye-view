/** Detail (budget) factors for Gaussian-splat 3D tiles rows. */

export const SPLAT_DETAIL_FACTORS = Object.freeze([0.5, 1, 2, 4]);

/** Anything unrecognised falls back to 1x so a bad stored value is safe. */
export function normalizeDetailFactor(value) {
  const factor = Number(value);
  return SPLAT_DETAIL_FACTORS.includes(factor) ? factor : 1;
}

/**
 * 3D Tiles maximumScreenSpaceError for a detail factor: a smaller error
 * means more detail, so divide the base error by the factor.
 */
export function detailError(baseError, factor) {
  if (
    typeof baseError !== 'number' ||
    !Number.isFinite(baseError) ||
    baseError <= 0
  ) {
    return baseError;
  }
  return baseError / normalizeDetailFactor(factor);
}

export function detailLabel(factor) {
  return `${normalizeDetailFactor(factor)}x`;
}
