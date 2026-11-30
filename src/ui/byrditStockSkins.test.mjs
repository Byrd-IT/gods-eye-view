// Byrd-IT's own rail cards wear the app's stock surfaces and controls (owner
// order 2026-11-30, card t_310a02e5): every card sits on the rail-card glass
// (--glass-bg) like the stock cards, and its fields, buttons, ticks and
// headings use the stock classes rather than hand-made copies or the
// browser's default controls. TRIP PLANNER and BOAT HISTORY had no surface at
// all, so the map showed through their text.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

const read = (file) =>
  readFileSync(new URL(`../../${file}`, import.meta.url), 'utf8');

/** The declarations of the first rule whose selector list is exactly `sel`. */
const rule = (css, sel) =>
  css.match(
    new RegExp(
      `(?:^|\\n)${sel.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')} \\{([^}]*)\\}`,
    ),
  )?.[1];

/** Every `cls: '...'` value in a module that names `featureClass`. */
const classLists = (source, featureClass) =>
  [...source.matchAll(/cls: '([^']*)'/g)]
    .map(([, value]) => value.split(' '))
    .filter((list) => list.includes(featureClass));

for (const [card, css] of [
  ['trip-planner', 'src/ui/styles/trip-planner.css'],
  ['boat-history', 'src/ui/styles/boat-history.css'],
]) {
  test(`${card}: the card has the stock rail-card glass surface`, () => {
    const body = rule(read(css), `.${card}-panel-inner`);
    assert.ok(body, `${css} gives .${card}-panel-inner a surface`);
    assert.match(body, /background: var\(--glass-bg\);/);
    assert.match(body, /\bbackdrop-filter: blur\(24px\) saturate\(1\.4\);/);
    assert.match(body, /border: 1px solid var\(--glass-border\);/);
    assert.match(body, /border-radius: var\(--panel-radius\);/);
  });
}

for (const [module, css, prefix] of [
  [
    'src/byrdit/tripPlanner/panel.js',
    'src/ui/styles/trip-planner.css',
    'gev-tp',
  ],
  [
    'src/byrdit/boatHistory/panel.js',
    'src/ui/styles/boat-history.css',
    'gev-bh',
  ],
  [
    'src/byrdit/boatHistory/finder.js',
    'src/ui/styles/boat-history.css',
    'gev-bh',
  ],
]) {
  test(`${module}: fields, buttons and ticks wear the stock classes`, () => {
    const source = read(module);
    const fields = classLists(source, `${prefix}-input`);
    const buttons = classLists(source, `${prefix}-btn`);
    const ticks = classLists(source, `${prefix}-check`);
    assert.ok(fields.length && buttons.length, 'the module builds both');
    for (const list of fields) {
      assert.ok(list.includes('gev-field'), list.join(' '));
      assert.ok(list.includes('gev-field--compact'), list.join(' '));
    }
    for (const list of buttons)
      assert.ok(list.includes('gev-action-button'), list.join(' '));
    for (const list of ticks)
      assert.ok(list.includes('ui-checkbox'), list.join(' '));
    // A primary action is the stock primary, not a blue of our own.
    for (const list of buttons.filter((l) =>
      l.includes(`${prefix}-btn--primary`),
    ))
      assert.ok(list.includes('ui-button--primary'), list.join(' '));
    // Section headings are the layer panel's group heading.
    for (const [heading] of source.matchAll(
      /el_?\(doc, 'h3'[^)]*\)|el_\('h3'[^)]*\)/g,
    ))
      assert.match(heading, /cls: 'data-layer-group-heading'/, heading);
    // The card's own sheet only places them: no surface of its own.
    const sheet = read(css);
    for (const sel of [`.${prefix}-input`, `.${prefix}-btn`]) {
      const body = rule(sheet, sel) ?? '';
      assert.doesNotMatch(
        body,
        /background|border|font|color/,
        `${sel} restyles the stock skin`,
      );
    }
  });
}

test('the Find boats pop-up uses real stock tokens and an opaque table header', () => {
  const css = read('src/ui/styles/boat-history.css');
  const dialog = rule(css, '.gev-bh-finder');
  assert.match(dialog, /background: var\(--menu-bg\);/);
  assert.match(dialog, /color: var\(--text-primary\);/);
  assert.doesNotMatch(
    css,
    /--panel-bg|var\(--text,/,
    'no tokens that do not exist',
  );
  const header = rule(css, '.gev-bh-finder-table th');
  assert.match(header, /background: var\(--menu-bg\);/);
  assert.doesNotMatch(
    header,
    /opacity/,
    'a see-through sticky header lets rows show through',
  );
});

test('no browser-default controls are left in the drone, splat and photo tools', () => {
  const drone = read('src/byrdit/dronePlan/panel.js');
  const typed = [...drone.matchAll(/cls: '(pp-text-input[^']*)'/g)].map(
    (m) => m[1],
  );
  assert.ok(typed.length >= 10);
  for (const list of typed)
    assert.match(list, /\bgev-field gev-field--compact\b/, list);
  const review = read('src/byrdit/dronePlan/photoReviewPanel.js');
  assert.match(review, /clear\.className = 'data-toggle-chip';/);
  assert.match(review, /save\.className = 'data-toggle-chip';/);
  assert.match(
    read('src/byrdit/ranchMaps/panel.js'),
    /cls: 'data-toggle-chip gev-rm-go'/,
  );
  const areas = read('src/byrdit/splatAreas/panel.js');
  assert.match(
    areas,
    /className \? `data-toggle-chip \$\{className\}` : 'data-toggle-chip'/,
  );
  const coverage = read('src/byrdit/photoCoverage/panel.js');
  assert.match(
    coverage,
    /const SKIN = \{ button: 'data-toggle-chip', select: FIELD_SKIN \};/,
  );
});
