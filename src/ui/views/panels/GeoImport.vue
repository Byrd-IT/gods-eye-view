<script setup>
import { storeToRefs } from 'pinia';
import { computed, ref, watch } from 'vue';
import { formatNumber, t, tn } from '../../../i18n/index.js';
import { formatDistanceText } from '../../../data/distanceFormat.js';
import { vFocusSafeChildren } from '../../rail/focusSafeChildren.js';
import { importAccept } from '../../importAccept.js';
import { useDisplayStore } from '../../stores/display.js';
import UiButton from '../../kit/UiButton.vue';
import UiIcon from '../../kit/UiIcon.vue';

// DISPLAY ▸ Import: the button, the hidden picker, the imported files and
// the hint. The file import publishes the rows and hint; until it does, the
// list is empty. A pick and the row buttons call its actions. Before the
// row holding keyboard focus goes, focus moves to the next row's same
// button, else the previous row's, else the Import button. Each row's
// actions (show or hide, fly to, remove) are icon buttons the file import
// describes, Show/Hide a pressed toggle. The list's template is one line:
// templates keep whitespace.
const display = useDisplayStore();
const { geoImport } = storeToRefs(display);
const rows = computed(() => geoImport.value?.rows ?? []);
// No `>` in the template: the catalog reads its tags with a regex.
const listed = computed(() => rows.value.length > 0);
const picker = ref(null);
const ROW_ACTIONS = {
  toggle: 'toggleGeoImport',
  fly: 'flyToGeoImport',
  remove: 'removeGeoImport',
  save: 'saveGeoImportAsTrip',
  open: 'openSavedTrip',
  delete: 'deleteSavedTrip',
  copy: 'copySavedTrip',
  share: 'shareSavedTrip',
};
const takesPictures = computed(() => geoImport.value?.takesPictures === true);

// The picker opens once the file import has presented itself, so a pick
// always has somewhere to go.
function openPicker() {
  if (geoImport.value) picker.value.click();
}

// A file over the import's limits: what it holds, what can be shown, and
// the ways on (simplify it to fit, load its first shapes, or nothing).
const over = computed(() => geoImport.value?.overLimit ?? null);
const overText = computed(() => {
  const file = over.value;
  if (!file) return '';
  const values = {
    name: file.name,
    count: formatNumber(file.shapes),
    points: formatNumber(file.points),
    limit: formatNumber(file.limit),
  };
  return file.over === 'shapes'
    ? tn(
        file.shapes,
        '{name} has {count} shape. Up to {limit} shapes can be shown.',
        '{name} has {count} shapes. Up to {limit} shapes can be shown.',
        values,
      )
    : tn(
        file.shapes,
        '{name} has {count} shape with {points} points. Up to {limit} points can be shown.',
        '{name} has {count} shapes with {points} points. Up to {limit} points can be shown.',
        values,
      );
});
const simplifyText = computed(() => {
  const file = over.value;
  if (!file?.simplify) return '';
  return tn(
    file.shapes,
    'Simplify to fit · {count} shape, about {distance} less detail',
    'Simplify to fit · all {count} shapes, about {distance} less detail',
    {
      count: formatNumber(file.shapes),
      distance: formatDistanceText(file.simplify.distance),
    },
  );
});
const firstText = computed(() =>
  over.value?.first
    ? tn(
        over.value.first,
        'Load the first {count} shape',
        'Load the first {count} shapes',
        { count: formatNumber(over.value.first) },
      )
    : '',
);
const fit = (choice) => display.act('fitGeoImport', choice);

// The card takes focus on its first choice; once it goes, focus returns to
// Import unless the person moved it elsewhere meanwhile.
const card = ref(null);
const importButton = () => document.getElementById('geo-import-button');
watch(
  over,
  (now, before) => {
    if (now) card.value?.querySelector('[data-geo-import-fit]')?.focus();
    else if (before) {
      const at = document.activeElement;
      if (!at || at === document.body) importButton()?.focus();
    }
  },
  { flush: 'post' },
);

