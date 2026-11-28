// RANCH MAPS is a card in the right-hand rail of panels (ContextView.vue
// #ranch-maps-panel), wired like MAP LAYERS: it hosts byrdit/ranchMaps (the
// COLMAP map builds only, each with a map switch and a cameras switch; the
// splats moved to the top of SPLAT TOOLS, owner correction 2026-11-26),
// mounted from src/byrdit/basemap/index.js. Behaviour of the panel is
// in ranchMaps/panel.test.mjs; this file checks the wiring and the stylesheets.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import {
  RANCH_MAPS_BODY_ID,
  RANCH_MAPS_ID,
} from '../byrdit/ranchMaps/ranchMapsCard.js';

const read = (file) =>
  readFileSync(new URL(`../../${file}`, import.meta.url), 'utf8');
const count = (text, needle) => text.split(needle).length - 1;

test('the RANCH MAPS card is a hidden collapsed launcher between MAP LAYERS and SPLAT TOOLS', () => {
  assert.equal(RANCH_MAPS_ID, 'ranch-maps-panel');
  assert.equal(RANCH_MAPS_BODY_ID, 'gev-ranch-maps-body');
  const context = read('src/ui/views/ContextView.vue');
  const tag =
    context.match(/<RailPanel\s+id="ranch-maps-panel"[^>]*>/)?.[0] ?? '';
  assert.match(tag, /start-collapsed/);
  assert.match(tag, /\bhidden\b/, 'shown only when its panel is attached');
  assert.match(tag, /sideways/);
  assert.match(tag, /rail-scroller/);
  assert.match(tag, /:title="t\('RANCH MAPS'\)"/);
  assert.match(context, /id="gev-ranch-maps-body"/);
  assert.match(context, /id="gev-ranch-maps-body"\s+class="gev-rm-body"/);
  const at = (id) => context.indexOf(`id="${id}"`);
  assert.ok(
    at('map-layers-panel') < at('ranch-maps-panel') &&
      at('ranch-maps-panel') < at('splat-tools-panel') &&
      at('splat-tools-panel') < at('solunar-panel'),
    'rail order: Map layers, Ranch maps, Splat tools, Solunar',
  );
});

test('panel chrome, rail layout and the dock catalog know the card', () => {
  const chrome = read('src/ui/panelChrome.js');
  assert.equal(count(chrome, "'ranch-maps-panel'"), 1);
  // Cockpit folds it like the other launchers.
  const cockpit = chrome.slice(
    chrome.indexOf('COCKPIT_ENTRY_COLLAPSE_PANEL_IDS'),
  );
  assert.ok(cockpit.indexOf("'ranch-maps-panel'") < cockpit.indexOf(']'));
  const layout = read('src/ui/panelLayoutController.js');
  assert.equal(
    count(layout, '_ranchMapsPanel'),
    count(layout, '_mapLayersPanel'),
    'the rail lays out and watches RANCH MAPS wherever it does MAP LAYERS',
  );
  assert.match(
    read('src/ui/panelRailCatalog.js'),
    /'ranch-maps-panel': \{ icon: 'landscape', label: msg\('RANCH MAPS'\) \}/,
  );
  assert.match(read('index.html'), /icon_names=[^"&]*\blandscape\b/);
});

test('every rail rule written for MAP LAYERS has its RANCH MAPS twin', () => {
  for (const file of ['layers.css', 'responsive.css', 'mobile-shell.css']) {
    const css = read(`src/ui/styles/${file}`);
    assert.ok(count(css, 'map-layers-panel') > 0, `${file} has rail rules`);
    assert.equal(
      count(css, 'ranch-maps-panel'),
      count(css, 'map-layers-panel'),
      `${file} selector parity`,
    );
  }
  assert.match(read('style.css'), /styles\/map-layers\.css/);
});

test('the collapsed launcher keeps the arrow inside, hides its body, and hidden hides the card', () => {
  const css = read('src/ui/styles/map-layers.css');
  const title = css.match(
    /#right-context-rail #ranch-maps-panel \.panel-title,\n#right-context-rail #splat-tools-panel \.panel-title,\n#right-context-rail #map-layers-panel \.panel-title \{([^}]*)\}/,
  )?.[1];
  assert.ok(title, 'RANCH MAPS wraps its two words like MAP LAYERS');
  assert.match(title, /white-space: normal/);
  assert.match(title, /min-width: 0/);
  assert.match(
    css,
    /#ranch-maps-panel\.collapsed \.gev-rm-body,/,
    'the collapsed body is listed with the hidden card',
  );
  assert.match(css, /#ranch-maps-panel\[hidden\]/);
  // The body keeps the look the other rail cards' bodies have.
  assert.match(css, /\.ranch-maps-panel-inner,\s*\n\.splat-tools-panel-inner,/);
  assert.match(css, /\.gev-rm-body,\s*\n\.gev-st-body,\s*\n\.gev-ml-body \{/);
});

test('the basemap mounts the RANCH MAPS panel into the card body and feeds it overlay state', () => {
  const index = read('src/byrdit/basemap/index.js');
  assert.match(
    index,
    /import \{ ensureRanchMapsCard \} from '\.\.\/ranchMaps\/ranchMapsCard\.js';/,
  );
  assert.match(
    index,
    /import \{ attachRanchMapsPanel \} from '\.\.\/ranchMaps\/panel\.js';/,
  );
  const mount = index.slice(
    index.indexOf('const ranchCard = ensureRanchMapsCard'),
    index.indexOf('const imageryVoice'),
  );
  assert.match(mount, /if \(ranchCard && overlays\)/, 'only with both');
  assert.match(mount, /createCoverageStore\(\{ fetchImpl \}\)/);
  assert.match(mount, /listMaps: \(\) => coverageStore\.listMaps\(\)/);
  assert.match(mount, /attachRanchMapsPanel\(\{/);
  assert.match(mount, /container: ranchCard\.body/);
  assert.match(
    mount,
    /setEnabled: \(id, on\) => overlays\?\.setEnabled\(id, on\) \?\? false/,
  );
  assert.match(mount, /flyTo: \(id\) => overlays\?\.flyTo\(id\) \?\? false/);
  assert.match(
    mount,
    /ranchMaps\.update\(overlays\.state\(\)\)/,
    'the rows made before the mount are handed over',
  );
  assert.match(mount, /ranchCard\.show\(\)/);
  // The MAP LAYERS panel is unchanged: one menu panel, its methods forwarded,
  // and its update also feeds the ranch panel.
  assert.equal(count(index, 'createOverlaysMenuPanel('), 1);
  assert.match(
    index,
    /setVisible: \(visible\) => panel\.setVisible\?\.\(visible\)/,
  );
  assert.match(
    index,
    /panel\.update\?\.\(state\);\s*\n\s*ranchMaps\?\.update\?\.\(state\);/,
  );
  assert.match(index, /destroy: \(\) => panel\.destroy\?\.\(\)/);
  const detach = index.slice(index.indexOf('const detach = () => {'));
  const body = detach.slice(0, detach.indexOf('\n      };'));
  assert.match(body, /ranchMaps\?\.detach\?\.\(\);/, 'detach takes it down');
  assert.match(body, /ranchCard\?\.hide\(\);/, 'and hides the card again');
});
