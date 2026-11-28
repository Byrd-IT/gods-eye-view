// src/byrdit/locationBar/locationBar.test.mjs — the fork's LOCATION bar on top
// of upstream's Omnibar dock: its pills, its readout and its search field, all
// driving the same LocationControls actions the Omnibar's chips call.
import '../../testSupport/registerDom.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createPinia } from 'pinia';
import { createApp, h, nextTick } from 'vue';
import { setLocale } from '../../i18n/index.js';
import { LocationControls } from '../../ui/locationControls.js';
import { useLocationStore } from '../../ui/stores/location.js';
import { CITY_POIS } from '../../cityPois.js';
import LocationBarView from './LocationBarView.vue';

/** Mount the bar over a pinia and a LocationControls, as the dock does. */
function fixture(t, { connect = true } = {}) {
  document.body.replaceChildren();
  const host = document.body.appendChild(document.createElement('div'));
  const pinia = createPinia();
  const app = createApp({ render: () => h(LocationBarView) }).use(pinia);
  app.mount(host);
  t.after(() => app.unmount());
  const store = useLocationStore(pinia);
  const calls = [];
  const controls = new LocationControls({
    cities: CITY_POIS,
    getExpandedCity: () => null,
    onCity: (id) => calls.push(['city', id]),
    onPoi: (id, index) => calls.push(['poi', id, index]),
    onSearch: (query) => calls.push(['search', query]),
    onReset: () => {},
    publish: (view) => store.publish(view),
  });
  t.after(() => controls.destroy());
  if (connect) store.connect(controls);
  const $ = (selector) => document.querySelector(selector);
  const $$ = (selector) => [...document.querySelectorAll(selector)];
  return { $, $$, calls, controls, store };
}

test('the bar exists only once the shell connects the location controls', async (t) => {
  const { $ } = fixture(t, { connect: false });
  await nextTick();
  assert.equal($('#location-bar'), null);
});

test('the city pills are the controls own preset cities', async (t) => {
  const { $, $$ } = fixture(t);
  await nextTick();
  const pills = $$('#location-pills .location-pill');
  assert.equal(pills.length, Object.keys(CITY_POIS).length);
  assert.deepEqual(
    pills.map((pill) => pill.dataset.locationId),
    Object.keys(CITY_POIS),
  );
  assert.equal(
    pills[0].textContent.trim(),
    CITY_POIS[pills[0].dataset.locationId].name,
  );
  // Nothing is chosen yet: no city is active and no landmarks are offered.
  assert.equal(
    pills.every((pill) => pill.getAttribute('aria-pressed') === 'false'),
    true,
  );
  assert.equal($('#poi-row'), null);
  assert.equal($('#location-mini-city').textContent, '📍 Location: --');
  assert.equal($('#location-mini-poi').textContent, 'Landmark: --');
});

test('a city pill calls the action the Omnibar calls', async (t) => {
  const { $$, calls, controls } = fixture(t);
  await nextTick();
  $$('#location-pills .location-pill')[1].click();
  // The Omnibar's place chips call exactly this method.
  assert.deepEqual(calls, [['city', Object.keys(CITY_POIS)[1]]]);
  controls.showPois(Object.keys(CITY_POIS)[1]);
  await nextTick();
  assert.equal(
    $$('#location-pills .location-pill')[1].getAttribute('aria-pressed'),
    'true',
  );
});

test('the landmark pills come from the controls presentation and call choosePoi', async (t) => {
  const { $, $$, calls, controls } = fixture(t);
  await nextTick();
  controls.showPois('tokyo');
  await nextTick();
  const pills = $$('#poi-row .poi-pill');
  assert.equal(pills.length, CITY_POIS.tokyo.pois.length);
  assert.equal(pills[0].querySelector('.poi-pill-key').textContent, 'Q');
  assert.equal(
    pills[1].querySelector('.poi-pill-name').textContent,
    CITY_POIS.tokyo.pois[1].name,
  );
  assert.equal($('#poi-row').classList.contains('expanded'), true);

  pills[1].click();
  assert.deepEqual(calls, [['poi', 'tokyo', 1]]);
  await nextTick();
  assert.equal(pills[1].getAttribute('aria-pressed'), 'true');
  assert.equal(
    $('#location-mini-poi').textContent,
    CITY_POIS.tokyo.pois[1].name,
  );
});

