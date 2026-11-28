/**
 * @module byrdit/viewCapture/poseMatch
 * @description Whether the camera is where it was (card t_640afb38): the
 * sharp grab and the corner picks are only made of the view the owner drew
 * his box on. Pure, no Cesium.
 */

/** A copy of what pose() said, kept past the frame (ports may reuse arrays). */
export function snapshotPose(pose) {
  if (!pose?.position || !pose?.direction) return null;
  const copy = (v) => ({ x: Number(v.x), y: Number(v.y), z: Number(v.z) });
  return {
    position: copy(pose.position),
    direction: copy(pose.direction),
    ...(pose.up ? { up: copy(pose.up) } : {}),
  };
}

/**
 * The eye has not moved: the same position (1 cm), direction and up (1e-7).
 * `up` is compared when both poses carry it (a roll keeps the direction).
 */
export function samePose(a, b) {
  const p = a?.position;
  const q = b?.position;
  const d = a?.direction;
  const e = b?.direction;
  if (!p || !q || !d || !e) return false;
  const near = (u, v, tolerance) =>
    Math.abs(u.x - v.x) <= tolerance &&
    Math.abs(u.y - v.y) <= tolerance &&
    Math.abs(u.z - v.z) <= tolerance;
  if (!near(p, q, 0.01) || !near(d, e, 1e-7)) return false;
  if (a.up && b.up && !near(a.up, b.up, 1e-7)) return false;
  return true;
}
