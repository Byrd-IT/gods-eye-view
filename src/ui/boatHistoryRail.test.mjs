// The BOAT HISTORY card is a right-rail launcher like DRONE FLIGHT PLAN
// (src/ui/dronePlanRail.test.mjs): ContextView hosts the markup, the panel
// catalog names its glyph, the chrome knows it, the layout controller lays it
// out, and the card is wired in src/app/tools.js. This file checks that
// wiring, not the card (see src/byrdit/boatHistory/*.test.mjs).
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

const read = (file) =>
  readFileSync(new URL(`../../${file}`, import.meta.url), 'utf8');
const count = (text, needle) => text.split(needle).length - 1;

test('the Boat History card is a collapsed top-level rail launcher', () => {
  const context = read('src/ui/views/ContextView.vue');
  const tag =
    context.match(/<RailPanel\s+id="boat-history-panel"[^>]*>/)?.[0] ?? '';
  assert.match(tag, /start-collapsed/);
  assert.match(tag, /sideways/);
  assert.match(tag, /rail-scroller/);
  assert.doesNotMatch(tag, /\bhidden\b/);
  assert.match(context, /:title="t\('BOAT HISTORY'\)"/);
  assert.match(context, /id="boat-history-panel-body"/);
  assert.match(context, /class="gev-bh-body"/);
  assert.match(context, /:aria-label="t\('Boat History'\)"/);
  assert.ok(
    context.indexOf('id="drone-plan-panel"') <
      context.indexOf('id="boat-history-panel"') &&
      context.indexOf('id="boat-history-panel"') <
        context.indexOf('id="global-context-panel"'),
    'the card sits directly after DRONE FLIGHT PLAN, before CONTEXT',
  );
});

test('the rail catalog, the chrome and the layout know the card', () => {
  assert.match(
    read('src/ui/panelRailCatalog.js'),
    /'boat-history-panel': \{ icon: 'directions_boat', label: msg\('BOAT HISTORY'\) \}/,
  );
  assert.equal(count(read('src/ui/panelChrome.js'), "'boat-history-panel'"), 1);
  assert.equal(
    count(read('src/ui/panelLayoutController.js'), '_boatHistoryPanel'),
    3,
  );
});

test('the card’s stylesheet is loaded and stays inside its panel', () => {
  assert.match(
    read('style.css'),
    /@import '\.\/src\/ui\/styles\/boat-history\.css';/,
  );
  const css = read('src/ui/styles/boat-history.css');
  assert.match(css, /#right-context-rail #boat-history-panel \.gev-bh-body \{/);
});

test('the card’s title wraps so the arrow stays inside the launcher', () => {
  const css = read('src/ui/styles/boat-history.css');
  const title = css.match(
    /#right-context-rail #boat-history-panel \.panel-title \{([^}]*)\}/,
  )?.[1];
  assert.ok(title, 'a rail-scoped title rule exists');
  assert.match(title, /white-space: normal/);
  assert.match(title, /min-width: 0/);
  assert.match(title, /line-height: 1\.2/);
  const btn = css.match(
    /#right-context-rail #boat-history-panel \.panel-collapse-btn \{([^}]*)\}/,
  )?.[1];
  assert.ok(btn, 'a rail-scoped arrow rule exists');
  assert.match(btn, /flex: 0 0 auto/);
});

test('the Find boats dialog sits above the rails and fits a phone', () => {
  const css = read('src/ui/styles/boat-history.css');
  const overlay = css.match(/\.gev-bh-finder-overlay \{([^}]*)\}/)?.[1];
  assert.ok(overlay, 'the overlay is styled');
  assert.match(overlay, /position: fixed/);
  // The panel rails are z-index 1: the dialog must clear them and the panels.
  const z = Number(overlay.match(/z-index: (\d+)/)?.[1]);
  assert.ok(Number.isFinite(z) && z > 100, 'above the rails and the panels');
  const dialog = css.match(/\n\.gev-bh-finder \{([^}]*)\}/)?.[1];
  assert.ok(dialog, 'the dialog is styled');
  assert.match(dialog, /max-height: 80vh/);
  assert.match(dialog, /overflow: auto/);
  assert.match(css, /@media \(max-width: 480px\)/, 'a phone layout exists');
});

test('the card is started and torn down with the application', () => {
  const tools = read('src/app/tools.js');
  assert.match(
    tools,
    /import \{ initBoatHistory \} from '\.\.\/byrdit\/boatHistory\/panel\.js';/,
  );
  assert.match(
    tools,
    /import \{ createBoatsClient \} from '\.\.\/byrdit\/boatHistory\/client\.js';/,
  );
  assert.match(tools, /const boatHistory = initBoatHistory\(\{/);
  assert.match(tools, /window\.__gevBoatHistory = boatHistory;/);
  assert.match(tools, /delete window\.__gevBoatHistory;/);
  assert.match(tools, /boatHistory\.destroy\(\);/);
  // Drawn through the file import, the same path a person's own file takes.
  assert.match(
    tools,
    /draw: \(file\) => geoFileImport\?\.importFiles\(\[file\]\)/,
  );
  assert.match(
    tools,
    /removeLayer: \(id\) => geoFileImport\?\.remove\?\.\(id\)/,
  );
  // One fly-to for the card and its voice tool (control_boats).
  assert.match(tools, /const flyToBoatSpot = \(\{ lat, lon \}\) =>/);
  assert.match(tools, /flyTo: flyToBoatSpot,/);
  assert.match(tools, /boatHistory\.voice = createBoatsVoice\(\{/);
  assert.match(tools, /flyToLibraryExtent\(viewer, \{/);
  // The view box comes through the renderer seam's camera port, never the
  // Cesium viewer (src/render/viewerAccess.test.mjs).
  assert.match(tools, /findCamera\(viewer\)\?\.viewRectangle\?\.\(\)/);
  assert.doesNotMatch(tools, /computeViewRectangle/);
});

test('the card is mounted after the drone plan, not before it', () => {
  const tools = read('src/app/tools.js');
  assert.ok(
    tools.indexOf('const dronePlan = initDronePlan({') <
      tools.indexOf('const boatHistory = initBoatHistory({'),
    'the boat history card follows the drone flight plan block',
  );
});

test('every new module is declared in the package boundaries', () => {
  const boundaries = read('scripts/package-boundaries.json');
  for (const file of [
    'client.js',
    'directoryDoc.js',
    'export.js',
    'finder.js',
    'panel.js',
    'spots.js',
  ]) {
    assert.ok(
      boundaries.includes(`"src/byrdit/boatHistory/${file}"`),
      `${file} is listed`,
    );
  }
});
