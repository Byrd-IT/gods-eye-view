import { readShellSource } from './testSupport/readShellSource.mjs';
import { renderApplicationHtml } from './testSupport/applicationHtml.mjs';
import { readStylesheet } from './testSupport/readStylesheet.mjs';
// MAP STACK chip row — the dropdown's replacement control surface.
//
// The owner's complaint was two clicks (open panel → open dropdown) to change
// basemap. These tests pin the chip models: the owner-approved allowlist
// projected from the controller's stack data, one active chip, and the reason
// an unavailable chip gives. Visual's rendering and clicks are pinned in
// src/ui/displayPanelActions.test.mjs. Run with: npm test
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  PRESENTED_MAP_STACK_IDS,
  mapStackChipModel,
  mapStackChipModels,
} from './mapStackChips.js';
import { createMapSourceControls } from './ui/mapSourceControls.js';

// Shaped exactly like MapStackController.getStacks() output.
const CONTROLLER_STACKS = [
  {
    id: 'photoreal',
    label: 'Google 3D',
    requiresIon: false,
    available: true,
    unavailableReason: null,
  },
  {
    id: 'bing-aerial',
    label: 'Bing Aerial',
    requiresIon: true,
    available: true,
    unavailableReason: null,
  },
  {
    id: 'bing-labels',
    label: 'Bing Labels',
    requiresIon: true,
    available: true,
    unavailableReason: null,
  },
  {
    id: 'esri-imagery',
    label: 'Esri Satellite',
    requiresIon: false,
    available: true,
    unavailableReason: null,
  },
  {
    id: 'osm',
    label: 'OSM',
    requiresIon: false,
    available: true,
    unavailableReason: null,
  },
];

/** The chips Map Source controls publish for `stacks`, as the dock renders them. */
function publishedChips(stacks, activeId) {
  const views = [];
  createMapSourceControls({
    controller: {
      getStacks: () => stacks,
      getActiveId: () => activeId,
      getState: () => ({
        activeId,
        activeStack: stacks.find((stack) => stack.id === activeId),
        status: 'ready',
      }),
      setStack: async () => null,
    },
    subscribe: () => () => {},
    publish: (view) => views.push(view),
  });
  return views.at(-1).chips;
}

test('the row presents exactly the five owner-approved sources', () => {
  const chips = mapStackChipModels(CONTROLLER_STACKS, 'photoreal');
  assert.deepEqual(
    chips.map((chip) => chip.id),
    ['photoreal', 'bing-aerial', 'bing-labels', 'esri-imagery', 'osm'],
  );
  assert.deepEqual(
    chips.map((chip) => chip.label),
    ['Google 3D', 'Bing Aerial', 'Bing Labels', 'Esri Satellite', 'OSM'],
  );
  // basemap-auto / byrdit-open exist only with GEV_BASEMAP=1 (BASEMAP.md 4.3);
  // with the flag off the controller never lists them, so the row is unchanged.
  assert.deepEqual(PRESENTED_MAP_STACK_IDS, [
    'basemap-auto',
    'photoreal',
    'byrdit-open',
    'bing-aerial',
    'bing-labels',
    'esri-imagery',
    'osm',
  ]);
});

test('internal and future stacks stay outside the approved presentation set', () => {
  // A future Hybrid stack may land in the controller, but it must not appear
  // until the owner-approved presentation allowlist explicitly includes it.
  const withHybrid = [
    ...CONTROLLER_STACKS,
    { id: 'hybrid', label: 'Hybrid', available: true },
  ];
  const chips = mapStackChipModels(withHybrid, 'photoreal');

  assert.equal(chips.length, 5);
  assert.ok(chips.every((chip) => chip.id !== 'hybrid'));
});

test('the active chip is the only active chip', () => {
  assert.deepEqual(
    mapStackChipModels(CONTROLLER_STACKS, 'bing-labels')
      .filter((chip) => chip.active)
      .map((chip) => chip.id),
    ['bing-labels'],
  );
});

test('keyless ion stacks are unavailable, badged, and say why', () => {
  const keyless = CONTROLLER_STACKS.map((stack) =>
    stack.requiresIon
      ? {
          ...stack,
          available: false,
          unavailableReason:
            'Needs CESIUM_ION_TOKEN — add it in Provider Settings',
        }
      : stack,
  );
  const chips = publishedChips(keyless, 'photoreal');
  const bingAerial = chips[1];

  assert.equal(bingAerial.available, false);
  assert.equal(bingAerial.requirement, 'ION');
  assert.equal(
    bingAerial.ariaLabel,
    'Bing Aerial unavailable: Needs CESIUM_ION_TOKEN — add it in Provider Settings',
  );
  assert.equal(
    bingAerial.title,
    'Needs CESIUM_ION_TOKEN — add it in Provider Settings',
  );
  assert.equal(chips[3].available, true, 'Esri stays selectable');
  assert.equal(chips[3].ariaLabel, null);
});

