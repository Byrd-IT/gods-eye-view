import test from 'node:test';
import assert from 'node:assert/strict';
import { fromDegrees } from '../../geo/ellipsoid.js';
import {
  MAX_FOVY,
  enuBasis,
  enuToEcef,
  fitFovy,
  photoCameraPose,
  photoQuad,
  quaternionFromAxes,
} from './photoPose.js';

const RAD = Math.PI / 180;
const close = (a, b, eps = 1e-9, msg) =>
  assert.ok(Math.abs(a - b) <= eps, `${msg ?? ''} ${a} vs ${b}`);
const len = (v) => Math.hypot(v.x, v.y, v.z);
const dot = (a, b) => a.x * b.x + a.y * b.y + a.z * b.z;

// A real s4_today row (photos.json), trimmed to the pose fields.
const PHOTO = {
  name: 'DJI_20261116114418_0001_D.JPG',
  placed: true,
  lat: 32.6906815,
  lon: -95.1527096,
  x: -0.076,
  y: 1.948,
  z: 1.153,
  fwd: [-0.05549, 0.80188, -0.59491],
  right: [0.99742, 0.07165, 0.00354],
  down: [0.04546, -0.59318, -0.80379],
  w: 4096,
  h: 3072,
  fx: 2992.39,
  fy: 2992.39,
  hfov: 68.78,
  vfov: 54.34,
};

test('enuBasis is orthonormal and up is the ellipsoid normal direction', () => {
  const b = enuBasis(-95.15, 32.69);
  const e = { x: b.east[0], y: b.east[1], z: b.east[2] };
  const n = { x: b.north[0], y: b.north[1], z: b.north[2] };
  const u = { x: b.up[0], y: b.up[1], z: b.up[2] };
  for (const v of [e, n, u]) close(len(v), 1, 1e-12);
  close(dot(e, n), 0, 1e-12);
  close(dot(e, u), 0, 1e-12);
  // East x north = up (right-handed).
  close(e.y * n.z - e.z * n.y, u.x, 1e-12);
  // Up points away from the Earth's centre, like the position itself.
  const p = fromDegrees(-95.15, 32.69, 0);
  assert.ok(dot(u, p) > 0.99 * len(p));
  const v = enuToEcef([0, 0, 2], b);
  close(len(v), 2, 1e-12);
});

test('photoCameraPose: a real photo gives a square camera frame at its place', () => {
  const pose = photoCameraPose(PHOTO, 150);
  assert.ok(pose);
  const want = fromDegrees(PHOTO.lon, PHOTO.lat, 150);
  close(pose.position.x, want.x, 1e-6);
  close(pose.position.z, want.z, 1e-6);
  for (const v of [pose.direction, pose.up, pose.right]) close(len(v), 1, 1e-9);
  close(dot(pose.direction, pose.up), 0, 1e-9);
  close(dot(pose.direction, pose.right), 0, 1e-9);
  // The photo looks down about 36.5 deg: the direction has a downward part.
  const { up: localUp } = enuBasis(PHOTO.lon, PHOTO.lat);
  const lu = { x: localUp[0], y: localUp[1], z: localUp[2] };
  close(Math.asin(dot(pose.direction, lu)) / RAD, -36.5, 0.5, 'pitch');
  // Its up keeps the photo's own roll: it is minus `down`.
  const d = PHOTO.down;
  const minusDown = enuToEcef(
    [-d[0], -d[1], -d[2]],
    enuBasis(PHOTO.lon, PHOTO.lat),
  );
  assert.ok(dot(pose.up, minusDown) > 0.9999);
  close(pose.hfov, 68.78 * RAD, 1e-12);
  close(pose.vfov, 54.34 * RAD, 1e-12);
});

test('photoCameraPose: fields of view fall back to the intrinsics', () => {
  const pose = photoCameraPose({ ...PHOTO, hfov: null, vfov: 'x' }, 100);
  close(pose.hfov, 2 * Math.atan(4096 / 2 / 2992.39), 1e-12);
  close(pose.vfov, 2 * Math.atan(3072 / 2 / 2992.39), 1e-12);
});

