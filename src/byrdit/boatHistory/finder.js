/**
 * Find boats: the pop-up over the shared boat directory (see ./DESIGN.md).
 *
 * A modal dialog built with `document.createElement` and appended to the
 * document body. It searches `/directory/search` as the person types (300 ms
 * after they stop), lists what the directory knows, and adds a boat either
 * from a row, from every ticked row, or by typing a 9-digit MMSI — the last
 * path is the only one that works while the directory is still loading or
 * cannot be read at all.
 *
 * Text is English: `src/byrdit/**` is exempt from the unmarked-text scan.
 */

/** How long typing rests before a search goes out. */
export const SEARCH_DELAY_MS = 300;

/** What the pop-up says when the directory is not usable. */
export const DIRECTORY_LINES = Object.freeze({
  loading: 'Boat directory still loading — add a boat by its 9-digit MMSI',
  unreadable: 'Boat directory is not readable yet',
  off: 'Boat history is not configured on this server',
});

/** The table's columns, in order. */
export const RESULT_COLUMNS = Object.freeze([
  'Name',
  'Type',
  'Length (ft)',
  'Flag',
  'Last seen',
  'Days seen',
  'MMSI',
]);

const AREA_CHOICES = Object.freeze([
  { id: 'any', label: 'Anywhere' },
  { id: 'view', label: 'Map view' },
  { id: 'gulf', label: 'Gulf' },
]);

const SORT_CHOICES = Object.freeze([
  { id: 'name', label: 'Name' },
  { id: 'length', label: 'Length' },
  { id: 'lastSeen', label: 'Last seen' },
  { id: 'daysSeen', label: 'Days seen' },
  { id: 'type', label: 'Type' },
  { id: 'flag', label: 'Flag' },
]);

const DIRECTION_CHOICES = Object.freeze([
  { id: 'asc', label: 'A to Z / low to high' },
  { id: 'desc', label: 'Z to A / high to low' },
]);

const MMSI = /^\d{9}$/;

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

/** The date part of a timestamp, or ''. */
const dateOf = (value) => (value ? String(value).slice(0, 10) : '');

/** The name a row shows, falling back to the MMSI. */
const nameOf = (boat) => boat?.name || String(boat?.mmsi ?? '');

/** A number rounded to one decimal, or ''. */
const decimal = (value, places = 1) => {
  const number = Number(value);
  return Number.isFinite(number) ? number.toFixed(places) : '';
};

/** A labelled control row in the pop-up. */
function field(doc, parent, label, node) {
  const row = el(doc, 'label', parent, { cls: 'gev-bh-field' });
  el(doc, 'span', row, { text: label, cls: 'gev-bh-label' });
  row.append(node);
  return node;
}

/**
 * Open the finder.
 * @param {{
 *   document?: Document,
 *   client: object,
 *   viewRect?: (() => number[]|null)|null,
 *   onAdded?: (boat: {mmsi: string, name: string}) => void,
 * }} deps
 * @returns {{close: Function, destroy: Function, search: Function,
 *   addManual: Function, state: object}|null} null when there is no document
 *   or no client to search with.
 */
