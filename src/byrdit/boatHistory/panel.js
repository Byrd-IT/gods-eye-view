/**
 * The BOAT HISTORY card: a right-rail panel over the shared boat list and the
 * historical spot finder (see ./DESIGN.md).
 *
 * Three parts, top to bottom: the shared boats with this person's ticks, the
 * history form, and what the run found — a ranked spot list, the honest lines
 * about what the data can and cannot say, and the buttons that hand the spots
 * to the map, to a GPX file, or to the trip planner.
 *
 * Everything on the map goes through the page's file import: the spots and one
 * boat's track are one GeoJSON File, drawn by `draw(file)` and removed again
 * on the next run. Everything in the DOM is built with `textContent`, never
 * innerHTML, so no boat name or server string can become markup.
 *
 * Text is English: `src/byrdit/**` is exempt from the unmarked-text scan; the
 * card's title is translated in the rail's own template.
 */
import { createBoatsClient } from './client.js';
import { openBoatFinder } from './finder.js';
import { DEFAULTS, GULF_BBOX } from './spots.js';
import {
  gpxFileName,
  spotsToGeoJson,
  spotsToGpx,
  spotsToMarks,
} from './export.js';

export const PANEL_ID = 'boat-history-panel';
export const BODY_ID = 'boat-history-panel-body';

/** The name the drawn GeoJSON carries in the Import list. */
export const GEO_FILE_NAME = 'Boat-watch spots.geojson';

/** The event the trip planner hears when spots become boat-watch marks. */
export const WATCH_EVENT = 'gev:boat-watch-spots';

/** The window handle the trip planner reads `candidatesFor('boatWatch')` from. */
export const WATCH_HANDLE = '__gevBoatWatch';

/** Where a saved trip is posted (the planner branch's own API). */
export const TRIPS_URL = '/api/byrdit/trips';
/** Boats one history run may ask about (the server's limit). */
export const MAX_HISTORY_BOATS = 10;

/** How long ticks rest before the selection is saved. */
export const SELECT_DELAY_MS = 500;

/** The lines the card always states, whatever the run found. */
export const HONEST_LINES = Object.freeze([
  'Data covers US waters only before 2026-10-12',
  'Boats that report rarely or switch the transponder off show little',
  'No depth layer in GEV yet',
]);

const MMSI = /^\d{9}$/;
const TRIP_CODE = /^[a-z][a-z0-9_-]{0,40}$/;

const el = (doc, tag, parent, { text, cls, attrs } = {}) => {
  const node = doc.createElement(tag);
  if (text != null) node.textContent = text;
  if (cls) node.className = cls;
  for (const [key, value] of Object.entries(attrs ?? {})) {
    if (value == null) continue;
    node.setAttribute(key, value);
  }
  parent?.append(node);
  return node;
};

/** YYYY-MM-DD for a timestamp in ms. */
const isoDate = (ms) =>
  Number.isFinite(Number(ms))
    ? new Date(Number(ms)).toISOString().slice(0, 10)
    : '';

/** A number to `places` decimals, or '' when it is not finite. */
const fixed = (value, places) => {
  const number = Number(value);
  return Number.isFinite(number) ? number.toFixed(places) : '';
};

/** A minutes figure: 90 -> "1h 30m". */
export function hoursText(hours) {
  const number = Number(hours);
  if (!Number.isFinite(number)) return '';
  const minutes = Math.round(number * 60);
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  if (!h) return `${m}m`;
  return m ? `${h}h ${m}m` : `${h}h`;
}

/** A date input's value, `days` before `now`. */
export function dateDaysAgo(now, days) {
  return new Date(now.getTime() - days * 86_400_000).toISOString().slice(0, 10);
}

/** The trip name a run is offered under, and its GPX file name. */
export function defaultTripName(from, to) {
  return `Boat-watch spots ${from}-${to}`;
}

/**
 * The body `POST /history` takes, from the form's values.
 * `area` falls back to the Gulf when the map view is unknown.
 * @param {object} values
 * @param {() => number[]|null} viewRect
 * @returns {{ body: object, note: string }}
 */
export function historyBody(values, viewRect) {
  const band =
    values.mode === 'band'
      ? {
          mode: 'band',
          minKn: Number(values.minKn),
          maxKn: Number(values.maxKn),
        }
      : { mode: 'stopped', stopMaxKn: Number(values.stopMaxKn) };
  let area = { kind: 'gulf', bbox: [...GULF_BBOX] };
  let note = '';
  if (values.area === 'view') {
    const rect = typeof viewRect === 'function' ? viewRect() : null;
    if (
      Array.isArray(rect) &&
      rect.length === 4 &&
      rect.every(Number.isFinite)
    ) {
      area = { kind: 'view', bbox: rect.map(Number) };
    } else {
      note = 'Map view unknown - using the Gulf';
    }
  }
  const body = {
    mmsi: [...values.mmsi],
    from: values.from,
    to: values.to,
    band,
    minMinutes: Number(values.minMinutes),
    clusterNm: Number(values.clusterNm),
    homeNm: Number(values.homeNm),
    area,
  };
  if (values.trackMmsi) body.trackMmsi = values.trackMmsi;
  return { body, note };
}

