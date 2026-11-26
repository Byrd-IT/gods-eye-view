// SPLAT TOOLS is a card in the right-hand rail of panels (ContextView.vue
// #splat-tools-panel), wired like MAP LAYERS: it hosts the "Splats" list
// (prepended by byrdit/ranchMaps/panel.js through its splatContainer option —
// owner correction 2026-11-26, separate menus) above byrdit/splatAreas (the
// "Splat build areas" tool) and byrdit/photoCoverage (look-through,
// Previous/Next), which used to sit at the very bottom of MAP LAYERS, below
// nine layer groups, where they could not be found.
// Behaviour of the sections is in splatAreas/panel.test.mjs and
// photoCoverage/panel.test.mjs; this file checks the wiring and the
// stylesheets.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import {
  SPLAT_TOOLS_BODY_ID,
  SPLAT_TOOLS_ID,
} from '../byrdit/splatTools/splatToolsCard.js';

const read = (file) =>
  readFileSync(new URL(`../../${file}`, import.meta.url), 'utf8');
const count = (text, needle) => text.split(needle).length - 1;

test('the SPLAT TOOLS card is a hidden collapsed launcher right after MAP LAYERS', () => {
  assert.equal(SPLAT_TOOLS_ID, 'splat-tools-panel');
  assert.equal(SPLAT_TOOLS_BODY_ID, 'gev-splat-tools-body');
  const context = read('src/ui/views/ContextView.vue');
  const tag =
    context.match(/<RailPanel\s+id="splat-tools-panel"[^>]*>/)?.[0] ?? '';
  assert.match(tag, /start-collapsed/);
  assert.match(tag, /\bhidden\b/, 'shown only when a section is attached');
  assert.match(tag, /sideways/);
  assert.match(tag, /rail-scroller/);
  assert.match(tag, /:title="t\('SPLAT TOOLS'\)"/);
  assert.match(context, /id="gev-splat-tools-body"/);
  assert.match(context, /id="gev-splat-tools-body"\s+class="gev-st-body"/);
  const at = (id) => context.indexOf(`id="${id}"`);
  assert.ok(
    at('map-layers-panel') < at('splat-tools-panel') &&
      at('splat-tools-panel') < at('solunar-panel'),
    'rail order: Map layers, Splat tools, Solunar',
  );
});

test('panel chrome, rail layout and the dock catalog know the card', () => {
  const chrome = read('src/ui/panelChrome.js');
  assert.equal(count(chrome, "'splat-tools-panel'"), 1);
  // Cockpit folds it like the other launchers.
  const cockpit = chrome.slice(
    chrome.indexOf('COCKPIT_ENTRY_COLLAPSE_PANEL_IDS'),
  );
  assert.ok(cockpit.indexOf("'splat-tools-panel'") < cockpit.indexOf(']'));
  const layout = read('src/ui/panelLayoutController.js');
  assert.equal(
    count(layout, '_splatToolsPanel'),
    count(layout, '_mapLayersPanel'),
    'the rail lays out and watches SPLAT TOOLS wherever it does MAP LAYERS',
  );
  assert.match(
    read('src/ui/panelRailCatalog.js'),
    /'splat-tools-panel': \{ icon: 'view_in_ar', label: msg\('SPLAT TOOLS'\) \}/,
  );
  assert.match(read('index.html'), /icon_names=[^"&]*\bview_in_ar\b/);
});

test('every rail rule written for MAP LAYERS has its SPLAT TOOLS twin', () => {
  for (const file of ['layers.css', 'responsive.css', 'mobile-shell.css']) {
    const css = read(`src/ui/styles/${file}`);
    assert.ok(count(css, 'map-layers-panel') > 0, `${file} has rail rules`);
    assert.equal(
      count(css, 'splat-tools-panel'),
      count(css, 'map-layers-panel'),
      `${file} selector parity`,
    );
  }
  assert.match(read('style.css'), /styles\/map-layers\.css/);
});

test('the collapsed launcher keeps the arrow inside and hides its body; hidden hides the card', () => {
  const css = read('src/ui/styles/map-layers.css');
  const title = css.match(
    /#right-context-rail #splat-tools-panel \.panel-title,\n#right-context-rail #map-layers-panel \.panel-title \{([^}]*)\}/,
  )?.[1];
  assert.ok(title, 'SPLAT TOOLS wraps its two words like MAP LAYERS');
  assert.match(title, /white-space: normal/);
  assert.match(title, /min-width: 0/);
  assert.match(
    css,
    /#splat-tools-panel\.collapsed \.gev-st-body,/,
    'the collapsed body is listed with the hidden card',
  );
  assert.match(
    css,
    /#map-layers-panel\.collapsed \.gev-ml-body \{\s*display: none !important;/,
  );
  assert.match(css, /#splat-tools-panel\[hidden\]/);
  // The body keeps the look the sections had inside MAP LAYERS.
  assert.match(css, /\.gev-st-body,\s*\n\.gev-ml-body \{/);
});

test('the basemap mounts both sections into the SPLAT TOOLS body, areas first', () => {
  const index = read('src/byrdit/basemap/index.js');
  const mount = index.slice(
    index.indexOf('const splatCard = ensureSplatToolsCard'),
    index.indexOf('const imageryVoice'),
  );
  assert.match(mount, /ensureSplatToolsCard/);
  assert.match(mount, /splatCard\?\.body \?\? coverageCard\?\.body/);
  assert.equal(count(mount, 'container: toolsHost'), 2);
  assert.ok(
    mount.indexOf('attachSplatAreasPanel') <
      mount.indexOf('attachCoveragePanel'),
    'Splat build areas comes before Photo coverage',
  );
  assert.match(mount, /splatCard\.show\(\)/, 'the card opens for its sections');
  const detach = index.slice(index.indexOf('const detach = () => {'));
  assert.match(
    detach.slice(0, detach.indexOf('};')),
    /splatCard\?\.hide\(\);/,
    'detaching the basemap takes the SPLAT TOOLS card away again',
  );
});

test('the basemap sends the splats list to SPLAT TOOLS from the RANCH MAPS mount', () => {
  const index = read('src/byrdit/basemap/index.js');
  const ranch = index.slice(
    index.indexOf('const ranchCard = ensureRanchMapsCard'),
    index.indexOf('const imageryVoice'),
  );
  assert.match(ranch, /attachRanchMapsPanel\(\{/, 'the panel still mounts');
  assert.match(
    ranch,
    /splatContainer: splatCard\?\.body \?\? ranchCard\.body/,
    'the splat list is prepended into the SPLAT TOOLS body, ranch body as the old-shell fallback',
  );
  const call = ranch.slice(ranch.indexOf('attachRanchMapsPanel({'));
  assert.ok(
    call.indexOf('splatContainer:') < call.indexOf('listMaps:'),
    'the splat container rides on the attach call with the map list',
  );
  // The card must be on screen for the splat list even when neither of its own
  // two sections attached, so the RANCH MAPS block opens it too.
  const shown = ranch.slice(ranch.indexOf('if (ranchMaps)'));
  assert.match(
    shown,
    /ranchCard\.show\(\);[\s\S]*?splatCard\?\.show\(\);/,
    'SPLAT TOOLS opens for the splat list alongside RANCH MAPS',
  );
  assert.match(shown, /ranchMaps\.update\(overlays\.state\(\)\)/);
});