test('a non-ion stack that fails never claims an ion token is required', () => {
  // The startup fallback-to-OSM case: Google 3D tiles failed to load, so
  // photoreal is unavailable for a reason that has nothing to do with ion.
  const tilesFailed = CONTROLLER_STACKS.map((stack) =>
    stack.id === 'photoreal'
      ? {
          ...stack,
          available: false,
          unavailableReason:
            'Needs GOOGLE_MAPS_API_KEY — add it in Provider Settings',
        }
      : stack,
  );
  const chips = publishedChips(tilesFailed, 'osm');
  const google = chips[0];

  assert.equal(google.available, false);
  assert.equal(
    google.ariaLabel,
    'Google 3D unavailable: Needs GOOGLE_MAPS_API_KEY — add it in Provider Settings',
  );
  assert.equal(
    google.requirement,
    '',
    'no ION badge on a stack that does not need ion',
  );
  assert.equal(
    google.title,
    'Needs GOOGLE_MAPS_API_KEY — add it in Provider Settings',
  );
  assert.equal(chips[1].requirement, '', 'available ion stacks stay unbadged');
});

test("models carry the stack's own reason and never invent an active chip", () => {
  assert.deepEqual(mapStackChipModels([{ id: 'osm', label: 'OSM' }], null), [
    {
      id: 'osm',
      label: 'OSM',
      text: 'OSM',
      available: true,
      degraded: false,
      degradedHint: '',
      active: false,
      requiresIon: false,
      requirement: '',
      unavailableHint: '',
      title: 'OSM',
      ariaLabel: null,
    },
  ]);

  // A stack list without a controller-supplied reason still explains itself.
  assert.deepEqual(
    [
      mapStackChipModel(
        {
          id: 'bing-aerial',
          label: 'Bing Aerial',
          requiresIon: true,
          available: false,
        },
        null,
      ),
      mapStackChipModel(
        { id: 'hybrid', label: 'Hybrid', available: false },
        null,
      ),
    ].map(({ requirement, unavailableHint, title }) => ({
      requirement,
      unavailableHint,
      title,
    })),
    [
      {
        requirement: 'ION',
        unavailableHint: 'Needs CESIUM_ION_TOKEN — add it in Provider Settings',
        title: 'Needs CESIUM_ION_TOKEN — add it in Provider Settings',
      },
      {
        requirement: '',
        unavailableHint: 'Hybrid is unavailable',
        title: 'Hybrid is unavailable',
      },
    ],
  );

  assert.deepEqual(mapStackChipModels(undefined, 'osm'), []);
});

test('the Visual panel owns Map Source and the retired left panel is absent', async () => {
  const html = await renderApplicationHtml(
    readFileSync(new URL('../index.html', import.meta.url), 'utf8'),
  );
  const ui = readShellSource();

  assert.doesNotMatch(
    html,
    /map-stack-select/,
    'the SOURCE dropdown is replaced by the chip row',
  );
  assert.doesNotMatch(
    html,
    /id="stack-panel"/,
    'the duplicate left MAP STACK panel is retired',
  );
  assert.match(
    html,
    /id="pp-toggles"[\s\S]*?class="visual-presets"[\s\S]*?class="visual-presets__heading visual-presets__heading--row"/,
    'Visual holds the Map source row',
  );

  const controls = readFileSync(
    new URL('./ui/mapSourceControls.js', import.meta.url),
    'utf8',
  );
  assert.match(
    ui,
    /return this\._mapSourceControls\.select\(stackId, \{ syncShare \}\)/,
    'the application action uses the component selection path',
  );
  const visual = readFileSync(
    new URL('./ui/views/panels/VisualPresets.vue', import.meta.url),
    'utf8',
  );
  assert.match(
    visual,
    /mapSourceControls\.value\?\.select\(chip\.id\)/,
    'chip clicks use the same component selection path',
  );
  assert.match(
    controls,
    /await controller\.setStack\(stackId, \{ intent \}\)/,
    'selection still delegates source loading to the map controller',
  );
  assert.match(
    controls,
    /render\(controller\.getState\(\)\)/,
    'the active chip is re-synced from actual controller state',
  );
  assert.match(
    ui,
    /window\.addEventListener\('gev:map-stack-changed', onChange\)/,
    'provider-driven fallback reaches the component without a user click',
  );
  assert.match(
    ui,
    /window\.removeEventListener\('gev:map-stack-changed', onChange\)/,
    'the provider-driven subscription has an explicit remover',
  );
  assert.match(
    controls,
    /unsubscribe\?\.\(\)/,
    'component destruction releases its subscription',
  );
});

test('basemap flag ON: Auto, Google 3D and Byrd-IT Open lead the row', () => {
  const withBasemap = [
    ...CONTROLLER_STACKS,
    { id: 'byrdit-open', label: 'Byrd-IT Open', available: true },
    { id: 'basemap-auto', label: 'Auto', available: true },
  ];
  const chips = mapStackChipModels(withBasemap, 'byrdit-open');
  assert.deepEqual(
    chips.map((chip) => chip.id),
    [
      'basemap-auto',
      'photoreal',
      'byrdit-open',
      'bing-aerial',
      'bing-labels',
      'esri-imagery',
      'osm',
    ],
  );
  assert.deepEqual(
    chips.slice(0, 3).map((chip) => chip.text),
    ['Auto', 'Google 3D', 'Byrd-IT Open'],
  );
});

