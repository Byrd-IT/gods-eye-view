<script setup>
import { computed, nextTick, onBeforeUnmount, ref, watch } from 'vue';
import { storeToRefs } from 'pinia';
import { t } from '../../i18n/index.js';
import { useLocationStore } from '../../ui/stores/location.js';
import { localizePlaceName } from '../../ui/placeNames.js';
import { vClassToggle } from '../../ui/rail/classToggle.js';
import UiButton from '../../ui/kit/UiButton.vue';
import {
  TOUCH_TARGET_PX,
  cityPills,
  poiPills,
  readoutLines,
  trackPoiChoice,
} from './model.js';

/**
 * Byrd-IT fork: the LOCATION bar (city pills, landmark pills, the city and
 * landmark readout, and the fork's own place search field) on top of
 * upstream's Omnibar dock. Every choice goes through LocationControls, the
 * same actions the Omnibar's place chips call; the bar adds no selection
 * logic of its own.
 */
const { view: locationView, controls } = storeToRefs(useLocationStore());

// Which landmark was chosen through choosePoi(); LocationControls does not
// publish it (the Omnibar reads only poiCity).
const activePoi = ref(null);
let untrack = null;

watch(
  controls,
  (next) => {
    untrack?.();
    untrack = null;
    activePoi.value = null;
    if (next)
      untrack = trackPoiChoice(next, (index) => (activePoi.value = index));
  },
  { immediate: true },
);

// A city's landmarks changed city: its old landmark is not in this one.
watch(
  () => locationView.value?.poiCity,
  () => (activePoi.value = null),
);

onBeforeUnmount(() => {
  untrack?.();
  untrack = null;
});

const cities = computed(() =>
  cityPills(controls.value?.cities, locationView.value?.poiCity ?? null),
);
const pois = computed(() =>
  poiPills(
    controls.value?.cities,
    locationView.value?.poiCity ?? null,
    activePoi.value,
  ),
);
const readout = computed(() =>
  readoutLines(
    controls.value?.cities,
    locationView.value?.poiCity ?? null,
    activePoi.value,
  ),
);
const cityLine = computed(() =>
  readout.value.city
    ? `📍 ${localizePlaceName(readout.value.city)}`
    : t('📍 Location: --'),
);
const poiLine = computed(() => readout.value.poi || t('Landmark: --'));
// A lookup this bar ran reports here; the Omnibar owns its own errors.
const errorText = computed(() =>
  locationView.value?.searchOrigin === 'omnibar'
    ? ''
    : locationView.value?.searchError || '',
);
const searching = computed(() => Boolean(locationView.value?.searching));

function chooseCity(id) {
  controls.value?.chooseCity(id);
}
function choosePoi(index) {
  controls.value?.choosePoi(index);
}

// The field: the fork's own search toggle and its listeners. Enter runs the
// same lookup the Omnibar runs; editing clears a failed one this bar reported.
const searchField = ref(null);
const searchOpen = ref(false);

async function toggleSearch() {
  searchOpen.value = !searchOpen.value;
  if (!searchOpen.value) return;
  await nextTick();
  searchField.value?.focus?.();
}

function runSearch() {
  const query = searchField.value?.value ?? '';
  if (!query.trim()) return;
  controls.value?.search(query, { origin: 'dock' });
}

function edited() {
  if (locationView.value?.searchOrigin === 'dock')
    controls.value?.setSearchError(null);
}

function blurred() {
  if (!searchField.value?.value && locationView.value?.searchOrigin === 'dock')
    controls.value?.setSearchError(null);
}
</script>

