// The SITE DESIGN card is a right-rail launcher like DRONE FLIGHT PLAN and
// TRIP PLANNER: ContextView hosts the markup behind the flag, the panel
// catalog names its glyph, the chrome knows it, and the tool is wired in
// src/app/toolsCore.js. This file checks that wiring, not the panel (see
// src/byrdit/siteDesign/panel.test.mjs).
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

const read = (file) =>
  readFileSync(new URL(`../../${file}`, import.meta.url), 'utf8');
const count = (text, needle) => text.split(needle).length - 1;

test('the Site Design card is a flag-gated collapsed rail launcher', () => {
  const context = read('src/ui/views/ContextView.vue');
  const tag =
    context.match(
      /<RailPanel\s+v-if="siteDesignOn"\s+id="site-design-panel"[^>]*>/,
    )?.[0] ?? '';
  assert.ok(tag, 'the card is rendered only while the flag is on');
  assert.match(tag, /start-collapsed/);
  assert.match(tag, /sideways/);
  assert.match(tag, /rail-scroller/);
  assert.doesNotMatch(tag, /\bhidden\b/, 'the launcher is always on the rail');
  assert.match(context, /id="site-design-panel-body"/);
  assert.match(context, /class="gev-sd-body"/);
  assert.match(context, /:aria-label="t\('Site Design'\)"/);
  assert.match(context, /:title="t\('SITE DESIGN'\)"/);
  // The flag is read once, from the server-rendered meta tag.
  assert.match(
    context,
    /import \{ siteDesignFlagOn \} from '\.\.\/\.\.\/byrdit\/siteDesign\/flag\.js';/,
  );
  assert.match(context, /const siteDesignOn = siteDesignFlagOn\(\);/);
  assert.ok(
    context.indexOf('id="drone-plan-panel"') <
      context.indexOf('id="site-design-panel"') &&
      context.indexOf('id="site-design-panel"') <
        context.indexOf('id="trip-planner-panel"'),
    'the card sits right after DRONE FLIGHT PLAN',
  );
});

test('the rail catalog, the chrome and the layout know the card', () => {
  assert.match(
    read('src/ui/panelRailCatalog.js'),
    /'site-design-panel': \{ icon: 'videocam', label: msg\('SITE DESIGN'\) \}/,
  );
  assert.equal(count(read('src/ui/panelChrome.js'), "'site-design-panel'"), 1);
});

test('the card’s stylesheet is loaded', () => {
  assert.match(
    read('style.css'),
    /@import '\.\/src\/ui\/styles\/site-design\.css';/,
  );
  const css = read('src/ui/styles/site-design.css');
  assert.match(css, /#right-context-rail #site-design-panel \.gev-sd-body \{/);
  assert.match(
    css,
    /#right-context-rail #site-design-panel\.collapsed \.gev-sd-body \{/,
  );
  assert.match(
    css,
    /#right-context-rail #site-design-panel \.panel-title \{/,
    'the title wraps so the arrow stays inside the launcher',
  );
  // The card takes the stock GEV surface, not a colour of its own, and it is
  // laid out in the rail rather than floated over the navigation control.
  assert.match(css, /background: var\(--glass-bg\)/);
  assert.doesNotMatch(css, /position: fixed/);
  assert.doesNotMatch(css, /#gev-nav-control/);
});

/** Every rule in a stylesheet whose selector names a panel id. */
function rulesFor(css, id) {
  return [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)]
    .filter(([, selector]) => selector.includes(`#${id}`))
    .map(([, selector, body]) => ({ selector: selector.trim(), body }));
}

test('every right-rail rule written for the drone plan card has its twin', () => {
  for (const file of [
    'src/ui/styles/layers.css',
    'src/ui/styles/responsive.css',
    'src/ui/styles/mobile-shell.css',
  ]) {
    const css = read(file);
    const drone = rulesFor(css, 'drone-plan-panel');
    assert.ok(drone.length >= 1, `${file} places the drone plan card`);
    for (const rule of drone) {
      assert.ok(
        rule.selector.includes('#site-design-panel'),
        `${file} does not place site design in: ${rule.selector.replace(/\s+/g, ' ')}`,
      );
    }
  }
});

test('the tool is started and torn down with the application', () => {
  const tools = read('src/app/toolsCore.js');
  assert.match(
    tools,
    /import \{ initSiteDesign \} from '\.\.\/byrdit\/siteDesign\/index\.js';/,
  );
  assert.match(tools, /const siteDesign = initSiteDesign\(\{ viewer \}\);/);
  assert.match(tools, /window\.__gevSiteDesign = siteDesign;/);
  assert.match(tools, /delete window\.__gevSiteDesign;/);
  assert.match(tools, /siteDesign\.destroy\(\);/);
  assert.ok(
    tools.indexOf('initDronePlan({') < tools.indexOf('initSiteDesign({'),
    'it is wired right after the drone planner',
  );
});

test('the panel reads the flag before it touches the document', () => {
  const panel = read('src/byrdit/siteDesign/panel.js');
  const flag = panel.indexOf('siteDesignFlagOn(doc)');
  assert.ok(flag > 0, 'the flag is checked');
  assert.ok(
    flag < panel.indexOf('getElementById'),
    'and before any DOM lookup',
  );
  // The viewer arrives through the fork's own seam, as the drone panel's does.
  assert.match(
    panel,
    /import \{ cesiumViewerFor \} from '\.\.\/cesiumViewer\.js';/,
  );
  assert.doesNotMatch(
    panel,
    /from '(?:\.\.\/)+cesium'/,
    'the panel never imports cesium itself',
  );
  // Controls are the kit's: no hand-built button, select or field.
  assert.doesNotMatch(
    panel,
    /createElement\(\s*['"](?:button|input|select|textarea)['"]/,
  );
  assert.doesNotMatch(panel, /innerHTML/);
});