test('degraded Byrd-IT Open: still selectable, "(degraded)" label, first warning as tooltip', () => {
  const warning = 'terrain edge /healthz timed out (service active; busy?)';
  const stacks = [
    ...CONTROLLER_STACKS,
    {
      id: 'byrdit-open',
      label: 'Byrd-IT Open',
      available: true,
      degradedReason: warning,
    },
  ];
  const model = publishedChips(stacks, 'osm').find(
    (m) => m.id === 'byrdit-open',
  );
  assert.equal(model.available, true);
  assert.equal(model.degraded, true);
  assert.equal(model.text, 'Byrd-IT Open (degraded)');
  assert.equal(model.title, warning);
  assert.equal(model.ariaLabel, `Byrd-IT Open degraded: ${warning}`);
});

test('mapStackChipModels: the Auto chip lights while auto mode is on, and only then', () => {
  const auto = { id: 'basemap-auto', label: 'Auto', available: true };
  assert.equal(mapStackChipModel(auto, 'photoreal', true).active, true);
  for (const mode of [false, 'google', 'open', 'other'])
    assert.equal(
      mapStackChipModel(auto, 'photoreal', mode).active,
      false,
      `autoMode ${String(mode)}`,
    );
  // Other stacks are lit by activeId as before; auto never fakes another id.
  const stacks = [
    auto,
    { id: 'photoreal', label: 'Google 3D', available: true },
  ];
  assert.deepEqual(
    mapStackChipModels(stacks, 'photoreal', true).map((m) => m.active),
    [true, true],
  );
  assert.deepEqual(
    mapStackChipModels(stacks, 'photoreal', false).map((m) => m.active),
    [false, true],
  );
  // Default call keeps the old behaviour (auto off).
  assert.equal(mapStackChipModel(auto, 'basemap-auto').active, false);
});

test('degraded never overrides unavailable, and a blank reason is not degraded', () => {
  const down = mapStackChipModel(
    {
      id: 'byrdit-open',
      label: 'Byrd-IT Open',
      available: false,
      unavailableReason: 'Byrd-IT Open map service is unavailable (terrain)',
      degradedReason: 'disk 81% over guard 80%',
    },
    null,
  );
  assert.equal(down.degraded, false);
  assert.equal(down.title, 'Byrd-IT Open map service is unavailable (terrain)');
  assert.equal(down.text, 'Byrd-IT Open');
  for (const degradedReason of [null, '', '   ', 42]) {
    const healthy = mapStackChipModel(
      { id: 'byrdit-open', label: 'Byrd-IT Open', degradedReason },
      null,
    );
    assert.equal(healthy.degraded, false);
    assert.equal(healthy.text, 'Byrd-IT Open');
    assert.equal(healthy.title, 'Byrd-IT Open');
    assert.equal(healthy.ariaLabel, null);
  }
});

test('the degraded chip style is amber and keeps the chip clickable', () => {
  // The chips render in VisualPresets.vue, so its chip is the element the
  // amber rule has to reach — an amber rule on a retired selector would leave
  // the degraded source looking identical to a healthy one.
  const css = readStylesheet(new URL('../style.css', import.meta.url));
  const rule = css.match(/\.visual-presets__chip\.degraded\s*\{[^}]*\}/);
  assert.ok(rule, '.visual-presets__chip.degraded is styled');
  assert.match(rule[0], /border-color/);
  assert.doesNotMatch(rule[0], /not-allowed|pointer-events/);
  assert.match(
    css,
    /\.visual-presets__chip\.degraded \.visual-presets__chip-label\s*\{[^}]*color/,
    'the degraded label is amber',
  );

  const visual = readFileSync(
    new URL('./ui/views/panels/VisualPresets.vue', import.meta.url),
    'utf8',
  );
  assert.match(
    visual,
    /degraded: Boolean\(chip\.degraded\)/,
    'the chip renders the degraded state',
  );
  assert.match(
    visual,
    /chip\.text \?\? chip\.label/,
    'a source renders its display text, falling back to its label',
  );
  assert.match(
    visual,
    /class="visual-presets__status"[^>]*:title="mapSource\?\.status\.title/,
    'the status readout keeps the reason as its tooltip',
  );
});

test('a registered source marked presented shows after the approved ones', () => {
  const chips = mapStackChipModels(
    [
      { id: 'plain', label: 'Plain', available: true, presented: true },
      ...CONTROLLER_STACKS,
      { id: 'hidden', label: 'Hidden', available: true },
    ],
    'plain',
  );
  assert.deepEqual(
    chips.map((chip) => chip.id),
    ['photoreal', 'bing-aerial', 'bing-labels', 'esri-imagery', 'osm', 'plain'],
  );
  assert.equal(chips.at(-1).active, true);
});
