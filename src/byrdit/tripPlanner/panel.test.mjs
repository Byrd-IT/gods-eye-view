// The Trip Planner card's list of marks: every mark the filters keep must be
// reachable, and a name must be drawn as text and never as markup.
//
// The card is a DOM module (src/byrdit/tripPlanner/panel.js); the pure planner
// behind it has its own tests. This file drives the real card in happy-dom and
// reads the rows it renders.
import assert from 'node:assert/strict';
import test from 'node:test';
import { Window } from 'happy-dom';
import { defaultForm, readInputs, launchPoint } from './inputs.js';
import { REEF_CATALOGUE } from './catalogue.js';
import { filterMarks } from './reefs.js';
import { initTripPlanner, MAX_LISTED_MARKS } from './panel.js';

/** The example plan's seven marks, as the fixture labels them. */
const EXAMPLE_MARKS = [
  'Pmid 16-3',
  'Pmid 16-27',
  'Sparkman',
  'Pmid 04-168',
  'Pmid 16-25',
  'Tank 55',
  'Tank 54',
];

function mount() {
  const window = new Window({ url: 'http://localhost/' });
  const document = window.document;
  const panel = document.createElement('div');
  panel.id = 'trip-planner-panel';
  const body = document.createElement('div');
  body.id = 'trip-planner-panel-body';
  body.className = 'gev-tp-body';
  panel.append(body);
  document.body.append(panel);
  return { window, document };
}

/** The card, with the public catalogue chosen and nothing else to fetch. */
function publicCard() {
  const { window, document } = mount();
  const card = initTripPlanner({ document, promptText: () => 'QA trip' });
  card.state.values.markSource = 'public';
  card.renderMarks();
  return { window, document, card };
}

const rows = (document) => [
  ...document.querySelectorAll('.gev-tp-marks .gev-tp-mark span'),
];
const names = (document) => rows(document).map((node) => node.textContent);
const rowFor = (document, needle) =>
  names(document).filter(
    (text) => text === needle || text.startsWith(`${needle} ·`),
  );

test('the list shows every mark the filters keep, not a silent first page', () => {
  const { document } = publicCard();
  const inputs = readInputs(defaultForm({ today: '2026-11-28' }));
  const { kept } = filterMarks(
    REEF_CATALOGUE.map((row) => ({ ...row, coord: [row.lon, row.lat] })),
    inputs,
    { launch: launchPoint(inputs) },
  );
  assert.ok(kept.length > 0, 'the default filters keep marks');
  assert.equal(
    rows(document).length,
    kept.length,
    'one row per kept mark — nothing truncated away unseen',
  );
  assert.ok(
    kept.length <= MAX_LISTED_MARKS,
    `the default catalogue (${kept.length}) fits the list cap (${MAX_LISTED_MARKS})`,
  );
});

test('every mark of the example plan is in the list, Tank 55 and Tank 54 too', () => {
  const { document } = publicCard();
  for (const name of EXAMPLE_MARKS) {
    assert.equal(rowFor(document, name).length, 1, `${name} is listed`);
  }
});

test('the name filter reaches a mark past any page of the list', () => {
  const { window, document } = publicCard();
  const filter = document.querySelector('[data-tp-mark-filter]');
  assert.ok(filter, 'the card has a name filter box');
  filter.value = 'tank 5';
  filter.dispatchEvent(new window.Event('input'));
  const shown = names(document);
  assert.ok(shown.length > 0, 'the filter keeps the matches');
  assert.ok(
    shown.every((text) => text.toLowerCase().startsWith('tank 5')),
    `only Tank 5x rows: ${shown.join(' | ')}`,
  );
  assert.equal(rowFor(document, 'Tank 55').length, 1);
  assert.equal(rowFor(document, 'Tank 54').length, 1);
  assert.equal(rowFor(document, 'Pmid 16-3').length, 0);

  filter.value = '';
  filter.dispatchEvent(new window.Event('input'));
  assert.equal(rowFor(document, 'Pmid 16-3').length, 1, 'clearing brings all back');
});

test('a mark name is text, never markup', () => {
  const { document, card } = publicCard();
  card.state.values.markSource = 'gpx';
  card.state.gpxMarks = [
    {
      name: '<img src=x onerror="alert(1)"> Bad Mark',
      lat: 29.99,
      lon: -87.7,
      coord: [-87.7, 29.99],
      depthFt: 96,
      struct: 'Tank',
    },
  ];
  card.renderMarks();
  const list = document.querySelector('.gev-tp-marks');
  assert.equal(list.querySelectorAll('img').length, 0, 'no element is created');
  assert.ok(
    list.textContent.includes('<img src=x onerror="alert(1)"> Bad Mark'),
    'the name is drawn as its own text',
  );
});

test('seven example marks at 2.0 ft score; at 3.0 ft the gate says NO-GO', () => {
  const { document, card } = publicCard();
  const byName = new Map(
    REEF_CATALOGUE.map((row) => [row.name, { ...row, coord: [row.lon, row.lat] }]),
  );
  const keys = EXAMPLE_MARKS.map((name) => byName.get(name)).filter(Boolean);
  assert.equal(keys.length, 7, 'all seven are in the catalogue');
  for (const mark of keys) {
    card.state.selected.add(
      `${mark.coord[0].toFixed(5)},${mark.coord[1].toFixed(5)}`,
    );
  }
  card.state.values.waveHeightFt = '2.0';
  card.state.values.wavePeriodS = '5';
  const plan = card.build();
  assert.ok(plan, 'the plan builds from the ticks');
  assert.equal(plan.primaries.length, 7);
  const readout = () => document.querySelector('.gev-tp-readout').textContent;
  assert.match(readout(), /score \(planner approximation\)/);
  assert.doesNotMatch(readout(), /NO-GO/);

  card.state.values.waveHeightFt = '3.0';
  const noGo = card.build();
  assert.equal(noGo.score.noGo, true, '3.0 ft is over the boat’s 2.5 ft');
  assert.match(readout(), /NO-GO/);
  assert.match(readout(), /abort/i);
});
