import { createCoverageStore, isModelId } from './store.js';
import { createCoverageLayer } from './layer.js';
import { photosForCell, coverageCounts } from './coverageCore.js';
import { rankGaps } from './gaps.js';
import { modelLatLon } from './coordinates.js';
import { beginScreenSelection } from './screenSelection.js';
import { t, tn } from '../../i18n/index.js';
import {
  flightOrder,
  navPosition,
  navigable,
  sameAreaChain,
  stepIndex,
} from './photoNav.js';
import { photoCameraPose } from './photoPose.js';
import { createPhotoView } from './photoView.js';
import {
  CAPTURE_SOURCE,
  registerCaptureDescriber,
} from '../viewCapture/describers.js';
import { registerCleanViewHider } from '../viewCapture/cleanView.js';

const THUMB = /^thumbs\/[A-Za-z0-9][A-Za-z0-9._-]{0,150}\.jpg$/;
/** The app's shared field skin (src/ui/styles/form-field.css). */
const FIELD_SKIN = 'gev-field gev-field--compact';
/** The photo's thumbnail through the coverage proxy, or '' for a bad path. */
function thumbUrl(model, photo) {
  return typeof photo?.thumb === 'string' && THUMB.test(photo.thumb)
    ? `/api/byrdit/coverage/${model}/${photo.thumb}`
    : '';
}

/** Coverage dates arrive as ISO (2026-11-17) or compact (20261117). */
function compactDate(value) {
  const match = /^(\d{4})-?(\d{2})-?(\d{2})/.exec(String(value ?? '').trim());
  return match ? `${match[1]}${match[2]}${match[3]}` : '';
}
/** Read the first numeric field the coverage schema provides. */
function photoNumber(photo, keys) {
  for (const key of keys) {
    const value = photo?.[key];
    if (value === null || value === undefined || value === '') continue;
    const number = Number(value);
    if (Number.isFinite(number)) return number;
  }
  return NaN;
}

/** The model id shape the store accepts (the server checks membership). */
const MODEL_ID = /^[a-z0-9][a-z0-9_-]{0,40}$/;
/** How many coverage panels this page has attached, for capture sources. */
let coverageCaptures = 0;

