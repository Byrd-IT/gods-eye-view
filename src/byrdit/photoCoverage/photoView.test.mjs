import test from 'node:test';
import assert from 'node:assert/strict';
import { bindRenderer } from '../../render/rendererOf.js';
import { createStubRenderer } from '../../render/stub/index.js';
import { photoCameraPose } from './photoPose.js';
import {
  LOOK_ALPHA,
  LOOK_DISTANCE_M,
  OVERLAY_ALPHA,
  OVERLAY_DISTANCE_M,
  PHOTO_VIEW_SET_ID,
  createPhotoView,
} from './photoView.js';

const PHOTO = {
  name: 'a.jpg',
  placed: true,
  lat: 32.6906815,
  lon: -95.1527096,
  fwd: [-0.05549, 0.80188, -0.59491],
  down: [0.04546, -0.59318, -0.80379],
  hfov: 68.78,
  vfov: 54.34,
};
const OTHER = { ...PHOTO, name: 'b.jpg', lat: 32.691, fwd: [0, 1, -1] };
const IMAGE = '/api/byrdit/coverage/s4_today/thumbs/a.jpg';

/** A camera and draw port that record what the view asks for. */
function ports() {
  const log = [];
  const start = {
    position: { x: 1, y: 2, z: 3 },
    direction: { x: 0, y: 0, z: -1 },
    up: { x: 0, y: 1, z: 0 },
    aspectRatio: 16 / 9,
  };
  let pose = { ...start };
  const camera = {
    pose: () => pose,
    setView(view) {
      log.push(['setView', view]);
      pose = {
        ...pose,
        position: view.destination,
        direction: view.orientation.direction,
        up: view.orientation.up,
      };
    },
    setFov(fov) {
      log.push(['setFov', fov]);
    },
  };
  const sets = [];
  const draw = {
    quads(spec) {
      const set = {
        spec,
        items: [],
        disposed: false,
        set(items) {
          this.items = items;
        },
        clear() {
          this.items = [];
        },
        dispose() {
          this.disposed = true;
        },
      };
      sets.push(set);
      return set;
    },
  };
  return { camera, draw, log, sets, start, pose: () => pose };
}

test('overlay: draws the photo at its pose and never moves the camera', () => {
  const p = ports();
  const view = createPhotoView({ camera: p.camera, draw: p.draw });
  const pose = photoCameraPose(PHOTO, 140);
  assert.equal(view.show({ pose, image: IMAGE, mode: 'overlay' }), true);
  assert.equal(p.sets.length, 1);
  assert.equal(p.sets[0].spec.id, PHOTO_VIEW_SET_ID);
  const [item] = p.sets[0].items;
  assert.equal(item.source.image, IMAGE);
  assert.equal(item.alpha, OVERLAY_ALPHA);
  assert.equal(item.pickable, false);
  assert.ok(item.outline);
  const d = Math.hypot(
    item.center.x - pose.position.x,
    item.center.y - pose.position.y,
    item.center.z - pose.position.z,
  );
  assert.ok(Math.abs(d - OVERLAY_DISTANCE_M) < 1e-6);
  assert.deepEqual(p.log, [], 'camera untouched');
  assert.equal(view.looking, false);
});

test('look through: camera to the pose with a fitted FOV; back to overlay restores the view', () => {
  const p = ports();
  const view = createPhotoView({ camera: p.camera, draw: p.draw });
  const pose = photoCameraPose(PHOTO, 140);
  view.show({ pose, image: IMAGE, mode: 'look' });
  assert.equal(view.looking, true);
  const [fov, setView] = p.log;
  assert.equal(fov[0], 'setFov');
  assert.ok(Math.abs(fov[1].vertical - pose.vfov) < 1e-12, 'landscape: vfov');
  assert.equal(setView[0], 'setView');
  assert.equal(setView[1].destination, pose.position);
  assert.equal(setView[1].orientation.direction, pose.direction);
  const [item] = p.sets[0].items;
  assert.equal(item.alpha, LOOK_ALPHA);
  assert.equal(item.outline, null);
  const d = Math.hypot(
    item.center.x - pose.position.x,
    item.center.y - pose.position.y,
    item.center.z - pose.position.z,
  );
  assert.ok(Math.abs(d - LOOK_DISTANCE_M) < 1e-6);

  // Next camera while looking: the camera moves on, the saved view stays.
  const pose2 = photoCameraPose(OTHER, 140);
  view.show({ pose: pose2, image: IMAGE, mode: 'look' });
  assert.equal(p.pose().position, pose2.position);

  p.log.length = 0;
  view.show({ pose: pose2, image: IMAGE, mode: 'overlay' });
  assert.equal(view.looking, false);
  assert.deepEqual(p.log[0], ['setFov', null], 'field of view handed back');
  assert.deepEqual(p.log[1][1].destination, p.start.position, 'view restored');
  assert.deepEqual(p.log[1][1].orientation.direction, p.start.direction);
  assert.equal(p.sets[0].items[0].alpha, OVERLAY_ALPHA);
});