/**
 * Wire the card. Returns null when the page has no card.
 * @param {{
 *   document?: Document,
 *   client?: object,
 *   draw?: ((file: File) => Promise<any>)|null,
 *   removeLayer?: ((id: string) => boolean)|null,
 *   flyTo?: ((spot: {lat: number, lon: number}) => boolean)|null,
 *   viewRect?: (() => number[]|null)|null,
 *   fetchImpl?: typeof fetch,
 * }} [deps]
 */
export function initBoatHistory({
  document: doc = globalThis.document,
  client = null,
  draw = null,
  removeLayer = null,
  flyTo = null,
  viewRect = null,
  fetchImpl = globalThis.fetch,
} = {}) {
  const body = doc?.getElementById?.(BODY_ID);
  if (!body || !doc?.createElement) return null;
  const win = doc.defaultView ?? globalThis;
  const boats = client ?? createBoatsClient({ fetchImpl });

  const now = new Date();
  const state = {
    me: { user: 'local', admin: false, directory: 'off' },
    boats: [],
    selected: new Set(),
    result: null,
    spots: [],
    spotCard: -1,
    drawnId: null,
    running: false,
    watch: null,
    values: {
      from: dateDaysAgo(now, 365),
      to: now.toISOString().slice(0, 10),
      mode: 'stopped',
      stopMaxKn: DEFAULTS.stopMaxKn,
      minKn: DEFAULTS.minKn,
      maxKn: DEFAULTS.maxKn,
      minMinutes: DEFAULTS.minMinutes,
      clusterNm: DEFAULTS.clusterNm,
      homeNm: DEFAULTS.homeNm,
      area: 'view',
      trackMmsi: '',
    },
    fields: {},
    subscribers: new Set(),
    finder: null,
  };
  body.textContent = '';

  const el_ = (tag, parent, options) => el(doc, tag, parent, options);

  /** A labelled number field. */
  function numberField(parent, { key, label, unit, step = 'any', min, max }) {
    const row = el_('label', parent, { cls: 'gev-bh-field' });
    el_('span', row, { text: label, cls: 'gev-bh-label' });
    const input = el_('input', row, {
      cls: 'gev-field gev-field--compact gev-bh-input',
      attrs: {
        type: 'number',
        step,
        inputmode: 'decimal',
        'data-bh-field': key,
        value: state.values[key] ?? '',
        ...(min === undefined ? {} : { min }),
        ...(max === undefined ? {} : { max }),
      },
    });
    input.addEventListener('input', () => {
      state.values[key] = input.value;
    });
    state.fields[key] = input;
    return input;
  }

  // ------------------------------------------------------- shared boats --
  const sharedSection = el_('section', body, { cls: 'gev-bh-section' });
  const sharedHead = el_('div', sharedSection, { cls: 'gev-bh-head' });
  el_('h3', sharedHead, {
    cls: 'data-layer-group-heading',
    text: 'Shared boats',
  });
  const findBtn = el_('button', sharedHead, {
    text: 'Find boats...',
    cls: 'gev-action-button gev-bh-btn',
    attrs: { type: 'button', 'data-bh-action': 'find' },
  });
  const sharedList = el_('div', sharedSection, { cls: 'gev-bh-boats' });
  const sharedStatus = el_('p', sharedSection, { cls: 'gev-bh-note' });

  // ------------------------------------------------------------ history --
  const historySection = el_('section', body, { cls: 'gev-bh-section' });
  el_('h3', historySection, {
    cls: 'data-layer-group-heading',
    text: 'History',
  });
  const rangeRow = el_('div', historySection, { cls: 'gev-bh-grid' });
  const fromRow = el_('label', rangeRow, { cls: 'gev-bh-field' });
  el_('span', fromRow, { text: 'From', cls: 'gev-bh-label' });
  const fromInput = el_('input', fromRow, {
    cls: 'gev-field gev-field--compact gev-bh-input',
    attrs: {
      type: 'date',
      'data-bh-field': 'from',
      value: state.values.from,
    },
  });
  fromInput.addEventListener('change', () => {
    state.values.from = fromInput.value;
  });
  state.fields.from = fromInput;
  const toRow = el_('label', rangeRow, { cls: 'gev-bh-field' });
  el_('span', toRow, { text: 'To', cls: 'gev-bh-label' });
  const toInput = el_('input', toRow, {
    cls: 'gev-field gev-field--compact gev-bh-input',
    attrs: {
      type: 'date',
      'data-bh-field': 'to',
      value: state.values.to,
    },
  });
  toInput.addEventListener('change', () => {
    state.values.to = toInput.value;
  });
  state.fields.to = toInput;

  const modeRow = el_('div', historySection, { cls: 'gev-bh-radios' });
  const modeStopped = el_('label', modeRow, {
    cls: 'ui-checkbox gev-bh-check',
  });
  const stoppedRadio = el_('input', modeStopped, {
    attrs: {
      type: 'radio',
      name: 'gev-bh-mode',
      value: 'stopped',
      'data-bh-mode': 'stopped',
    },
  });
  stoppedRadio.checked = true;
  el_('span', modeStopped, { text: 'Stopped' });
  const modeBand = el_('label', modeRow, { cls: 'ui-checkbox gev-bh-check' });
  const bandRadio = el_('input', modeBand, {
    attrs: {
      type: 'radio',
      name: 'gev-bh-mode',
      value: 'band',
      'data-bh-mode': 'band',
    },
  });
  el_('span', modeBand, { text: 'Speed band' });
  const onMode = (mode) => {
    state.values.mode = mode;
    stoppedRadio.checked = mode === 'stopped';
    bandRadio.checked = mode === 'band';
  };
  stoppedRadio.addEventListener('change', () => onMode('stopped'));
  bandRadio.addEventListener('change', () => onMode('band'));

  const bandRow = el_('div', historySection, { cls: 'gev-bh-grid' });
  numberField(bandRow, {
    key: 'stopMaxKn',
    label: 'Stopped max',
    unit: 'kn',
    step: '0.05',
    min: '0',
  });
  numberField(bandRow, {
    key: 'minKn',
    label: 'Band min',
    unit: 'kn',
    step: '0.5',
    min: '0',
  });
  numberField(bandRow, {
    key: 'maxKn',
    label: 'Band max',
    unit: 'kn',
    step: '0.5',
    min: '0',
  });

  const limitRow = el_('div', historySection, { cls: 'gev-bh-grid' });
  numberField(limitRow, {
    key: 'minMinutes',
    label: 'Minimum',
    unit: 'min',
    step: '1',
    min: '1',
  });
  numberField(limitRow, {
    key: 'clusterNm',
    label: 'Cluster radius',
    unit: 'nm',
    step: '0.02',
    min: '0.02',
  });
  numberField(limitRow, {
    key: 'homeNm',
    label: 'Harbour radius',
    unit: 'nm',
    step: '0.1',
    min: '0',
  });

  const areaRow = el_('div', historySection, { cls: 'gev-bh-radios' });
  el_('span', areaRow, { text: 'Area', cls: 'gev-bh-label' });
  const areaView = el_('label', areaRow, { cls: 'ui-checkbox gev-bh-check' });
  const viewRadio = el_('input', areaView, {
    attrs: {
      type: 'radio',
      name: 'gev-bh-area',
      value: 'view',
      'data-bh-area': 'view',
    },
  });
  viewRadio.checked = true;
  el_('span', areaView, { text: 'Map view' });
  const areaGulf = el_('label', areaRow, { cls: 'ui-checkbox gev-bh-check' });
  const gulfRadio = el_('input', areaGulf, {
    attrs: {
      type: 'radio',
      name: 'gev-bh-area',
      value: 'gulf',
      'data-bh-area': 'gulf',
    },
  });
  el_('span', areaGulf, { text: 'Gulf' });
  const onArea = (area) => {
    state.values.area = area;
    viewRadio.checked = area === 'view';
    gulfRadio.checked = area === 'gulf';
  };
  viewRadio.addEventListener('change', () => onArea('view'));
  gulfRadio.addEventListener('change', () => onArea('gulf'));

  const trackRow = el_('label', historySection, { cls: 'gev-bh-field' });
  el_('span', trackRow, { text: 'Track boat', cls: 'gev-bh-label' });
  const trackSelect = el_('select', trackRow, {
    cls: 'gev-field gev-field--compact gev-bh-input',
    attrs: { 'data-bh-field': 'trackMmsi' },
  });
  trackSelect.addEventListener('change', () => {
    state.values.trackMmsi = trackSelect.value;
  });
  state.fields.trackMmsi = trackSelect;

  const runRow = el_('div', historySection, { cls: 'gev-bh-actions' });
  const runBtn = el_('button', runRow, {
    text: 'Run',
    cls: 'gev-action-button ui-button--primary gev-bh-btn gev-bh-btn--primary',
    attrs: { type: 'button', 'data-bh-action': 'run' },
  });
  const mapNote = el_('p', historySection, {
    cls: 'gev-bh-note',
    attrs: { 'data-bh-map-note': '' },
  });

  // ------------------------------------------------------------ results --
  const resultSection = el_('section', body, { cls: 'gev-bh-section' });
  el_('h3', resultSection, { cls: 'data-layer-group-heading', text: 'Spots' });
  const boatLines = el_('div', resultSection, { cls: 'gev-bh-boat-lines' });
  const honestLines = el_('div', resultSection, { cls: 'gev-bh-honest' });
  const timingsLine = el_('p', resultSection, { cls: 'gev-bh-note' });
  const spotList = el_('div', resultSection, { cls: 'gev-bh-spots' });
  const spotCard = el_('div', resultSection, { cls: 'gev-bh-card' });
  spotCard.hidden = true;
  const resultActions = el_('div', resultSection, { cls: 'gev-bh-actions' });
  const marksBtn = el_('button', resultActions, {
    text: 'Use as marks',
    cls: 'gev-action-button gev-bh-btn',
    attrs: { type: 'button', 'data-bh-action': 'marks', disabled: '' },
  });
  const gpxBtn = el_('button', resultActions, {
    text: 'Download GPX',
    cls: 'gev-action-button gev-bh-btn',
    attrs: { type: 'button', 'data-bh-action': 'gpx', disabled: '' },
  });
  const saveBtn = el_('button', resultActions, {
    text: 'Save as trip',
    cls: 'gev-action-button gev-bh-btn',
    attrs: { type: 'button', 'data-bh-action': 'save', disabled: '' },
  });
  const statusLine = el_('p', body, {
    cls: 'gev-bh-status',
    attrs: { role: 'status' },
  });

  // --------------------------------------------------------- behaviour --
  function setStatus(text, tone = '') {
    statusLine.textContent = text;
    statusLine.dataset.tone = tone;
  }

  function setSharedStatus(text) {
    sharedStatus.textContent = text;
  }

  function boatName(mmsi) {
    return state.boats.find((boat) => boat.mmsi === mmsi)?.name || mmsi;
  }

  function boatNames() {
    return Object.fromEntries(
      state.boats.map((boat) => [boat.mmsi, boat.name || boat.mmsi]),
    );
  }

  function renderTrackOptions() {
    trackSelect.textContent = '';
    el_('option', trackSelect, { text: 'None', attrs: { value: '' } });
    for (const mmsi of [...state.selected].sort()) {
      el_('option', trackSelect, {
        text: `${boatName(mmsi)} (${mmsi})`,
        attrs: { value: mmsi },
      });
    }
    if (state.selected.has(state.values.trackMmsi)) {
      trackSelect.value = state.values.trackMmsi;
    } else {
      state.values.trackMmsi = '';
      trackSelect.value = '';
    }
  }

  function renderShared() {
    sharedList.textContent = '';
    if (!state.boats.length) {
      el_('p', sharedList, {
        text: 'No boats yet. Use Find boats... to add one.',
        cls: 'gev-bh-note',
      });
      renderTrackOptions();
      return;
    }
    for (const boat of state.boats) {
      const row = el_('div', sharedList, {
        cls: 'gev-bh-boat',
        attrs: { 'data-bh-boat': boat.mmsi },
      });
      const tick = el_('input', row, {
        cls: 'gev-bh-tick',
        attrs: {
          type: 'checkbox',
          'data-bh-tick': boat.mmsi,
          'aria-label': `Tick ${boat.name || boat.mmsi}`,
        },
      });
      tick.checked = state.selected.has(boat.mmsi);
      tick.addEventListener('change', () => {
        if (tick.checked) state.selected.add(boat.mmsi);
        else state.selected.delete(boat.mmsi);
        renderTrackOptions();
        scheduleSelectSave();
      });
      const text = el_('div', row, { cls: 'gev-bh-boat-text' });
      el_('span', text, {
        text: boat.name || boat.mmsi,
        cls: 'gev-bh-boat-name',
      });
      el_('span', text, {
        text: `${boat.mmsi} · added by ${boat.addedBy || 'unknown'} on ${String(boat.addedAt || '').slice(0, 10) || 'an unknown date'}`,
        cls: 'gev-bh-boat-meta',
      });
      if (boat.canRemove) {
        const remove = el_('button', row, {
          text: 'Remove',
          cls: 'gev-action-button gev-action-button--compact gev-bh-btn gev-bh-btn--quiet',
          attrs: { type: 'button', 'data-bh-remove': boat.mmsi },
        });
        remove.addEventListener('click', () => void removeBoat(boat.mmsi));
      }
    }
    renderTrackOptions();
  }

  let selectTimer = null;
  function scheduleSelectSave() {
    if (selectTimer != null) win.clearTimeout?.(selectTimer);
    selectTimer = win.setTimeout?.(() => {
      selectTimer = null;
      void saveSelection();
    }, SELECT_DELAY_MS);
  }

  /**
   * Save the ticks. Answers whether the server took them. With `previous`
   * (the ticks before this change) a refused save puts those back, so the
   * card and a voice caller never show a tick the server does not hold.
   */
  async function saveSelection(previous = null) {
    const mmsi = [...state.selected];
    try {
      const answer = await boats.select(mmsi);
      state.selected = new Set(answer.selected);
      setSharedStatus(`Ticks saved (${answer.selected.length})`);
      return true;
    } catch (error) {
      if (previous) {
        state.selected = new Set(previous);
        renderShared();
      }
      setSharedStatus(`Ticks not saved (${error?.code ?? 'error'})`);
      return false;
    }
  }

  /** Save a tick still waiting in the debounce, before anything re-reads. */
  async function flushSelection() {
    if (selectTimer == null) return;
    win.clearTimeout?.(selectTimer);
    selectTimer = null;
    await saveSelection();
  }

  async function removeBoat(mmsi) {
    try {
      await boats.remove(mmsi);
      state.boats = state.boats.filter((boat) => boat.mmsi !== mmsi);
      state.selected.delete(mmsi);
      renderShared();
      setSharedStatus(`Removed ${mmsi}`);
    } catch (error) {
      setSharedStatus(`Could not remove (${error?.code ?? 'error'})`);
    }
  }

  function onBoatAdded(boat) {
    if (!state.boats.some((row) => row.mmsi === boat.mmsi)) {
      state.boats = [...state.boats, boat];
      renderShared();
    }
    setSharedStatus(`Added ${boat.name || boat.mmsi}`);
  }

  function openFinder() {
    // A second press must not stack a second modal over the first: the one we
    // hold is closed (its overlay removed, its keys and timers dropped) first.
    state.finder?.destroy?.();
    state.finder = openBoatFinder({
      document: doc,
      client: boats,
      viewRect,
      onAdded: onBoatAdded,
    });
    return state.finder;
  }

  async function loadShared() {
    // A tick a person made in the last half second is saved first, so this
    // read (a voice refresh, say) cannot put the old ticks back over it.
    await flushSelection();
    try {
      const me = await boats.me();
      state.me = me;
      if (me.directory === 'off') {
        setSharedStatus('Boat history is not configured on this server');
      }
      const list = await boats.list();
      state.boats = list.boats;
      state.selected = new Set(list.selected);
      renderShared();
      if (me.directory === 'loading') {
        setSharedStatus(
          'Boat directory still loading — the history form works on what you add',
        );
      } else if (me.directory === 'unreadable') {
        setSharedStatus('Boat directory is not readable yet');
      }
      return list;
    } catch (error) {
      setSharedStatus(`Boat list unavailable (${error?.code ?? 'error'})`);
      return null;
    }
  }

  // ------------------------------------------------------------- history --
  function readValues() {
    return { ...state.values, mmsi: [...state.selected] };
  }

  function buildBody() {
    const values = readValues();
    if (!values.mmsi.length) {
      setStatus('Tick at least one boat in Shared boats', 'bad');
      return null;
    }
    if (values.mmsi.length > MAX_HISTORY_BOATS) {
      setStatus(
        `Tick at most ${MAX_HISTORY_BOATS} boats for one history run (${values.mmsi.length} ticked)`,
        'bad',
      );
      return null;
    }
    const { body, note } = historyBody(values, viewRect);
    mapNote.textContent = note;
    return body;
  }

  async function run() {
    if (state.running) return null;
    const request = buildBody();
    if (!request) return null;
    state.running = true;
    runBtn.disabled = true;
    runBtn.textContent = 'Searching...';
    setStatus('Searching history…');
    try {
      const answer = await boats.history(request);
      state.result = answer;
      state.spots = Array.isArray(answer.spots) ? answer.spots : [];
      state.spotCard = -1;
      renderResults();
      await drawResult();
      setStatus(
        state.drawFailed
          ? `${state.spots.length} spot${state.spots.length === 1 ? '' : 's'} found; the map could not draw them (they are listed below)`
          : `${state.spots.length} spot${state.spots.length === 1 ? '' : 's'} in ${request.from} to ${request.to}`,
        state.drawFailed ? 'bad' : undefined,
      );
      return answer;
    } catch (error) {
      setStatus(`History failed (${error?.code ?? 'error'})`, 'bad');
      return null;
    } finally {
      state.running = false;
      runBtn.disabled = false;
      runBtn.textContent = 'Run';
    }
  }

  function renderResults() {
    const answer = state.result;
    boatLines.textContent = '';
    honestLines.textContent = '';
    spotList.textContent = '';
    spotCard.textContent = '';
    spotCard.hidden = true;
    timingsLine.textContent = '';
    if (!answer) return;

    for (const line of Array.isArray(answer.boats) ? answer.boats : []) {
      const reports = line.reports ?? {};
      const total = (Number(reports.noaa) || 0) + (Number(reports.live) || 0);
      el_('p', boatLines, {
        text: `${boatName(line.mmsi)}: ${total} reports (noaa ${Number(reports.noaa) || 0}, live ${Number(reports.live) || 0}), ${Number(reports.inArea) || 0} in area, ${Number(line.visits) || 0} visits, ${Number(line.excludedHome) || 0} left out at home${Number(line.outsideArea) > 0 ? `, ${Number(line.outsideArea)} outside the area` : ''}`,
        cls: 'gev-bh-line',
        attrs: { 'data-bh-boat-line': line.mmsi },
      });
    }

    const rules = answer.rules ?? {};
    for (const text of HONEST_LINES.slice(0, 2)) {
      el_('p', honestLines, { text, cls: 'gev-bh-honest-line' });
    }
    if (rules.harbour) {
      el_('p', honestLines, {
        text: String(rules.harbour),
        cls: 'gev-bh-honest-line',
      });
    }
    if (rules.score) {
      el_('p', honestLines, {
        text: `Spot score: ${String(rules.score)}`,
        cls: 'gev-bh-honest-line',
      });
    }
    el_('p', honestLines, {
      text: HONEST_LINES[2],
      cls: 'gev-bh-honest-line',
    });
    if (answer.truncated === true) {
      el_('p', honestLines, {
        text: 'The report set was cut short — narrow the dates for a full count',
        cls: 'gev-bh-honest-line',
      });
    }

    const timings = answer.timings ?? {};
    if (Object.keys(timings).length) {
      timingsLine.textContent = `Timings: ES ${timings.esMs ?? 0} ms, compute ${timings.computeMs ?? 0} ms, total ${timings.totalMs ?? 0} ms, ${timings.rows ?? 0} reports`;
    }

    state.spots.forEach((spot, index) => {
      const row = el_('button', spotList, {
        cls: 'gev-bh-spot',
        attrs: { type: 'button', 'data-bh-spot': String(spot.rank) },
      });
      el_('span', row, {
        text: `${spot.rank}. ${fixed(spot.lat, 5)}, ${fixed(spot.lon, 5)}`,
        cls: 'gev-bh-spot-where',
      });
      el_('span', row, {
        text: `${spot.visits} visits · ${hoursText(spot.hours)} · ${spot.boatCount} boat${spot.boatCount === 1 ? '' : 's'} · ${isoDate(spot.first)}–${isoDate(spot.last)}`,
        cls: 'gev-bh-spot-meta',
      });
      row.addEventListener('click', () => openSpotCard(index));
    });
    if (!state.spots.length) {
      el_('p', spotList, {
        text: 'No spots: no boat spent the minimum time in the band inside the area',
        cls: 'gev-bh-note',
      });
    }

    const has = state.spots.length > 0;
    for (const button of [marksBtn, gpxBtn, saveBtn]) button.disabled = !has;
  }

  function openSpotCard(index) {
    const spot = state.spots[index];
    if (!spot) return null;
    state.spotCard = index;
    spotCard.textContent = '';
    spotCard.hidden = false;
    el_('p', spotCard, {
      text: `Spot #${spot.rank} at ${fixed(spot.lat, 5)}, ${fixed(spot.lon, 5)}`,
      cls: 'gev-bh-card-title',
    });
    el_('p', spotCard, {
      text: `${spot.visits} visits, ${fixed(spot.hours, 2)} hours, ${spot.boatCount} boat${spot.boatCount === 1 ? '' : 's'}`,
      cls: 'gev-bh-line',
    });
    el_('p', spotCard, {
      text: `Boats: ${(spot.boats ?? []).map(boatName).join(', ') || 'none'}`,
      cls: 'gev-bh-line',
    });
    el_('p', spotCard, {
      text: `First ${isoDate(spot.first)}, last ${isoDate(spot.last)}`,
      cls: 'gev-bh-line',
    });
    el_('p', spotCard, {
      text: 'Depth: not available',
      cls: 'gev-bh-line',
    });
    if (typeof flyTo === 'function') flyTo({ lat: spot.lat, lon: spot.lon });
    return spot;
  }

  // ------------------------------------------------------------------ map --
  async function drawResult() {
    state.drawFailed = false;
    // Review P3: a run that found nothing used to return here and leave the
    // previous run's spots on the map, so the map disagreed with the card.
    // With nothing to draw the old layer goes, rather than staying as if it
    // were this run's answer. A track alone still means "nothing to draw":
    // the spots file carries it, so with no spots there is no file, and the
    // old file (an earlier run's spots and track) goes too.
    if (!state.spots.length) {
      if (state.drawnId != null && typeof removeLayer === 'function') {
        removeLayer(state.drawnId);
      }
      state.drawnId = null;
      return null;
    }
    if (typeof draw !== 'function' || !state.spots.length) return null;
    const geo = spotsToGeoJson(state.spots, {
      track: state.result?.track ?? null,
      boatNames: boatNames(),
    });
    const FileCtor = win.File ?? globalThis.File;
    if (typeof FileCtor !== 'function') return null;
    const file = new FileCtor([JSON.stringify(geo)], GEO_FILE_NAME, {
      type: 'application/geo+json',
    });
    // The new layer is drawn first; the old one goes only once the new one
    // is on the map, so a failed import never leaves the map empty.
    let outcome = null;
    try {
      outcome = await draw(file);
    } catch {
      outcome = null;
    }
    const first = Array.isArray(outcome) ? outcome[0] : outcome;
    const id =
      first?.ok !== false && typeof first?.id === 'string' ? first.id : null;
    if (id === null) {
      state.drawFailed = true;
      return null;
    }
    if (state.drawnId != null && typeof removeLayer === 'function') {
      removeLayer(state.drawnId);
    }
    state.drawnId = id;
    return file;
  }

  // ------------------------------------------------------- use as marks --
  function notify() {
    const marks = spotsToMarks(state.spots);
    for (const listener of [...state.subscribers]) {
      try {
        listener({ marks });
      } catch {
        // A subscriber's own failure must not break the card.
      }
    }
    return marks;
  }

  function watchHandle() {
    return {
      marks: () => spotsToMarks(state.spots),
      spots: () => state.spots.map((spot) => ({ ...spot })),
      subscribe: (listener) => {
        if (typeof listener !== 'function') return () => {};
        state.subscribers.add(listener);
        return () => state.subscribers.delete(listener);
      },
    };
  }

  function useAsMarks() {
    if (!state.spots.length) {
      setStatus('No spots to send yet', 'bad');
      return null;
    }
    const handle = (state.watch ??= watchHandle());
    win[WATCH_HANDLE] = handle;
    const marks = notify();
    const detail = { marks };
    let event = null;
    if (typeof win.CustomEvent === 'function') {
      event = new win.CustomEvent(WATCH_EVENT, { detail });
    } else if (typeof doc.createEvent === 'function') {
      event = doc.createEvent('CustomEvent');
      event.initCustomEvent(WATCH_EVENT, false, false, detail);
    }
    if (event && typeof win.dispatchEvent === 'function')
      win.dispatchEvent(event);
    setStatus(
      `Sent ${marks.length} spot${marks.length === 1 ? '' : 's'} to the trip planner as boat-watch marks`,
    );
    return { handle, marks, event };
  }

  // -------------------------------------------------------------- exports --
  function tripTitle() {
    return defaultTripName(state.values.from, state.values.to);
  }

  function downloadGpx() {
    if (!state.spots.length) {
      setStatus('No spots to download yet', 'bad');
      return null;
    }
    const title = tripTitle();
    const gpx = spotsToGpx(state.spots, { title, boatNames: boatNames() });
    const url = win.URL ?? globalThis.URL;
    const BlobCtor = win.Blob ?? globalThis.Blob;
    if (
      typeof url?.createObjectURL !== 'function' ||
      typeof BlobCtor !== 'function'
    ) {
      setStatus('This browser cannot download the GPX', 'bad');
      return null;
    }
    const name = gpxFileName(title);
    const objectUrl = url.createObjectURL(
      new BlobCtor([gpx], { type: 'application/gpx+xml' }),
    );
    const anchor = el_('a', doc.body, {
      attrs: { href: objectUrl, download: name, rel: 'noopener' },
    });
    anchor.click?.();
    anchor.remove?.();
    const revoke = () => url.revokeObjectURL?.(objectUrl);
    if (typeof win.setTimeout === 'function') win.setTimeout(revoke, 0);
    else revoke();
    setStatus(`Downloaded ${name}`);
    return { name, gpx, objectUrl };
  }

  async function saveAsTrip() {
    if (!state.spots.length) {
      setStatus('No spots to save yet', 'bad');
      return null;
    }
    const title = tripTitle();
    const asked =
      typeof win.prompt === 'function'
        ? win.prompt('Name this trip', title)
        : title;
    const name = String(asked ?? '').trim();
    if (!name) {
      setStatus('Save cancelled: no name', 'bad');
      return null;
    }
    const content = spotsToGpx(state.spots, {
      title: name,
      boatNames: boatNames(),
    });
    if (typeof fetchImpl !== 'function') {
      setStatus('Could not save the trip (offline)', 'bad');
      return null;
    }
    let response;
    try {
      response = await fetchImpl(TRIPS_URL, {
        method: 'POST',
        headers: {
          accept: 'application/json',
          'content-type': 'application/json',
          'x-requested-with': 'gev',
        },
        credentials: 'same-origin',
        cache: 'no-store',
        body: JSON.stringify({ name, format: 'gpx', content }),
      });
    } catch {
      setStatus('Could not save the trip (offline)', 'bad');
      return null;
    }
    if (response?.status === 404) {
      setStatus('Saved trips are not on this server yet', 'bad');
      return null;
    }
    if (!response?.ok) {
      let code = 'http';
      try {
        const json = await response.json();
        if (typeof json?.error === 'string' && TRIP_CODE.test(json.error)) {
          code = json.error;
        }
      } catch {
        code = 'http';
      }
      setStatus(`Could not save the trip (${code})`, 'bad');
      return null;
    }
    setStatus(`Saved as a trip: ${name}`);
    return { name };
  }

  // ------------------------------------------------------------- wiring --
  findBtn.addEventListener('click', () => openFinder());
  runBtn.addEventListener('click', () => void run());
  marksBtn.addEventListener('click', () => useAsMarks());
  gpxBtn.addEventListener('click', () => downloadGpx());
  saveBtn.addEventListener('click', () => void saveAsTrip());

  const onKeydown = (event) => {
    if (event.key !== 'Escape' || spotCard.hidden) return;
    spotCard.hidden = true;
    spotCard.textContent = '';
    state.spotCard = -1;
  };
  doc.addEventListener('keydown', onKeydown);

  renderShared();
  renderResults();
  void loadShared();

  // ------------------------------------------------------- voice handles --
  // The rail's card: expanding it is what a click on its header does, so the
  // voice adapter goes through the same collapse control, never a second
  // mechanism of its own.
  const card =
    doc.getElementById?.(PANEL_ID) ??
    body.closest?.('.panel-collapsible') ??
    null;

  /** Whether the card is expanded (the rail's own `collapsed` class). */
  function isOpen() {
    if (!card) return body.hidden !== true;
    return !card.classList.contains('collapsed');
  }

  /** Expand the card. Returns whether it is expanded afterwards. */
  function open() {
    if (!card) return isOpen();
    if (card.hidden === true) card.hidden = false;
    if (isOpen()) return true;
    // Through the rail's own control, so its arrow and aria state follow.
    card.querySelector?.('.panel-collapse-btn')?.click?.();
    if (!isOpen()) card.classList.remove('collapsed');
    return isOpen();
  }

  /** The form keys a caller may set; every other key is ignored. */
  const SETTABLE = Object.freeze([
    'from',
    'to',
    'mode',
    'stopMaxKn',
    'minKn',
    'maxKn',
    'area',
  ]);

  /** Copy the known keys into the form and its state, and nothing else. */
  function apply(values = {}) {
    const wanted = values && typeof values === 'object' ? values : {};
    const applied = {};
    for (const key of SETTABLE) {
      const value = wanted[key];
      if (
        !Object.hasOwn(wanted, key) ||
        value === undefined ||
        value === null
      ) {
        continue;
      }
      if (key === 'mode') {
        if (value !== 'stopped' && value !== 'band') continue;
        onMode(value);
      } else if (key === 'area') {
        if (value !== 'view' && value !== 'gulf') continue;
        onArea(value);
      } else {
        // A text/number input's value is a string; historyBody numbers it.
        state.values[key] = String(value);
        const field = state.fields[key];
        if (field) field.value = state.values[key];
      }
      applied[key] = state.values[key];
    }
    return applied;
  }

  /** Tick or untick boats that are on the shared list, then save. */
  async function tick(mmsiList, on = true) {
    const wanted = (Array.isArray(mmsiList) ? mmsiList : [mmsiList]).map(
      (mmsi) => String(mmsi ?? ''),
    );
    await flushSelection();
    const previous = [...state.selected];
    for (const mmsi of wanted) {
      if (!state.boats.some((boat) => boat.mmsi === mmsi)) continue;
      if (on) state.selected.add(mmsi);
      else state.selected.delete(mmsi);
    }
    renderShared();
    // What comes back is what the server holds: a refused save restores
    // the ticks from before, and the caller sees that the change did not land.
    await saveSelection(previous);
    return [...state.selected];
  }

  /** Replace this person's ticks with exactly these boats. */
  async function setSelection(mmsiList) {
    const wanted = (Array.isArray(mmsiList) ? mmsiList : [mmsiList]).map(
      (mmsi) => String(mmsi ?? ''),
    );
    await flushSelection();
    const previous = [...state.selected];
    state.selected = new Set(
      wanted.filter((mmsi) => state.boats.some((boat) => boat.mmsi === mmsi)),
    );
    renderShared();
    await saveSelection(previous);
    return [...state.selected];
  }

  return {
    state,
    run,
    select: saveSelection,
    load: loadShared,
    openFinder,
    useAsMarks,
    downloadGpx,
    saveAsTrip,
    draw: drawResult,
    body,
    apply,
    tick,
    setSelection,
    isOpen,
    open,
    destroy() {
      doc.removeEventListener('keydown', onKeydown);
      if (selectTimer != null) win.clearTimeout?.(selectTimer);
      selectTimer = null;
      state.subscribers.clear();
      if (win[WATCH_HANDLE] === state.watch && state.watch) {
        delete win[WATCH_HANDLE];
        state.watch = null;
      }
      state.finder?.destroy?.();
      state.finder = null;
      if (state.drawnId != null && typeof removeLayer === 'function') {
        removeLayer(state.drawnId);
      }
      state.drawnId = null;
      body.textContent = '';
      state.result = null;
      state.spots = [];
    },
  };
}