<template>
  <!-- The bar exists once the shell has connected the location controls. -->
  <div
    v-if="controls"
    id="location-bar"
    class="location-bar"
    role="group"
    :aria-label="t('LOCATION')"
    :style="{ '--locbar-touch': `${TOUCH_TARGET_PX}px` }"
  >
    <div
      v-if="pois.length"
      id="poi-row"
      class="poi-row"
      v-class-toggle="{ expanded: Boolean(locationView?.poiCity) }"
    >
      <UiButton
        v-for="poi in pois"
        :key="`${locationView?.poiCity}:${poi.index}`"
        class="poi-pill"
        :pressed="poi.active"
        pressed-class="active"
        :data-poi-index="poi.index"
        :label="poi.name"
        @click="choosePoi(poi.index)"
        ><span class="poi-pill-key">{{ poi.key }}</span
        ><span class="poi-pill-name">{{ poi.name }}</span></UiButton
      >
    </div>
    <div class="location-city-row">
      <div id="location-pills" class="location-pills">
        <UiButton
          v-for="city in cities"
          :key="city.id"
          class="location-pill"
          :pressed="city.active"
          pressed-class="active"
          :data-location-id="city.id"
          @click="chooseCity(city.id)"
          >{{ city.label }}</UiButton
        >
      </div>
      <div
        id="location-mini-status"
        class="location-mini-status"
        aria-live="polite"
      >
        <div id="location-mini-city" class="location-mini-city">{{
          cityLine
        }}</div>
        <div id="location-mini-poi" class="location-mini-poi">{{
          poiLine
        }}</div>
      </div>
      <div class="location-search-wrap">
        <UiButton
          id="search-toggle"
          class="search-toggle-btn"
          :label="t('Search any location')"
          :aria-expanded="String(searchOpen)"
          @click="toggleSearch"
          ><span class="search-toggle-icon" aria-hidden="true"
            >🔎</span
          ></UiButton
        >
        <input
          id="location-search"
          ref="searchField"
          class="location-search"
          type="text"
          autocomplete="off"
          spellcheck="false"
          v-class-toggle="{ expanded: searchOpen, searching }"
          :placeholder="t('Search any location...')"
          :aria-label="t('Search location by name or coordinates')"
          :aria-invalid="errorText ? 'true' : null"
          :aria-describedby="errorText ? 'location-search-error' : null"
          @keydown.enter.prevent="runSearch"
          @input="edited"
          @blur="blurred"
        />
      </div>
    </div>
    <p
      v-if="errorText"
      id="location-search-error"
      class="location-search-error"
      role="alert"
    >
      {{ errorText }}
    </p>
  </div>
</template>

<style>
/* Byrd-IT fork: the dock's LOCATION bar (src/byrdit/locationBar/). It hangs
   above the command dock, inside it, so it rises with the dock over the World
   Timeline, the phone tab bar and an open keyboard, and it is hidden with the
   dock in clean view and recording mode. Everything is namespaced under
   .location-bar so it cannot reach upstream's markup. */
#command-dock > .location-bar {
  position: absolute;
  bottom: calc(100% + 8px);
  left: 50%;
  z-index: 1;
  box-sizing: border-box;
  display: flex;
  flex-direction: column;
  gap: 6px;
  width: min(94vw, 620px);
  max-width: calc(100vw - 24px);
  padding: 6px 8px;
  background: rgba(9, 18, 27, 0.86);
  border: 1px solid rgba(123, 189, 211, 0.28);
  border-radius: 12px;
  box-shadow:
    0 8px 24px rgba(0, 0, 0, 0.5),
    0 0 0 1px rgba(255, 255, 255, 0.03) inset;
  backdrop-filter: blur(24px) saturate(1.35);
  -webkit-backdrop-filter: blur(24px) saturate(1.35);
  transform: translateX(-50%);
}

/* Clean view and recording mode hide the dock; the bar leaves with it. */
body:is(.ui-clean-view, .recording-mode) #command-dock > .location-bar {
  display: none;
}

.location-bar .location-city-row {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
}

.location-bar .location-pills {
  display: flex;
  flex: 1 1 auto;
  gap: 6px;
  min-width: 0;
  overflow-x: auto;
  scrollbar-width: none;
}

.location-bar .location-pills::-webkit-scrollbar {
  display: none;
}

.location-bar .location-pill {
  flex: 0 0 auto;
  min-height: var(--locbar-touch);
  padding: 0 14px;
  background: rgba(255, 255, 255, 0.04);
  border: 1px solid rgba(255, 255, 255, 0.08);
  border-radius: 20px;
  color: var(--text-secondary);
  font-family: var(--font-sans);
  font-size: 11px;
  font-weight: 500;
  letter-spacing: 0.3px;
  white-space: nowrap;
  cursor: pointer;
}

.location-bar .location-pill:hover {
  background: rgba(255, 255, 255, 0.08);
  border-color: var(--glass-border-hover);
}

.location-bar .location-pill.active {
  background: var(--accent-dim);
  border-color: var(--accent);
  color: var(--accent);
  box-shadow: 0 0 12px rgba(0, 212, 255, 0.15);
}

.location-bar .poi-row {
  display: flex;
  gap: 6px;
  max-height: 0;
  overflow: hidden;
  opacity: 0;
}

.location-bar .poi-row.expanded {
  max-height: calc(var(--locbar-touch) + 8px);
  opacity: 1;
}

