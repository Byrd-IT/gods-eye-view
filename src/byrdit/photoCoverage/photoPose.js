// A coverage photo's camera pose on the globe, and the image plane drawn in
// its view. Pure maths: the photo carries its solved pose in the model's
// east-north-up frame (fwd, right, down unit vectors, field of view in
// degrees); the map needs Earth-fixed (ECEF) vectors and a quaternion.
import { fromDegrees } from '../../geo/ellipsoid.js';

const RAD = Math.PI / 180;
/** Widest vertical field of view the look-through camera is given. */
export const MAX_FOVY = 170 * RAD;

const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const cross = (a, b) => [
  a[1] * b[2] - a[2] * b[1],
  a[2] * b[0] - a[0] * b[2],
  a[0] * b[1] - a[1] * b[0],
];
function unit(v) {
  const n = Math.hypot(v[0], v[1], v[2]);
  return Number.isFinite(n) && n > 1e-9 ? [v[0] / n, v[1] / n, v[2] / n] : null;
}
const vec3 = (v) =>
  Array.isArray(v) && v.length === 3 && v.every(Number.isFinite)
    ? [v[0], v[1], v[2]]
    : null;

/** East, north and up at a place, as ECEF unit vectors. */
export function enuBasis(lonDeg, latDeg) {
  const lon = lonDeg * RAD,
    lat = latDeg * RAD;
  const sl = Math.sin(lon),
    cl = Math.cos(lon),
    sp = Math.sin(lat),
    cp = Math.cos(lat);
  return {
    east: [-sl, cl, 0],
    north: [-sp * cl, -sp * sl, cp],
    up: [cp * cl, cp * sl, sp],
  };
}

/** An east-north-up vector as an ECEF `{x, y, z}`. */
export function enuToEcef(v, basis) {
  const { east: e, north: n, up: u } = basis;
  return {
    x: v[0] * e[0] + v[1] * n[0] + v[2] * u[0],
    y: v[0] * e[1] + v[1] * n[1] + v[2] * u[1],
    z: v[0] * e[2] + v[1] * n[2] + v[2] * u[2],
  };
}

/** Field of view in radians from the degrees field, else the intrinsics. */
function fovOf(photo, degKey, size, focal) {
  const deg = Number(photo?.[degKey]);
  if (Number.isFinite(deg) && deg > 0 && deg < 180) return deg * RAD;
  const s = Number(photo?.[size]),
    f = Number(photo?.[focal]);
  if (Number.isFinite(s) && Number.isFinite(f) && s > 0 && f > 0)
    return 2 * Math.atan(s / 2 / f);
  return NaN;
}

/**
 * The photo's camera on the globe, or null when it has no usable pose.
 * `height` is the camera's height above the ellipsoid in metres (the same
 * height the coverage layer draws the camera marker at). The up vector is
 * the photo's own (minus `down`, so its roll is kept), squared to the view
 * direction; without one, the local vertical is used.
 */
export function photoCameraPose(photo, height) {
  const lat = Number(photo?.lat),
    lon = Number(photo?.lon);
  if (
    photo?.placed !== true ||
    ![lat, lon, height].every(Number.isFinite) ||
    Math.abs(lat) > 90 ||
    Math.abs(lon) > 180
  )
    return null;
  const dir = unit(vec3(photo.fwd) ?? [0, 0, 0]);
  if (!dir) return null;
  const hfov = fovOf(photo, 'hfov', 'w', 'fx'),
    vfov = fovOf(photo, 'vfov', 'h', 'fy');
  if (!Number.isFinite(hfov) || !Number.isFinite(vfov)) return null;
  // Up hints in order: the photo's own (-down, keeps its roll), the local
  // vertical, then north (straight down with no roll given: top is north).
  // A hint nearly along the view direction cannot fix the roll; skip it.
  const down = unit(vec3(photo.down) ?? [0, 0, 0]);
  const hints = [down && [-down[0], -down[1], -down[2]], [0, 0, 1], [0, 1, 0]];
  let right = null;
  for (const hint of hints) {
    if (!hint || Math.abs(dot(hint, dir)) > 0.999) continue;
    right = unit(cross(dir, hint));
    if (right) break;
  }
  if (!right) return null;
  const up = cross(right, dir);
  const basis = enuBasis(lon, lat);
  return {
    position: fromDegrees(lon, lat, height),
    direction: enuToEcef(dir, basis),
    up: enuToEcef(up, basis),
    right: enuToEcef(right, basis),
    hfov,
    vfov,
  };
}

/**
 * The vertical field of view that shows the whole photo on a screen of
 * `aspect` (width / height): the photo's own vertical field of view, or
 * wider when the screen is narrower than the photo (a phone held upright).
 */
export function fitFovy(hfov, vfov, aspect) {
  if (!Number.isFinite(vfov) || vfov <= 0) return NaN;
  let fovy = vfov;
  if (
    Number.isFinite(hfov) &&
    hfov > 0 &&
    Number.isFinite(aspect) &&
    aspect > 0
  )
    fovy = Math.max(vfov, 2 * Math.atan(Math.tan(hfov / 2) / aspect));
  return Math.min(fovy, MAX_FOVY);
}

/** Unit quaternion of the rotation whose matrix columns are x, y, z. */
export function quaternionFromAxes(x, y, z) {
  const [m00, m10, m20] = [x.x, x.y, x.z],
    [m01, m11, m21] = [y.x, y.y, y.z],
    [m02, m12, m22] = [z.x, z.y, z.z];
  const trace = m00 + m11 + m22;
  let q;
  if (trace > 0) {
    const s = Math.sqrt(trace + 1) * 2;
    q = [(m21 - m12) / s, (m02 - m20) / s, (m10 - m01) / s, s / 4];
  } else if (m00 > m11 && m00 > m22) {
    const s = Math.sqrt(1 + m00 - m11 - m22) * 2;
    q = [s / 4, (m01 + m10) / s, (m02 + m20) / s, (m21 - m12) / s];
  } else if (m11 > m22) {
    const s = Math.sqrt(1 + m11 - m00 - m22) * 2;
    q = [(m01 + m10) / s, s / 4, (m12 + m21) / s, (m02 - m20) / s];
  } else {
    const s = Math.sqrt(1 + m22 - m00 - m11) * 2;
    q = [(m02 + m20) / s, (m12 + m21) / s, s / 4, (m10 - m01) / s];
  }
  const n = Math.hypot(...q);
  return { x: q[0] / n, y: q[1] / n, z: q[2] / n, w: q[3] / n };
}

/**
 * The photo as a plane `distance` metres in front of its camera, filling
 * exactly its field of view: width along the camera's right, height along
 * its up, the face toward the camera. A quad item's pose and size.
 */
export function photoQuad(pose, distance) {
  if (!pose || !(distance > 0)) return null;
  const { position: p, direction: d, up, right } = pose;
  const back = { x: -d.x, y: -d.y, z: -d.z };
  return {
    center: {
      x: p.x + d.x * distance,
      y: p.y + d.y * distance,
      z: p.z + d.z * distance,
    },
    orientation: quaternionFromAxes(right, up, back),
    size: [
      2 * distance * Math.tan(pose.hfov / 2),
      2 * distance * Math.tan(pose.vfov / 2),
    ],
  };
}
