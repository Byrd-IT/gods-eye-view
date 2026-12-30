<script setup>
import { storeToRefs } from 'pinia';
import { t } from '../../i18n/index.js';
import { vRootClass } from '../rail/rootClass.js';
import { usePointerReticleStore } from '../stores/pointerReticle.js';
import { useVoiceStore } from '../stores/voice.js';
import PhoneTabBar from './panels/PhoneTabBar.vue';
import VoiceControl from './panels/VoiceControl.vue';
// Byrd-IT fork: the fork's LOCATION bar lives in src/byrdit/locationBar/ and
// restores the city and landmark pills, their readout and the fork's place
// search that upstream's Omnibar rebuild removed. This import and the element
// below are the whole seam: re-apply them after an upstream merge.
import { LocationBarView } from '../../byrdit/locationBar/index.js';
// Byrd-IT fork (card t_bc751834): the buttons that fold this dock to a
// movable button and bring it back (src/byrdit/dockShrink/, teleported to
// <body>). Re-apply this import and the element below after an upstream merge.
import DockShrinkButtons from '../../byrdit/dockShrink/DockShrinkButtons.vue';

// The voice control, while a voice session presents one. The Omnibar sits
// in its row between the microphone and chat (omnibar-dock.css).
const { view: voice } = storeToRefs(useVoiceStore());
const panelOpen = (view) => view.panel && (
  (view.chat.open && !view.chat.minimized) ||
  (!view.voicePanel.hidden && !view.voicePanel.minimized)
);

// Where the user pointed while a voice turn is live (PointerReticle).
const { reticles } = storeToRefs(usePointerReticleStore());
</script>

<template>
  <!-- The command dock: the voice control, with the Omnibar in its row -->
  <div id="command-dock" class="ui-scroll" :aria-label="t('Voice and search controls')">
  <!-- The Omnibar's stylesheet selects on the voice control in the dock, and on voice being live, through classes on the page root (src/ui/rail/rootClass.js). -->
  <!-- Byrd-IT fork: the restored LOCATION bar, above the dock and its Omnibar. -->
  <LocationBarView />
  <DockShrinkButtons />
  <VoiceControl v-if="voice" :key="voice.id" :view="voice" v-root-class="{ 'dock-has-voice': true, 'assistant-panel-open': panelOpen(voice), 'assistant-voice-mode': voice.root.assistantMode === 'voice', 'chat-panel-open': voice.chat.open && !voice.chat.minimized }" />
  <PhoneTabBar />
  <Teleport to="body">
    <div v-for="reticle in reticles" :key="reticle.owner.key" class="gev-pointer-reticle" aria-hidden="true" :hidden="!reticle.visible" :data-target="reticle.target" :style="{ left: `${reticle.left}px`, top: `${reticle.top}px` }"></div>
  </Teleport>
  </div>
</template>