/** Small Map Layers card section. No request is made until explicitly enabled. */
export function attachCoveragePanel({
  viewer,
  container,
  doc = container?.ownerDocument,
  fetchImpl = globalThis.fetch,
  createLayer = createCoverageLayer,
  beginSelection = beginScreenSelection,
  makePhotoView = createPhotoView,
  tag = '',
  heading = 'Photo coverage',
  initialModel = null,
  initialLabel = '',
  cameras = true,
  onLoadError = null,
  onLoaded = null,
}) {
  if (!container || !doc)
    return Object.assign(() => {}, {
      open() {},
      close() {},
      isOpen: () => false,
      setCameras() {},
    });
  const store = createCoverageStore({ fetchImpl });
  let layer = null,
    epoch = 0,
    selected = null,
    current = null,
    cancelSelection = null,
    multi = [],
    photoView = null,
    // The selected photo: 'overlay' (drawn at its pose) or 'look' (camera
    // at its pose). Previous / Next keep the mode.
    viewMode = 'overlay',
    // Previous / Next order: 'area' (footprint overlap, nearest first) or
    // 'flight' (shooting order).
    navMode = 'area',
    // The same-area walk, kept while the user steps along it so the
    // position on screen stays put.
    areaWalk = null,
    // Cameras drawn with the ground (RANCH MAPS opens ground-only panels).
    camerasOn = cameras !== false;
  // The coverage layer's terrain anchor, kept between redraws of one model
  // so a redraw (a Previous / Next step) needs no terrain request.
  const terrainCache = new Map();
  // The last coverage layer's height function (same model), see applyPhotoView.
  let lastHeightOf = null;
  const section = doc.createElement('section');
  section.className = 'gev-photo-coverage';
  const headingEl = doc.createElement('h3');
  headingEl.textContent = heading;
  section.append(headingEl);
  // Buttons, pickers and typed fields wear the app's own skins (the layer
  // panel's chip, the shared field), not the browser's default controls.
  const SKIN = { button: 'data-toggle-chip', select: FIELD_SKIN };
  function el(tag, label, parent = section, cls = SKIN[tag]) {
    const n = doc.createElement(tag);
    if (cls) n.className = cls;
    if (label) n.textContent = label;
    parent.append(n);
    return n;
  }
  const toggle = el('button', 'Show photo coverage');
  toggle.type = 'button';
  const controls = el('div', '');
  controls.hidden = true;
  const model = el('select', '', controls);
  model.setAttribute('aria-label', 'Coverage model');
  const STATIC_MODELS = ['s4_today', 's6_shop800', 'nov16plus'];
  const staticOptions = new Map();
  for (const id of STATIC_MODELS) {
    const o = el('option', id, model);
    o.value = id;
    staticOptions.set(id, o);
  }
  // A caller may pin the model (RANCH MAPS opens one build's coverage): the
  // option exists from the start, so a reopen and refreshBuilds both keep it
  // selected instead of resetting to s4_today. Any other value is ignored.
  const pinned =
    isModelId(initialModel) && MODEL_ID.test(initialModel) ? initialModel : '';
  if (pinned) {
    const option = staticOptions.get(pinned) ?? el('option', '', model);
    option.value = pinned;
    if (initialLabel) option.textContent = initialLabel;
    else if (!option.textContent) option.textContent = pinned;
  }
  model.value = pinned || 's4_today';
  // A pinned instance belongs to one map row (RANCH MAPS): the row owns the
  // choice of map, so the picker is hidden rather than left to drift away
  // from the row that opened it.
  model.hidden = Boolean(pinned);
  const buildGroup = doc.createElement('optgroup');
  buildGroup.label = t('COLMAP map builds');
  let listEpoch = 0;
  async function refreshBuilds() {
    const g = ++listEpoch;
    let builds;
    try {
      builds = await store.listBuilds();
    } catch {
      // The list could not be read: drop builds shown from an earlier open, so
      // no stale build stays selectable; the built-in models are untouched.
      builds = [];
    }
    if (g !== listEpoch || controls.hidden) return;
    const previous = model.value;
    buildGroup.remove();
    buildGroup.replaceChildren();
    for (const b of builds) {
      // A pinned model already has its own option above the group.
      if (b.id === pinned) continue;
      const o = el('option', '', buildGroup);
      o.value = b.id;
      o.textContent = tn(
        b.photos,
        '{label} ({count} photo)',
        '{label} ({count} photos)',
        { label: b.label },
      );
    }
    if (buildGroup.children.length) model.append(buildGroup);
    const ids = new Set([
      ...STATIC_MODELS,
      ...(pinned ? [pinned] : []),
      ...builds.map((b) => b.id),
    ]);
    if (ids.has(previous)) {
      model.value = previous;
    } else {
      model.value = 's4_today';
      load();
    }
  }
  const filterDate = el('input', '', controls, FIELD_SKIN);
  filterDate.type = 'date';
  filterDate.value = '';
  filterDate.setAttribute('aria-label', 'Flight date');
  const minHeight = el('input', '', controls, FIELD_SKIN);
  minHeight.type = 'number';
  minHeight.placeholder = 'Min height ft';
  minHeight.setAttribute('aria-label', 'Minimum height in feet');
  const maxHeight = el('input', '', controls, FIELD_SKIN);
  maxHeight.type = 'number';
  maxHeight.placeholder = 'Max height ft';
  maxHeight.setAttribute('aria-label', 'Maximum height in feet');
  const minPitch = el('input', '', controls, FIELD_SKIN);
  minPitch.type = 'number';
  minPitch.placeholder = 'Min pitch degrees';
  minPitch.setAttribute('aria-label', 'Minimum pitch in degrees');
  const maxPitch = el('input', '', controls, FIELD_SKIN);
  maxPitch.type = 'number';
  maxPitch.placeholder = 'Max pitch degrees';
  maxPitch.setAttribute('aria-label', 'Maximum pitch in degrees');
  const flaggedLabel = el('label', 'Flagged only ', controls);
  const flagged = el('input', '', flaggedLabel);
  flagged.type = 'checkbox';
  const status = el('p', '', controls);
  status.setAttribute('role', 'status');
  el(
    'p',
    'Ground: red 0, orange 1-2, yellow 3-4, green 5+ kept views. Cameras: cyan kept, gray discarded, magenta flagged.',
    controls,
  );
  const undo = el('button', 'Undo', controls);
  undo.type = 'button';
  // Everything only the cameras need: bulk selection, footprints, keep sets
  // and the per-photo tools. One wrapper, so a ground-only panel (RANCH MAPS'
  // "Map" switch) can hide them all and keep the status line and the legend.
  const cameraTools = el('div', '', controls);
  cameraTools.className = 'gev-photo-camera-tools';
  cameraTools.hidden = !camerasOn;
  const selectBox = el('button', 'Box select', cameraTools);
  selectBox.type = 'button';
  const selectCircle = el('button', 'Circle select', cameraTools);
  selectCircle.type = 'button';
  const multiStatus = el('span', '0 selected', cameraTools);
  const footprintsLabel = el(
    'label',
    ' Show selected footprints (max 50) ',
    cameraTools,
  );
  const footprints = el('input', '', footprintsLabel);
  footprints.type = 'checkbox';
  const keepSelected = el('button', 'Keep selected', cameraTools);
  keepSelected.type = 'button';
  const discardSelected = el('button', 'Discard selected', cameraTools);
  discardSelected.type = 'button';
  const detail = el('div', '', cameraTools);
  const saveName = el('input', '', cameraTools, FIELD_SKIN);
  saveName.placeholder = 'Keep set name';
  saveName.setAttribute('aria-label', 'Keep set name');
  const save = el('button', 'Save keep set', cameraTools);
  save.type = 'button';
  const sets = el('select', '', cameraTools);
  sets.setAttribute('aria-label', 'Saved keep sets');
  const restore = el('button', 'Load keep set', cameraTools);
  restore.type = 'button';
  const gaps = el('div', '', controls);
  container.append(section);
  function report(message) {
    status.textContent = message;
  }
  /**
   * Tell the owning card (RANCH MAPS) that this map could not be loaded or
   * drawn, and why, in words it can show in its own status line. A callback
   * that throws is the caller's problem: it never breaks this panel.
   * @param {{code: string}} info
   */
  function notifyLoadError(info) {
    try {
      onLoadError?.(info);
    } catch {
      // A broken callback must not take the panel down with it.
    }
  }
  /** Tell the owning card the map loaded and drew, so a failure note goes. */
  function notifyLoaded() {
    try {
      onLoaded?.();
    } catch {
      // Same: a broken callback stops at the callback.
    }
  }
  /** This panel's own status text for a load the store refused. */
  function loadErrorText(error) {
    if (error?.code === 'nas-missing')
      return t('Map data is not on the NAS yet');
    if (error?.code === 'nas-unreachable')
      return t('Map storage is not reachable');
    return 'Coverage data is unavailable';
  }
  async function refreshSets() {
    const modelId = store.snapshot()?.model;
    const rows = await store.listSets();
    if (store.snapshot()?.model !== modelId) return;
    if (!Array.isArray(rows)) throw new Error('Invalid keep-set list');
    sets.replaceChildren();
    for (const row of rows) {
      const o = el('option', String(row.name ?? row.file), sets);
      o.value = row.file;
    }
  }
  /** The filters that decide which photos show, as one comparable key. */
  function filterKey(s) {
    return [
      s.model,
      filterDate.value,
      minHeight.value,
      maxHeight.value,
      minPitch.value,
      maxPitch.value,
      flagged.checked,
    ].join('|');
  }
  /** Previous / Next order through the photos on show, for photo `index`. */
  function navList(s, index) {
    const shown = s.visibleNames;
    if (navMode === 'flight')
      return flightOrder(s.photos, index).filter((i) =>
        shown.has(s.photos[i].name),
      );
    // Same area: keep the walk while the photo is on it, so stepping back
    // and forth keeps one order and one count; start a new walk from any
    // photo that is not on it.
    const key = filterKey(s);
    if (
      !areaWalk ||
      areaWalk.key !== key ||
      areaWalk.photos !== s.photos ||
      !areaWalk.list.includes(index)
    )
      areaWalk = {
        key,
        photos: s.photos,
        list: sameAreaChain(s.photos, index, {
          eligible: (q) => shown.has(q.name),
        }).list,
      };
    return areaWalk.list;
  }
  function go(dir) {
    const s = current;
    if (!s || selected?.type !== 'photo') return;
    const index = s.photos.findIndex((x) => x.name === selected.name);
    const target = stepIndex(navList(s, index), index, dir);
    if (target === null) return;
    selected = { type: 'photo', name: s.photos[target].name };
    multi = [];
    multiStatus.textContent = '0 selected';
    // Same model and terrain: put the photo (and, looking through, the
    // camera) at the new pose now, not after the layer is redrawn.
    applyPhotoView();
    update(store.snapshot());
  }
  /** Overlay / Look through toggle, Previous / Next, order and position. */
  function photoTools(s, p) {
    const index = s.photos.indexOf(p);
    const box = el('div', '', detail);
    box.className = 'gev-photo-nav';
    box.setAttribute('role', 'group');
    box.setAttribute('aria-label', t('Photo view'));
    const look = el('button', '', box);
    look.type = 'button';
    look.className = 'data-toggle-chip gev-photo-look';
    function paintLook() {
      const on = viewMode === 'look';
      look.textContent = on ? t('Look through') : t('Overlay');
      look.setAttribute('aria-pressed', String(on));
      look.title = on
        ? t('Look through: the camera is at this photo. Tap to put it back')
        : t(
            'Overlay: the photo is drawn where it was taken. Tap to look through it',
          );
    }
    paintLook();
    look.onclick = () => {
      viewMode = viewMode === 'look' ? 'overlay' : 'look';
      paintLook();
      applyPhotoView();
    };
    const list = navList(s, index);
    const at = navPosition(list, index);
    const prev = el('button', t('Previous camera'), box);
    prev.type = 'button';
    prev.className = 'data-toggle-chip gev-photo-prev';
    prev.disabled = !at.canPrev;
    prev.onclick = () => go(-1);
    const next = el('button', t('Next camera'), box);
    next.type = 'button';
    next.className = 'data-toggle-chip gev-photo-next';
    next.disabled = !at.canNext;
    next.onclick = () => go(1);
    const order = el('select', '', box);
    order.className = `${FIELD_SKIN} gev-photo-order`;
    order.setAttribute('aria-label', t('Previous and next order'));
    for (const [value, label] of [
      ['area', t('Same area')],
      ['flight', t('Flight path')],
    ]) {
      const o = el('option', label, order);
      o.value = value;
    }
    order.value = navMode;
    order.onchange = () => {
      navMode = order.value === 'flight' ? 'flight' : 'area';
      areaWalk = null;
      showDetail(current);
    };
    const where = el(
      'div',
      t('{name}: {position} of {total}', {
        name: p.name,
        position: at.position,
        total: at.total,
      }),
      box,
    );
    where.className = 'gev-photo-position';
    where.setAttribute('role', 'status');
  }
  /** Draw the selected photo in the current mode, or nothing (camera back). */
  function applyPhotoView() {
    const s = current;
    const p =
      s && selected?.type === 'photo'
        ? s.photos.find((x) => x.name === selected.name)
        : null;
    const image = p ? thumbUrl(s.model, p) : '';
    // While the layer is being redrawn (layer null) the last one's heights
    // still hold for this model, so look-through is not dropped mid-step.
    if (layer?.heightOf) lastHeightOf = layer.heightOf.bind(layer);
    const heightOf = lastHeightOf;
    const pose =
      p && image && navigable(p) && heightOf
        ? photoCameraPose(p, heightOf(p.z))
        : null;
    if (!pose) {
      if (!p) viewMode = 'overlay';
      photoView?.clear();
      return;
    }
    try {
      photoView ??= makePhotoView({ viewer, tag });
      photoView.show({ pose, image, mode: viewMode });
    } catch {
      photoView?.clear();
      report(t('Photo view is unavailable'));
    }
  }
  function showDetail(s) {
    detail.replaceChildren();
    if (!selected) return;
    if (selected.type === 'photo') {
      const p = s.photos.find((x) => x.name === selected.name);
      if (!p) return;
      const title = el('strong', p.name, detail);
      const img = el('img', '', detail);
      img.alt = `Thumbnail: ${p.name}`;
      img.loading = 'lazy';
      img.style.maxWidth = '100%';
      const thumb = thumbUrl(s.model, p);
      if (thumb) img.src = thumb;
      if (navigable(p) && thumb) photoTools(s, p);
      // Keep/Discard are server-backed and the service only knows placed
      // photos, so an unplaced photo's detail is read-only.
      if (!p.placed) el('div', 'not placed in this model', detail);
      for (const [name, key, unit] of [
        ['Height', 'height_ft', 'ft'],
        ['Gimbal pitch', 'gimbal_pitch', 'deg'],
        ['Flight date', 'flight_date', ''],
        ['Sharpness', 'sharpness', ''],
        ['Brightness', 'brightness', ''],
        ['3D points', 'points3d', ''],
        ['GPS error', 'gps_err_ft', 'ft'],
        ['Splat loss', 'splat_loss', ''],
      ])
        el('div', `${name}: ${p[key] ?? 'unavailable'} ${unit}`, detail);
      if (p.placed)
        for (const keep of [true, false]) {
          const b = el('button', keep ? 'Keep' : 'Discard', detail);
          b.type = 'button';
          b.onclick = () => update(store.setKept([p.name], keep));
        }
    } else {
      const index = s.cells.k.indexOf(selected.key);
      const list =
        index < 0
          ? []
          : photosForCell(
              s.cells,
              s.photos,
              index,
              s.discarded,
              visibleNames(s),
            );
      el('strong', `${list.length} kept photos see this cell`, detail);
      for (const p of list) {
        const b = el('button', p.name, detail);
        b.type = 'button';
        b.onclick = () => {
          selected = { type: 'photo', name: p.name };
          update(store.snapshot());
        };
      }
    }
  }
  function showGaps(s) {
    gaps.replaceChildren();
    el('strong', 'Needs better coverage', gaps);
    for (const gap of s.gaps.slice(0, 8)) {
      const row = el(
        'div',
        `${Math.round(gap.areaM2 * 10.7639)} sq ft; ${gap.zero} zero-coverage cells `,
        gaps,
      );
      const send = el('button', 'Send bounding box to Drone Flight Plan', row);
      send.type = 'button';
      send.onclick = () => {
        const plan = doc.defaultView?.__gevDronePlan;
        if (!plan?.setPolygon) {
          report('Drone Flight Plan is unavailable');
          return;
        }
        const d = s.cells.cell_m;
        let mini = Infinity,
          maxi = -Infinity,
          minj = Infinity,
          maxj = -Infinity;
        for (const k of gap.cells) {
          const i = k % s.cells.nx,
            j = Math.floor(k / s.cells.nx);
          mini = Math.min(mini, i);
          maxi = Math.max(maxi, i);
          minj = Math.min(minj, j);
          maxj = Math.max(maxj, j);
        }
        const x0 = s.cells.x0 + mini * d,
          x1 = s.cells.x0 + (maxi + 1) * d,
          y0 = s.cells.y0 + minj * d,
          y1 = s.cells.y0 + (maxj + 1) * d;
        const ring = [
          [x0, y0],
          [x1, y0],
          [x1, y1],
          [x0, y1],
        ].map(([x, y]) => modelLatLon(s.meta.origin, x, y));
        if (plan.setPolygon(ring)) {
          plan.open?.({ draw: false });
          report('Gap bounding box added to Drone Flight Plan');
        } else report('Drone Flight Plan did not accept the gap');
      };
    }
  }
  function visibleNames(s) {
    const minH = minHeight.value === '' ? -Infinity : Number(minHeight.value),
      maxH = maxHeight.value === '' ? Infinity : Number(maxHeight.value),
      minP = minPitch.value === '' ? -Infinity : Number(minPitch.value),
      maxP = maxPitch.value === '' ? Infinity : Number(maxPitch.value),
      date = compactDate(filterDate.value);
    return new Set(
      s.photos
        .filter((p) => {
          const height = photoNumber(p, ['height_ft']);
          const gimbal = photoNumber(p, ['gimbal_pitch']);
          const pitch = Number.isFinite(gimbal)
            ? gimbal
            : -photoNumber(p, ['pitch_deg']);
          return (
            (!date || compactDate(p.flight_date) === date) &&
            (!flagged.checked || p.flags?.length) &&
            (!Number.isFinite(minH) || height >= minH) &&
            (!Number.isFinite(maxH) || height <= maxH) &&
            (!Number.isFinite(minP) || pitch >= minP) &&
            (!Number.isFinite(maxP) || pitch <= maxP)
          );
        })
        .map((p) => p.name),
    );
  }
  // Only placed photos exist in the server's keep model. Bulk selection can
  // never carry a GPS-only name into Keep selected / Discard selected.
  function selectableNames(s) {
    return new Set(
      (s?.photos ?? []).filter((p) => p.placed).map((p) => p.name),
    );
  }
  async function update(s) {
    if (!s) return false;
    const shown = visibleNames(s),
      selectable = selectableNames(s);
    multi = multi.filter((n) => shown.has(n) && selectable.has(n));
    multiStatus.textContent = `${multi.length} selected`;
    if (selected?.type === 'photo' && !shown.has(selected.name))
      selected = null;
    const counts = coverageCounts(s.cells, s.photos, s.discarded, shown);
    const names = multi.length
      ? multi
      : selected?.type === 'photo'
        ? [selected.name]
        : [];
    s = {
      ...s,
      visibleNames: shown,
      counts,
      footprintNames: footprints.checked
        ? names.filter((n) => shown.has(n))
        : [],
      gaps: rankGaps(s.cells, s.mask, counts),
    };
    current = s;
    const g = ++epoch;
    cancelSelection?.();
    cancelSelection = null;
    layer?.destroy();
    layer = null;
    report('Drawing coverage...');
    showDetail(s);
    showGaps(s);
    try {
      const next = await createLayer({
        viewer,
        state: s,
        terrainCache,
        tag,
        show: { cells: true, cameras: camerasOn },
        onPick: (p) => {
          selected = p;
          multi = [];
          multiStatus.textContent = '0 selected';
          update(store.snapshot());
        },
      });
      if (g !== epoch) {
        next.destroy();
        return false;
      }
      layer = next;
      applyPhotoView();
      report(
        `${s.photos.length} photos; ${s.discarded.size} discarded${s.footprintNames.length > 50 ? '; first 50 footprints shown' : ''}`,
      );
      // Every successful draw (the first one and any later redraw) clears a
      // failure note the owning card shows, so success and failure stay paired.
      notifyLoaded();
      return true;
    } catch (error) {
      if (g === epoch) {
        photoView?.clear();
        const terrain = error?.message === 'Terrain height unavailable';
        report(
          terrain
            ? 'Terrain heights unavailable; enable a terrain source and reopen coverage'
            : 'Coverage map is unavailable',
        );
        notifyLoadError({ code: terrain ? 'terrain' : 'draw' });
      }
      return false;
    }
  }
  /** Photo drawn away, camera back, modes reset (new model or closed). */
  function resetPhotoView() {
    photoView?.clear();
    viewMode = 'overlay';
    areaWalk = null;
    // A new model (or a reopen) asks the terrain again.
    terrainCache.clear();
    lastHeightOf = null;
  }
  async function load() {
    resetPhotoView();
    selected = null;
    multi = [];
    multiStatus.textContent = '0 selected';
    cancelSelection?.();
    cancelSelection = null;
    const g = ++epoch;
    layer?.destroy();
    layer = null;
    report('Loading photo coverage...');
    try {
      const s = await store.load(model.value);
      if (g !== epoch || !s) return;
      // update() tells the card itself: onLoaded after a draw, onLoadError
      // ('draw' / 'terrain') when the draw failed. A failed draw keeps its own
      // status text: the keep sets are not asked for (that could overwrite it).
      const drew = await update(s);
      if (drew && store.snapshot()?.model === s.model) {
        try {
          await refreshSets();
        } catch {
          report('Keep sets are unavailable');
        }
      }
    } catch (error) {
      if (g !== epoch) return;
      report(loadErrorText(error));
      notifyLoadError({ code: error?.code ?? 'unavailable' });
    }
  }
  /** What clicking "Show photo coverage" does: no-op when already open. */
  function open() {
    if (!controls.hidden) return;
    controls.hidden = false;
    toggle.textContent = 'Hide photo coverage';
    load();
    refreshBuilds();
  }
  /** What clicking "Hide photo coverage" does: no-op when already closed. */
  function close() {
    if (controls.hidden) return;
    controls.hidden = true;
    toggle.textContent = 'Show photo coverage';
    listEpoch++;
    epoch++;
    resetPhotoView();
    store.clear();
    cancelSelection?.();
    cancelSelection = null;
    layer?.destroy();
    layer = null;
    selected = null;
    multi = [];
    current = null;
  }
  toggle.onclick = () => {
    if (controls.hidden) open();
    else close();
  };
  /**
   * Draw the cameras with the ground (on) or the ground only (off). Off also
   * drops the photo view, the selection and the camera tools; the status
   * line and the ground legend stay. While closed it only remembers.
   */
  function setCameras(on) {
    const next = on !== false;
    if (next === camerasOn) return;
    camerasOn = next;
    cameraTools.hidden = !camerasOn;
    if (!camerasOn) {
      resetPhotoView();
      cancelSelection?.();
      cancelSelection = null;
      selected = null;
      multi = [];
      multiStatus.textContent = '0 selected';
      showDetail(current);
    }
    if (controls.hidden) return;
    const s = store.snapshot();
    if (s) update(s);
  }
  model.onchange = load;
  undo.onclick = () => update(store.undo());
  for (const input of [
    filterDate,
    minHeight,
    maxHeight,
    minPitch,
    maxPitch,
    flagged,
    footprints,
  ])
    input.onchange = () => update(store.snapshot());
  function startSelect(mode) {
    if (!layer?.screenPoints) {
      report('Coverage map is not ready');
      return;
    }
    cancelSelection?.();
    report(`Drag a ${mode} around camera markers; Escape cancels`);
    cancelSelection = beginSelection({
      viewer,
      mode,
      getPoints: () => layer.screenPoints(),
      doc,
      onSelect: (names) => {
        const selectable = selectableNames(current);
        multi = names.filter((n) => selectable.has(n));
        multiStatus.textContent = `${multi.length} selected`;
        cancelSelection = null;
        update(store.snapshot());
      },
    });
  }
  selectBox.onclick = () => startSelect('box');
  selectCircle.onclick = () => startSelect('circle');
  keepSelected.onclick = () => {
    if (multi.length) update(store.setKept(multi, true));
  };
  discardSelected.onclick = () => {
    if (multi.length) update(store.setKept(multi, false));
  };
  save.onclick = async () => {
    try {
      await store.save(saveName.value);
      await refreshSets();
      report('Keep set saved');
    } catch {
      report('Keep set could not be saved');
    }
  };
  restore.onclick = async () => {
    try {
      await update(await store.loadSet(sets.value));
    } catch {
      report('Keep set could not be loaded');
    }
  };
  // ------------------------------------------------------------ capture ----
  /**
   * What this instance has on screen, for the view capture: the selection it
   * carries (one photo, one cell, or a box/circle set) and the model it is on.
   * Nothing selected, or a closed panel, describes nothing.
   * @returns {object|object[]|null}
   */
  function describeCoverage() {
    // A closed panel is in the DOM but not on the screen.
    if (controls.hidden) return null;
    const modelId =
      typeof current?.model === 'string' && current.model
        ? current.model
        : String(model.value ?? '');
    const ofModel = modelId ? ` · model ${modelId}` : '';
    if (multi.length)
      return {
        title: 'Selected photos',
        text: `${multi.length} photos selected${ofModel}`,
      };
    if (selected?.type === 'photo')
      return {
        title: 'Selected photo',
        text: `${selected.name} (${viewMode})${ofModel}`,
      };
    if (selected?.type === 'cell') {
      const cells = current?.cells;
      const index = Array.isArray(cells?.k)
        ? cells.k.indexOf(selected.key)
        : -1;
      const seen =
        index < 0
          ? null
          : photosForCell(
              cells,
              current.photos,
              index,
              current.discarded,
              visibleNames(current),
            ).length;
      return {
        title: 'Selected cell',
        text: `coverage cell ${selected.key}${
          seen === null
            ? ''
            : seen === 1
              ? ' · 1 photo sees this cell'
              : ` · ${seen} photos see this cell`
        }${ofModel}`,
      };
    }
    return null;
  }

  // Two coverage panels can be attached at once (SPLAT TOOLS and the one
  // RANCH MAPS opens), so each registers under its own source.
  coverageCaptures += 1;
  const captureTag =
    typeof tag === 'string'
      ? tag.replace(/[^a-z0-9]+/gi, '-').replace(/^-+|-+$/g, '')
      : '';
  const unregisterCapture = registerCaptureDescriber(
    `${CAPTURE_SOURCE.photoCoverage}${captureTag ? `-${captureTag}` : ''}-${coverageCaptures}`,
    describeCoverage,
  );
  // A capture's clean copy shows the base map alone: the coverage colours,
  // the camera markers and a drawn photo are hidden for that one grab.
  const unregisterCleanView = registerCleanViewHider(
    `${CAPTURE_SOURCE.photoCoverage}${captureTag ? `-${captureTag}` : ''}-${coverageCaptures}`,
    () => {
      const undo = [
        layer?.hideForCapture?.(),
        photoView?.hideForCapture?.(),
      ].filter((fn) => typeof fn === 'function');
      return undo.length ? () => undo.forEach((fn) => fn()) : null;
    },
  );

  const detach = () => {
    epoch++;
    unregisterCapture();
    unregisterCleanView();
    store.clear();
    cancelSelection?.();
    layer?.destroy();
    photoView?.destroy();
    photoView = null;
    section.remove();
  };
  // The caller keeps a detach function; the panel's controls ride on it.
  return Object.assign(detach, {
    open,
    close,
    isOpen: () => !controls.hidden,
    setCameras,
  });
}