export function openBoatFinder({
  document: doc = globalThis.document,
  client = null,
  viewRect = null,
  onAdded = () => {},
} = {}) {
  if (!doc?.createElement || !client) return null;
  const win = doc.defaultView ?? globalThis;
  const opener = doc.activeElement ?? null;

  const state = {
    directory: 'loading',
    boats: [],
    total: 0,
    ticked: new Set(),
    busy: false,
    error: '',
    query: '',
  };
  let timer = null;
  let closed = false;

  // ------------------------------------------------------------ structure --
  const overlay = el(doc, 'div', doc.body, {
    cls: 'gev-bh-finder-overlay',
    attrs: { 'data-bh-finder': '' },
  });
  const dialog = el(doc, 'div', overlay, {
    cls: 'gev-bh-finder',
    attrs: {
      role: 'dialog',
      'aria-modal': 'true',
      'aria-label': 'Find boats',
      'data-bh-finder-dialog': '',
    },
  });
  const head = el(doc, 'div', dialog, { cls: 'gev-bh-finder-head' });
  el(doc, 'h2', head, { text: 'Find boats', cls: 'gev-bh-finder-title' });
  const closeBtn = el(doc, 'button', head, {
    text: 'Close',
    cls: 'gev-action-button gev-bh-btn gev-bh-close',
    attrs: { type: 'button', 'aria-label': 'Close' },
  });

  const statusLine = el(doc, 'p', dialog, {
    cls: 'gev-bh-finder-status',
    attrs: { role: 'status', 'data-bh-finder-status': '' },
  });

  // The MMSI path: the only one that works while the directory is unusable.
  const manual = el(doc, 'div', dialog, { cls: 'gev-bh-finder-manual' });
  el(doc, 'span', manual, { text: 'MMSI', cls: 'gev-bh-label' });
  const manualInput = el(doc, 'input', manual, {
    cls: 'gev-field gev-field--compact gev-bh-input',
    attrs: {
      type: 'text',
      inputmode: 'numeric',
      maxlength: '9',
      placeholder: '9-digit MMSI',
      'data-bh-manual': '',
    },
  });
  const manualAdd = el(doc, 'button', manual, {
    text: 'Add',
    cls: 'gev-action-button gev-bh-btn',
    attrs: { type: 'button', 'data-bh-manual-add': '' },
  });

  const controls = el(doc, 'div', dialog, { cls: 'gev-bh-finder-controls' });
  const queryInput = field(
    doc,
    controls,
    'Name, call sign or MMSI',
    el(doc, 'input', null, {
      cls: 'gev-field gev-field--compact gev-bh-input',
      attrs: {
        type: 'search',
        placeholder: 'Name, call sign or MMSI',
        'data-bh-search': '',
      },
    }),
  );
  const typeSelect = field(
    doc,
    controls,
    'Type',
    el(doc, 'select', null, {
      cls: 'gev-field gev-field--compact gev-bh-input',
      attrs: { 'data-bh-type': '' },
    }),
  );
  const flagSelect = field(
    doc,
    controls,
    'Flag',
    el(doc, 'select', null, {
      cls: 'gev-field gev-field--compact gev-bh-input',
      attrs: { 'data-bh-flag': '' },
    }),
  );
  const lenMin = field(
    doc,
    controls,
    'Length ft min',
    el(doc, 'input', null, {
      cls: 'gev-field gev-field--compact gev-bh-input',
      attrs: { type: 'number', min: '0', 'data-bh-len-min': '' },
    }),
  );
  const lenMax = field(
    doc,
    controls,
    'Length ft max',
    el(doc, 'input', null, {
      cls: 'gev-field gev-field--compact gev-bh-input',
      attrs: { type: 'number', min: '0', 'data-bh-len-max': '' },
    }),
  );
  const seenSince = field(
    doc,
    controls,
    'Last seen since',
    el(doc, 'input', null, {
      cls: 'gev-field gev-field--compact gev-bh-input',
      attrs: { type: 'date', 'data-bh-seen-since': '' },
    }),
  );
  const areaSelect = field(
    doc,
    controls,
    'Area',
    el(doc, 'select', null, {
      cls: 'gev-field gev-field--compact gev-bh-input',
      attrs: { 'data-bh-area': '' },
    }),
  );
  for (const choice of AREA_CHOICES) {
    el(doc, 'option', areaSelect, {
      text: choice.label,
      attrs: { value: choice.id },
    });
  }
  const reportsRow = el(doc, 'label', controls, {
    cls: 'ui-checkbox gev-bh-check',
  });
  const reportsCheck = el(doc, 'input', reportsRow, {
    attrs: { type: 'checkbox', 'data-bh-reports': '' },
  });
  el(doc, 'span', reportsRow, { text: 'Has reports there' });
  const sortSelect = field(
    doc,
    controls,
    'Sort',
    el(doc, 'select', null, {
      cls: 'gev-field gev-field--compact gev-bh-input',
      attrs: { 'data-bh-sort': '' },
    }),
  );
  for (const choice of SORT_CHOICES) {
    el(doc, 'option', sortSelect, {
      text: choice.label,
      attrs: { value: choice.id },
    });
  }
  const dirSelect = field(
    doc,
    controls,
    'Direction',
    el(doc, 'select', null, {
      cls: 'gev-field gev-field--compact gev-bh-input',
      attrs: { 'data-bh-dir': '' },
    }),
  );
  for (const choice of DIRECTION_CHOICES) {
    el(doc, 'option', dirSelect, {
      text: choice.label,
      attrs: { value: choice.id },
    });
  }
  typeSelect.append(
    el(doc, 'option', null, { text: 'Any type', attrs: { value: '' } }),
  );
  flagSelect.append(
    el(doc, 'option', null, { text: 'Any flag', attrs: { value: '' } }),
  );

  const actions = el(doc, 'div', dialog, { cls: 'gev-bh-finder-actions' });
  const addTicked = el(doc, 'button', actions, {
    text: 'Add ticked',
    cls: 'gev-action-button ui-button--primary gev-bh-btn gev-bh-btn--primary',
    attrs: { type: 'button', 'data-bh-add-ticked': '' },
  });
  const note = el(doc, 'p', actions, { cls: 'gev-bh-finder-note' });

  const table = el(doc, 'table', dialog, {
    cls: 'gev-bh-finder-table',
    attrs: { 'data-bh-finder-table': '' },
  });
  const thead = el(doc, 'thead', table);
  const headRow = el(doc, 'tr', thead);
  el(doc, 'th', headRow, { text: '', attrs: { scope: 'col' } });
  for (const column of RESULT_COLUMNS) {
    el(doc, 'th', headRow, { text: column, attrs: { scope: 'col' } });
  }
  el(doc, 'th', headRow, { text: '', attrs: { scope: 'col' } });
  const tbody = el(doc, 'tbody', table);

  // ------------------------------------------------------------ behaviour --
  function setStatus(text, tone = '') {
    statusLine.textContent = text;
    statusLine.dataset.tone = tone;
  }

  function setNote(text) {
    note.textContent = text;
  }

  /** Show the controls and the table only when the directory can answer. */
  function applyDirectory() {
    const line = DIRECTORY_LINES[state.directory] ?? '';
    setStatus(line, state.directory === 'ready' ? '' : 'warn');
    const searchable = state.directory === 'ready';
    controls.hidden = !searchable;
    table.hidden = !searchable;
    actions.hidden = !searchable;
    // Adding by MMSI needs only the boat list, so it is offered whenever the
    // directory cannot be searched.
    const manualUseful =
      state.directory === 'loading' ||
      state.directory === 'unreadable' ||
      state.directory === 'off';
    manual.hidden = !manualUseful;
  }

  function searchParams() {
    const area = areaSelect.value || 'any';
    let bbox;
    let fallback = '';
    if (area === 'view') {
      const rect = typeof viewRect === 'function' ? viewRect() : null;
      if (
        Array.isArray(rect) &&
        rect.length === 4 &&
        rect.every(Number.isFinite)
      ) {
        bbox = rect;
      } else {
        fallback = 'Map view unknown — using the Gulf';
      }
    }
    return {
      params: {
        q: queryInput.value.trim() || undefined,
        type: typeSelect.value || undefined,
        flag: flagSelect.value || undefined,
        lenMin: lenMin.value || undefined,
        lenMax: lenMax.value || undefined,
        seenSince: seenSince.value || undefined,
        area: fallback ? 'gulf' : area,
        bbox,
        reports: reportsCheck.checked ? 1 : undefined,
        sort: sortSelect.value || 'name',
        dir: dirSelect.value || 'asc',
        limit: 50,
      },
      fallback,
    };
  }

  async function search() {
    if (closed || state.directory !== 'ready') return null;
    const { params, fallback } = searchParams();
    state.query = params.q ?? '';
    try {
      const answer = await client.search(params);
      state.directory = answer.status;
      if (state.directory !== 'ready') {
        applyDirectory();
        return null;
      }
      state.boats = answer.boats;
      state.total = answer.total;
      state.error = '';
      setNote(
        `${state.boats.length} of ${state.total} boats${fallback ? `. ${fallback}` : ''}`,
      );
      renderRows();
      return answer;
    } catch (error) {
      state.error = error?.code ?? 'error';
      setNote(`Search failed (${state.error})`);
      return null;
    }
  }

  function scheduleSearch() {
    if (timer != null) win.clearTimeout?.(timer);
    timer = win.setTimeout?.(() => {
      timer = null;
      void search();
    }, SEARCH_DELAY_MS);
  }

  function rowFor(boat) {
    const row = el(doc, 'tr', tbody, { attrs: { 'data-bh-mmsi': boat.mmsi } });
    const tickCell = el(doc, 'td', row);
    const tick = el(doc, 'input', tickCell, {
      cls: 'gev-bh-tick',
      attrs: { type: 'checkbox', 'data-bh-tick': boat.mmsi },
    });
    tick.checked = state.ticked.has(boat.mmsi);
    tick.addEventListener('change', () => {
      if (tick.checked) state.ticked.add(boat.mmsi);
      else state.ticked.delete(boat.mmsi);
    });
    el(doc, 'td', row, { text: nameOf(boat) });
    el(doc, 'td', row, {
      text: boat.typeName || boat.typeCode || '',
    });
    el(doc, 'td', row, { text: decimal(boat.lengthFt) });
    el(doc, 'td', row, { text: boat.flag ?? boat.flagCountry ?? '' });
    el(doc, 'td', row, { text: dateOf(boat.lastSeen) });
    el(doc, 'td', row, {
      text: boat.daysSeen == null ? '' : String(boat.daysSeen),
    });
    el(doc, 'td', row, { text: boat.mmsi });
    const addCell = el(doc, 'td', row);
    const addBtn = el(doc, 'button', addCell, {
      text: 'Add',
      cls: 'gev-action-button gev-bh-btn',
      attrs: { type: 'button', 'data-bh-add': boat.mmsi },
    });
    addBtn.addEventListener('click', () => void addOne(boat, addBtn));
    return row;
  }

  function renderRows() {
    tbody.textContent = '';
    for (const boat of state.boats) rowFor(boat);
    if (!state.boats.length) {
      const row = el(doc, 'tr', tbody);
      const cell = el(doc, 'td', row, {
        text: state.query
          ? 'No boats match that search'
          : 'No boats in the directory yet',
        cls: 'gev-bh-empty',
      });
      cell.setAttribute('colspan', String(RESULT_COLUMNS.length + 2));
    }
  }

  /** Mark a row as added, wherever it is in the table. */
  function markAdded(mmsi) {
    const row = [...tbody.querySelectorAll('[data-bh-mmsi]')].find(
      (candidate) => candidate.getAttribute('data-bh-mmsi') === mmsi,
    );
    const button = row?.querySelector?.(`[data-bh-add="${mmsi}"]`);
    if (button) {
      button.textContent = 'Added';
      button.disabled = true;
    }
  }

  async function addBoats(list) {
    if (!list.length || state.busy) return null;
    state.busy = true;
    try {
      const answer =
        list.length === 1
          ? await client.add(list[0]).then((one) => ({
              added: [one.boat],
              existed: one.existed ? [one.boat] : [],
              refused: [],
            }))
          : await client.addMany(list);
      const accepted = [...answer.added, ...answer.existed];
      for (const boat of accepted) {
        markAdded(boat.mmsi);
        onAdded(boat);
      }
      const refused = answer.refused.length
        ? `, ${answer.refused.length} refused`
        : '';
      setNote(
        `Added ${accepted.length} boat${accepted.length === 1 ? '' : 's'}${
          answer.existed.length
            ? ` (${answer.existed.length} already there)`
            : ''
        }${refused}`,
      );
      return answer;
    } catch (error) {
      setNote(`Could not add (${error?.code ?? 'error'})`);
      return null;
    } finally {
      state.busy = false;
    }
  }

  async function addOne(boat, button) {
    const answer = await addBoats([{ mmsi: boat.mmsi, name: nameOf(boat) }]);
    if (answer && button) {
      button.textContent = 'Added';
      button.disabled = true;
    }
    return answer;
  }

  async function addTickedBoats() {
    const chosen = state.boats.filter((boat) => state.ticked.has(boat.mmsi));
    if (!chosen.length) {
      setNote('Tick a boat first');
      return null;
    }
    return addBoats(
      chosen.map((boat) => ({ mmsi: boat.mmsi, name: nameOf(boat) })),
    );
  }

  async function addManual() {
    const mmsi = manualInput.value.trim();
    if (!MMSI.test(mmsi)) {
      setNote('An MMSI is nine digits');
      return null;
    }
    const answer = await addBoats([{ mmsi }]);
    if (answer) {
      manualInput.value = '';
      setNote(
        `Added ${mmsi}${answer.existed.length ? ' (already there)' : ''} — name it in Shared boats when the directory knows it`,
      );
    }
    return answer;
  }

  async function loadFacets() {
    try {
      const facets = await client.facets();
      for (const type of facets.types) {
        el(doc, 'option', typeSelect, {
          text: `${type.name} (${type.count})`,
          attrs: { value: type.name },
        });
      }
      for (const flag of facets.flags) {
        el(doc, 'option', flagSelect, {
          text: `${flag.name} (${flag.count})`,
          attrs: { value: flag.name },
        });
      }
      return facets;
    } catch (error) {
      setNote(`Type and flag lists unavailable (${error?.code ?? 'error'})`);
      return null;
    }
  }

  async function start() {
    try {
      const me = await client.me();
      state.directory = me.directory;
    } catch (error) {
      state.error = error?.code ?? 'error';
      state.directory = 'off';
    }
    if (closed) return null;
    applyDirectory();
    if (state.directory !== 'ready') return null;
    await loadFacets();
    if (closed) return null;
    return search();
  }

  // -------------------------------------------------------------- listeners --
  const onKeydown = (event) => {
    if (event.key !== 'Escape') return;
    event.preventDefault?.();
    close();
  };
  const onOverlayClick = (event) => {
    if (event.target === overlay) close();
  };
  doc.addEventListener('keydown', onKeydown);
  overlay.addEventListener('click', onOverlayClick);
  closeBtn.addEventListener('click', () => close());
  addTicked.addEventListener('click', () => void addTickedBoats());
  manualAdd.addEventListener('click', () => void addManual());
  queryInput.addEventListener('input', () => scheduleSearch());
  for (const select of [
    typeSelect,
    flagSelect,
    areaSelect,
    sortSelect,
    dirSelect,
    reportsCheck,
  ]) {
    select.addEventListener('change', () => void search());
  }
  seenSince.addEventListener('change', () => void search());
  // The length bounds are typed, so they wait for the same pause as the query
  // box; the spinner's input+change pair collapses into one search.
  for (const input of [lenMin, lenMax]) {
    input.addEventListener('input', () => scheduleSearch());
    input.addEventListener('change', () => scheduleSearch());
  }

  function close() {
    if (closed) return;
    closed = true;
    if (timer != null) win.clearTimeout?.(timer);
    timer = null;
    doc.removeEventListener('keydown', onKeydown);
    overlay.remove();
    opener?.focus?.();
  }

  applyDirectory();
  setNote('');
  queryInput.focus?.();
  void start();

  return {
    state,
    close,
    destroy: close,
    search,
    addManual,
    addTicked: addTickedBoats,
    overlay,
    dialog,
  };
}
