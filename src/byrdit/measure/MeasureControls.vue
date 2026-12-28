<script setup>
// Byrd-IT: TOOLS ▸ Measure, beside Draw. It starts a measuring line, picks
// the units every distance and area is written in, and clears measurements.
// Drawing itself (shape, colour, hint, each shape's size) stays Draw's.
import { computed, onBeforeUnmount, ref } from 'vue';
import { storeToRefs } from 'pinia';
import { t } from '../../i18n/index.js';
import {
  getMeasureUnits,
  onMeasureUnitsChange,
} from '../../data/measureUnits.js';
import UiButton from '../../ui/kit/UiButton.vue';
import UiIcon from '../../ui/kit/UiIcon.vue';
import UiSegmented from '../../ui/kit/UiSegmented.vue';
import { useAreasStore } from '../../ui/stores/areas.js';
import { useDisplayStore } from '../../ui/stores/display.js';
import {
  changeMeasureUnits,
  clearMeasurements,
  measuredMarks,
  measuring,
  toggleMeasure,
} from './actions.js';

const display = useDisplayStore();
const areas = useAreasStore();
const { draw } = storeToRefs(display);
const act = (name, ...args) => display.act(name, ...args);
// The page applies the configured units after this view mounts.
const units = ref(getMeasureUnits());
onBeforeUnmount(onMeasureUnitsChange((next) => (units.value = next)));
const storage = () => {
  try {
    return globalThis.localStorage;
  } catch {
    return null;
  }
};

const options = computed(() => [
  {
    value: 'imperial',
    label: t('ft · mi'),
    attrs: { 'data-units': 'imperial', title: t('Feet, miles and acres') },
  },
  {
    value: 'nautical',
    label: t('NM'),
    attrs: { 'data-units': 'nautical', title: t('Nautical miles') },
  },
  {
    value: 'metric',
    label: t('m · km'),
    attrs: { 'data-units': 'metric', title: t('Metres and kilometres') },
  },
]);

const toggle = () =>
  toggleMeasure({ draw: draw.value, act, reveal: () => areas.reveal() });
const choose = (value) =>
  changeMeasureUnits(value, { draw: draw.value, act, storage: storage() });
const clear = () => clearMeasurements({ draw: draw.value, act });
</script>

<template>
  <div class="pp-toggle-group byrdit-measure" id="measure-group">
    <UiButton
      size="regular"
      class="pp-toggle-btn"
      :pressed="measuring(draw)"
      pressed-class="active"
      id="measure-toggle"
      @click="toggle"
      :title="
        t(
          'Measure distance: click two or more points, then double-click or press Enter. For an area, pick Area or Box in the shape settings.',
        )
      "
    >
      <UiIcon class="pp-icon" name="timeline" :size="null" />
      <span class="pp-label">{{ t('Measure') }}</span>
    </UiButton>
    <UiSegmented
      id="measure-units"
      class="pp-mode-seg"
      item-class="pp-mode-btn"
      keyboard="none"
      :label="t('Units')"
      :options="options"
      :model-value="units"
      @update:model-value="choose"
    />
    <UiButton
      v-if="measuredMarks(draw).length"
      size="regular"
      variant="action"
      id="measure-clear"
      @click="clear"
      :title="t('Remove every drawn line and area')"
      >{{ t('Clear measurements') }}</UiButton
    >
  </div>
</template>
