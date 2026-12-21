import { t } from '../../i18n/index.js';
import { ensureMapLayersCard } from './mapLayersCard.js';
import {
  createFishingSection,
  createOceanCatalogRows,
  createDataRowBridge,
  fishingOverlayIds,
} from './fishingSection.js';
import { syncChipGroup } from '../../ui/chipGroup.js';
import { withCanopyLow } from './canopyOptions.js';
import { createSlider } from '../../ui/slider.js';
import { SPLAT_DETAIL_FACTORS, detailLabel } from './splatDetail.js';
import {
  ALL_OVERLAY_GROUPS,
  groupOfOverlay,
  overlayMatches,
} from './overlayGroups.js';

/**
 * Map layers panel (BASEMAP M2 follow-up): one row per overlay with a
 * checkbox, an opacity range and raise/lower buttons. In the Map layers rail
 * card (grouped) the rows sit in collapsible groups (Lakes, Topo, Hillshade
 * ...) under a search box; elsewhere (and in tests) they are one flat list,
 * top of the stack first. Floats bottom-left when no card can host it.
 * Plain DOM, text via textContent only.
 */

export const OVERLAYS_PANEL_ID = 'gev-overlays-panel';

/** Groups that start expanded in the card; the others open on demand. */
const DEFAULT_OPEN_GROUPS = Object.freeze(['lakes', 'ranch']);

// All look and layout is CSS (src/ui/styles/map-layers.css, .gev-ov-*) on the
// shared tokens; raise/lower are the shared .data-toggle-chip (chipGroup.js)
// and the opacity range is the shared .gev-quantitative-slider (ui/slider.js).

/**
 * The note for a 3D row, composed and TRANSLATED at update/update-render
 * time — never at module import, or a page that switches locale would keep
 * the import-time wording for the session's lifetime. Priority: the
 * transient load state, then the request-gate failure (a specific failure
 * beats the generic one), then the phone pressure pause, then the steady
 * phone-mode note.
 */
function noteText(layer) {
  if (layer.status === 'loading') return t('Loading 3D model...');
  // A specific gate failure beats the generic one...
  if (layer.status === 'failed' && layer.gateError)
    return t('The 3D model request gate could not be created');
  if (layer.status === 'failed' && layer.phoneVariantMissing)
    return t('The phone 3D model is unavailable');
  if (layer.status === 'failed') return t('The 3D model could not be loaded');
  // ...and the pressure pause says what is actually happening.
  if (layer.pressurePaused) {
    return layer.pressureStalled
      ? t(
          'Stalled under memory pressure: nothing loading, waiting for memory to free up',
        )
      : t('Paused under memory pressure: no new 3D tile loads');
  }
  return layer.phoneMode ? t('Phone mode: softer model to save memory') : '';
}

/** A Gaussian-splat 3D row: no canopy cut and no opacity control. */
const isSplatRow = (layer) =>
  layer?.kind === '3d' && (layer.splat === true || layer.model?.splat === true);

function el(doc, tag, parent, { text, cls, attrs } = {}) {
  const node = doc.createElement(tag);
  if (text != null) node.textContent = text;
  if (cls) node.className = cls;
  for (const [k, v] of Object.entries(attrs ?? {})) node.setAttribute(k, v);
  parent?.append(node);
  return node;
}

/**
 * @param {{container: object, state: {layers: object[]}, onEnabled: Function,
 *   onOpacity: Function, onMove?: Function, onCanopy?: Function,
 *   onFlyTo?: Function, embedded?: boolean,
 *   grouped?: boolean, onOpenAerial?: Function|null, onQuery?: Function|null,
 *   doc?: object}} options
 */
