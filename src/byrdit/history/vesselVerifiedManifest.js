/**
 * The verified NOAA-quarter manifest the reader cutover is allowed to trust.
 *
 * The cutoff is NOT free-form configuration: it must name the exact end of a
 * quarter recorded here. The manifest is bundled as data, never read from disk
 * or from an env value, so a quarter can only become readable by committing a
 * reviewed JSON change with its verification evidence. A malformed file fails
 * the module load, and a value that is not an object fails the read: never a
 * silent fallback to the weekly stream.
 */

import manifest from './vesselsVerifiedManifest.json' with { type: 'json' };

/** A manifest the reader cannot trust. */
export class VesselManifestError extends Error {
  constructor(message) {
    super(message);
    this.name = 'VesselManifestError';
  }
}

/**
 * The bundled manifest. Validation (contiguity, exact boundary, evidence)
 * lives in vesselRouting.js so it can be exercised with injected manifests in
 * tests.
 * @returns {object}
 */
export function readVesselVerifiedManifest() {
  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest))
    throw new VesselManifestError(
      'the verified quarter manifest is not an object',
    );
  return manifest;
}