function pick() {
  const files = [...(picker.value.files || [])];
  // Clear the selection so choosing the same file again fires `change`.
  picker.value.value = '';
  if (files.length) display.act('importGeoFiles', files);
}

function leave() {
  const active = document.activeElement;
  const row = active?.closest('[data-import-id]');
  const action = active?.dataset.action;
  const others = [];
  for (let next = row?.nextElementSibling; next; next = next.nextElementSibling)
    others.push(next);
  for (let prev = row?.previousElementSibling; prev; prev = prev.previousElementSibling)
    others.push(prev);
  for (const other of others) {
    const target =
      other.querySelector(`button[data-action="${action}"]`) ||
      other.querySelector('button');
    if (target) return target.focus();
  }
  importButton()?.focus();
}
</script>

<template>
  <div class="pp-toggle-group" id="geo-import-group">
    <UiButton size="regular" class="pp-toggle-btn" id="geo-import-button" @click="openPicker" :title="t('Show your own GeoJSON, KML, KMZ, GPX or Shapefile files on the globe (or drop them onto it). File bytes stay on this device; overlays can appear in map screenshots shared with voice.')">
      <UiIcon class="pp-icon" name="upload_file" :size="null" />
      <span class="pp-label">{{ t('Import') }}</span>
    </UiButton>
    <input ref="picker" type="file" id="geo-import-input" :accept="importAccept(takesPictures)" multiple hidden @change="pick" :aria-label="takesPictures ? t('Choose map files or pictures') : t('Choose GeoJSON, KML, KMZ, GPX or Shapefile files')">
    <ul class="geo-import-list" :class="{ visible: listed }" id="geo-import-list" v-focus-safe-children="leave" :aria-label="t('Imported files')"><li v-for="row in rows" :key="row.id" class="geo-import-row" :class="{ 'geo-import-group': row.heading }" :data-import-id="row.id"><span v-if="row.heading" class="geo-import-heading">{{ row.heading }}</span><template v-else><span :class="['geo-import-swatch', { 'own-styles': row.ownStyles }]" :style="row.ownStyles ? null : { background: row.color }"></span><span class="geo-import-name" :title="row.title">{{ row.name }}</span><span v-if="row.saved" class="geo-import-saved">{{ row.savedLabel }}</span><UiButton v-for="item in row.actions" :key="item.action" size="compact" class="geo-import-action" :data-action="item.action" :label="item.label" :pressed="item.pressed" @click="display.act(ROW_ACTIONS[item.action], row.id)"><UiIcon :name="item.icon" :size="null" /></UiButton></template></li></ul>
    <!-- The live line says what the card says, for a screen reader only. -->
    <span class="draw-hint geo-import-hint" id="geo-import-hint" aria-live="polite"><span v-if="over" class="geo-import-hint__spoken">{{ overText }}</span><template v-else>{{ geoImport?.hint ?? '' }}</template></span>
    <section v-if="over" ref="card" class="geo-import-over" data-geo-import-over role="group" aria-labelledby="geo-import-over-title" aria-describedby="geo-import-hint">
      <h4 id="geo-import-over-title" class="geo-import-over__title" data-geo-import-over-title>{{ t('OVER THE LIMIT') }}</h4>
      <p class="geo-import-over__text" data-geo-import-over-text aria-hidden="true">{{ overText }}</p>
      <UiButton v-if="over.simplify" variant="primary" size="regular" class="geo-import-over__choice" data-geo-import-fit="simplify" @click="fit('simplify')">{{ simplifyText }}</UiButton>
      <UiButton v-if="over.first" variant="action" size="regular" class="geo-import-over__choice" data-geo-import-fit="first" @click="fit('first')">{{ firstText }}</UiButton>
      <UiButton variant="action" size="regular" class="geo-import-over__choice" data-geo-import-fit="cancel" @click="fit('cancel')">{{ t('Cancel') }}</UiButton>
    </section>
  </div>
</template>

<style scoped>
.geo-import-hint__spoken {
  position: absolute;
  width: 1px;
  height: 1px;
  margin: -1px;
  overflow: hidden;
  clip-path: inset(50%);
  white-space: nowrap;
}
</style>