export function createOverlaysPanel({
  container,
  state,
  onEnabled,
  onOpacity,
  onMove = () => {},
  onCanopy = () => {},
  onDetail = () => {},
  onPhone = () => {},
  onFlyTo = () => {},
  embedded = false,
  grouped = false,
  onOpenAerial = null,
  onQuery = null,
  doc = container?.ownerDocument ?? globalThis.document,
}) {
  if (!doc?.createElement || !container) return null;
  const panel = el(doc, 'div', null, {
    attrs: {
      id: OVERLAYS_PANEL_ID,
      role: 'group',
      'aria-label': t('Map layers'),
      ...(embedded ? { 'data-embedded': 'true' } : {}),
    },
    cls: embedded ? 'gev-ov-panel' : 'gev-ov-panel gev-ov-float',
  });

  // Phone mode applies to every model, so present one panel-wide switch.
  const firstModel = state.layers.find((layer) => layer.kind === '3d');
  let phoneState = firstModel;
  const phone = firstModel
    ? el(doc, 'button', panel, {
        cls: 'data-toggle-chip gev-ov-phone',
        attrs: { type: 'button', 'aria-pressed': 'false' },
      })
    : null;
  phone?.addEventListener('click', () =>
    onPhone(firstModel.id, !phoneState?.phoneMode),
  );

  // ---- grouped chrome: search, aerial hint, empty note, group sections ----
  const groups = new Map(); // group id -> {section, head, count, body, open, title}
  let search = null;
  let empty = null;
  let query = '';
  if (grouped) {
    const bar = el(doc, 'div', panel, { cls: 'gev-ov-search' });
    search = el(doc, 'input', bar, {
      cls: 'gev-ov-search-input',
      attrs: {
        type: 'search',
        'aria-label': t('Search map layers'),
        placeholder: t('Search map layers'),
        autocomplete: 'off',
        spellcheck: 'false',
      },
    });
    if (typeof onOpenAerial === 'function') {
      const aerial = el(doc, 'button', panel, {
        cls: 'data-toggle-chip gev-ov-aerial',
        text: t('Aerial and historic imagery: open Time Travel'),
        attrs: { type: 'button' },
      });
      aerial.addEventListener('click', () => onOpenAerial());
    }
    empty = el(doc, 'p', panel, {
      cls: 'gev-ov-empty',
      text: t('No map layers match your search'),
      attrs: { role: 'status' },
    });
    empty.hidden = true;
    for (const group of ALL_OVERLAY_GROUPS) {
      const section = el(doc, 'section', panel, {
        cls: 'gev-ov-group',
        attrs: { 'data-group': group.id },
      });
      const title = t(group.title, group.titleValues);
      const head = el(doc, 'button', section, {
        cls: 'gev-ov-group-head',
        attrs: { type: 'button', 'aria-expanded': 'false' },
      });
      const caret = el(doc, 'span', head, {
        cls: 'gev-ov-group-caret',
        attrs: { 'aria-hidden': 'true' },
      });
      el(doc, 'span', head, { cls: 'gev-ov-group-title', text: title });
      const count = el(doc, 'span', head, { cls: 'gev-ov-group-count' });
      const body = el(doc, 'div', section, { cls: 'gev-ov-group-body' });
      const entry = {
        section,
        head,
        count,
        caret,
        body,
        title,
        open: DEFAULT_OPEN_GROUPS.includes(group.id),
        rows: 0,
      };
      head.addEventListener('click', () => {
        // While searching every matching group is forced open, so a click
        // would change nothing on screen: ignore it and keep the saved state.
        if (query.trim() !== '') return;
        entry.open = !entry.open;
        applyView();
      });
      groups.set(group.id, entry);
    }
  }

  const rows = new Map();
  /** True when the Fishing block moved this row into its own list. */
  const isBorrowed = (r) =>
    r?.row?.getAttribute?.('data-fishing-chart') === 'true';
  const rowGroup = new Map(); // layer id -> group id
  for (const layer of state.layers) {
    const groupId = groupOfOverlay(layer.id).id;
    rowGroup.set(layer.id, groupId);
    const row = el(doc, 'div', grouped ? groups.get(groupId).body : panel, {
      cls: 'gev-ov-row',
      attrs: { 'data-overlay': layer.id },
    });
    if (grouped) groups.get(groupId).rows += 1;
    const head = el(doc, 'div', row, { cls: 'gev-ov-head' });
    const label = el(doc, 'label', head, {
      text: ` ${layer.name}`,
      cls: 'gev-ov-name',
    });
    const box = el(doc, 'input', null, {
      attrs: { type: 'checkbox', 'aria-label': layer.name },
    });
    label.prepend(box);
    const moves = el(doc, 'span', head, { cls: 'gev-ov-moves' });
    const moveSpecs = [
      ['up', '\u25B2', t('Raise layer')],
      ['down', '\u25BC', t('Lower layer')],
    ];
    syncChipGroup(
      moves,
      moveSpecs.map(([direction, glyph, text]) => ({
        id: direction,
        label: glyph,
        title: text,
      })),
    );
    const [up, down] = [...moves.children];
    moveSpecs.forEach(([direction, , text], i) => {
      const button = [up, down][i];
      button.setAttribute('data-move', direction);
      button.setAttribute('aria-label', `${text}: ${layer.name}`);
      // Actions, not toggles: drop the pressed/busy state chips carry.
      button.removeAttribute?.('aria-pressed');
      button.removeAttribute?.('aria-busy');
      button.addEventListener('click', () => onMove(layer.id, direction));
    });
    // A 3D model is not part of the imagery stack: nothing to raise or lower.
    if (layer.kind === '3d') moves.hidden = true;
    // A splat is drawn as one surface: its opacity and canopy cut do not
    // apply. Keep the same DOM so the update path stays one code path, but
    // hide those controls (the row's checkbox, phone chip and note remain).
    const splat = isSplatRow(layer);
    const line = el(doc, 'div', row, { cls: 'gev-ov-line' });
    const range = createSlider({
      documentRef: doc,
      min: '0',
      max: '100',
      step: '5',
      ariaLabel: `${layer.name}: ${t('Opacity')}`,
    });
    line.append(range);
    const out = el(doc, 'output', line, { cls: 'gev-slider-value' });
    if (splat) {
      line.hidden = true;
      range.hidden = true;
      out.hidden = true;
    }
    // 3D builds: canopy cut (Off / 90 ft / 120 ft above local ground) and a
    // shortcut to fly to the model. Rows of flat layers have neither.
    let cut = null;
    let note = null;
    let detail = null;
    if (layer.kind === '3d') {
      cut = el(doc, 'div', row, {
        cls: 'gev-ov-cut',
        attrs: { role: 'group', 'aria-label': t('Cut canopy above') },
      });
      if (splat) cut.hidden = true;
      // Splat rows: detail (budget) buttons; mesh rows have none.
      if (splat)
        detail = el(doc, 'div', row, {
          cls: 'gev-ov-cut gev-ov-detail',
          attrs: { role: 'group', 'aria-label': t('Splat detail') },
        });
      note = el(doc, 'span', row, {
        cls: 'gev-ov-3d-note',
        attrs: { role: 'status' },
      });
    }
    if (splat) row.setAttribute?.('data-splat', 'true');
    box.addEventListener('change', () =>
      onEnabled(layer.id, Boolean(box.checked)),
    );
    range?.addEventListener('input', () =>
      onOpacity(layer.id, Number(range.value) / 100),
    );
    rows.set(layer.id, {
      cut,
      detail,
      note,
      row,
      box,
      range,
      out,
      up,
      down,
      layer,
      on: Boolean(layer.enabled),
    });
  }

  /** Search + expand state -> row / group visibility and the group counts. */
  function applyView() {
    if (!grouped) return;
    const searching = query.trim() !== '';
    let shown = 0;
    for (const [groupId, entry] of groups) {
      let matches = 0;
      let on = 0; // enabled layers in the group
      let onShown = 0; // enabled layers among the rows the search shows
      let total = 0; // rows this group still owns (borrowed ones are elsewhere)
      for (const [id, r] of rows) {
        if (rowGroup.get(id) !== groupId) continue;
        // Rows the Fishing block borrowed are drawn there, in its own list:
        // they must not be hidden by this panel's search, counted twice, or
        // leave this group looking populated when it is empty.
        if (isBorrowed(r)) continue;
        total += 1;
        const hit = overlayMatches(r.layer, entry.title, query);
        r.row.hidden = !hit;
        if (hit) matches += 1;
        if (r.on) on += 1;
        if (r.on && hit) onShown += 1;
      }
      shown += matches;
      entry.section.hidden = total === 0 || matches === 0;
      const expanded = searching ? matches > 0 : entry.open;
      entry.body.hidden = !expanded;
      entry.head.setAttribute('aria-expanded', String(expanded));
      entry.caret.textContent = expanded ? '\u25BE' : '\u25B8';
      // The badge always describes the rows on screen: on/total, or the match
      // count while searching (on among the matches / the matches).
      entry.count.textContent = searching
        ? onShown
          ? `${onShown}/${matches}`
          : `${matches}`
        : on
          ? `${on}/${total}`
          : `${total}`;
    }
    empty.hidden = shown > 0 || !rows.size;
  }
  if (grouped) {
    search.addEventListener('input', () => {
      query = String(search.value ?? '');
      // Rows the Fishing block borrowed are in its own list, where this
      // panel's visibility rules cannot reach them: hand it the same query so
      // one search box filters the whole card, chart rows included.
      onQuery?.(query);
      applyView();
    });
    applyView();
  }

  container.append(panel);
  let shownOrder = state.layers.map((layer) => layer.id).join();
  const api = {
    element: panel,
    update(next) {
      phoneState =
        next.layers.find((layer) => layer.id === firstModel?.id) ?? phoneState;
      if (phone) {
        phone.textContent = t('Phone mode');
        phone.setAttribute(
          'aria-pressed',
          String(Boolean(phoneState?.phoneMode)),
        );
        phone.setAttribute(
          'title',
          t('Phone mode: softer model to save memory'),
        );
        phone.className = `data-toggle-chip gev-ov-phone${phoneState?.phoneMode ? ' active' : ''}`;
      }
      const nextOrder = next.layers.map((layer) => layer.id);
      // Reorder rows only for a full, changed ordering (append moves a node).
      if (
        nextOrder.length === rows.size &&
        nextOrder.every((id) => rows.has(id)) &&
        nextOrder.join() !== shownOrder
      ) {
        shownOrder = nextOrder.join();
        for (const id of nextOrder) {
          const row = rows.get(id);
          // A row the Fishing block borrowed belongs to ITS list. Appending it
          // here would pull it out of the block on every state update, leaving
          // the card with a hole where its chart row was.
          if (isBorrowed(row)) continue;
          (grouped ? groups.get(rowGroup.get(id)).body : panel).append(row.row);
        }
      }
      next.layers.forEach((layer, index) => {
        const row = rows.get(layer.id);
        if (!row) return;
        row.layer = layer;
        const pct = Math.round(layer.opacity * 100);
        row.on = Boolean(layer.enabled);
        row.box.checked = row.on;
        if (row.range) {
          row.range.value = String(pct);
          row.range.disabled = !layer.enabled;
          row.range.setAttribute('aria-valuetext', `${pct}%`);
          row.out.textContent = `${pct}%`;
        }
        if (row.cut) {
          const feet = layer.canopyFt ?? null;
          syncChipGroup(row.cut, [
            {
              id: 'off',
              label: t('Full model'),
              active: feet === null,
              title: t('Show the whole model, tree tops included'),
            },
            // The 60 ft low cut is offered even when the state was built
            // from an older config that still carried [90, 120] only.
            ...withCanopyLow(layer.canopyOptionsFt ?? [], feet).map((ft) => ({
              id: String(ft),
              label: t('Cut above {ft} ft', { ft }),
              active: feet === ft,
              title: t(
                'Hide everything higher than {ft} ft above local ground',
                {
                  ft,
                },
              ),
            })),
            {
              id: 'fly',
              label: t('Fly to'),
              disabled: !layer.enabled,
              title: t('Fly to this model and keep Byrd-IT Open selected'),
            },
          ]);
          for (const button of row.cut.children) {
            const chip = button.dataset.chipId;
            if (chip === 'fly') {
              button.removeAttribute?.('aria-pressed');
              button.removeAttribute?.('aria-busy');
            }
            if (button.dataset.bound === '1') continue;
            button.dataset.bound = '1';
            // Toggles read the row's LATEST state (the closure's `layer` is
            // the update that first bound the chip).
            button.addEventListener('click', () => {
              if (chip === 'fly') onFlyTo(layer.id);
              else onCanopy(layer.id, chip === 'off' ? null : Number(chip));
            });
          }
        }
        if (row.detail) {
          const active = layer.detail ?? 1;
          syncChipGroup(
            row.detail,
            SPLAT_DETAIL_FACTORS.map((factor) => ({
              id: String(factor),
              label: detailLabel(factor),
              active: active === factor,
              title: t('{factor} splat detail: higher is sharper and slower', {
                factor: detailLabel(factor),
              }),
            })),
          );
          for (const button of row.detail.children) {
            if (button.dataset.bound === '1') continue;
            button.dataset.bound = '1';
            button.addEventListener('click', () =>
              onDetail(layer.id, Number(button.dataset.chipId)),
            );
          }
        }
        // The note is composed and translated NOW, in this render pass. A
        // splat has a note but no canopy cut, so it sits outside that block.
        if (row.note) row.note.textContent = noteText(layer);
        if (nextOrder.length === rows.size) {
          row.up.disabled = index === 0;
          row.down.disabled = index === nextOrder.length - 1;
        }
      });
      applyView();
    },
    /** The row element this panel painted for a layer (null when absent). */
    rowElement: (id) => rows.get(id)?.row ?? null,
    setVisible(visible) {
      panel.hidden = !visible; // .gev-ov-panel[hidden] in map-layers.css
    },
    destroy() {
      panel.remove();
    },
  };
  api.update(state);
  return api;
}

