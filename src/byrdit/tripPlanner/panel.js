/**
 * The Trip Planner card: a right-rail form that builds an offshore plan.
 *
 * It is the thin half of the feature. Everything that decides a route lives in
 * `planner.js` and its pure modules; this file only reads the form, shows what
 * came back, and hands the finished plan to the map (the same file-import path
 * a saved trip uses) or to the saved-trips store.
 *
 * Mark source is chosen before a run (Audis's answer, 2026-11-28): a person's
 * own GPX waypoints, the bundled Alabama public structure list, or
 * boat-watch spots — which have no data yet and are shown disabled.
 *
 * Text is English: the Byrd-IT fork cards are English-only and `npm run i18n`
 * exempts `src/byrdit/**` from the unmarked-text scan. The card's title is
 * translated in the rail's own template.
 */
import { REEF_CATALOGUE, REEF_CATALOGUE_SOURCE } from './catalogue.js';
import {
  COLOUR_SIDES,
  MARK_SOURCES,
  SPECIES,
  STRUCTURE_GROUPS,
} from './defaults.js';
import {
  defaultForm,
  readInputs,
  validateInputs,
  launchPoint,
} from './inputs.js';
import { buildPlan, goSummary, planReadout, V1_LIMITS } from './planner.js';
import { filterMarks } from './reefs.js';
import { parseGpxWaypoints } from './gpx.js';
import { formFromTrip, listPlans, openPlan, savePlan } from './tripClient.js';

export const PANEL_ID = 'trip-planner-panel';
export const BODY_ID = 'trip-planner-panel-body';

/** How many candidate marks the card lists at once (a name filter narrows it). */
export const MAX_LISTED_MARKS = 500;
/** The largest GPX the card will read into memory (text, waypoints only). */
export const MAX_GPX_BYTES = 4 * 1024 * 1024;

const el = (doc, tag, parent, { text, cls, attrs } = {}) => {
  const node = doc.createElement(tag);
  if (text != null) node.textContent = text;
  if (cls) node.className = cls;
  for (const [key, value] of Object.entries(attrs ?? {})) {
    node.setAttribute(key, value);
  }
  parent?.append(node);
  return node;
};

/** A number field: label, input, unit. */
function numberField(doc, parent, { key, label, unit, step = 'any' }, state) {
  const row = el(doc, 'label', parent, { cls: 'gev-tp-field' });
  el(doc, 'span', row, { text: label, cls: 'gev-tp-label' });
  const input = el(doc, 'input', row, {
    cls: 'gev-field gev-field--compact gev-tp-input',
    attrs: {
      type: 'number',
      step,
      inputmode: 'decimal',
      'data-tp-field': key,
      value: state.values[key] ?? '',
    },
  });
  input.addEventListener('input', () => {
    state.values[key] = input.value;
    state.dirty = true;
  });
  if (unit) el(doc, 'span', row, { text: unit, cls: 'gev-tp-unit' });
  state.fields[key] = input;
  return input;
}

/** A text field. */
function textField(doc, parent, { key, label, placeholder = '' }, state) {
  const row = el(doc, 'label', parent, { cls: 'gev-tp-field' });
  el(doc, 'span', row, { text: label, cls: 'gev-tp-label' });
  const input = el(doc, 'input', row, {
    cls: 'gev-field gev-field--compact gev-tp-input',
    attrs: {
      type: 'text',
      placeholder,
      'data-tp-field': key,
      value: state.values[key] ?? '',
    },
  });
  input.addEventListener('input', () => {
    state.values[key] = input.value;
    state.dirty = true;
  });
  state.fields[key] = input;
  return input;
}

/** A select over { id, label } choices. */
function selectField(doc, parent, { key, label, choices }, state) {
  const row = el(doc, 'label', parent, { cls: 'gev-tp-field' });
  el(doc, 'span', row, { text: label, cls: 'gev-tp-label' });
  const select = el(doc, 'select', row, {
    cls: 'gev-field gev-field--compact gev-tp-input',
    attrs: { 'data-tp-field': key },
  });
  for (const choice of choices) {
    const option = el(doc, 'option', select, {
      text: choice.label,
      attrs: { value: choice.id },
    });
    if (String(state.values[key] ?? '') === choice.id) option.selected = true;
  }
  select.addEventListener('change', () => {
    state.values[key] = select.value;
    state.dirty = true;
  });
  state.fields[key] = select;
  return select;
}