test('the readout names the city and landmark the camera was framed on', async (t) => {
  const { $, controls } = fixture(t);
  await nextTick();
  controls.showPois('tokyo');
  await nextTick();
  assert.equal($('#location-mini-city').textContent, '📍 Tokyo');
  // No landmark picked yet: the city's first is where its pills start.
  assert.equal(
    $('#location-mini-poi').textContent,
    CITY_POIS.tokyo.pois[0].name,
  );
  controls.choosePoi(2);
  await nextTick();
  assert.equal(
    $('#location-mini-poi').textContent,
    CITY_POIS.tokyo.pois[2].name,
  );
  // Another city's landmarks replace them; the old landmark is not kept.
  const other = Object.keys(CITY_POIS).find((id) => id !== 'tokyo');
  controls.showPois(other);
  await nextTick();
  assert.equal(
    $('#location-mini-city').textContent,
    `📍 ${CITY_POIS[other].name}`,
  );
  assert.equal(
    $('#location-mini-poi').textContent,
    CITY_POIS[other].pois[0].name,
  );
});

test('the readout shows the preset name in the UI language', async (t) => {
  t.after(() => setLocale('en'));
  setLocale('ru');
  const { $, controls } = fixture(t);
  await nextTick();
  controls.showPois('tokyo');
  await nextTick();
  assert.notEqual($('#location-mini-city').textContent, '📍 Tokyo');
  assert.match($('#location-mini-city').textContent, /Токио/);
});

test('the search field runs the controls lookup, not its own', async (t) => {
  const { $, calls } = fixture(t);
  await nextTick();
  const field = $('#location-search');
  field.value = 'Paris';
  field.dispatchEvent(
    new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }),
  );
  assert.deepEqual(calls, [['search', 'Paris']]);
  // The toggle opens the field and focuses it, as the old dock tray did.
  $('#search-toggle').click();
  await nextTick();
  assert.equal(field.classList.contains('expanded'), true);
});

test('the bar reports only its own lookup failures', async (t) => {
  const { $, controls, store } = fixture(t);
  await nextTick();
  assert.equal($('#location-search-error'), null);
  store.publish({
    ...store.view,
    searchOrigin: 'omnibar',
    searchError: 'Omnibar only',
  });
  await nextTick();
  assert.equal($('#location-search-error'), null);
  store.publish({
    ...store.view,
    searchOrigin: 'dock',
    searchError: 'Location not found.',
  });
  await nextTick();
  assert.equal(
    $('#location-search-error').textContent.trim(),
    'Location not found.',
  );
});

test('the bar hangs above the command dock with 44px phone targets', async (t) => {
  const { $ } = fixture(t);
  await nextTick();
  const bar = $('#location-bar');
  assert.equal(
    bar.getAttribute('style').includes('--locbar-touch: 44px'),
    true,
  );
  const source = readFileSync(
    new URL('./LocationBarView.vue', import.meta.url),
    'utf8',
  );
  for (const rule of [
    /#command-dock > \.location-bar \{[\s\S]*?bottom: calc\(100% \+ 8px\)/,
    /body:is\(\.ui-clean-view, \.recording-mode\) #command-dock > \.location-bar \{[\s\S]*?display: none/,
    /\.location-bar \.location-pill \{[\s\S]*?min-height: var\(--locbar-touch\)/,
    /\.location-bar \.poi-pill \{[\s\S]*?min-height: var\(--locbar-touch\)/,
    /body\.mobile-shell #command-dock > \.location-bar \{[\s\S]*?100vw - 24px/,
  ])
    assert.match(source, rule);
  // One style rule reaches the dock, so the bar cannot style upstream markup.
  assert.equal((source.match(/<\/style>/g) || []).length, 1);
});
