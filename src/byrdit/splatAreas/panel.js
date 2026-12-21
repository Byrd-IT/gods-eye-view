/**
 * "Splat build areas": a section of the Map layers card where the owner
 * marks the places he wants a splat built from. Draw a box or a free shape
 * (the Drone Flight Plan's own box drag, polygon and corner tools), see its
 * size in acres while drawing, name it and save it to the server's area store
 * (server/byrdit/splatAreas). Saved areas are listed with name, acres, date
 * and who saved them; each can be shown or hidden, flown to, renamed,
 * reshaped or deleted (after a confirm step).
 *
 * Saving only stores the area. Nothing here starts, queues or asks for a
 * build. No request is made until the section is opened.
 */
import { t } from '../../i18n/index.js';
import { initImageryBoxTool } from '../../ui/imageryBoxTool.js';
import { createImageryBoxPreview } from '../../layers/recentImagery/rendering.js';
import { initPolygonTool } from '../dronePlan/polygonTool.js';
import { initAreaEditTool } from '../dronePlan/areaEditTool.js';
import { createSplatAreasClient } from './client.js';
import { createSplatAreasLayer } from './layer.js';
import { ACCOUNT_SITE } from '../siteAlias.js';
import { registerCleanViewHider } from '../viewCapture/cleanView.js';

/** Panels attached so far: each registers its clean-view hider apart. */
let splatAreaPanels = 0;
import {
  MAX_ACRES,
  MAX_NAME_LENGTH,
  defaultAreaName,
  editInput,
  formatAcres,
  formatSavedDate,
  ringAcres,
  ringBounds,
  shapeFromBox,
  shapeFromEdit,
  shapeFromRing,
  validateAreaBox,
} from './geometry.js';

export const SECTION_CLASS = 'gev-splat-areas';
export const BOX_OWNER = 'splat-areas-box';
export const POLYGON_OWNER = 'splat-areas-polygon';
export const EDIT_OWNER = 'splat-areas-edit';
/** Areas under this size (acres) are refused before the server is asked. */
export const MIN_ACRES = 0.01;

/** The person-facing text for a server or client error code. */
export function errorText(code) {
  switch (code) {
    case 'no-identity':
      return t('Sign in through {site} to save build areas', {
        site: ACCOUNT_SITE,
      });
    case 'forbidden':
      return t('Only the person who saved an area can change it');
    case 'too-small':
      return t('The area is too small');
    case 'too-large':
      return t('The area is too large (50,000 acres at most)');
    case 'too-many':
      return t('Too many build areas: delete some first');
    case 'not-found':
      return t('That area is gone. The list was reloaded');
    case 'offline':
      return t('The server could not be reached');
    default:
      return t('The change could not be saved');
  }
}

/**
 * @param {{ viewer: object, sceneViewer?: object, container: object,
 *   doc?: object, fetchImpl?: typeof fetch, client?: object,
 *   makeLayer?: Function, makeBoxTool?: Function, makePolygonTool?: Function,
 *   makeEditTool?: Function, makeBoxPreview?: Function,
 *   locale?: string }} deps
 *   `viewer` is the Cesium viewer (polygon and corner tools), `sceneViewer`
 *   the scene object the box drag and the draw ports hang off (defaults to
 *   `viewer`).
 * @returns {() => void} detach
 */
