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

/** Every rule in a stylesheet whose selector names a panel id. */
function rulesFor(css, id) {
  return [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)]
    .filter(([, selector]) => selector.includes(`#${id}`))
    .map(([, selector, body]) => ({
      selector: selector.trim(),
      body,
    }));
}

test('the card is capped and scrolls like DRONE FLIGHT PLAN in the right rail', () => {
  // layers.css owns the rail geometry: an expanded card is 330 px wide and no
  // taller than its allocation (the rail's max-height and the obstacle rule),
  // and its inner scrolls. The planner follows the drone plan card into every
  // one of those lists - the card that had none of them grew to 1,810 px and
  // ran under the navigation control.
  const layers = read('src/ui/styles/layers.css');
  const drone = rulesFor(layers, 'drone-plan-panel');
  assert.ok(drone.length >= 8, `the drone plan card is in ${drone.length} rules`);
  const planner = rulesFor(layers, 'trip-planner-panel');
  for (const rule of drone) {
    assert.ok(
      rule.selector.includes('#trip-planner-panel'),
      `the trip planner is missing from: ${rule.selector.replace(/\s+/g, ' ')}`,
    );
  }
  assert.ok(planner.length >= drone.length, 'the planner names every rule');
  // The scroll itself: the inner of an expanded card scrolls inside the card.
  const scroller = planner.find(
    (rule) =>
      rule.selector.includes('#trip-planner-panel:not(.collapsed)') &&
      rule.selector.includes('.trip-planner-panel-inner') &&
      !rule.selector.includes('layout-focus') &&
      !rule.selector.includes('data-rail-measuring'),
  );
  assert.ok(scroller, 'the expanded card’s inner is a scroller');
  assert.match(scroller.body, /max-height: 100%/);
  assert.match(scroller.body, /overflow-y: auto/);
});

test('the card is reachable on a phone through the Context sheet', () => {
  // At 390x844 the rail is hidden (display: none) and the mobile shell shows
  // its cards in a sheet instead: the same three lists the drone plan card is
  // in, and the sheet's own width rules.
  for (const file of ['src/ui/styles/mobile-shell.css', 'src/ui/styles/responsive.css']) {
    const css = read(file);
    const drone = rulesFor(css, 'drone-plan-panel');
    assert.ok(drone.length >= 1, `${file} places the drone plan card`);
    for (const rule of drone) {
      assert.ok(
        rule.selector.includes('#trip-planner-panel'),
        `${file} does not place the trip planner in: ${rule.selector.replace(/\s+/g, ' ')}`,
      );
    }
  }
  const mobile = read('src/ui/styles/mobile-shell.css');
  assert.match(
    mobile,
    /body\.mobile-shell\[data-mobile-sheet='context'\][\s\S]{0,120}> #trip-planner-panel:not\(\[hidden\]\),/,
    'the Context sheet shows the planner card',
  );
});

test('the readout and the Build / Draw / Save row ride in a sticky footer', () => {
  // The body scrolls inside the capped card, so the actions and the readout
  // stay at the bottom of that scrollport rather than 1,600 px down the form.
  const css = read('src/ui/styles/trip-planner.css');
  const footer = css.match(/\n\.gev-tp-footer \{([^}]*)\}/)?.[1];
  assert.ok(footer, 'the footer is styled');
  assert.match(footer, /position: sticky/);
  assert.match(footer, /bottom: 0/);
  assert.match(css, /#right-context-rail #trip-planner-panel\.collapsed \.gev-tp-body \{/);
  const panel = read('src/byrdit/tripPlanner/panel.js');
  assert.match(
    panel,
    /const footer = el\(doc, 'div', body, \{ cls: 'gev-tp-footer' \}\);/,
  );
  for (const cls of [
    'gev-tp-readout',
    'gev-tp-actions',
    'gev-tp-status',
  ]) {
    assert.match(
      panel,
      new RegExp(`el\\(doc, '[a-z]+', footer, \\{ (text: [^,]+, )?cls: '${cls}'`),
      `${cls} is built in the footer`,
    );
  }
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