/** An on/off field. */
function checkField(doc, parent, { key, label }, state) {
  const row = el(doc, 'label', parent, { cls: 'ui-checkbox gev-tp-check' });
  const input = el(doc, 'input', row, {
    attrs: { type: 'checkbox', 'data-tp-field': key },
  });
  input.checked = Boolean(state.values[key]);
  input.addEventListener('change', () => {
    state.values[key] = input.checked;
    state.dirty = true;
  });
  el(doc, 'span', row, { text: label });
  state.fields[key] = input;
  return input;
}

/**
 * The file name a plan is drawn and saved under.
 * @param {string} title
 */
export function planFileName(title) {
  const base = String(title ?? 'trip plan')
    .replace(/[\\/:*?"<>|\u0000-\u001f]/g, ' ')
    .trim()
    .slice(0, 120);
  return `${base || 'trip plan'}.geojson`;
}

/**
 * The candidate marks a source offers, before the person ticks anything.
 * @param {'gpx'|'public'|'boatWatch'} source
 * @param {{ gpxMarks?: object[] }} options
 * @returns {{ marks: object[], note: string }}
 */
export function candidatesFor(source, { gpxMarks = [] } = {}) {
  if (source === 'public') {
    return {
      marks: REEF_CATALOGUE.map((row) => ({
        ...row,
        coord: [row.lon, row.lat],
        source: 'public',
      })),
      note: `Alabama public structure list, ${REEF_CATALOGUE_SOURCE.rows} marks, exported ${REEF_CATALOGUE_SOURCE.exportDate}`,
    };
  }
  if (source === 'boatWatch') {
    return { marks: [], note: 'Boat-watch spots: coming later — no data yet' };
  }
  return {
    marks: gpxMarks.map((mark) => ({ ...mark, source: 'gpx' })),
    note: gpxMarks.length
      ? `${gpxMarks.length} waypoints in your GPX`
      : 'Choose a GPX file of waypoints',
  };
}

/**
 * Wire the card. Returns null when the page has no card, and an object with
 * `build`, `draw`, `save`, `openTrip` and `destroy` otherwise.
 * @param {{ document?: Document, draw?: Function, promptText?: Function,
 *   onSaved?: Function }} [deps]
 *   `onSaved` is called with the stored trip after a save, so the shell can
 *   refresh the Import list's own copy of the saved trips.
 */
export function initTripPlanner({
  document: doc = globalThis.document,
  draw = null,
  promptText = globalThis.prompt?.bind(globalThis) ?? null,
  onSaved = null,
} = {}) {
  const panel = doc?.getElementById?.(PANEL_ID);
  const body = doc?.getElementById?.(BODY_ID);
  if (!panel || !body) return null;

  const state = {
    values: {
      ...defaultForm({ today: new Date().toISOString().slice(0, 10) }),
    },
    fields: {},
    gpxMarks: [],
    selected: new Set(),
    markQuery: '',
    plan: null,
    busy: false,
    dirty: false,
    status: '',
  };
  body.textContent = '';

  // ------------------------------------------------------------- sections --
  const marksSection = el(doc, 'section', body, { cls: 'gev-tp-section' });
  el(doc, 'h3', marksSection, {
    cls: 'data-layer-group-heading',
    text: 'Where the marks come from',
  });
  const sourceRow = el(doc, 'div', marksSection, { cls: 'gev-tp-sources' });
  for (const source of MARK_SOURCES) {
    const label = el(doc, 'label', sourceRow, {
      cls: 'ui-checkbox gev-tp-check',
    });
    const input = el(doc, 'input', label, {
      attrs: {
        type: 'radio',
        name: 'gev-tp-source',
        value: source.id,
        'data-tp-source': source.id,
      },
    });
    input.checked = state.values.markSource === source.id;
    const disabled = source.id === 'boatWatch';
    input.disabled = disabled;
    input.addEventListener('change', () => {
      if (input.checked) {
        state.values.markSource = source.id;
        state.selected.clear();
        renderMarks();
      }
    });
    el(doc, 'span', label, {
      text: disabled ? `${source.label} — coming later` : source.label,
    });
  }
  const gpxRow = el(doc, 'div', marksSection, { cls: 'gev-tp-gpx' });
  el(doc, 'span', gpxRow, { text: 'GPX file', cls: 'gev-tp-label' });
  const fileInput = el(doc, 'input', gpxRow, {
    attrs: { type: 'file', accept: '.gpx,application/gpx+xml' },
  });
  fileInput.addEventListener('change', async () => {
    const file = fileInput.files?.[0];
    if (!file) return;
    if (file.size > MAX_GPX_BYTES) {
      setStatus(
        `That GPX file is ${Math.round(file.size / 1024)} KB; the card reads files up to ${MAX_GPX_BYTES / 1024} KB`,
        'bad',
      );
      return;
    }
    try {
      state.gpxMarks = parseGpxWaypoints(await file.text());
      state.selected.clear();
      renderMarks();
    } catch {
      setStatus('That GPX file could not be read', 'bad');
    }
  });
  const markNote = el(doc, 'p', marksSection, { cls: 'gev-tp-note' });
  // A name filter above the list: the catalogue is longer than the list, and
  // every mark must be reachable by typing part of its name.
  const filterRow = el(doc, 'label', marksSection, { cls: 'gev-tp-gpx' });
  el(doc, 'span', filterRow, { text: 'Find a mark', cls: 'gev-tp-label' });
  const markFilter = el(doc, 'input', filterRow, {
    cls: 'gev-field gev-field--compact gev-tp-input',
    attrs: {
      type: 'search',
      'data-tp-mark-filter': '',
      placeholder: 'name contains…',
      'aria-label': 'Find a mark by name',
    },
  });
  markFilter.addEventListener('input', () => {
    state.markQuery = markFilter.value;
    renderMarks();
  });
  const markList = el(doc, 'div', marksSection, { cls: 'gev-tp-marks' });
  const markActions = el(doc, 'div', marksSection, { cls: 'gev-tp-row' });
  const tickAll = el(doc, 'button', markActions, {
    text: 'Tick all shown',
    cls: 'gev-action-button gev-tp-btn',
    attrs: { type: 'button' },
  });
  const tickNone = el(doc, 'button', markActions, {
    text: 'Untick all',
    cls: 'gev-action-button gev-tp-btn',
    attrs: { type: 'button' },
  });
  tickAll.addEventListener('click', () => {
    for (const mark of shownMarks()) state.selected.add(keyOf(mark));
    renderMarks();
  });
  tickNone.addEventListener('click', () => {
    state.selected.clear();
    renderMarks();
  });

  const boatSection = el(doc, 'section', body, { cls: 'gev-tp-section' });
  el(doc, 'h3', boatSection, { cls: 'data-layer-group-heading', text: 'Boat' });
  const boatGrid = el(doc, 'div', boatSection, { cls: 'gev-tp-grid' });
  textField(doc, boatGrid, { key: 'boatName', label: 'Boat' }, state);
  numberField(
    doc,
    boatGrid,
    { key: 'lengthFt', label: 'Length', unit: 'ft' },
    state,
  );
  numberField(
    doc,
    boatGrid,
    { key: 'cruiseMph', label: 'Cruise', unit: 'mph' },
    state,
  );
  numberField(
    doc,
    boatGrid,
    { key: 'econMpg', label: 'Economy at cruise', unit: 'mpg' },
    state,
  );
  numberField(
    doc,
    boatGrid,
    { key: 'burnCruiseGph', label: 'Burn at cruise', unit: 'gal/h' },
    state,
  );
  numberField(
    doc,
    boatGrid,
    { key: 'idleGph', label: 'Idle / spot-lock burn', unit: 'gal/h' },
    state,
  );
  numberField(
    doc,
    boatGrid,
    { key: 'usableFuelGal', label: 'Usable fuel', unit: 'gal' },
    state,
  );
  numberField(
    doc,
    boatGrid,
    { key: 'fuelMarginPct', label: 'Fuel margin', unit: '%' },
    state,
  );
  numberField(
    doc,
    boatGrid,
    { key: 'insideSpeedMph', label: 'Inside-route speed', unit: 'mph' },
    state,
  );
  numberField(
    doc,
    boatGrid,
    { key: 'maxWaveFt', label: 'No-go above wave', unit: 'ft' },
    state,
  );
  numberField(
    doc,
    boatGrid,
    { key: 'minPeriodS', label: 'No-go under period', unit: 's' },
    state,
  );
  numberField(
    doc,
    boatGrid,
    { key: 'idleHours', label: 'Idle hours on the reef', unit: 'h' },
    state,
  );

  const tripSection = el(doc, 'section', body, { cls: 'gev-tp-section' });
  el(doc, 'h3', tripSection, { cls: 'data-layer-group-heading', text: 'Trip' });
  const tripGrid = el(doc, 'div', tripSection, { cls: 'gev-tp-grid' });
  textField(
    doc,
    tripGrid,
    {
      key: 'planTitle',
      label: 'Plan name (blank: boat and date)',
      placeholder: 'auto',
    },
    state,
  );
  textField(
    doc,
    tripGrid,
    { key: 'date', label: 'Date', placeholder: 'YYYY-MM-DD' },
    state,
  );
  textField(
    doc,
    tripGrid,
    { key: 'windowStart', label: 'Back-inside by start', placeholder: 'HH:MM' },
    state,
  );
  textField(
    doc,
    tripGrid,
    { key: 'windowEnd', label: 'Window end', placeholder: 'HH:MM' },
    state,
  );
  textField(doc, tripGrid, { key: 'launchName', label: 'Launch' }, state);
  numberField(
    doc,
    tripGrid,
    { key: 'launchLat', label: 'Launch latitude', unit: '°' },
    state,
  );
  numberField(
    doc,
    tripGrid,
    { key: 'launchLon', label: 'Launch longitude', unit: '°' },
    state,
  );
  selectField(
    doc,
    tripGrid,
    { key: 'species', label: 'Target', choices: SPECIES },
    state,
  );
  textField(
    doc,
    tripGrid,
    {
      key: 'speciesStatus',
      label: 'Regulation status (as you read it)',
      placeholder: 'open / closed / bag / min length',
    },
    state,
  );
  textField(
    doc,
    tripGrid,
    {
      key: 'regCheckedOn',
      label: 'Regulations checked on',
      placeholder: 'YYYY-MM-DD',
    },
    state,
  );
  numberField(
    doc,
    tripGrid,
    { key: 'depthTargetFt', label: 'Target depth', unit: 'ft' },
    state,
  );
  numberField(
    doc,
    tripGrid,
    { key: 'depthToleranceFt', label: 'Depth ±', unit: 'ft' },
    state,
  );
  numberField(
    doc,
    tripGrid,
    { key: 'maxPrimaries', label: 'Primaries', step: '1' },
    state,
  );
  numberField(
    doc,
    tripGrid,
    { key: 'scoutsPerLeg', label: 'Scouts per leg', step: '1' },
    state,
  );
  numberField(
    doc,
    tripGrid,
    { key: 'scoutMaxOffsetNm', label: 'Scout max offset', unit: 'nm' },
    state,
  );
  checkField(
    doc,
    tripGrid,
    {
      key: 'returnDirect',
      label: 'Return straight to the gate (no reef backtrack)',
    },
    state,
  );
  const structures = el(doc, 'div', tripSection, { cls: 'gev-tp-structures' });
  el(doc, 'span', structures, { text: 'Structure', cls: 'gev-tp-label' });
  for (const group of STRUCTURE_GROUPS) {
    const check = checkField(
      doc,
      structures,
      { key: `struct:${group.id}`, label: group.label },
      state,
    );
    check.checked = state.values.structureGroups.includes(group.id);
    state.values[`struct:${group.id}`] = check.checked;
    check.addEventListener('change', () => {
      const set = new Set(state.values.structureGroups);
      if (check.checked) set.add(group.id);
      else set.delete(group.id);
      state.values.structureGroups = [...set];
      state.values[`struct:${group.id}`] = check.checked;
      state.dirty = true;
      renderMarks();
    });
  }

  const conditionsSection = el(doc, 'section', body, { cls: 'gev-tp-section' });
  el(doc, 'h3', conditionsSection, {
    cls: 'data-layer-group-heading',
    text: 'Conditions you typed (v1 reads no forecast)',
  });
  const conditionsGrid = el(doc, 'div', conditionsSection, {
    cls: 'gev-tp-grid',
  });
  numberField(
    doc,
    conditionsGrid,
    { key: 'waveHeightFt', label: 'Wave height', unit: 'ft' },
    state,
  );
  numberField(
    doc,
    conditionsGrid,
    { key: 'wavePeriodS', label: 'Wave period', unit: 's' },
    state,
  );
  numberField(
    doc,
    conditionsGrid,
    { key: 'windKts', label: 'Wind', unit: 'kt' },
    state,
  );
  numberField(
    doc,
    conditionsGrid,
    { key: 'windFromDeg', label: 'Wind from', unit: '°' },
    state,
  );
  numberField(
    doc,
    conditionsGrid,
    { key: 'sstF', label: 'Sea temperature', unit: '°F' },
    state,
  );
  numberField(
    doc,
    conditionsGrid,
    { key: 'currentKts', label: 'Current (if you know it)', unit: 'kt' },
    state,
  );
  textField(
    doc,
    conditionsGrid,
    {
      key: 'holdSide',
      label: 'Hold side (blank: from the wind)',
      placeholder: 'NE',
    },
    state,
  );
  selectField(
    doc,
    conditionsGrid,
    { key: 'colourSide', label: 'Colour side', choices: COLOUR_SIDES },
    state,
  );

  const tripsSection = el(doc, 'section', body, { cls: 'gev-tp-section' });
  el(doc, 'h3', tripsSection, {
    cls: 'data-layer-group-heading',
    text: 'Saved trips',
  });
  const tripsRow = el(doc, 'div', tripsSection, { cls: 'gev-tp-row' });
  const tripSelect = el(doc, 'select', tripsRow, {
    cls: 'gev-field gev-field--compact gev-tp-input',
    attrs: { 'data-tp-trips': '' },
  });
  el(doc, 'option', tripSelect, { text: 'None loaded', attrs: { value: '' } });
  const refreshBtn = el(doc, 'button', tripsRow, {
    text: 'Refresh',
    cls: 'gev-action-button gev-tp-btn',
    attrs: { type: 'button' },
  });
  const openBtn = el(doc, 'button', tripsRow, {
    text: 'Open',
    cls: 'gev-action-button gev-tp-btn',
    attrs: { type: 'button' },
  });
  refreshBtn.addEventListener('click', () => void refreshTrips());
  openBtn.addEventListener('click', () => void openSelected());
  const trips = [];

  // The card is capped by the rail (layers.css) and its body scrolls, so the
  // readout and the Build / Draw / Save row sit in a sticky footer at the end
  // of that scrollport: they stay reachable from anywhere in the form.
  const footer = el(doc, 'div', body, { cls: 'gev-tp-footer' });
  const readout = el(doc, 'div', footer, { cls: 'gev-tp-readout' });
  const actions = el(doc, 'div', footer, { cls: 'gev-tp-actions' });
  const buildBtn = el(doc, 'button', actions, {
    text: 'Build plan',
    cls: 'gev-action-button ui-button--primary gev-tp-btn gev-tp-btn--primary',
    attrs: { type: 'button', 'data-tp-action': 'build' },
  });
  const drawBtn = el(doc, 'button', actions, {
    text: 'Draw on the map',
    cls: 'gev-action-button gev-tp-btn',
    attrs: { type: 'button', 'data-tp-action': 'draw', disabled: '' },
  });
  const saveBtn = el(doc, 'button', actions, {
    text: 'Save as a trip',
    cls: 'gev-action-button gev-tp-btn',
    attrs: { type: 'button', 'data-tp-action': 'save', disabled: '' },
  });
  const statusLine = el(doc, 'p', footer, { cls: 'gev-tp-status' });
  const limitLine = el(doc, 'p', footer, {
    text: V1_LIMITS,
    cls: 'gev-tp-note',
  });

  // ------------------------------------------------------------- behaviour --
  function setStatus(text, tone = '') {
    state.status = text;
    statusLine.textContent = text;
    statusLine.dataset.tone = tone;
  }

  function keyOf(mark) {
    return `${mark.coord[0].toFixed(5)},${mark.coord[1].toFixed(5)}`;
  }

  function currentInputs() {
    return readInputs(state.values);
  }

  function matchingMarks() {
    const inputs = currentInputs();
    const all = candidatesFor(state.values.markSource, {
      gpxMarks: state.gpxMarks,
    }).marks;
    const source = state.values.markSource;
    const inside =
      source === 'public'
        ? filterMarks(all, inputs, { launch: launchPoint(inputs) }).kept
        : all;
    const query = String(state.markQuery ?? '')
      .trim()
      .toLowerCase();
    if (!query) return inside;
    return inside.filter((mark) =>
      String(mark.name ?? '')
        .toLowerCase()
        .includes(query),
    );
  }

  function shownMarks() {
    return matchingMarks().slice(0, MAX_LISTED_MARKS);
  }

  function renderMarks() {
    const source = state.values.markSource;
    const { marks, note } = candidatesFor(source, { gpxMarks: state.gpxMarks });
    const matching = matchingMarks();
    const shown = matching.slice(0, MAX_LISTED_MARKS);
    const counted =
      source === 'public'
        ? `${matching.length} of ${marks.length} marks match the depth, structure and name filters`
        : `${matching.length} of ${marks.length} waypoints in your GPX`;
    markNote.textContent =
      `${note}. ${counted}` +
      (matching.length > shown.length
        ? ` — the list shows the first ${shown.length}; type a name to reach the rest.`
        : '.');
    markList.textContent = '';
    for (const mark of shown) {
      const row = el(doc, 'label', markList, { cls: 'gev-tp-mark' });
      const check = el(doc, 'input', row, { attrs: { type: 'checkbox' } });
      check.checked = state.selected.has(keyOf(mark));
      check.addEventListener('change', () => {
        if (check.checked) state.selected.add(keyOf(mark));
        else state.selected.delete(keyOf(mark));
      });
      el(doc, 'span', row, {
        text: `${mark.name}${mark.depthFt == null ? '' : ` · ${mark.depthFt} ft`}${mark.struct ? ` · ${mark.struct}` : ''}`,
      });
    }
    if (!shown.length) {
      el(doc, 'p', markList, {
        text:
          source === 'boatWatch'
            ? 'Nothing to show yet.'
            : 'No marks. Choose a depth band and structure, or load a GPX.',
        cls: 'gev-tp-note',
      });
    }
  }

  function gatherCandidates() {
    const all = candidatesFor(state.values.markSource, {
      gpxMarks: state.gpxMarks,
    }).marks;
    if (!state.selected.size) return all;
    return all.filter((mark) => state.selected.has(keyOf(mark)));
  }

  function build() {
    const inputs = currentInputs();
    const errors = validateInputs(inputs);
    if (errors.length) {
      setStatus(
        `Plan not built: ${errors.map((error) => `${error.field} (${error.code})`).join(', ')}`,
        'bad',
      );
      return null;
    }
    const result = buildPlan(inputs, { candidates: gatherCandidates() });
    if (!result.ok) {
      setStatus('Plan not built: check the marked fields', 'bad');
      return null;
    }
    state.plan = result.plan;
    drawBtn.disabled = false;
    saveBtn.disabled = false;
    renderReadout();
    return result.plan;
  }

  function renderReadout() {
    readout.textContent = '';
    const plan = state.plan;
    if (!plan) {
      el(doc, 'p', readout, { text: 'No plan yet.', cls: 'gev-tp-note' });
      return;
    }
    const go = goSummary(plan.score);
    const readoutData = planReadout(plan);
    const headline = el(doc, 'p', readout, { cls: 'gev-tp-headline' });
    el(doc, 'strong', headline, {
      text: go.label,
      cls: `gev-tp-badge gev-tp-badge--${go.id}`,
    });
    el(doc, 'span', headline, {
      text:
        plan.score.score === null
          ? ' (score (planner approximation): not scored — type the wave height)'
          : ` ${plan.score.score}/10 — score (planner approximation)`,
    });
    const lines = [
      `${readoutData.stops} primaries, ${readoutData.scouts} leg scouts`,
      `Out ${readoutData.outboundNm} nm, return ${readoutData.returnNm} nm, round trip ${readoutData.rtNm} nm`,
      `Transit ${readoutData.transitHours} h; fuel ${readoutData.fuelGal} gal of ${readoutData.fuelCapGal} (${plan.inputs.fuelMarginPct}% margin)`,
      `Marks within reach: ${readoutData.rangeNm} nm one way`,
      plan.abortLine,
      plan.holdSide
        ? `Hold ${plan.holdSide} of every mark (from the wind; current direction is not read in v1).`
        : 'Hold side not set: no wind direction typed.',
      plan.inputs.colourSide
        ? `Colour side typed: ${plan.inputs.colourSide}.`
        : 'Colour side not stated, so this route is not edge-optimised (no colour feed in v1).',
      plan.scouts.length
        ? 'Scouts are colour-unverified: placed by distance to the leg only.'
        : 'No scouts placed.',
    ];
    if (plan.inputs.speciesStatus) {
      lines.push(
        `Regulations as typed: ${plan.inputs.speciesStatus}${plan.inputs.regCheckedOn ? ` (checked ${plan.inputs.regCheckedOn})` : ''}.`,
      );
    }
    for (const warning of plan.warnings) {
      lines.push(
        {
          'no-mark': 'No mark matched the filters — nothing to plan.',
          'short-list': 'Fewer marks than asked for inside the filters.',
          'over-fuel': 'This run needs more fuel than the boat carries.',
          'no-depth': 'Some marks carry no depth and were dropped.',
          'no-forecast': 'No conditions typed, so there is no score.',
          'no-colour': 'Colour side not stated.',
        }[warning] ?? warning,
      );
    }
    for (const line of lines)
      el(doc, 'p', readout, { text: line, cls: 'gev-tp-line' });
    const pre = el(doc, 'pre', readout, {
      text: plan.tripTimes,
      cls: 'gev-tp-text',
    });
    pre.setAttribute('data-tp-trip-times', '');
  }

  async function drawPlan() {
    const plan = state.plan ?? build();
    if (!plan) return null;
    if (typeof draw !== 'function') {
      setStatus('The map is not ready on this page', 'bad');
      return null;
    }
    const name = planFileName(plan.inputs.planTitle);
    if (typeof File === 'function') {
      const file = new File([JSON.stringify(plan.geoJson)], name, {
        type: 'application/geo+json',
      });
      await draw(file);
    }
    setStatus(`Drawn: ${name}`);
    return plan;
  }

  async function savePlanAsTrip() {
    const plan = state.plan ?? build();
    if (!plan) return null;
    const typed = promptText
      ? promptText('Name this trip', plan.inputs.planTitle)
      : plan.inputs.planTitle;
    const name = String(typed ?? '').trim();
    if (!name) {
      setStatus('Save cancelled: no name', 'bad');
      return null;
    }
    try {
      const trip = await savePlan(name, plan);
      setStatus(`Saved as a trip: ${name}`);
      await refreshTrips();
      // The Import list keeps its own copy of the saved trips, so a trip
      // saved from this card is a row there only after it is told.
      onSaved?.(trip);
      return trip;
    } catch (error) {
      setStatus(
        `Save failed: ${error?.code ?? error?.message ?? 'error'}`,
        'bad',
      );
      return null;
    }
  }

  async function refreshTrips() {
    try {
      const rows = await listPlans();
      trips.length = 0;
      trips.push(...rows);
      tripSelect.textContent = '';
      if (!rows.length) {
        el(doc, 'option', tripSelect, {
          text: 'No saved trips',
          attrs: { value: '' },
        });
        return;
      }
      for (const trip of rows) {
        el(doc, 'option', tripSelect, {
          text: `${trip.name} · ${trip.owner ?? 'local'}${trip.shared ? ' (shared)' : ''}`,
          attrs: { value: trip.id },
        });
      }
    } catch (error) {
      setStatus(`Saved trips unavailable: ${error?.code ?? 'error'}`, 'bad');
    }
  }

  async function openSelected() {
    const id = tripSelect.value;
    if (!id) return null;
    try {
      const opened = await openPlan(id);
      if (opened.form) applyForm(opened.form);
      setStatus(`Opened: ${opened.trip.name}`);
      return opened;
    } catch (error) {
      setStatus(`Open failed: ${error?.code ?? 'error'}`, 'bad');
      return null;
    }
  }

  /** Put a saved (or restored) form back in the fields. */
  function applyForm(form) {
    state.values = { ...defaultForm(), ...form };
    for (const [key, node] of Object.entries(state.fields)) {
      if (key.startsWith('struct:')) {
        const group = key.slice('struct:'.length);
        const on = (state.values.structureGroups ?? []).includes(group);
        state.values[key] = on;
        node.checked = on;
        continue;
      }
      const value = state.values[key];
      if (node.type === 'checkbox') node.checked = Boolean(value);
      else node.value = value ?? '';
    }
    renderMarks();
  }

  buildBtn.addEventListener('click', () => {
    build();
  });
  drawBtn.addEventListener('click', () => {
    void drawPlan();
  });
  saveBtn.addEventListener('click', () => {
    void savePlanAsTrip();
  });

  renderMarks();
  renderReadout();
  void refreshTrips();

  return {
    state,
    build,
    draw: drawPlan,
    save: savePlanAsTrip,
    refreshTrips,
    openTrip: openSelected,
    applyForm,
    renderMarks,
    renderReadout,
    destroy() {
      body.textContent = '';
      state.plan = null;
    },
  };
}