/**
 * createPanel for attachOverlays(): the Map layers rail card, else float.
 * `onOpenAerial` (optional) adds the "open Time Travel" shortcut for the
 * NAIP / historic aerial year slider, which stays in the Time Travel card.
 */
export function createOverlaysMenuPanel(
  options,
  { ensureCard = ensureMapLayersCard, create = createOverlaysPanel } = {},
) {
  const doc =
    options.doc ?? options.container?.ownerDocument ?? globalThis.document;
  const card = ensureCard(doc);
  if (!card) return create(options);
  // The block is created after the panel (the panel's search box reports to
  // it), so the option is a closure over this binding, never a captured null.
  let fishing = null;
  const panel = create({
    ...options,
    container: card.body,
    embedded: true,
    grouped: true,
    onQuery: (nextQuery) => fishing?.setQuery?.(nextQuery),
    doc,
  });
  if (!panel) return null;
  // Fishing is the first block of the card: real toggles for the ten ocean
  // layers (through their own Data Layers rows) and for the runtime sea-floor
  // chart overlays that are actually offered, so this block never mounts,
  // fetches or registers a layer of its own. The private rows only appear
  // after the server's own gate answers for this login.
  let current = options.state ?? { layers: [] };
  const overlayRows = () =>
    (current.layers ?? [])
      .filter((layer) => fishingOverlayIds([layer]).length === 1)
      .map((layer) => ({
        id: layer.id,
        label: layer.name,
        enabled: Boolean(layer.enabled),
        opacity: layer.opacity ?? 1,
        // The panel's OWN row, moved into the Fishing list: one control per
        // layer in this card, and it keeps every control the row ships with.
        element: panel.rowElement?.(layer.id) ?? null,
      }));
  // Ocean rows are driven by the APPLICATION layer catalog — the data
  // manager that owns enable state plus the per-layer opacity model that
  // owns the Data Layers sliders — never by `current.layers`. That is this
  // panel's OVERLAY list (imagery and vector charts from
  // /basemap/config.json), which carries no ocean id at all: an adapter built
  // on it answered "no such row" for every ocean toggle, so each control
  // reverted. The catalog is published by the app's data phase, which runs
  // AFTER this panel mounts, so it is resolved on every read; a page without
  // it (headless doc, embed) answers from the painted Data Layers rows.
  const catalogHandle = () =>
    doc?.defaultView?.__gevLayerCatalog ??
    globalThis.window?.__gevLayerCatalog ??
    null;
  const getDataManager =
    options.getDataManager ?? (() => catalogHandle()?.dataManager ?? null);
  const getLayerOpacity =
    options.getLayerOpacity ?? (() => catalogHandle()?.opacity ?? null);
  const layerRows = createOceanCatalogRows({
    getManager: getDataManager,
    getOpacity: getLayerOpacity,
    fallback: createDataRowBridge(doc),
  });
  // Only a document that can build elements can host the block; a headless
  // doc still gets the Map layers panel exactly as before.
  fishing =
    typeof doc?.createElement === 'function'
      ? createFishingSection({
          doc,
          layerRows,
          overlays: {
            rows: overlayRows,
            setEnabled: (id, on) => options.onEnabled?.(id, on),
            setOpacity: (id, value) => options.onOpacity?.(id, value),
          },
          ...(options.fishing ?? {}),
        })
      : null;
  // Dispose the previous block the supported way: destroy() hands its borrowed
  // rows back to this panel, a bare remove() would delete them with it.
  const previous = card.__gevFishingSection ?? null;
  previous?.destroy?.();
  card.__gevFishingSection = fishing;
  if (fishing && card.body?.prepend) card.body.prepend(fishing.element);
  let claimed = false;
  const release = () => {
    if (!claimed) return;
    claimed = false;
    card.hide();
  };
  return {
    element: panel.element,
    update: (next) => {
      current = next ?? current;
      panel.update(next);
      fishing?.update(next);
    },
    setVisible(visible) {
      panel.setVisible(visible);
      if (visible) {
        if (!claimed) {
          claimed = true;
          card.show();
        }
        // The card is on screen: re-read the live catalog, whose model can be
        // published at any point after this block mounted.
        fishing?.sync?.();
      } else release();
    },
    destroy() {
      release();
      fishing?.destroy();
      panel.destroy();
    },
  };
}
