<script setup>
// Byrd-IT (card t_bc751834): the four buttons of the search + AI bar fold,
// built from the kit's UiButton. dockShrink.js owns everything they do: it
// finds them by id, shows and hides them (`hidden`), labels them, places the
// two corner folds and makes the two restores movable. They are teleported
// to <body> so folding #command-dock (visibility: hidden on it and all its
// descendants) never hides the buttons that bring it back.
import UiButton from '../../ui/kit/UiButton.vue';
</script>

<template>
  <Teleport to="body">
    <UiButton id="gev-dock-shrink" class="gev-dock-shrink-button" hidden
      ><svg
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        stroke-width="2"
        stroke-linecap="round"
        stroke-linejoin="round"
        aria-hidden="true"
        focusable="false"
      >
        <path d="M6 9l6 6 6-6"></path></svg
    ></UiButton>
    <UiButton id="gev-search-restore" class="gev-dock-shrink-button" hidden
      ><svg
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        stroke-width="2"
        stroke-linecap="round"
        stroke-linejoin="round"
        aria-hidden="true"
        focusable="false"
      >
        <circle cx="11" cy="11" r="6"></circle>
        <path d="M15.6 15.6 20.5 20.5"></path></svg
    ></UiButton>
    <UiButton id="gev-assistant-restore" class="gev-dock-shrink-button" hidden
      ><svg
        viewBox="0 0 24 24"
        fill="currentColor"
        aria-hidden="true"
        focusable="false"
      >
        <path
          d="M5 4h14a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H9l-6 4V6a2 2 0 0 1 2-2Z"
        ></path></svg
    ></UiButton>
    <UiButton id="gev-assistant-shrink" class="gev-dock-shrink-button" hidden
      ><svg
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        stroke-width="2"
        stroke-linecap="round"
        stroke-linejoin="round"
        aria-hidden="true"
        focusable="false"
      >
        <path d="M6 9l6 6 6-6"></path></svg
    ></UiButton>
  </Teleport>
</template>