test('photoCameraPose: straight down with no roll keeps the top north', () => {
  const pose = photoCameraPose(
    { ...PHOTO, fwd: [0, 0, -1], down: undefined, right: undefined },
    100,
  );
  const { north } = enuBasis(PHOTO.lon, PHOTO.lat);
  assert.ok(dot(pose.up, { x: north[0], y: north[1], z: north[2] }) > 0.9999);
});

test('photoCameraPose: unusable rows give null, never a guessed pose', () => {
  for (const bad of [
    null,
    { ...PHOTO, placed: false },
    { ...PHOTO, lat: NaN },
    { ...PHOTO, lon: 200 },
    { ...PHOTO, fwd: [0, 0, 0] },
    { ...PHOTO, fwd: [1, 2] },
    { ...PHOTO, hfov: null, fx: 0 },
    { ...PHOTO, vfov: 190, h: undefined },
  ])
    assert.equal(photoCameraPose(bad, 100), null, JSON.stringify(bad));
  assert.equal(photoCameraPose(PHOTO, NaN), null, 'no height, no pose');
});

test('fitFovy: the photo fills a wide screen and fits a tall one', () => {
  const h = 68.78 * RAD,
    v = 54.34 * RAD;
  close(fitFovy(h, v, 16 / 9), v, 1e-12, 'landscape: photo vfov');
  const phone = fitFovy(h, v, 390 / 844);
  // The whole photo width shows on the phone.
  close(2 * Math.atan(Math.tan(phone / 2) * (390 / 844)), h, 1e-9);
  assert.ok(fitFovy(170 * RAD, v, 0.01) <= MAX_FOVY);
  assert.ok(Number.isNaN(fitFovy(h, 0, 1)));
  close(fitFovy(NaN, v, 1), v, 0, 'no hfov: vfov');
});

test('quaternionFromAxes: identity, quarter turns and a round trip', () => {
  const X = { x: 1, y: 0, z: 0 },
    Y = { x: 0, y: 1, z: 0 },
    Z = { x: 0, y: 0, z: 1 };
  assert.deepEqual(quaternionFromAxes(X, Y, Z), { x: 0, y: 0, z: 0, w: 1 });
  // 90 deg about z: x -> y, y -> -x.
  const q = quaternionFromAxes(Y, { x: -1, y: 0, z: 0 }, Z);
  close(q.z, Math.SQRT1_2, 1e-12);
  close(q.w, Math.SQRT1_2, 1e-12);
  // 180 deg about x (trace -1 branch).
  const r = quaternionFromAxes(X, { x: 0, y: -1, z: 0 }, { x: 0, y: 0, z: -1 });
  close(Math.abs(r.x), 1, 1e-12);
  // Rotating x by the quaternion of a real frame gives its first column.
  const pose = photoCameraPose(PHOTO, 100);
  const back = {
    x: -pose.direction.x,
    y: -pose.direction.y,
    z: -pose.direction.z,
  };
  const p = quaternionFromAxes(pose.right, pose.up, back);
  const rx = {
    x: 1 - 2 * (p.y * p.y + p.z * p.z),
    y: 2 * (p.x * p.y + p.z * p.w),
    z: 2 * (p.x * p.z - p.y * p.w),
  };
  for (const k of ['x', 'y', 'z']) close(rx[k], pose.right[k], 1e-9);
});

test('photoQuad: a plane in front of the camera exactly filling its view', () => {
  const pose = photoCameraPose(PHOTO, 100);
  const quad = photoQuad(pose, 8);
  const off = {
    x: quad.center.x - pose.position.x,
    y: quad.center.y - pose.position.y,
    z: quad.center.z - pose.position.z,
  };
  close(len(off), 8, 1e-6);
  assert.ok(dot(off, pose.direction) > 7.999);
  close(quad.size[0], 16 * Math.tan(pose.hfov / 2), 1e-9);
  close(quad.size[1], 16 * Math.tan(pose.vfov / 2), 1e-9);
  // The plane's normal (local +z) faces back toward the camera.
  const q = quad.orientation;
  const nz = {
    x: 2 * (q.x * q.z + q.y * q.w),
    y: 2 * (q.y * q.z - q.x * q.w),
    z: 1 - 2 * (q.x * q.x + q.y * q.y),
  };
  assert.ok(dot(nz, pose.direction) < -0.9999);
  assert.equal(photoQuad(null, 8), null);
  assert.equal(photoQuad(pose, 0), null);
});
