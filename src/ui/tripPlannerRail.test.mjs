// The TRIP PLANNER card is a right-rail launcher like DRONE FLIGHT PLAN
// (src/ui/dronePlanRail.test.mjs): ContextView hosts the markup, the panel
// catalog names its glyph, the chrome knows it, the layout controller lays it
// out, and the tool is wired in src/app/tools.js. This file checks that
// wiring, not the planner (see src/byrdit/tripPlanner/*.test.mjs).
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

const read = (file) =>
  readFileSync(new URL(`../../${file}`, import.meta.url), 'utf8');
const count = (text, needle) => text.split(needle).length - 1;

test('the Trip Planner card is a collapsed top-level rail launcher', () => {
  const context = read('src/ui/views/ContextView.vue');
  const tag = context.match(/<RailPanel\s+id="trip-planner-panel"[^>]*>/)?.[0] ?? '';
  assert.match(tag, /start-collapsed/);
  assert.match(tag, /sideways/);
  assert.match(tag, /rail-scroller/);
  assert.doesNotMatch(tag, /\bhidden\b/);
  assert.match(context, /id="trip-planner-panel-body"/);
  assert.match(context, /class="gev-tp-body"/);
  assert.ok(
    context.indexOf('id="drone-plan-panel"') <
      context.indexOf('id="trip-planner-panel"') &&
      context.indexOf('id="trip-planner-panel"') <
        context.indexOf('id="global-context-panel"'),
    'the card sits between DRONE FLIGHT PLAN and CONTEXT',
  );
});

test('the rail catalog, the chrome and the layout know the card', () => {
  assert.match(
    read('src/ui/panelRailCatalog.js'),
    /'trip-planner-panel': \{ icon: 'sailing', label: msg\('TRIP PLANNER'\) \}/,
  );
  assert.equal(count(read('src/ui/panelChrome.js'), "'trip-planner-panel'"), 1);
  assert.equal(
    count(read('src/ui/panelLayoutController.js'), '_tripPlannerPanel'),
    3,
  );
});

test('the card’s stylesheet is loaded', () => {
  assert.match(read('style.css'), /@import '\.\/src\/ui\/styles\/trip-planner\.css';/);
  const css = read('src/ui/styles/trip-planner.css');
  assert.match(css, /#right-context-rail #trip-planner-panel \.gev-tp-body \{/);
});

test('the tool is started and torn down with the application', () => {
  const tools = read('src/app/tools.js');
  assert.match(tools, /import \{ initTripPlanner \} from '\.\.\/byrdit\/tripPlanner\/panel\.js';/);
  assert.match(tools, /const tripPlanner = initTripPlanner\(\{/);
  assert.match(tools, /window\.__gevTripPlanner = tripPlanner;/);
  assert.match(tools, /delete window\.__gevTripPlanner;/);
  assert.match(tools, /tripPlanner\.destroy\(\);/);
  // Drawn through the file import, the same path a saved trip is drawn by.
  assert.match(tools, /draw: \(file\) => geoFileImport\?\.importFiles\(\[file\]\)/);
});

test('every new module is declared in the package boundaries', () => {
  const boundaries = read('scripts/package-boundaries.json');
  for (const file of [
    'catalogue.js',
    'defaults.js',
    'exportGeoJson.js',
    'geo.js',
    'gpx.js',
    'inputs.js',
    'insideRoute.js',
    'panel.js',
    'planner.js',
    'reefs.js',
    'route.js',
    'times.js',
    'tripClient.js',
  ]) {
    assert.ok(
      boundaries.includes(`"src/byrdit/tripPlanner/${file}"`),
      `${file} is listed`,
    );
  }
});

test('a plan saved from the card refreshes the Import list saved rows', () => {
  const panel = read('src/byrdit/tripPlanner/panel.js');
  // Saving from the card is a save like any other: the card has to say so,
  // because the Import list keeps its own copy of the saved trips and would
  // otherwise show the new trip only after a page reload.
  assert.match(panel, /onSaved = null,/);
  assert.match(panel, /onSaved\?\.\(trip\);/);
  const tools = read('src/app/tools.js');
  assert.match(tools, /onSaved: \(\) => void savedTrips\?\.refresh\?\.\(\),/);
});
