/**
 * Site design (camera coverage) — the right-rail card (docs/byrdit-site-design.md).
 *
 * The body of `#site-design-panel` is filled here, in script, like the drone
 * plan card: the markup in ContextView.vue is an empty `#site-design-panel-body`
 * and this module builds the sections once the card is first expanded. With
 * `GEV_BYRDIT_SITE_DESIGN` off nothing is read, built or fetched: the card is
 * not rendered at all and `initSiteDesign` returns null before it touches the
 * document.
 */
import { t } from '../../i18n/index.js';
import { createSlider } from '../../ui/slider.js';
import {
  uiButton,
  uiCheckbox,
  uiSelect,
  uiTextInput,
} from '../../ui/kit/domControls.js';
import { cesiumViewerFor } from '../cesiumViewer.js';
import { siteDesignFlagOn } from './flag.js';
import {
  pullBoxAround,
  formatLength,
  fromM,
  normalizeUnits,
  toM,
} from './units.js';
import {
  DesignError,
  MAX_BUILDINGS,
  MAX_CORNERS,
  emptyDesign,
  nextCameraName,
  nextId,
  readDesign,
  wrapHeadingDeg,
} from './model.js';
import { validateCatalog, validateSettings } from './catalog.js';
import { createSiteDesignClient } from './client.js';
import { createGroundLookup } from './ground.js';
import { createSiteDesignLayer, flyToAnchor } from './draw.js';
import { createSiteDesignTools } from './tools.js';
import { aimFromPoint, computeCoverage, snapToBuildings } from './geometry.js';
import { pickTerrainLonLat } from '../dronePlan/obstacleLayer.js';
import { metersPerDegree } from '../dronePlan/geo.js';

export const PANEL_ID = 'site-design-panel';
export const BODY_ID = 'site-design-panel-body';
const ENTRY_SELECTOR = '.panel-collapse-btn';
/** The smallest pull box, metres from the camera to its edge. */

/** Build one element, text always through `textContent`. */
function el(doc, tag, parent, { cls, text, attrs } = {}) {
  const node = doc.createElement(tag);
  if (cls) node.className = cls;
  if (text !== undefined) node.textContent = text;
  for (const [name, value] of Object.entries(attrs ?? {}))
    node.setAttribute(name, value);
  parent?.append(node);
  return node;
}

/**
 * The settings' own feet, as metres: the design is stored in metres. The
 * camera limits come along too, so a typed height or tilt is held to the range
 * the settings publish instead of to a number in this file.
 */
function metricsOf(settings) {
  const defaults = settings?.cameraDefaults ?? {};
  const pull = settings?.pull ?? {};
  const limits = settings?.cameraLimits ?? {};
  const mountLowM = toM(Number(limits.minMountHeightFt ?? 1), 'ft');
  const mountHighM = toM(Number(limits.maxMountHeightFt ?? 100), 'ft');
  const tiltLowDeg = Number(limits.minTiltDeg ?? 0);
  const tiltHighDeg = Number(limits.maxTiltDeg ?? 90);
  const wantedMountM = toM(defaults.mountHeightFt ?? 12, 'ft');
  const wantedTiltDeg = Number(defaults.tiltDeg ?? 30);
  const lowM = Number.isFinite(mountLowM) ? mountLowM : toM(1, 'ft');
  const highM =
    Number.isFinite(mountHighM) && mountHighM > lowM ? mountHighM : lowM;
  const lowDeg = Number.isFinite(tiltLowDeg) ? tiltLowDeg : 0;
  const highDeg =
    Number.isFinite(tiltHighDeg) && tiltHighDeg > lowDeg ? tiltHighDeg : 90;
  return {
    mountMinM: lowM,
    mountMaxM: highM,
    tiltMinDeg: lowDeg,
    tiltMaxDeg: highDeg,
    targetHeightM: toM(settings?.targetHeightFt ?? 0, 'ft'),
    maxRangeM: toM(settings?.maxRangeFt ?? 300, 'ft'),
    snapDistanceM: toM(settings?.snapDistanceFt ?? 6, 'ft'),
    snapOffsetM: toM(settings?.snapOffsetFt ?? 0.5, 'ft'),
    minPullM: toM(settings?.pull?.minHalfSpanFt ?? 250, 'ft'),
    handlePx: Number(settings?.handlePx) > 0 ? Number(settings.handlePx) : 16,
    mountHeightM: Number.isFinite(wantedMountM)
      ? Math.min(highM, Math.max(lowM, wantedMountM))
      : lowM,
    tiltDeg: Number.isFinite(wantedTiltDeg)
      ? Math.min(highDeg, Math.max(lowDeg, wantedTiltDeg))
      : 30,
    modelId: defaults.model ?? 'g5-bullet',
    wallHeightM: toM(settings?.buildingDefaults?.wallHeightFt ?? 16, 'ft'),
    wallType: settings?.buildingDefaults?.wallType ?? 'Metal',
    wallTypes: settings?.buildingDefaults?.wallTypes ?? ['Metal'],
    maxSpanM: toM(pull.maxSpanFt ?? 2000, 'ft') / 2,
    maxBuildings: Number(pull.maxBuildings ?? 200),
  };
}

/**
 * Wire the SITE DESIGN card. Returns null with the flag off (or with no card).
 * @param {{ viewer: object, doc?: Document, fetchImpl?: Function,
 *   client?: object, layer?: object, tools?: object,
 *   groundLookup?: Function, settings?: object, cameras?: object }} [deps]
 */