export function attachSplatAreasPanel({
  viewer,
  sceneViewer = viewer,
  container,
  doc = container?.ownerDocument,
  fetchImpl = globalThis.fetch,
  client = createSplatAreasClient({ fetchImpl }),
  makeLayer = createSplatAreasLayer,
  makeBoxTool = initImageryBoxTool,
  makePolygonTool = initPolygonTool,
  makeEditTool = initAreaEditTool,
  makeBoxPreview = createImageryBoxPreview,
  locale,
}) {
  if (!container || !doc) return () => {};
  let shown = false;
  let detached = false;
  let loadEpoch = 0;
  /** @type {{areas: boolean, user?: string, admin?: boolean}|null} */
  let me = null;
  /** @type {object[]} */
  let areas = [];
  const hidden = new Set();
  /** @type {{shape: object, acres: number}|null} */
  let draft = null;
  /** 'box' | 'polygon' | null */
  let drawing = null;
  /** Corners of the shape being drawn (polygon), for the acres readout. */
  let liveRing = null;
  let liveAcres = null;
  let editing = null;
  let renaming = null;
  let confirming = null;
  let busy = false;
  let layer = null;
  let boxTool = null;
  let polygonTool = null;
  let editTool = null;

  // ------------------------------------------------------------------ DOM --
  const section = doc.createElement('section');
  section.className = SECTION_CLASS;
  function el(tag, text, parent = section, className = '') {
    const node = doc.createElement(tag);
    if (text) node.textContent = text;
    if (className) node.className = className;
    parent.append(node);
    return node;
  }
  function button(text, parent, onClick, className = '') {
    const node = el(
      'button',
      text,
      parent,
      className ? `data-toggle-chip ${className}` : 'data-toggle-chip',
    );
    node.type = 'button';
    node.addEventListener('click', (event) => {
      event?.preventDefault?.();
      onClick();
    });
    return node;
  }
  el('h3', t('Splat build areas'));
  el(
    'p',
    t(
      'Mark where you want a splat built. Saving an area never starts a build.',
    ),
    section,
    'gev-splat-areas-hint',
  );
  const toggle = button(t('Show build areas'), section, () =>
    shown ? hide() : show(),
  );
  toggle.setAttribute('aria-pressed', 'false');
  const controls = el('div', '', section, 'gev-splat-areas-controls');
  controls.hidden = true;
  const signIn = el(
    'p',
    t('Sign in through {site} to save build areas', { site: ACCOUNT_SITE }),
    controls,
    'gev-splat-areas-signin',
  );
  signIn.hidden = true;
  const drawRow = el('div', '', controls, 'gev-splat-areas-row');
  const drawBox = button(t('Draw box'), drawRow, () => startBox());
  const drawShape = button(t('Draw shape'), drawRow, () => startPolygon());
  const drawingRow = el('div', '', controls, 'gev-splat-areas-row');
  const finishShape = button(t('Finish shape'), drawingRow, () =>
    polygonTool?.finish(),
  );
  const undoCorner = button(t('Undo corner'), drawingRow, () =>
    polygonTool?.undo(),
  );
  button(t('Cancel'), drawingRow, () => cancelDrawing());
  drawingRow.hidden = true;
  const live = el('p', '', controls, 'gev-splat-areas-live');
  live.setAttribute('role', 'status');
  live.setAttribute('aria-live', 'polite');
  const draftBox = el('div', '', controls, 'gev-splat-areas-draft');
  const nameLabel = el('label', t('Area name'), draftBox);
  const nameInput = el('input', '', nameLabel, 'gev-field gev-field--compact');
  nameInput.type = 'text';
  nameInput.maxLength = MAX_NAME_LENGTH;
  nameInput.setAttribute('maxlength', String(MAX_NAME_LENGTH));
  nameInput.addEventListener('keydown', (event) => {
    if (event?.key === 'Enter') {
      event.preventDefault?.();
      saveDraft();
    }
  });
  const saveButton = button(t('Save area'), draftBox, () => saveDraft());
  button(t('Discard'), draftBox, () => discardDraft());
  draftBox.hidden = true;
  const editRow = el('div', '', controls, 'gev-splat-areas-row');
  const removeCorner = button(t('Remove corner'), editRow, () =>
    editTool?.removeSelectedCorner(),
  );
  button(t('Done editing'), editRow, () => editTool?.cancel('done'));
  editRow.hidden = true;
  const status = el('p', '', controls, 'gev-splat-areas-status');
  status.setAttribute('role', 'status');
  status.setAttribute('aria-live', 'polite');
  const list = el('ul', '', controls, 'gev-splat-areas-list');
  const empty = el(
    'p',
    t('No build areas saved yet'),
    controls,
    'gev-splat-areas-empty',
  );
  empty.hidden = true;
  container.append(section);

  const say = (text, tone = '') => {
    status.textContent = text;
    if (tone) status.setAttribute('data-tone', tone);
    else status.removeAttribute('data-tone');
  };
  const canWrite = () => me?.areas === true;
  const mayChange = (area) =>
    canWrite() && (me.admin === true || area?.author === me.user);
  const acresText = (acres) =>
    t('{acres} acres', { acres: formatAcres(acres, locale) });

  // ------------------------------------------------------------ the map --
  function ensureLayer() {
    if (layer || detached) return layer;
    try {
      layer = makeLayer({ viewer: sceneViewer });
    } catch {
      layer = null;
      say(t('Build areas cannot be drawn on this map'), 'warn');
    }
    return layer;
  }
  function redraw() {
    if (!shown) return;
    const on = ensureLayer();
    if (!on) return;
    // The area being reshaped is drawn by the corner tool, not twice.
    const visible = areas.filter((a) => !hidden.has(a.id) && a.id !== editing);
    const ring =
      draft?.shape?.ring ?? (drawing === 'polygon' ? liveRing : null);
    try {
      on.show(visible, { draft: ring && ring.length >= 2 ? ring : null });
    } catch {
      say(t('Build areas cannot be drawn on this map'), 'warn');
    }
  }

  // -------------------------------------------------------------- tools --
  function ensureBoxTool() {
    if (boxTool || detached) return boxTool;
    boxTool = makeBoxTool({
      viewer: sceneViewer,
      owner: BOX_OWNER,
      bodyClass: 'gev-drone-box',
      documentRef: doc,
      validate: validateAreaBox,
      shorterArc: true,
      keepActiveOnInvalid: true,
      // The Recent Imagery drag preview, plus the acres while dragging.
      createPreview: (scene, dragBox) => {
        const inner = makeBoxPreview(scene, dragBox);
        return {
          setVisible(on) {
            inner.setVisible(on);
            if (!on) showLive(null);
          },
          changed() {
            inner.changed();
            const box = dragBox();
            showLive(box ? ringAcres(shapeFromBox(box).ring) : null);
          },
          destroy: () => inner.destroy(),
        };
      },
      onBox: (box) => acceptDraft(shapeFromBox(box)),
      onCancel: (reason, message) => {
        if (message) say(t(message), 'warn');
        else if (reason === 'escape') say(t('Drawing cancelled'));
      },
      onActive: (active) => {
        drawing = active ? 'box' : drawing === 'box' ? null : drawing;
        if (active) say(t('Press on the map and drag a box'), 'info');
        sync();
      },
    });
    return boxTool;
  }
  function ensurePolygonTool() {
    if (polygonTool || detached) return polygonTool;
    polygonTool = makePolygonTool({
      viewer,
      owner: POLYGON_OWNER,
      documentRef: doc,
      reportRing: true,
      onRing: (ring) => {
        const shape = shapeFromRing(ring);
        // The same side limits as a box (the corner editor checks them too).
        const checked = validateAreaBox(ringBounds(shape.ring) ?? {});
        if (!checked.ok) {
          say(
            checked.reason === 'degenerate'
              ? errorText('too-small')
              : t(checked.message),
            'warn',
          );
          return false;
        }
        acceptDraft(shape);
        return true;
      },
      onCancel: (reason) => {
        if (reason === 'escape') say(t('Drawing cancelled'));
        else if (reason === 'sky')
          say(t('Click on the ground, not the sky'), 'warn');
        else if (reason === 'pointer-busy')
          say(t('Another tool is using the pointer. Close it first'), 'warn');
      },
      onActive: (active) => {
        if (active) {
          drawing = 'polygon';
          say(
            t(
              'Click corners on the map. Click the first dot, press Enter or use Finish shape to close.',
            ),
            'info',
          );
        } else if (drawing === 'polygon') {
          drawing = null;
        }
        liveRing = null;
        showLive(null);
        sync();
        redraw();
      },
      onChange: (state) => {
        liveRing = Array.isArray(state?.ring) ? state.ring : null;
        showLive(liveRing && liveRing.length >= 3 ? ringAcres(liveRing) : null);
        finishShape.disabled = !state?.canFinish;
        undoCorner.disabled = !state?.count;
        redraw();
      },
    });
    return polygonTool;
  }
  function ensureEditTool() {
    if (editTool || detached) return editTool;
    editTool = makeEditTool({
      viewer,
      owner: EDIT_OWNER,
      documentRef: doc,
      onCommit: (id, shape) => commitEdit(id, shape),
      // The editor checks with the drone plan's limits (the same sizes) but
      // words them for flying; say them as build-area limits instead.
      onReject: (message, reason) =>
        say(
          reason === 'too-large'
            ? t('Box is too big for a build area (3 km a side at most)')
            : reason === 'degenerate'
              ? errorText('too-small')
              : t(message),
          'warn',
        ),
      onChange: () => sync(),
      onActive: (active) => {
        if (active) {
          say(
            t(
              'Drag a corner to reshape, the middle dot to move the area. Click a small dot to add a corner. Esc finishes.',
            ),
            'info',
          );
        }
      },
      onExit: () => {
        editing = null;
        say('');
        sync();
        redraw();
      },
    });
    return editTool;
  }

  function showLive(acres) {
    liveAcres = Number.isFinite(acres) ? acres : null;
    live.textContent = liveAcres === null ? '' : acresText(liveAcres);
  }

  function stopTools() {
    if (boxTool?.isActive()) boxTool.cancel('switch');
    if (polygonTool?.isActive()) polygonTool.cancel('switch');
    if (editTool?.isActive()) editTool.cancel('switch');
  }

  function startBox() {
    if (!canWrite() || busy) return;
    stopTools();
    const tool = ensureBoxTool();
    if (!tool?.start()) say(t('Drawing is not available here'), 'warn');
  }
  function startPolygon() {
    if (!canWrite() || busy) return;
    stopTools();
    const tool = ensurePolygonTool();
    if (!tool?.start()) say(t('Drawing is not available here'), 'warn');
  }
  function cancelDrawing() {
    if (boxTool?.isActive()) boxTool.cancel('escape');
    if (polygonTool?.isActive()) polygonTool.cancel('escape');
    drawing = null;
    liveRing = null;
    showLive(null);
    sync();
    redraw();
  }

  // -------------------------------------------------------------- draft --
  function acceptDraft(shape) {
    const acres = ringAcres(shape.ring);
    if (acres < MIN_ACRES) {
      say(errorText('too-small'), 'warn');
      return;
    }
    draft = { shape, acres };
    drawing = null;
    liveRing = null;
    showLive(null);
    nameInput.value = defaultAreaName(areas, t('Area {n}'));
    say(
      t('{acres} acres drawn. Name it and save', {
        acres: formatAcres(acres, locale),
      }),
      'info',
    );
    sync();
    redraw();
    nameInput.focus?.();
  }
  function discardDraft() {
    draft = null;
    say('');
    sync();
    redraw();
  }
  async function saveDraft() {
    if (!draft || busy || !canWrite()) return;
    const name =
      String(nameInput.value ?? '')
        .trim()
        .slice(0, MAX_NAME_LENGTH) || defaultAreaName(areas, t('Area {n}'));
    busy = true;
    sync();
    say(t('Saving...'));
    try {
      const area = await client.create({ name, shape: draft.shape });
      if (detached) return;
      if (area?.id) {
        areas = [area, ...areas.filter((a) => a.id !== area.id)];
        hidden.delete(area.id);
      }
      draft = null;
      say(t('Saved {name}', { name: area?.name ?? name }), 'ok');
    } catch (error) {
      if (detached) return;
      say(errorText(error?.code), 'warn');
    } finally {
      busy = false;
    }
    sync();
    redraw();
  }

  // -------------------------------------------------------------- edits --
  function startEdit(area) {
    if (!mayChange(area) || busy) return;
    stopTools();
    hidden.delete(area.id);
    const tool = ensureEditTool();
    editing = area.id;
    if (!tool?.start(editInput(area))) {
      editing = null;
      say(t('Another tool is using the pointer. Close it first'), 'warn');
    }
    sync();
    redraw();
  }
  function commitEdit(id, editedShape) {
    const area = areas.find((a) => a.id === id);
    const shape = shapeFromEdit(editedShape);
    if (!area || !shape) return false;
    // One save at a time: a reshape while the last one is still being
    // saved is refused (the tool puts the shape back) instead of racing it.
    if (busy) {
      say(t('Saving...'));
      return false;
    }
    const acres = ringAcres(shape.ring);
    if (acres < MIN_ACRES || acres > MAX_ACRES) {
      say(errorText(acres < MIN_ACRES ? 'too-small' : 'too-large'), 'warn');
      return false;
    }
    const before = area;
    // Shown at once; the server's copy replaces it when it answers.
    areas = areas.map((a) =>
      a.id === id
        ? { ...a, shape: { ...shape, kind: a.shape.kind }, acres }
        : a,
    );
    busy = true;
    sync();
    client
      .update(id, { shape: { ...shape, kind: before.shape.kind } })
      .finally(() => {
        busy = false;
      })
      .then((saved) => {
        if (detached) return;
        if (saved?.id === id)
          areas = areas.map((a) => (a.id === id ? saved : a));
        say(t('Saved {name}', { name: saved?.name ?? before.name }), 'ok');
        sync();
        redraw();
      })
      .catch((error) => {
        if (detached) return;
        areas = areas.map((a) => (a.id === id ? before : a));
        say(errorText(error?.code), 'warn');
        // Put the corner tool back on the stored shape.
        if (editTool?.isActive() && editing === id)
          editTool.start(editInput(before));
        sync();
        redraw();
        if (error?.code === 'not-found') reload();
      });
    return true;
  }
  async function rename(area, value) {
    const name = String(value ?? '')
      .trim()
      .slice(0, MAX_NAME_LENGTH);
    if (!name || busy) return;
    if (name === area.name) {
      renaming = null;
      sync();
      return;
    }
    busy = true;
    sync();
    try {
      const saved = await client.update(area.id, { name });
      if (detached) return;
      areas = areas.map((a) => (a.id === area.id ? saved : a));
      renaming = null;
      say(t('Saved {name}', { name: saved?.name ?? name }), 'ok');
    } catch (error) {
      if (detached) return;
      say(errorText(error?.code), 'warn');
      if (error?.code === 'not-found') reload();
    } finally {
      busy = false;
    }
    sync();
  }
  async function remove(area) {
    if (busy) return;
    busy = true;
    sync();
    try {
      await client.remove(area.id);
      if (detached) return;
      if (editing === area.id) editTool?.cancel('done');
      areas = areas.filter((a) => a.id !== area.id);
      hidden.delete(area.id);
      confirming = null;
      say(t('Deleted {name}', { name: area.name }), 'ok');
    } catch (error) {
      if (detached) return;
      say(errorText(error?.code), 'warn');
      if (error?.code === 'not-found') reload();
    } finally {
      busy = false;
    }
    sync();
    redraw();
  }

  // --------------------------------------------------------------- list --
  function renderRow(area) {
    const item = doc.createElement('li');
    item.className = 'gev-splat-areas-item';
    item.setAttribute('data-area-id', area.id);
    const top = el('div', '', item, 'gev-splat-areas-item-top');
    const showLabel = el('label', '', top, 'gev-splat-areas-show');
    const check = el('input', '', showLabel);
    check.type = 'checkbox';
    check.checked = !hidden.has(area.id);
    check.setAttribute(
      'aria-label',
      t('Show {name} on the map', { name: area.name }),
    );
    check.addEventListener('change', () => {
      if (check.checked) hidden.delete(area.id);
      else hidden.add(area.id);
      redraw();
    });
    el('span', area.name, showLabel, 'gev-splat-areas-name');
    const bits = [
      acresText(area.acres),
      formatSavedDate(area.created_at, locale),
      area.author ?? '',
    ].filter(Boolean);
    el('div', bits.join(' · '), item, 'gev-splat-areas-meta');
    const actions = el('div', '', item, 'gev-splat-areas-actions');
    button(t('Fly to'), actions, () => {
      hidden.delete(area.id);
      check.checked = true;
      redraw();
      if (!layer?.flyTo(area.shape?.ring))
        say(t('Build areas cannot be drawn on this map'), 'warn');
    });
    if (mayChange(area)) {
      button(t('Rename'), actions, () => {
        renaming = area.id;
        confirming = null;
        sync();
      });
      const edit = button(t('Edit corners'), actions, () =>
        editing === area.id ? editTool?.cancel('done') : startEdit(area),
      );
      edit.setAttribute('aria-pressed', String(editing === area.id));
      button(t('Delete'), actions, () => {
        confirming = area.id;
        renaming = null;
        sync();
      });
    }
    if (renaming === area.id) {
      const form = el('div', '', item, 'gev-splat-areas-rename');
      const input = el('input', '', form, 'gev-field gev-field--compact');
      input.type = 'text';
      input.value = area.name;
      input.maxLength = MAX_NAME_LENGTH;
      input.setAttribute('maxlength', String(MAX_NAME_LENGTH));
      input.setAttribute('aria-label', t('Area name'));
      input.addEventListener('keydown', (event) => {
        if (event?.key === 'Enter') {
          event.preventDefault?.();
          rename(area, input.value);
        } else if (event?.key === 'Escape') {
          renaming = null;
          sync();
        }
      });
      button(t('Save'), form, () => rename(area, input.value));
      button(t('Cancel'), form, () => {
        renaming = null;
        sync();
      });
    }
    if (confirming === area.id) {
      const ask = el('div', '', item, 'gev-splat-areas-confirm');
      ask.setAttribute('role', 'alert');
      el('p', t('Delete {name}?', { name: area.name }), ask);
      button(t('Yes, delete'), ask, () => remove(area), 'danger');
      button(t('Keep'), ask, () => {
        confirming = null;
        sync();
      });
    }
    return item;
  }

  function sync() {
    if (detached) return;
    toggle.textContent = shown ? t('Hide build areas') : t('Show build areas');
    toggle.setAttribute('aria-pressed', String(shown));
    controls.hidden = !shown;
    const ready = shown && me !== null;
    signIn.hidden = !(ready && !canWrite());
    drawRow.hidden = !ready || !canWrite();
    const drawingNow = drawing !== null;
    drawBox.disabled = busy;
    drawShape.disabled = busy;
    drawBox.setAttribute('aria-pressed', String(drawing === 'box'));
    drawShape.setAttribute('aria-pressed', String(drawing === 'polygon'));
    drawingRow.hidden = !drawingNow;
    finishShape.hidden = drawing !== 'polygon';
    undoCorner.hidden = drawing !== 'polygon';
    if (drawing !== 'polygon') {
      finishShape.disabled = true;
      undoCorner.disabled = true;
    }
    draftBox.hidden = !draft;
    saveButton.disabled = busy || !draft;
    editRow.hidden = editing === null;
    removeCorner.disabled = !editTool?.canRemoveCorner?.();
    list.replaceChildren(...(ready ? areas.map(renderRow) : []));
    empty.hidden = !(ready && canWrite() && areas.length === 0);
  }

  // -------------------------------------------------------- open / close --
  async function reload() {
    const epoch = ++loadEpoch;
    try {
      const who = await client.me();
      if (epoch !== loadEpoch || detached) return;
      me = who;
      areas = who.areas ? await client.list() : [];
      if (epoch !== loadEpoch || detached) return;
    } catch (error) {
      if (epoch !== loadEpoch || detached) return;
      me ??= { areas: false };
      say(
        error?.code === 'no-identity'
          ? errorText('no-identity')
          : t('The build areas could not be loaded'),
        'warn',
      );
    }
    sync();
    redraw();
  }
  function show() {
    if (shown || detached) return;
    shown = true;
    say(t('Loading...'));
    sync();
    reload().then(() => {
      if (status.textContent === t('Loading...')) say('');
    });
  }
  function hide() {
    if (!shown) return;
    stopTools();
    shown = false;
    drawing = null;
    editing = null;
    // Closing the section drops an unsaved area and any open rename or
    // delete question; they are not shown on the map once it is closed.
    draft = null;
    renaming = null;
    confirming = null;
    liveRing = null;
    showLive(null);
    loadEpoch += 1;
    layer?.destroy();
    layer = null;
    say('');
    sync();
  }

  sync();
  // A capture's clean copy shows the base map alone: the build areas drawn
  // here are hidden for that one grab (card t_640afb38).
  splatAreaPanels += 1;
  const unregisterCleanView = registerCleanViewHider(
    `splat-build-areas-${splatAreaPanels}`,
    () => layer?.hideForCapture?.() ?? null,
  );
  return function detach() {
    if (detached) return;
    unregisterCleanView();
    hide();
    detached = true;
    boxTool?.destroy?.();
    polygonTool?.destroy?.();
    editTool?.destroy?.();
    boxTool = polygonTool = editTool = null;
    section.remove();
  };
}
