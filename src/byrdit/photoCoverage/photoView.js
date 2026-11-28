// The selected coverage photo on the map, in one of two modes:
//   overlay       the photo is drawn as an image plane in front of its own
//                 camera pose (where and how it was taken); the user's view
//                 is not touched.
//   look          look through: the camera moves to the photo's pose with a
//                 field of view that shows the whole photo, and the plane is
//                 drawn see-through just in front of it, so the photo lines
//                 up over the map.
// Leaving look-through (back to overlay, another selection cleared, the
// panel closed) puts the camera back where it was before. Everything goes
// through the renderer's camera and draw ports.
import { cameraOf, drawOf } from '../../render/rendererOf.js';
import { hideDrawSets } from '../viewCapture/cleanView.js';
import { fitFovy, photoQuad } from './photoPose.js';

export const PHOTO_VIEW_SET_ID = 'photo-coverage-photo';
export const PHOTO_VIEW_MODES = Object.freeze(['overlay', 'look']);
/** Metres from the camera to the drawn photo: far enough to see from afar. */
export const OVERLAY_DISTANCE_M = 8;
/** Metres in look-through: close, so nothing on the map sits in between. */
export const LOOK_DISTANCE_M = 1.5;
export const OVERLAY_ALPHA = 0.9;
/** See-through in look mode, so the map shows under the photo. */
export const LOOK_ALPHA = 0.6;

const copy = (v) => ({ x: v.x, y: v.y, z: v.z });

export function createPhotoView({
  viewer,
  camera = null,
  draw = null,
  tag = '',
} = {}) {
  // Two photo views can be live at once (SPLAT TOOLS and RANCH MAPS), so the
  // caller may suffix the quad set id; no tag keeps today's id.
  const setId = PHOTO_VIEW_SET_ID + (typeof tag === 'string' ? tag : '');
  let set = null,
    saved = null,
    fovHeld = false,
    destroyed = false;
  function ports() {
    camera ??= cameraOf(viewer);
    draw ??= drawOf(viewer);
    if (typeof draw?.quads !== 'function')
      throw new Error('Photo view unavailable');
  }
  function restore() {
    if (fovHeld) {
      fovHeld = false;
      camera.setFov(null);
    }
    if (!saved) return;
    const s = saved;
    saved = null;
    camera.setView({
      destination: s.position,
      orientation: { direction: s.direction, up: s.up },
    });
  }
  return {
    /** True while the camera is at a photo's pose (look-through). */
    get looking() {
      return saved !== null;
    },
    /**
     * Draw `pose` (from photoCameraPose) with `image` (a URL) in `mode`.
     * Throws (leaving the view as it was) when the renderer has no
     * camera or image planes.
     */
    show({ pose, image, mode = 'overlay' }) {
      if (destroyed) return false;
      if (!pose || typeof image !== 'string' || !image) {
        this.clear();
        return false;
      }
      ports();
      const look = mode === 'look';
      const quad = photoQuad(pose, look ? LOOK_DISTANCE_M : OVERLAY_DISTANCE_M);
      set ??= draw.quads({ id: setId });
      if (look) {
        // Remember the view once: Previous / Next in look-through move from
        // photo to photo, and leaving still goes back to the original view.
        if (!saved) {
          const p = camera.pose();
          saved = {
            position: copy(p.position),
            direction: copy(p.direction),
            up: copy(p.up),
          };
        }
        const fovy = fitFovy(pose.hfov, pose.vfov, camera.pose().aspectRatio);
        if (Number.isFinite(fovy)) {
          camera.setFov({ vertical: fovy });
          fovHeld = true;
        }
        camera.setView({
          destination: pose.position,
          orientation: { direction: pose.direction, up: pose.up },
        });
      } else restore();
      set.set([
        {
          id: 'photo',
          ...quad,
          source: { image },
          alpha: look ? LOOK_ALPHA : OVERLAY_ALPHA,
          outline: look ? null : { color: '#00ffff', widthPx: 2 },
          pickable: false,
        },
      ]);
      return true;
    },
    /** No photo drawn; the camera back where it was before look-through. */
    clear() {
      set?.clear();
      if (camera) restore();
    },
    /** Hide the drawn photo for a capture's clean copy; answers the undo. */
    hideForCapture() {
      return destroyed || !set ? null : hideDrawSets([set]);
    },
    destroy() {
      if (destroyed) return;
      this.clear();
      destroyed = true;
      set?.dispose?.();
      set = null;
    },
  };
}