export function initSiteDesign({
  viewer: sceneViewer,
  doc = globalThis.document,
  fetchImpl,
  client: givenClient = null,
  layer: givenLayer = null,
  tools: givenTools = null,
  groundLookup: givenGround = null,
  settings: givenSettings = null,
  cameras: givenCameras = null,
} = {}) {
  // Off is off: no DOM read, no request, no handle.
  if (!siteDesignFlagOn(doc)) return null;
  const viewer = cesiumViewerFor(sceneViewer);
  const panel = doc?.getElementById?.(PANEL_ID) ?? null;
  const body = doc?.getElementById?.(BODY_ID) ?? null;
  if (!panel || !body) return null;
  const entry = panel.querySelector?.(ENTRY_SELECTOR) ?? null;

  const state = {
    design: null,
    settings: givenSettings,
    cameras: givenCameras,
    library: null,
    designs: [],
    selected: null,
    mode: 'idle',
    draft: [],
    coverages: new Map(),
    busy: false,
    dirty: false,
    confirm: null,
    pendingPull: false,
  };
  /**
   * Every edit bumps `edits`: a save only clears `dirty` when nothing changed
   * while it was in flight, because an edit made during a save is not in the
   * copy the server stored.
   */
  let edits = 0;
  function markDirty() {
    state.dirty = true;
    edits += 1;
  }
  let metrics = metricsOf(state.settings ?? {});
  let started = false;
  let destroyed = false;
  let client = givenClient;
  let layer = givenLayer;
  let tools = givenTools;
  let groundLookup = givenGround;
  let designToken = 0;
  let frame = null;
  const ui = {};
  /** True while the pointer tool is dragging: no list is rebuilt then. */
  let dragging = false;
  /** The saved-design list's last rendered contents, to avoid a rebuild. */
  let designsSignature = '';

  // ------------------------------------------------------------ utilities --
  const modelOf = (camera) =>
    (state.cameras?.models ?? []).find((m) => m.id === camera?.model) ??
    (state.cameras?.models ?? [])[0] ??
    null;
  const units = () =>
    normalizeUnits(state.design?.units ?? state.settings?.units);
  const length = (metres, digits = 0) => formatLength(metres, units(), digits);
  const unitsValue = (metres, digits) =>
    Number(fromM(Number(metres) || 0, units()).toFixed(digits));
  const cameraById = (id) =>
    state.design?.cameras.find((c) => c.id === id) ?? null;
  const buildingById = (id) =>
    state.design?.buildings.find((b) => b.id === id) ?? null;
  const status = (text, tone = '') => {
    if (!ui.status) return;
    ui.status.textContent = text;
    if (tone) ui.status.dataset.tone = tone;
    else delete ui.status.dataset.tone;
  };
  const groundHint = () => {
    const known = (state.design?.buildings ?? [])
      .map((b) => b.groundM)
      .filter((m) => Number.isFinite(m));
    return known.length
      ? known.reduce((sum, m) => sum + m, 0) / known.length
      : 0;
  };
  const groundFor = (points) => {
    if (!groundLookup || !points?.length) return Promise.resolve([]);
    try {
      return Promise.resolve(groundLookup(points));
    } catch {
      return Promise.resolve([]);
    }
  };

  /**
   * True when the focused element inside `node` is a text entry: a repaint
   * must never overwrite what is being typed, nor rebuild the row it sits in.
   */
  function focusInside(node) {
    const active = doc?.activeElement ?? null;
    if (!node || !active || active === node) return false;
    const tag = String(active.tagName ?? '').toLowerCase();
    const typing =
      active.isContentEditable === true ||
      tag === 'input' ||
      tag === 'select' ||
      tag === 'textarea';
    if (!typing) return false;
    for (
      let cursor = active.parentNode ?? null;
      cursor;
      cursor = cursor.parentNode ?? null
    )
      if (cursor === node) return true;
    return false;
  }

  // --------------------------------------------------------------- drawing --
  function recompute(ids = null) {
    if (!state.design) return;
    const wanted =
      ids === null ? state.design.cameras.map((camera) => camera.id) : [...ids];
    for (const id of wanted) {
      const camera = cameraById(id);
      if (!camera) {
        state.coverages.delete(id);
        continue;
      }
      const model = modelOf(camera);
      if (!model) {
        state.coverages.delete(id);
        continue;
      }
      try {
        state.coverages.set(
          id,
          computeCoverage({
            camera,
            model,
            buildings: state.design.buildings,
            settings: state.settings,
          }),
        );
      } catch {
        state.coverages.delete(id);
      }
    }
    const live = new Set(state.design.cameras.map((camera) => camera.id));
    for (const id of [...state.coverages.keys()])
      if (!live.has(id)) state.coverages.delete(id);
  }

  const labels = () => ({
    cameraName: (camera) => camera?.name ?? '',
    buildingName: (building) => building?.name || undefined,
  });

  function paintLayer() {
    if (!layer || !state.design) return;
    try {
      layer.render({
        design: state.design,
        coverages: state.coverages,
        settings: state.settings,
        selected: state.selected,
        draft: state.draft,
        labels: labels(),
      });
    } catch {
      // A drawing that fails must not take the panel down with it.
    }
  }

  /** Coalesce a drag's redraws into one frame; a single change paints now. */
  function schedule({ drag = false } = {}) {
    if (destroyed) return;
    const raf = globalThis.requestAnimationFrame;
    if (!drag || typeof raf !== 'function') {
      if (
        frame !== null &&
        typeof globalThis.cancelAnimationFrame === 'function'
      )
        globalThis.cancelAnimationFrame(frame);
      frame = null;
      paintLayer();
      return;
    }
    if (frame !== null) return;
    frame = raf(() => {
      frame = null;
      paintLayer();
    });
  }

  /** A design change: the affected cameras' coverage, then the layers. */
  function changed({ cameras = null, drag = false } = {}) {
    if (!state.design) return;
    dragging = drag === true;
    markDirty();
    recompute(cameras);
    schedule({ drag });
    paint();
  }

  /**
   * Terrain answered for a height we asked about. The drawing moves, but this
   * is not an edit of the owner's: it must not mark the design dirty, not even
   * when the answer lands after a save.
   */
  function groundArrived({ cameras = null } = {}) {
    if (!state.design) return;
    recompute(cameras);
    schedule();
    paint();
  }

  /** Ground under every building and camera that does not know its height. */
  /** Items a drag moved: their ground height belongs to the old spot. */
  const movedItems = new Map();

  /** Ask for the ground under dragged items again; it is not an edit. */
  function refreshMovedGround() {
    const jobs = [...movedItems.entries()];
    movedItems.clear();
    if (!jobs.length || !groundLookup) return;
    const token = designToken;
    void groundFor(
      jobs.map(([, point]) => ({ lon: point.lon, lat: point.lat })),
    )
      .then((values) => {
        if (destroyed || token !== designToken) return;
        let any = false;
        jobs.forEach(([item, point], index) => {
          const ground = Number(values?.[index]);
          // Moved again since: that drag asks for itself.
          if (!Number.isFinite(ground) || movedItems.has(item)) return;
          if (point.lon !== point.at.lon || point.lat !== point.at.lat) return;
          item.groundM = ground;
          any = true;
        });
        if (any) groundArrived();
      })
      .catch(() => {});
  }

  function fillMissingGround() {
    if (!state.design || !groundLookup) return;
    const jobs = [];
    for (const building of state.design.buildings ?? []) {
      if (Number.isFinite(building?.groundM)) continue;
      const corner = (building?.ring ?? []).find(
        (p) => Number.isFinite(p?.lon) && Number.isFinite(p?.lat),
      );
      if (corner) jobs.push([building, { lon: corner.lon, lat: corner.lat }]);
    }
    for (const camera of state.design.cameras ?? []) {
      if (Number.isFinite(camera?.groundM)) continue;
      if (Number.isFinite(camera?.lon) && Number.isFinite(camera?.lat))
        jobs.push([camera, { lon: camera.lon, lat: camera.lat }]);
    }
    if (!jobs.length) return;
    const token = designToken;
    void groundFor(jobs.map(([, point]) => point))
      .then((values) => {
        if (destroyed || token !== designToken) return;
        let any = false;
        jobs.forEach(([item], index) => {
          const ground = Number(values?.[index]);
          if (!Number.isFinite(ground)) return;
          item.groundM = ground;
          any = true;
        });
        if (any) groundArrived();
      })
      .catch(() => {});
  }

  function setDesign(design) {
    state.design = design;
    state.selected = null;
    state.draft = [];
    state.dirty = false;
    designToken += 1;
    metrics = metricsOf(state.settings ?? {});
    recompute();
    fillMissingGround();
    schedule();
    paint();
  }

  // ---------------------------------------------------------------- layout --
  function build() {
    if (started || destroyed) return;
    started = true;
    ui.status = el(doc, 'p', body, {
      cls: 'gev-sd-status',
      attrs: { role: 'status', 'aria-live': 'polite' },
    });

    // DESIGN -------------------------------------------------------------
    const design = el(doc, 'div', body, { cls: 'gev-sd-section' });
    el(doc, 'h3', design, { cls: 'gev-sd-heading', text: t('DESIGN') });
    const nameRow = el(doc, 'div', design, { cls: 'gev-sd-row' });
    el(doc, 'span', nameRow, { text: t('Name') });
    ui.name = uiTextInput(doc, {
      className: 'ui-input gev-sd-name-input',
      label: t('Design name'),
      maxLength: 120,
    });
    nameRow.append(ui.name);
    const designBar = el(doc, 'div', design, { cls: 'gev-sd-bar' });
    ui.save = uiButton(doc, {
      className: 'ui-button gev-sd-save',
      text: t('Save'),
      label: t('Save design'),
    });
    ui.new = uiButton(doc, {
      className: 'ui-button gev-sd-new',
      text: t('New'),
      label: t('New design'),
    });
    designBar.append(ui.save, ui.new);
    const openRow = el(doc, 'div', design, { cls: 'gev-sd-row' });
    el(doc, 'span', openRow, { text: t('Saved') });
    ui.designs = uiSelect(doc, {
      className: 'ui-select gev-sd-designs',
      label: t('Saved designs'),
      options: [],
    });
    openRow.append(ui.designs);
    const openBar = el(doc, 'div', design, { cls: 'gev-sd-bar' });
    ui.open = uiButton(doc, {
      className: 'ui-button gev-sd-open',
      text: t('Open'),
      label: t('Open design'),
    });
    ui.remove = uiButton(doc, {
      className: 'ui-button gev-sd-delete',
      text: t('Delete'),
      label: t('Delete design'),
    });
    openBar.append(ui.open, ui.remove);
    ui.signIn = el(doc, 'p', design, {
      cls: 'gev-sd-note gev-sd-signin',
      text: t('Sign in to save designs to your library.'),
    });
    ui.signIn.hidden = true;

    // UNITS --------------------------------------------------------------
    const unitsRow = el(doc, 'div', body, { cls: 'gev-sd-row' });
    el(doc, 'span', unitsRow, { text: t('Units') });
    ui.units = uiSelect(doc, {
      className: 'ui-select gev-sd-units',
      label: t('Units'),
      options: [
        { value: 'ft', label: t('Feet (ft)') },
        { value: 'm', label: t('Metres (m)') },
      ],
      value: 'ft',
    });
    unitsRow.append(ui.units);

    // BUILDINGS ----------------------------------------------------------
    const buildings = el(doc, 'div', body, { cls: 'gev-sd-section' });
    el(doc, 'h3', buildings, {
      cls: 'gev-sd-heading',
      text: t('BUILDINGS'),
    });
    const buildBar = el(doc, 'div', buildings, { cls: 'gev-sd-bar' });
    ui.pull = uiButton(doc, {
      className: 'ui-button gev-sd-pull',
      text: t('Pull buildings here'),
      label: t('Pull buildings around the centre of the view'),
    });
    ui.draw = uiButton(doc, {
      className: 'ui-button gev-sd-draw',
      text: t('Draw building'),
      label: t('Draw a building'),
    });
    buildBar.append(ui.pull, ui.draw);
    ui.buildList = el(doc, 'ul', buildings, {
      cls: 'gev-sd-list gev-sd-buildings',
    });

    // CAMERAS ------------------------------------------------------------
    const cameras = el(doc, 'div', body, { cls: 'gev-sd-section' });
    el(doc, 'h3', cameras, { cls: 'gev-sd-heading', text: t('CAMERAS') });
    const cameraRow = el(doc, 'div', cameras, { cls: 'gev-sd-row' });
    el(doc, 'span', cameraRow, { text: t('Model') });
    ui.model = uiSelect(doc, {
      className: 'ui-select gev-sd-model',
      label: t('Camera model'),
      options: [],
    });
    cameraRow.append(ui.model);
    ui.modelNote = el(doc, 'p', cameras, {
      cls: 'gev-sd-note gev-sd-model-note',
      text: t('Model for the next camera'),
    });
    const placeBar = el(doc, 'div', cameras, { cls: 'gev-sd-bar' });
    ui.place = uiButton(doc, {
      className: 'ui-button gev-sd-place',
      text: t('Place camera'),
      label: t('Place a camera on the map'),
    });
    placeBar.append(ui.place);
    ui.cameraList = el(doc, 'ul', cameras, {
      cls: 'gev-sd-list gev-sd-cameras',
    });
    ui.editor = el(doc, 'div', cameras, {
      cls: 'gev-sd-editor',
      attrs: { 'aria-label': t('Selected camera') },
    });
    ui.editor.hidden = true;
    ui.bands = el(doc, 'div', cameras, {
      cls: 'gev-sd-facts gev-sd-bands',
      attrs: { 'aria-live': 'off' },
    });

    // SHOW ---------------------------------------------------------------
    const show = el(doc, 'div', body, { cls: 'gev-sd-section' });
    el(doc, 'h3', show, { cls: 'gev-sd-heading', text: t('SHOW') });
    ui.checks = {};
    const viewLabels = {
      coverage: t('Coverage'),
      bands: t('Bands'),
      volumes: t('3D volumes'),
      names: t('Names'),
    };
    for (const key of ['coverage', 'bands', 'volumes', 'names']) {
      const row = el(doc, 'label', show, { cls: 'gev-sd-check' });
      const box = uiCheckbox(doc, {
        className: 'gev-sd-check-input',
        label: viewLabels[key],
        attrs: { 'data-view': key },
      });
      box.addEventListener('change', () => {
        if (!state.design) return;
        state.design.view = { ...state.design.view, [key]: box.checked };
        markDirty();
        schedule();
      });
      row.append(box);
      el(doc, 'span', row, { text: viewLabels[key] });
      ui.checks[key] = box;
    }

    // events ------------------------------------------------------------
    ui.save.addEventListener('click', () => void save());
    ui.new.addEventListener('click', () => void newDesign());
    ui.open.addEventListener('click', () => void openDesign());
    ui.remove.addEventListener('click', () => void deleteDesign());
    ui.pull.addEventListener('click', () => void pullBuildings());
    ui.draw.addEventListener('click', () => startDraw());
    ui.place.addEventListener('click', () => startPlace());
    ui.units.addEventListener('change', () => {
      if (!state.design) return;
      state.design.units = normalizeUnits(ui.units.value);
      markDirty();
      paint();
    });
    ui.name.addEventListener('change', () => {
      if (!state.design) return;
      state.design.name = ui.name.value.slice(0, 120);
      markDirty();
    });
    ui.designs.addEventListener('change', () => {
      // A confirm is for one design: picking another one drops it.
      state.confirm = null;
    });
    ui.model.addEventListener('change', () => {
      if (!state.design) return;
      const model = (state.cameras?.models ?? []).find(
        (m) => m.id === ui.model.value,
      );
      if (!model) return;
      const camera = selectedCamera();
      if (camera) {
        camera.model = model.id;
        changed({ cameras: [camera.id] });
        return;
      }
      // Nothing is selected: this row is the model for the next camera.
      metrics.modelId = model.id;
      if (ui.modelNote)
        ui.modelNote.textContent = t('Model for the next camera');
    });
  }

  const selectedCamera = () =>
    state.selected?.kind === 'camera' ? cameraById(state.selected.id) : null;

  // ------------------------------------------------------------- painting --
  function paint() {
    if (!started || destroyed || !state.design) return;
    // Never write over a name being typed.
    if (!focusInside(ui.name)) ui.name.value = state.design.name ?? '';
    ui.units.value = units();
    const active = selectedCamera();
    if (ui.model.options?.length) {
      // The CAMERAS-section model row follows the selected camera; with none
      // selected it is, and says it is, the model for the next one.
      const wanted = active?.model ?? metrics.modelId;
      const options = Array.from(ui.model.options ?? []);
      const has = options.some((option) => option.value === wanted);
      ui.model.value = has ? wanted : (options[0]?.value ?? '');
    }
    if (ui.modelNote) {
      ui.modelNote.hidden = Boolean(active);
      ui.modelNote.textContent = active ? '' : t('Model for the next camera');
    }
    for (const key of ['coverage', 'bands', 'volumes', 'names']) {
      const box = ui.checks[key];
      box.checked = state.design.view?.[key] !== false;
    }
    paintDesigns();
    paintBuildings();
    paintCameras();
    paintBands();
    const place = state.mode === 'place';
    ui.place.textContent = place ? t('Cancel') : t('Place camera');
    ui.draw.textContent =
      state.mode === 'draw' ? t('Cancel drawing') : t('Draw building');
  }

  function paintDesigns() {
    const list = ui.designs;
    if (!list) return;
    const chosen = list.value;
    const signature = state.designs
      .map((meta) => `${meta.id}\u0000${meta.name ?? ''}`)
      .join('\u0001');
    // Rebuild only when the list really differs: a rebuild under the
    // pointer would close the open select.
    if (signature !== designsSignature) {
      designsSignature = signature;
      list.textContent = '';
      for (const meta of state.designs) {
        const option = doc.createElement('option');
        option.value = meta.id;
        option.textContent = meta.name || meta.id;
        list.append(option);
      }
      if (state.designs.some((meta) => meta.id === chosen)) list.value = chosen;
    }
    const library = state.library !== false;
    ui.save.disabled = !library;
    ui.open.disabled = !library || !state.designs.length;
    ui.remove.disabled = !library || !state.designs.length;
    ui.signIn.hidden = library;
  }

  function paintBuildings() {
    const list = ui.buildList;
    if (!list) return;
    // Not under a finger or a cursor: a rebuild mid-drag, or under a field
    // being typed in, takes the row (and its text) away.
    if (dragging || focusInside(list)) return;
    list.textContent = '';
    for (const building of state.design.buildings) {
      const item = el(doc, 'li', list, {
        cls: 'gev-sd-item',
        attrs: {
          'data-building-id': building.id,
          'data-selected': String(
            state.selected?.kind === 'building' &&
              state.selected.id === building.id,
          ),
        },
      });
      const head = el(doc, 'div', item, { cls: 'gev-sd-item-row' });
      const pickBuilding = uiButton(doc, {
        className: 'ui-button gev-sd-pick-building',
        text: t('Building {n}', { n: building.id.replace(/^b/, '') }),
        label: t('Select building'),
      });
      pickBuilding.addEventListener('click', () => {
        dragging = false;
        state.selected = { kind: 'building', id: building.id };
        paint();
        schedule();
      });
      head.append(pickBuilding);
      const remove = uiButton(doc, {
        className: 'ui-button gev-sd-delete-building',
        text: t('Delete'),
        label: t('Delete building'),
      });
      remove.addEventListener('click', () => removeBuilding(building.id));
      head.append(remove);
      const heightRow = el(doc, 'div', item, { cls: 'gev-sd-item-row' });
      el(doc, 'span', heightRow, { text: t('Wall height') });
      const height = uiTextInput(doc, {
        className: 'ui-input gev-sd-wall-height',
        label: t('Wall height'),
        type: 'number',
        value: String(unitsValue(building.wallHeightM, 1)),
        attrs: { min: '0.1', step: '0.5', inputmode: 'decimal' },
      });
      height.addEventListener('change', () => {
        const metres = toM(Number(height.value), units());
        if (!Number.isFinite(metres) || metres <= 0) {
          height.value = String(unitsValue(building.wallHeightM, 1));
          return;
        }
        building.wallHeightM = metres;
        changed({ cameras: null });
      });
      heightRow.append(height);
      if (Number.isFinite(building.sourceHeightM)) {
        el(doc, 'p', item, {
          cls: 'gev-sd-facts',
          text: t('estimate {height}', {
            height: length(building.sourceHeightM),
          }),
        });
      }
      const typeRow = el(doc, 'div', item, { cls: 'gev-sd-item-row' });
      el(doc, 'span', typeRow, { text: t('Wall type') });
      const type = uiSelect(doc, {
        className: 'ui-select gev-sd-wall-type',
        label: t('Wall type'),
        options: metrics.wallTypes.map((value) => ({ value, label: value })),
        value: building.wallType,
      });
      type.addEventListener('change', () => {
        building.wallType = type.value;
        markDirty();
      });
      typeRow.append(type);
    }
  }

  function paintCameras() {
    const list = ui.cameraList;
    paintEditor();
    if (!list) return;
    if (dragging || focusInside(list)) return;
    list.textContent = '';
    for (const camera of state.design.cameras) {
      const item = el(doc, 'li', list, {
        cls: 'gev-sd-item',
        attrs: {
          'data-camera-id': camera.id,
          'data-selected': String(
            state.selected?.kind === 'camera' &&
              state.selected.id === camera.id,
          ),
        },
      });
      const head = el(doc, 'div', item, { cls: 'gev-sd-item-row' });
      const pick = uiButton(doc, {
        className: 'ui-button gev-sd-pick-camera',
        text: camera.name || camera.id,
        label: t('Select camera'),
      });
      pick.addEventListener('click', () => {
        dragging = false;
        state.selected = { kind: 'camera', id: camera.id };
        paint();
        schedule();
      });
      head.append(pick);
      const known = modelOf(camera);
      el(doc, 'p', item, {
        cls: 'gev-sd-facts',
        text: t('{model}, {height} up, {heading}°, {tilt}° down', {
          model: known?.name ?? String(camera.model ?? ''),
          height: length(camera.mountHeightM),
          heading: Math.round(camera.headingDeg),
          tilt: Math.round(camera.tiltDeg),
        }),
      });
      // A model the catalog does not know has no field of view: say so here
      // rather than quietly computing this camera with another model's lens.
      if (!known)
        el(doc, 'p', item, {
          cls: 'gev-sd-note gev-sd-model-warn',
          text: t(
            'Model {model} is not in the catalog, so its coverage is not drawn',
            { model: String(camera.model ?? '') },
          ),
        });
      list.append(item);
    }
  }

  function paintEditor() {
    const editor = ui.editor;
    if (!editor) return;
    const camera = selectedCamera();
    if (dragging && !editor.hidden) return;
    if (focusInside(editor)) return;
    editor.textContent = '';
    editor.hidden = !camera;
    if (!camera) return;
    el(doc, 'h4', editor, {
      cls: 'gev-sd-heading',
      text: t('Selected camera'),
    });
    const nameRow = el(doc, 'div', editor, { cls: 'gev-sd-row' });
    el(doc, 'span', nameRow, { text: t('Name') });
    const name = uiTextInput(doc, {
      className: 'ui-input gev-sd-camera-name',
      label: t('Camera name'),
      value: camera.name,
      maxLength: 120,
    });
    name.addEventListener('change', () => {
      camera.name = name.value.slice(0, 120);
      changed({ cameras: [] });
    });
    nameRow.append(name);

    const modelRow = el(doc, 'div', editor, { cls: 'gev-sd-row' });
    el(doc, 'span', modelRow, { text: t('Model') });
    const model = uiSelect(doc, {
      className: 'ui-select gev-sd-camera-model',
      label: t('Camera model'),
      options: (state.cameras?.models ?? []).map((m) => ({
        value: m.id,
        label: m.name,
      })),
      value: camera.model,
    });
    model.addEventListener('change', () => {
      camera.model = model.value;
      changed({ cameras: [camera.id] });
    });
    modelRow.append(model);

    numericRow(
      editor,
      t('Mount height'),
      camera.mountHeightM,
      (metres) => {
        camera.mountHeightM = metres;
        changed({ cameras: [camera.id] });
      },
      {
        // The settings' own range, in metres: a lens below the wall it hangs
        // on, or one off the end of the scale, is not a camera.
        clamp: (metres) => {
          if (!Number.isFinite(metres) || metres <= 0) {
            status(t('Mount height must be more than zero'), 'warn');
            return null;
          }
          return Math.min(
            metrics.mountMaxM,
            Math.max(metrics.mountMinM, metres),
          );
        },
      },
    );
    numericRow(
      editor,
      t('Heading'),
      camera.headingDeg,
      (deg) => {
        camera.headingDeg = wrapHeadingDeg(deg);
        changed({ cameras: [camera.id] });
      },
      { min: 0, max: 359, digits: 0 },
    );
    numericRow(
      editor,
      t('Tilt'),
      camera.tiltDeg,
      (deg) => {
        camera.tiltDeg = deg;
        changed({ cameras: [camera.id] });
      },
      {
        min: metrics.tiltMinDeg,
        max: metrics.tiltMaxDeg,
        digits: 0,
        clamp: (deg) =>
          Number.isFinite(deg)
            ? Math.min(metrics.tiltMaxDeg, Math.max(metrics.tiltMinDeg, deg))
            : null,
      },
    );

    const current = modelOf(camera);
    if (current?.fov?.tele) {
      const zoomRow = el(doc, 'div', editor, { cls: 'gev-sd-row' });
      el(doc, 'span', zoomRow, { text: t('Zoom') });
      const slider = createSlider({
        documentRef: doc,
        className: 'gev-sd-zoom',
        min: 0,
        max: 1,
        step: 0.05,
        value: camera.zoom,
        ariaLabel: t('Zoom'),
      });
      slider.addEventListener('input', () => {
        camera.zoom = Number(slider.value);
        changed({ cameras: [camera.id], drag: true });
      });
      // Release: the drag is over, so lists and the editor repaint again.
      slider.addEventListener('change', () =>
        changed({ cameras: [camera.id] }),
      );
      zoomRow.append(slider);
    }

    const remove = uiButton(doc, {
      className: 'ui-button gev-sd-delete-camera',
      text: t('Delete camera'),
      label: t('Delete camera'),
    });
    remove.addEventListener('click', () => removeCamera(camera.id));
    editor.append(remove);
  }

  /** A number field working in the design's units on a metre value. */
  function numericRow(parent, label, metresOrDeg, apply, options = {}) {
    const { min, max, digits = 1, clamp } = options;
    const row = el(doc, 'div', parent, { cls: 'gev-sd-row' });
    el(doc, 'span', row, { text: label });
    const value =
      min === undefined ? unitsValue(metresOrDeg, digits) : metresOrDeg;
    const input = uiTextInput(doc, {
      className: 'ui-input gev-sd-number',
      label,
      type: 'number',
      value: String(Number(value.toFixed(digits))),
      attrs: {
        ...(min === undefined ? {} : { min: String(min) }),
        ...(max === undefined ? {} : { max: String(max) }),
        step: min === undefined ? '0.5' : '1',
        inputmode: 'decimal',
      },
    });
    const reset = () => {
      input.value = String(Number(value.toFixed(digits)));
    };
    input.addEventListener('change', () => {
      const typed = Number(input.value);
      const result = min === undefined ? toM(typed, units()) : typed;
      if (!Number.isFinite(result)) {
        reset();
        return;
      }
      const next = typeof clamp === 'function' ? clamp(result) : result;
      if (next === null || !Number.isFinite(next)) {
        reset();
        return;
      }
      // Show what was taken, not what was typed, when the limit moved it.
      if (next !== result)
        input.value = String(
          Number(
            (min === undefined ? unitsValue(next, digits) : next).toFixed(
              digits,
            ),
          ),
        );
      apply(next);
    });
    row.append(input);
    return input;
  }

  function paintBands() {
    const box = ui.bands;
    if (!box || !state.design) return;
    box.textContent = '';
    const camera = selectedCamera();
    const coverage = camera ? state.coverages.get(camera.id) : null;
    const bands = coverage?.bands ?? [];
    const notReached = t('not reached');
    if (camera && bands.length) {
      // computeCoverage answers null for a band the ground never reaches:
      // there is no distance to print, so say so instead of printing zero.
      const parts = bands.map((band) =>
        t('{label} {distance}', {
          label: bandLabel(band.id),
          distance:
            band?.rangeM === null || band?.rangeM === undefined
              ? notReached
              : Number.isFinite(Number(band.rangeM))
                ? length(band.rangeM)
                : notReached,
        }),
      );
      el(doc, 'p', box, {
        cls: 'gev-sd-facts',
        text: t('estimated: {bands}', { bands: parts.join(' · ') }),
      });
    }
    const irRangeM = coverage?.irRangeM;
    if (camera && coverage && irRangeM !== undefined) {
      el(doc, 'p', box, {
        cls: 'gev-sd-facts gev-sd-ir',
        text: t('estimated IR {distance}', {
          distance:
            irRangeM === null || !Number.isFinite(Number(irRangeM))
              ? notReached
              : length(irRangeM),
        }),
      });
    }
    const source = state.settings?.bandsSource;
    if (source) el(doc, 'p', box, { cls: 'gev-sd-note', text: String(source) });
  }

  const bandLabel = (id) =>
    (state.settings?.bands ?? []).find((band) => band.id === id)?.label ?? id;

  // -------------------------------------------------------------- editing --
  /** A point, snapped outside the nearest wall when one is in reach. */
  function snapPoint(point) {
    if (!state.design || !point) return { ...point, snapped: false };
    try {
      return snapToBuildings(point, state.design.buildings, {
        snapDistanceM: metrics.snapDistanceM,
        snapOffsetM: metrics.snapOffsetM,
      });
    } catch {
      return { ...point, snapped: false };
    }
  }

  /** Compass heading from a building's middle out to `point`. */
  function headingAway(building, point) {
    const ring = building?.ring ?? [];
    if (ring.length < 3) return 0;
    const lat = ring.reduce((sum, corner) => sum + corner.lat, 0) / ring.length;
    const lon = ring.reduce((sum, corner) => sum + corner.lon, 0) / ring.length;
    const per = metersPerDegree(lat);
    const east = (point.lon - lon) * per.lon;
    const north = (point.lat - lat) * per.lat;
    return wrapHeadingDeg((Math.atan2(east, north) * 180) / Math.PI);
  }

  function addBuilding(ring, extra = {}) {
    if (!state.design || ring.length < 3) return null;
    const building = {
      id: nextId(state.design.buildings, 'b'),
      ring: ring.map(({ lon, lat }) => ({ lon, lat })),
      wallHeightM: extra.wallHeightM ?? metrics.wallHeightM,
      sourceHeightM: Number.isFinite(extra.sourceHeightM)
        ? extra.sourceHeightM
        : null,
      heightMethod: extra.heightMethod ?? null,
      wallType: extra.wallType ?? metrics.wallType,
      origin: extra.origin ?? 'drawn',
      sourceId: extra.sourceId ?? null,
      groundM: Number.isFinite(extra.groundM) ? extra.groundM : null,
    };
    state.design.buildings.push(building);
    if (!state.design.anchor && ring[0])
      state.design.anchor = { lon: ring[0].lon, lat: ring[0].lat };
    // Ground for the new building arrives from terrain; a design replaced
    // meanwhile is not this building's owner any more.
    if (building.groundM === null) {
      const token = designToken;
      void groundFor([{ lon: building.ring[0].lon, lat: building.ring[0].lat }])
        .then((values) => {
          if (destroyed || token !== designToken) return;
          const metres = Number(values?.[0]);
          if (!Number.isFinite(metres)) return;
          building.groundM = metres;
          groundArrived();
        })
        .catch(() => {});
    }
    return building;
  }

  function placeCamera(point) {
    const snapped = snapPoint(point);
    const models = state.cameras?.models ?? [];
    const model =
      models.find((m) => m.id === metrics.modelId) ?? models[0] ?? null;
    if (!model) {
      status(t('No camera models are configured'), 'warn');
      return null;
    }
    const camera = {
      id: nextId(state.design.cameras, 'c'),
      model: model.id,
      name: nextCameraName(state.design, model.name),
      lon: snapped.lon,
      lat: snapped.lat,
      mountHeightM: metrics.mountHeightM,
      headingDeg: snapped.snapped
        ? headingAway(buildingById(snapped.buildingId), snapped)
        : 0,
      tiltDeg: metrics.tiltDeg,
      zoom: 0,
      groundM: null,
    };
    state.design.cameras.push(camera);
    if (!state.design.anchor)
      state.design.anchor = { lon: camera.lon, lat: camera.lat };
    state.selected = { kind: 'camera', id: camera.id };
    if (camera.groundM === null) {
      const token = designToken;
      void groundFor([{ lon: camera.lon, lat: camera.lat }])
        .then((values) => {
          if (destroyed || token !== designToken) return;
          const metres = Number(values?.[0]);
          if (!Number.isFinite(metres)) return;
          camera.groundM = metres;
          groundArrived({ cameras: [camera.id] });
        })
        .catch(() => {});
    }
    changed({ cameras: [camera.id] });
    return camera;
  }

  function removeBuilding(id) {
    if (!state.design) return false;
    const before = state.design.buildings.length;
    state.design.buildings = state.design.buildings.filter((b) => b.id !== id);
    if (state.design.buildings.length === before) return false;
    if (state.selected?.kind === 'building' && state.selected.id === id)
      state.selected = null;
    changed();
    return true;
  }

  function removeCamera(id) {
    if (!state.design) return false;
    const before = state.design.cameras.length;
    state.design.cameras = state.design.cameras.filter((c) => c.id !== id);
    if (state.design.cameras.length === before) return false;
    if (state.selected?.id === id) state.selected = null;
    changed({ cameras: [id] });
    return true;
  }

  // ----------------------------------------------------------------- modes --
  /**
   * Ask the pointer tool for a mode. A tool that refuses — another owner holds
   * the pointer — leaves the panel exactly where it was, and the status line
   * says which of the two states the panel is in.
   */
  function setMode(mode) {
    const previous = state.mode;
    let accepted = true;
    if (typeof tools?.setMode === 'function') {
      try {
        accepted = tools.setMode(mode) !== false;
      } catch {
        accepted = false;
      }
    }
    if (!accepted) {
      state.mode = previous;
      status(t('Another tool is using the pointer'), 'warn');
      if (started) paint();
      return false;
    }
    state.mode = mode;
    if (mode !== 'draw') state.draft = [];
    if (started) paint();
    schedule();
    return true;
  }

  function startDraw() {
    if (state.mode === 'draw') {
      cancelDraw();
      return;
    }
    if (!state.design) return;
    if (state.mode !== 'idle' && !setMode('idle')) return;
    if (!setMode('draw')) return;
    status(t('Click the corners of the building, then finish.'), 'info');
  }

  function cancelDraw() {
    state.draft = [];
    setMode('idle');
    status('');
  }

  function startPlace() {
    if (state.mode === 'place') {
      setMode('idle');
      status('');
      return;
    }
    if (!state.design) return;
    if (state.mode !== 'idle' && !setMode('idle')) return;
    if (!setMode('place')) return;
    status(t('Click where the camera hangs.'), 'info');
  }

  // ------------------------------------------------------------ the tools --
  const on = {
    place(point) {
      if (destroyed || !state.design || !point) return;
      placeCamera(point);
    },
    drawPoint(point) {
      if (destroyed || !state.design || !point) return;
      // The design's own corner cap, so a draw cannot build a ring the
      // store would refuse (model.js MAX_CORNERS).
      if (state.draft.length >= MAX_CORNERS) return;
      state.draft = [...state.draft, { lon: point.lon, lat: point.lat }];
      schedule();
    },
    drawClose() {
      if (destroyed || !state.design) return;
      if (state.draft.length < 3) {
        status(t('A building needs at least three corners'), 'warn');
        return;
      }
      const ring = state.draft;
      state.draft = [];
      setMode('idle');
      const drawn = addBuilding(ring);
      // A new footprint is the thing being worked on: select it so its corner
      // handles are on screen (the panel has no other way to select one).
      if (drawn) {
        state.selected = { kind: 'building', id: drawn.id };
        changed({ drag: false });
      }
      status(t('Building added'), 'info');
    },
    drawCancel() {
      if (destroyed) return;
      state.draft = [];
      setMode('idle');
      status('');
    },
    select(target) {
      if (destroyed) return;
      dragging = false;
      state.selected =
        target && (target.kind === 'camera' || target.kind === 'building')
          ? { kind: target.kind, id: String(target.id) }
          : null;
      // The whole card, not just the row: picking a camera on the globe also
      // fills the editor and the band readout.
      if (started) paint();
      schedule();
    },
    /**
     * The pointer tool's own mode changes: Escape, or the pointer taken by
     * another owner. The card's buttons follow, so they stop offering to
     * cancel something that is no longer running.
     */
    mode(next, reason) {
      if (destroyed) return;
      const wanted = next === 'draw' || next === 'place' ? next : 'idle';
      if (state.mode === wanted) return;
      state.mode = wanted;
      if (wanted !== 'draw') state.draft = [];
      if (started) paint();
      schedule();
      if (wanted === 'idle' && reason)
        status(
          reason === 'lost'
            ? t('Another tool is using the pointer')
            : t('Drawing cancelled'),
          'warn',
        );
    },
    dragCamera(id, point) {
      if (destroyed || !state.design || !point) return;
      const camera = cameraById(id);
      if (!camera) return;
      const snapped = snapPoint(point);
      camera.lon = snapped.lon;
      camera.lat = snapped.lat;
      movedItems.set(camera, {
        lon: camera.lon,
        lat: camera.lat,
        at: camera,
      });
      changed({ cameras: [id], drag: true });
    },
    dragAim(id, point) {
      if (destroyed || !state.design || !point) return;
      const camera = cameraById(id);
      if (!camera) return;
      try {
        const aim = aimFromPoint(camera, point, metrics.targetHeightM);
        camera.headingDeg = wrapHeadingDeg(aim.headingDeg);
        camera.tiltDeg = Math.min(
          metrics.tiltMaxDeg,
          Math.max(metrics.tiltMinDeg, aim.tiltDeg),
        );
      } catch {
        return;
      }
      changed({ cameras: [id], drag: true });
    },
    dragCorner(buildingId, index, point) {
      if (destroyed || !state.design || !point) return;
      const building = buildingById(buildingId);
      const corner = building?.ring?.[index];
      if (!corner) return;
      corner.lon = point.lon;
      corner.lat = point.lat;
      // A building's ground is sampled at its first corner.
      if (index === 0)
        movedItems.set(building, {
          lon: corner.lon,
          lat: corner.lat,
          at: corner,
        });
      changed({ drag: true });
    },
    dragEnd() {
      if (destroyed) return;
      markDirty();
      changed();
      refreshMovedGround();
    },
  };

  // ------------------------------------------------------------- buildings --
  /**
   * The pull box: the screen centre, a span from the camera's height. The
   * widest box is the settings' own `pull.maxSpanFt`, turned into degrees at
   * this latitude — never a cap written into this file.
   */
  function pullBox() {
    let centre = null;
    try {
      centre = pickTerrainLonLat(
        viewer,
        0.5,
        0.5,
        undefined,
        groundHint() || 0,
      );
    } catch {
      centre = null;
    }
    if (!centre || !Number.isFinite(centre.lon)) return null;
    let height = 0;
    try {
      const carto = viewer?.camera?.positionCartographic;
      // Height above the site's ground, not above the ellipsoid.
      if (carto && Number.isFinite(carto.height))
        height = carto.height - (groundHint() || 0);
    } catch {
      height = 0;
    }
    return pullBoxAround(
      centre,
      Math.max(height, metrics.minPullM),
      metrics.maxSpanM * 2,
    );
  }

  async function pullBuildings() {
    if (!state.design || state.pendingPull) return;
    if (!client) return;
    const box = pullBox();
    if (!box) {
      status(t('Point the map at the site first'), 'warn');
      return;
    }
    state.pendingPull = true;
    const token = designToken;
    status(t('Looking up buildings…'), 'info');
    try {
      const answer = await client.buildings(box);
      // New or Open during the lookup: these buildings belong to a design
      // that is no longer on screen.
      if (destroyed || !state.design || token !== designToken) return;
      const known = new Set(
        state.design.buildings.map((b) => b.sourceId).filter(Boolean),
      );
      let added = 0;
      for (const item of (answer?.buildings ?? []).slice(
        0,
        metrics.maxBuildings,
      )) {
        const ring = Array.isArray(item?.ring) ? item.ring : [];
        if (ring.length < 3 || (item.sourceId && known.has(item.sourceId)))
          continue;
        // The design's own building cap (model.js MAX_BUILDINGS), not a number
        // repeated here: the store refuses a design over it.
        if (state.design.buildings.length >= MAX_BUILDINGS) break;
        const building = addBuilding(ring, {
          origin: 'pulled',
          sourceId: item.sourceId ?? null,
          // A zero height is no wall at all: use the default instead.
          wallHeightM: item.heightM > 0 ? item.heightM : undefined,
          sourceHeightM: item.heightM,
          heightMethod: item.heightMethod ?? null,
          groundM: item.groundElevM,
        });
        if (building) added += 1;
      }
      if (added > 0) changed();
      status(
        added
          ? t('{count} buildings pulled', { count: String(added) })
          : t('No new buildings in this view'),
        added ? 'info' : '',
      );
    } catch (error) {
      if (destroyed) return;
      if (error?.code === 'no-identity') {
        // A pull needs an identity (the server refuses an anonymous one), so a
        // refused pull is the library being off: the same note and the same
        // disabled buttons as any other library-off action.
        state.library = false;
        paint();
        libraryReady();
        return;
      }
      status(
        error?.code === 'buildings-unavailable'
          ? t('Buildings are unavailable right now')
          : t('The buildings could not be read'),
        'bad',
      );
    } finally {
      state.pendingPull = false;
    }
  }

  // -------------------------------------------------------------- library --
  function libraryReady() {
    if (state.library !== false) return true;
    status(t('Sign in to save designs to your library.'), 'warn');
    return false;
  }

  /**
   * A two-click confirmation, keyed on the action *and* the design it is for:
   * "delete" then "delete d2" is not a confirmation of anything.
   */
  const confirmKey = (action, target) => `${action}:${target ?? ''}`;

  function confirmThen(key, question, run) {
    if (state.confirm !== key) {
      state.confirm = key;
      status(question, 'warn');
      return false;
    }
    state.confirm = null;
    run();
    return true;
  }

  async function refreshDesigns() {
    if (!client || state.library === false) return;
    try {
      const answer = await client.list();
      if (destroyed) return;
      state.designs = Array.isArray(answer?.designs) ? answer.designs : [];
    } catch {
      state.designs = [];
    }
    if (started) paintDesigns();
  }

  async function save() {
    if (!state.design || state.busy || !libraryReady()) return;
    state.busy = true;
    // The design this click is about, and the design that is on screen when
    // the answer comes back. New or Open during the save makes them differ,
    // and then the answer belongs to a design nobody is looking at.
    const design = state.design;
    const token = designToken;
    // Edits made while the request is in flight are NOT in the saved copy, so
    // the design is only clean again if nothing changed since this line.
    const startedEdits = edits;
    const current = () =>
      !destroyed && token === designToken && state.design === design;
    const name = (ui.name?.value ?? design.name ?? '').slice(0, 120);
    design.name = name;
    try {
      if (design.id) {
        await client.save(design.id, design, name);
      } else {
        const answer = await client.create(name, design);
        const id = answer?.meta?.id ?? answer?.id ?? null;
        if (id && current()) design.id = String(id);
      }
      if (destroyed) return;
      if (current()) {
        // Dirty is cleared only for the copy that was sent: an edit during the
        // save leaves it set, so the next New or Open still confirms.
        if (edits === startedEdits) state.dirty = false;
        status(t('Design saved'), 'info');
      }
    } catch (error) {
      if (destroyed) return;
      status(
        error?.code === 'no-identity'
          ? t('Sign in to save designs to your library.')
          : error?.code === 'name-required'
            ? t('Give the design a name first')
            : t('The design could not be saved'),
        'bad',
      );
    } finally {
      state.busy = false;
      // Whatever became current meanwhile, the library list is refreshed.
      await refreshDesigns();
    }
  }

  function discardAnd(run) {
    setMode('idle');
    state.draft = [];
    run();
  }

  function newDesign() {
    if (!state.design) return;
    // Named so it cannot shadow start(): the confirmed path used to run the
    // new design twice, once from confirmThen and once from the check below.
    const beginNew = () => {
      setDesign(emptyDesign(state.settings ?? {}));
      state.confirm = null;
      status(t('New design'), 'info');
    };
    if (!state.dirty) {
      beginNew();
      return;
    }
    confirmThen(
      confirmKey('new', state.design.id),
      t('Click New again to discard this design.'),
      beginNew,
    );
  }

  async function openDesign() {
    const id = ui.designs?.value;
    if (!id || !client || state.busy) return;
    const run = async () => {
      const token = designToken;
      state.busy = true;
      try {
        const answer = await client.open(id);
        // A design opened while the request was in flight is the one the
        // owner is working on: this answer is not it.
        if (destroyed || token !== designToken) return;
        let design = null;
        try {
          design = readDesign(answer?.design, state.settings ?? {});
        } catch (error) {
          status(
            error instanceof DesignError
              ? t('That design could not be read')
              : t('That design could not be read'),
            'bad',
          );
          return;
        }
        design.id = String(answer?.meta?.id ?? id);
        discardAnd(() => setDesign(design));
        flyToAnchor(viewer, design?.anchor, { settings: state.settings });
        status(t('Design opened'), 'info');
      } catch {
        if (!destroyed) status(t('That design could not be opened'), 'bad');
      } finally {
        state.busy = false;
      }
    };
    if (
      state.dirty &&
      !confirmThen(
        confirmKey('open', id),
        t('Click Open again to discard this design.'),
        () => void run(),
      )
    )
      return;
    if (!state.dirty) await run();
  }

  async function deleteDesign() {
    const id = ui.designs?.value;
    if (!id || !client || state.busy || !libraryReady()) return;
    const run = async () => {
      state.busy = true;
      try {
        await client.remove(id);
        if (state.design?.id === id) state.design.id = null;
        status(t('Design deleted'), 'info');
        await refreshDesigns();
      } catch {
        if (!destroyed) status(t('That design could not be deleted'), 'bad');
      } finally {
        state.busy = false;
      }
    };
    if (
      !confirmThen(
        confirmKey('delete', id),
        t('Click Delete again to remove this design.'),
        () => void run(),
      )
    )
      return;
  }

  // ---------------------------------------------------------------- startup --
  function fillModelOptions() {
    if (!ui.model) return;
    const models = state.cameras?.models ?? [];
    ui.model.textContent = '';
    for (const model of models) {
      const option = doc.createElement('option');
      option.value = model.id;
      option.textContent = model.name;
      ui.model.append(option);
    }
    if (models.some((model) => model.id === metrics.modelId))
      ui.model.value = metrics.modelId;
  }

  function start() {
    if (started || destroyed) return;
    build();
    if (!state.design) state.design = emptyDesign(state.settings ?? {});
    if (!client) client = createSiteDesignClient({ fetchImpl });
    // The ground under a footprint or a camera comes from the globe's terrain
    // (ground.js). Without it every drawing is placed at the ellipsoid, which
    // on ground 800 m up leaves the whole design buried and invisible.
    if (!groundLookup) groundLookup = createGroundLookup({ viewer });
    // The layer needs the same known-ground hint the pointer does: a building
    // whose terrain has not answered is drawn on the neighbours' ground, not
    // at the ellipsoid under it.
    if (!layer)
      layer = createSiteDesignLayer({ viewer, groundHintM: groundHint });
    if (!tools)
      tools = createSiteDesignTools({
        viewer,
        layer,
        // A getter, not a value: the tools are built before loadConfig resolves,
        // so an owner's handlePx override arrives afterwards.
        handlePx: () => metrics.handlePx,
        groundHintM: groundHint,
        on,
      });
    if (state.cameras) fillModelOptions();
    paint();
    recompute();
    schedule();
    void loadConfig();
  }

  async function loadConfig() {
    if (!client) return;
    try {
      if (!state.settings || !state.cameras) {
        const answer = await client.config();
        if (destroyed) return;
        try {
          state.settings = validateSettings(answer?.settings ?? {});
          state.cameras = validateCatalog(answer?.cameras ?? {});
        } catch {
          status(t('The site design settings could not be read'), 'bad');
        }
        metrics = metricsOf(state.settings ?? {});
        fillModelOptions();
        if (
          state.design &&
          !state.design.cameras.length &&
          !state.design.buildings.length
        )
          state.design = {
            ...emptyDesign(state.settings ?? {}),
            id: state.design.id ?? undefined,
          };
      }
      const me = await client.me();
      if (destroyed) return;
      state.library = me?.library === true;
      if (state.library) await refreshDesigns();
      else state.designs = [];
    } catch {
      if (!destroyed)
        status(t('The site design service is unavailable'), 'bad');
    }
    if (destroyed) return;
    paint();
    recompute();
    schedule();
  }

  // ------------------------------------------------------------ card state --
  // The rail's own collapse button is the launcher: expanding the card starts
  // the panel (its first fetch included), collapsing it puts the tools down.
  // Drawings already on the globe stay.
  function syncOpenToCard() {
    if (destroyed) return;
    const expanded = !panel.classList.contains('collapsed');
    if (expanded) {
      if (!started) start();
      return;
    }
    if (state.mode !== 'idle') setMode('idle');
    state.draft = [];
    state.confirm = null;
    schedule();
  }
  const onEntry = () => queueMicrotask(syncOpenToCard);
  entry?.addEventListener('click', onEntry);
  const cardObserver =
    typeof globalThis.MutationObserver === 'function'
      ? new globalThis.MutationObserver(syncOpenToCard)
      : null;
  cardObserver?.observe(panel, {
    attributes: true,
    attributeFilter: ['class'],
  });

  // A card that is already open when this runs (a stored layout) starts now;
  // a collapsed one waits for its first expand.
  if (!panel.classList.contains('collapsed')) syncOpenToCard();

  const handle = {
    open() {
      if (started) return;
      if (panel.classList.contains('collapsed')) entry?.click?.();
      if (!started) start();
    },
    isOpen: () => started,
    isDirty: () => state.dirty,
    mode: () => state.mode,
    getDesign: () => state.design,
    setDesign(raw) {
      let design = raw;
      try {
        design = readDesign(raw, state.settings ?? {});
      } catch {
        return false;
      }
      setDesign(design);
      return true;
    },
    placeCamera,
    pullBuildings,
    save,
    newDesign,
    openDesign,
    deleteDesign,
    setView(key, value) {
      if (!state.design) return false;
      if (!['coverage', 'bands', 'volumes', 'names'].includes(key))
        return false;
      state.design.view = { ...state.design.view, [key]: value === true };
      markDirty();
      if (started) paint();
      schedule();
      return true;
    },
    selected: () => state.selected,
    coverages: () => state.coverages,
    on,
    destroy() {
      if (destroyed) return;
      destroyed = true;
      if (
        frame !== null &&
        typeof globalThis.cancelAnimationFrame === 'function'
      )
        globalThis.cancelAnimationFrame(frame);
      frame = null;
      entry?.removeEventListener('click', onEntry);
      cardObserver?.disconnect();
      try {
        tools?.destroy?.();
      } catch {
        // Already gone.
      }
      try {
        layer?.destroy?.();
      } catch {
        // Already gone.
      }
      body.replaceChildren?.();
      state.coverages.clear();
    },
  };
  return handle;
}