.location-bar .poi-pill {
  display: inline-flex;
  flex: 0 0 auto;
  gap: 6px;
  align-items: center;
  min-height: var(--locbar-touch);
  padding: 0 12px;
  background: rgba(255, 255, 255, 0.04);
  border: 1px solid rgba(255, 255, 255, 0.08);
  border-radius: 20px;
  cursor: pointer;
  white-space: nowrap;
}

.location-bar .poi-pill:hover {
  background: rgba(255, 255, 255, 0.08);
  border-color: var(--glass-border-hover);
}

.location-bar .poi-pill.active {
  background: var(--accent-dim);
  border-color: var(--accent);
  box-shadow: 0 0 12px rgba(0, 212, 255, 0.15);
}

.location-bar .poi-pill-key {
  flex: 0 0 auto;
  padding: 2px 5px;
  background: rgba(255, 255, 255, 0.06);
  border-radius: 3px;
  color: var(--text-dim);
  font-family: var(--font-mono);
  font-size: 8px;
  letter-spacing: 1px;
}

.location-bar .poi-pill-name {
  color: var(--text-secondary);
  font-family: var(--font-sans);
  font-size: 10px;
  font-weight: 500;
  letter-spacing: 0.3px;
}

.location-bar .poi-pill.active .poi-pill-key,
.location-bar .poi-pill.active .poi-pill-name {
  color: var(--accent);
}

.location-bar .location-mini-status {
  display: grid;
  flex: 0 1 auto;
  gap: 2px;
  min-width: 0;
}

.location-bar .location-mini-city {
  color: #bdefff;
  font-family: var(--font-mono);
  font-size: 9px;
  letter-spacing: 0.8px;
  white-space: nowrap;
}

.location-bar .location-mini-poi {
  max-width: 150px;
  overflow: hidden;
  color: var(--text-secondary);
  font-family: var(--font-mono);
  font-size: 8px;
  letter-spacing: 1px;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.location-bar .location-search-wrap {
  display: flex;
  flex: 0 0 auto;
  gap: 0;
  align-items: center;
  margin-inline-start: auto;
}

.location-bar .search-toggle-btn {
  display: flex;
  flex: 0 0 auto;
  align-items: center;
  justify-content: center;
  width: var(--locbar-touch);
  height: var(--locbar-touch);
  padding: 0;
  background: rgba(255, 255, 255, 0.04);
  border: 1px solid rgba(255, 255, 255, 0.08);
  border-radius: 50%;
  font-size: 14px;
  cursor: pointer;
}

.location-bar .search-toggle-btn:hover,
.location-bar .search-toggle-btn[aria-expanded='true'] {
  background: rgba(255, 255, 255, 0.08);
  border-color: var(--glass-border-hover);
}

.location-bar .location-search {
  width: 0;
  min-height: var(--locbar-touch);
  padding: 0;
  border: none;
  background: none;
  color: var(--text-primary);
  caret-color: var(--accent);
  font-family: var(--font-sans);
  font-size: 13px;
  letter-spacing: 0.3px;
  outline: none;
  transition:
    width var(--transition-smooth),
    padding var(--transition-smooth);
}

.location-bar .location-search.expanded {
  width: 170px;
  padding: 0 10px;
}

.location-bar .location-search::placeholder {
  color: var(--text-dim);
  font-style: italic;
}

.location-bar .location-search.searching {
  opacity: 0.5;
}

.location-bar .location-search-error {
  margin: 0;
  padding: 6px 10px;
  background: rgba(30, 8, 10, 0.92);
  border: 1px solid rgba(255, 99, 99, 0.45);
  border-radius: 6px;
  color: #ffb3b3;
  font-family: var(--font-sans);
  font-size: 12px;
  line-height: 1.35;
}

/* Phones: the full width above the dock, wrapping the pills onto their own
   row. The bar is anchored to the dock, so it clears the tab bar and rises
   with the dock over an open keyboard. */
body.mobile-shell #command-dock > .location-bar {
  width: calc(
    100vw - 24px - env(safe-area-inset-left, 0px) -
      env(safe-area-inset-right, 0px)
  );
  max-width: none;
  padding: 8px;
}

body.mobile-shell .location-bar .location-city-row {
  flex-wrap: wrap;
  row-gap: 6px;
}

body.mobile-shell .location-bar .location-pills {
  flex: 1 1 100%;
  max-width: 100%;
}

body.mobile-shell .location-bar .location-mini-poi {
  max-width: 40vw;
}

body.mobile-shell .location-bar .location-search.expanded {
  flex: 1 1 auto;
  width: 100%;
  min-width: 0;
  /* Under 16px a phone browser zooms into the focused field. */
  font-size: 16px;
}
</style>