test('clear and destroy leave look-through with the camera back; destroy is final', () => {
  const p = ports();
  const view = createPhotoView({ camera: p.camera, draw: p.draw });
  view.show({
    pose: photoCameraPose(PHOTO, 140),
    image: IMAGE,
    mode: 'look',
  });
  view.clear();
  assert.equal(view.looking, false);
  assert.deepEqual(p.pose().position, p.start.position);
  assert.deepEqual(p.sets[0].items, []);
  view.show({
    pose: photoCameraPose(PHOTO, 140),
    image: IMAGE,
    mode: 'look',
  });
  view.destroy();
  assert.deepEqual(p.pose().position, p.start.position);
  assert.equal(p.sets[0].disposed, true);
  assert.equal(
    view.show({ pose: photoCameraPose(PHOTO, 1), image: IMAGE }),
    false,
  );
  view.destroy();
});

test('a tag suffixes the photo quad set id; no tag keeps today id', () => {
  const tagged = ports();
  const view = createPhotoView({
    camera: tagged.camera,
    draw: tagged.draw,
    tag: '-ranch',
  });
  view.show({ pose: photoCameraPose(PHOTO, 140), image: IMAGE });
  assert.equal(tagged.sets[0].spec.id, `${PHOTO_VIEW_SET_ID}-ranch`);
  view.destroy();
  // A second view on the same renderer with another tag: no id clash.
  const other = createPhotoView({
    camera: tagged.camera,
    draw: tagged.draw,
    tag: '-ranch-look',
  });
  other.show({ pose: photoCameraPose(OTHER, 140), image: IMAGE });
  assert.equal(tagged.sets[1].spec.id, `${PHOTO_VIEW_SET_ID}-ranch-look`);
  other.destroy();
  const plain = ports();
  createPhotoView({ camera: plain.camera, draw: plain.draw }).show({
    pose: photoCameraPose(PHOTO, 140),
    image: IMAGE,
  });
  assert.equal(plain.sets[0].spec.id, PHOTO_VIEW_SET_ID);
});

test('no pose or no image clears instead of drawing a guess', () => {
  const p = ports();
  const view = createPhotoView({ camera: p.camera, draw: p.draw });
  view.show({ pose: photoCameraPose(PHOTO, 1), image: IMAGE, mode: 'look' });
  assert.equal(view.show({ pose: null, image: IMAGE }), false);
  assert.equal(view.looking, false, 'camera back');
  assert.equal(
    view.show({ pose: photoCameraPose(PHOTO, 1), image: '' }),
    false,
  );
});

test('a renderer without image planes throws before touching the camera', () => {
  const p = ports();
  const view = createPhotoView({ camera: p.camera, draw: {} });
  assert.throws(() =>
    view.show({ pose: photoCameraPose(PHOTO, 1), image: IMAGE, mode: 'look' }),
  );
  assert.deepEqual(p.log, []);
});

test('stub renderer: the view uses the real camera and draw ports', () => {
  const renderer = createStubRenderer();
  const viewer = {};
  bindRenderer(viewer, renderer);
  renderer.camera.setView({
    destination: { lon: -95.1527, lat: 32.6907, height: 1500 },
  });
  const before = renderer.camera.pose();
  const view = createPhotoView({ viewer });
  const pose = photoCameraPose(PHOTO, 140);
  view.show({ pose, image: IMAGE, mode: 'look' });
  assert.ok(renderer.testing.sets().includes(PHOTO_VIEW_SET_ID));
  const at = renderer.camera.pose();
  assert.ok(
    Math.hypot(
      at.position.x - pose.position.x,
      at.position.y - pose.position.y,
      at.position.z - pose.position.z,
    ) < 0.01,
    'camera at the photo',
  );
  assert.ok(Math.abs(at.fovy - pose.vfov) < 1e-6, 'photo field of view');
  view.destroy();
  const after = renderer.camera.pose();
  assert.ok(
    Math.abs(after.height - before.height) < 0.01,
    'camera back where it was',
  );
  assert.ok(Math.abs(after.fovy - before.fovy) < 1e-9, 'fov handed back');
  assert.equal(renderer.testing.sets().includes(PHOTO_VIEW_SET_ID), false);
});
