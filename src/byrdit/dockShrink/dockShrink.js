/**
 * Byrd-IT: shrink the search + AI bar to a movable button (card t_bc751834).
 *
 * The fork's LOCATION bar and the Omnibar/voice dock are useful until they
 * cover the map. This controller lets the owner fold them away:
 *
 *   #gev-dock-shrink        small button on the dock's top-right corner: fold
 *                           the whole bar away.
 *   #gev-search-restore     the bar, folded: a round search button that brings
 *                           it back (and focuses the place-search field).
 *   #gev-assistant-restore  the AI half, folded: a round chat button that
 *                           brings it back while an assistant surface is open.
 *   #gev-assistant-shrink   small button on an open chat/voice panel's
 *                           top-right corner: fold just the AI half.
 *
 * The two restore buttons are movable exactly like the clean-view eye
 * (byrdit/cleanView/eyePlacement.js): a drag moves them, a plain tap acts, a
 * long-press puts them back on their CSS default spot, and where they were
 * left is remembered per browser.
 *
 * Hiding never ends a voice session: while one is live
 * (`html.assistant-voice-mode`) every visible button shows a red listening
 * dot and says so in its label.
 *
 * Everything the controller adds lives on `<body>` or as a body class, so
 * the dock's own components (Omnibar.vue, VoiceControl.vue, ChatPanel.vue)
 * are untouched and an upstream merge only has to re-apply this module's
 * bind/destroy in src/ui/applicationShell.js.
 */
import { msg, t } from '../../i18n/index.js';
import { EXCLUSIVE_SURFACE_CLASSES } from '../../exclusiveSurfaces.js';
import { bindEyePlacement } from '../cleanView/eyePlacement.js';
import { readDockShrink, writeDockShrink } from './dockShrinkState.js';

/** The four buttons, by id (CSS and the voice/layout seams select on them). */
export const DOCK_SHRINK_IDS = Object.freeze({
  shrink: 'gev-dock-shrink',
  searchRestore: 'gev-search-restore',
  assistantRestore: 'gev-assistant-restore',
  assistantShrink: 'gev-assistant-shrink',
});
const OUR_IDS = new Set(Object.values(DOCK_SHRINK_IDS));

/** Where the two restore buttons remember the spot they were dragged to. */
export const SEARCH_BUTTON_STORAGE_KEY = 'gev.dockShrink.searchButton.position';
export const ASSISTANT_BUTTON_STORAGE_KEY =
  'gev.dockShrink.assistantButton.position';

/** The body classes the controller keeps in step with its state. */
export const SEARCH_SHRUNK_CLASS = 'gev-search-shrunk';
export const ASSISTANT_SHRUNK_CLASS = 'gev-assistant-shrunk';

/** The live voice session's page-root class (src/ui/rail/rootClass.js). */
const VOICE_LIVE_CLASS = 'assistant-voice-mode';
const CLEAN_VIEW_CLASS = 'ui-clean-view';
/** Upstream marks a page that has the Omnibar dock with this root class. */
const HAS_OMNIBAR_CLASS = 'has-omnibar';

/** The small corner buttons (28 px) and the round restore buttons (44 px). */
const SMALL_PX = 28;
const RESTORE_PX = 44;
/** Space between a corner button and the edge of the surface it rides on. */
const CORNER_GAP_PX = 4;
/** Step of the corner buttons' search for a free spot along an edge. */
const SCAN_STEP_PX = 8;
/** After binding, the corner buttons are placed afresh at these delays. */
const SETTLE_MS = Object.freeze([2000, 8000]);
/** Controls a corner button must never cover. */
const INTERACTIVE_SELECTOR =
  'button, a[href], input, select, textarea, [role="button"], [role="tab"], [role="slider"], [role="switch"]';
/** The Omnibar's own platform test for its Cmd/Ctrl+K shortcut (Omnibar.vue). */
const isMacPlatform = (windowRef) =>
  /Mac|iPhone|iPad/.test(
    windowRef?.navigator?.platform ?? globalThis.navigator?.platform ?? '',
  );

/** The English messages; the catalogs translate each one. */
const LABELS = Object.freeze({
  shrink: msg('Shrink the search and AI bar to a button'),
  showSearch: msg('Show the search and AI bar'),
  showAssistant: msg('Show the AI assistant'),
  shrinkAssistant: msg('Shrink the AI assistant to a button'),
  listening: msg('(microphone on)'),
});

/**
 * The four buttons are kit UiButtons rendered by DockShrinkButtons.vue
 * (teleported to <body>); this controller only finds them by id. Their
 * glyphs live in that template.
 */

function storageOf(windowRef) {
  try {
    return windowRef?.localStorage ?? null;
  } catch {
    return null;
  }
}

/** A rect with a real area, or null (unrendered, display:none, not in the DOM). */
function rectOf(element) {
  if (!element || typeof element.getBoundingClientRect !== 'function')
    return null;
  const rect = element.getBoundingClientRect();
  if (!rect || !(rect.width > 0) || !(rect.height > 0)) return null;
  return rect;
}

/** Whether a key event's target is a field the user is typing in. */
function isTypingTarget(target) {
  let node = target;
  while (node && node.nodeType === 1) {
    const tag = String(node.tagName || '').toLowerCase();
    if (tag === 'input' || tag === 'textarea' || tag === 'select') return true;
    if (node.isContentEditable === true) return true;
    const editable = node.getAttribute?.('contenteditable');
    if (editable === '' || editable === 'true') return true;
    node = node.parentNode;
  }
  return false;
}

/**
 * Bind the dock-shrink controller.
 * @param {object} options
 * @param {Document} options.documentRef The page.
 * @param {Window|null} [options.windowRef] Defaults to documentRef.defaultView.
 * @param {Storage|null} [options.storage] Defaults to windowRef.localStorage.
 * @param {{setTimeout: Function, clearTimeout: Function}} [options.timers]
 * @returns {{
 *   setSearchShrunk(value: boolean): void,
 *   setAssistantShrunk(value: boolean): void,
 *   state(): {search: boolean, assistant: boolean},
 *   destroy(): void,
 * }}
 */
export function bindDockShrink({
  documentRef,
  windowRef = documentRef?.defaultView ?? null,
  storage = storageOf(windowRef),
  timers = globalThis,
} = {}) {
  const noop = {
    setSearchShrunk() {},
    setAssistantShrunk() {},
    state: () => ({ search: false, assistant: false }),
    destroy() {},
  };
  if (!documentRef?.body) return noop;

  // The buttons are rendered by DockShrinkButtons.vue; without them (a page
  // that does not mount the dock) there is nothing to bind.
  const shrinkButton = documentRef.getElementById(DOCK_SHRINK_IDS.shrink);
  const searchRestore = documentRef.getElementById(
    DOCK_SHRINK_IDS.searchRestore,
  );
  const assistantRestore = documentRef.getElementById(
    DOCK_SHRINK_IDS.assistantRestore,
  );
  const assistantShrink = documentRef.getElementById(
    DOCK_SHRINK_IDS.assistantShrink,
  );
  if (!shrinkButton || !searchRestore || !assistantRestore || !assistantShrink)
    return noop;

  const body = documentRef.body;
  const documentElement = documentRef.documentElement ?? body;
  let state = readDockShrink(storage);
  let destroyed = false;
  const allButtons = [
    shrinkButton,
    searchRestore,
    assistantRestore,
    assistantShrink,
  ];
  for (const button of allButtons) button.hidden = true;

  // The two restore buttons are as movable as the clean-view eye, each with
  // its own remembered spot.
  const searchPlacement = bindEyePlacement({
    button: searchRestore,
    windowRef,
    storage,
    timers,
    storageKey: SEARCH_BUTTON_STORAGE_KEY,
  });
  const assistantPlacement = bindEyePlacement({
    button: assistantRestore,
    windowRef,
    storage,
    timers,
    storageKey: ASSISTANT_BUTTON_STORAGE_KEY,
  });

  // The spot key each corner button was last placed for (placeAbove).
  const placedFor = new WeakMap();
  // The key a covered button was already re-placed for (placeAbove).
  const stuckFor = new WeakMap();
  const setShown = (button, shown) => {
    button.hidden = !shown;
    // A button shown again is placed afresh (controls may have moved).
    if (!shown) {
      placedFor.delete(button);
      stuckFor.delete(button);
    }
  };

  /**
   * The rects of every visible control a corner button must not cover
   * (buttons, links, fields, tabs, sliders), ours excepted. A control inside
   * a folded or hidden surface (visibility hidden, pointer-events none, or
   * no box) is not an obstacle.
   */
  const obstacleRects = () => {
    const found = [];
    const getStyle = windowRef?.getComputedStyle?.bind(windowRef);
    for (const element of documentRef.querySelectorAll(INTERACTIVE_SELECTOR)) {
      if (OUR_IDS.has(element.id)) continue;
      const rect = rectOf(element);
      if (!rect) continue;
      const style = getStyle?.(element);
      if (
        style &&
        (style.visibility === 'hidden' || style.pointerEvents === 'none')
      )
        continue;
      found.push(rect);
    }
    return found;
  };

  /**
   * Where a 28 px corner button rides on `rect` (the dock's top child or an
   * open assistant panel) without covering any other control: first just
   * above the surface, scanning from its right edge to its left; then just
   * inside its top edge the same way; then beside its top corners. A spot
   * must also lie inside the window. With no free spot it takes the first
   * one (above, right-aligned). Browser QA found the plain above-right spot
   * on the reset-view button (375x667 chat), on Stories (667x375) and on a
   * tablet's Look-up button (768x1024).
   */
  const cornerSpot = (rect, extraObstacles = []) => {
    const size = SMALL_PX;
    const view = {
      width: windowRef?.innerWidth ?? Infinity,
      height: windowRef?.innerHeight ?? Infinity,
    };
    const candidates = [];
    for (const top of [
      rect.top - size - CORNER_GAP_PX,
      rect.top + CORNER_GAP_PX,
    ]) {
      for (
        let left = rect.right - size;
        left >= rect.left;
        left -= SCAN_STEP_PX
      )
        candidates.push({ left, top });
    }
    candidates.push({ left: rect.right + CORNER_GAP_PX, top: rect.top });
    candidates.push({ left: rect.left - size - CORNER_GAP_PX, top: rect.top });
    const obstacles = [...obstacleRects(), ...extraObstacles];
    const inView = ({ left, top }) =>
      left >= 0 &&
      top >= 0 &&
      left + size <= view.width &&
      top + size <= view.height;
    const free = ({ left, top }) =>
      !obstacles.some(
        (o) =>
          left < o.right &&
          left + size > o.left &&
          top < o.bottom &&
          top + size > o.top,
      );
    const spot = candidates.find((c) => inView(c) && free(c)) ?? candidates[0];
    return {
      left: Math.max(0, Math.round(spot.left)),
      top: Math.max(0, Math.round(spot.top)),
    };
  };

  /**
   * Whether something else now sits on top of a placed corner button (a
   * control that appeared after it was placed, such as Stories' entry).
   */
  const coveringElement = (button) => {
    if (typeof documentRef.elementFromPoint !== 'function') return null;
    const rect = rectOf(button);
    if (!rect) return null;
    const hit = documentRef.elementFromPoint(
      rect.left + rect.width / 2,
      rect.top + rect.height / 2,
    );
    return hit && hit !== button && !button.contains(hit) ? hit : null;
  };

  /**
   * Where the controls inside a scrolled surface sit once it is scrolled back
   * to its top. The chat opens at its newest message, so its header (close,
   * settings) is out of view when the button is placed and would come back
   * under it.
   */
  const scrolledOutRects = (surface) => {
    const scrolled = Number(surface?.scrollTop) || 0;
    if (!scrolled) return [];
    return [...surface.querySelectorAll(INTERACTIVE_SELECTOR)]
      .map(rectOf)
      .filter(Boolean)
      .map(({ left, right, top, bottom }) => ({
        left,
        right,
        top: top + scrolled,
        bottom: bottom + scrolled,
      }));
  };

  /** Put a corner button on the free spot `cornerSpot` finds for `rect`. */
  const placeAbove = (button, rect, surface = null) => {
    // Re-measure only when the surface or the window changed: the scan reads
    // every control's box, too much for each dock mutation.
    const key = [
      rect.left,
      rect.top,
      rect.right,
      rect.bottom,
      windowRef?.innerWidth,
      windowRef?.innerHeight,
    ]
      .map((n) => Math.round(Number(n) || 0))
      .join(',');
    if (placedFor.get(button) === key) {
      // Placed for this surface already: re-place only if something now
      // covers it, and only once per key (a cover the scan cannot avoid must
      // not cost a full scan every frame).
      const cover = coveringElement(button);
      if (!cover || stuckFor.get(button) === key) return;
      stuckFor.set(button, key);
      const { left, top } = cornerSpot(rect, [
        cover.getBoundingClientRect(),
        ...scrolledOutRects(surface),
      ]);
      button.style.left = `${left}px`;
      button.style.top = `${top}px`;
      button.style.right = 'auto';
      button.style.bottom = 'auto';
      return;
    }
    placedFor.set(button, key);
    stuckFor.delete(button);
    const { left, top } = cornerSpot(rect, scrolledOutRects(surface));
    button.style.left = `${left}px`;
    button.style.top = `${top}px`;
    button.style.right = 'auto';
    button.style.bottom = 'auto';
  };

  const dockElement = () => documentRef.getElementById('command-dock');

  /** The dock's topmost visible child's rect (the location bar, normally). */
  const topmostDockRect = () => {
    const dock = dockElement();
    if (!dock) return null;
    let best = null;
    for (const child of [...(dock.children ?? [])]) {
      const rect = rectOf(child);
      if (!rect) continue;
      if (!best || rect.top < best.top) best = rect;
    }
    return best;
  };

  const dockShown = () => {
    if (body.classList.contains(CLEAN_VIEW_CLASS)) return false;
    if (!documentElement.classList.contains(HAS_OMNIBAR_CLASS)) return false;
    return !!rectOf(dockElement());
  };

  /** The open assistant panel, chat first, or null. */
  const openAssistantPanel = () => {
    for (const id of ['gev-chat-panel', 'gev-voice-panel']) {
      const panel = documentRef.getElementById(id);
      if (!panel || panel.hidden) continue;
      if (!rectOf(panel)) continue;
      return panel;
    }
    return null;
  };

  /** An assistant surface is open: the chat flag or a mounted voice panel. */
  const assistantOpen = () => {
    const control = documentRef.getElementById('gev-voice-control');
    if (control?.getAttribute?.('data-chat-open') === 'true') return true;
    const voicePanel = documentRef.getElementById('gev-voice-panel');
    return !!voicePanel && !voicePanel.hasAttribute?.('hidden');
  };

  const voiceLive = () => documentElement.classList.contains(VOICE_LIVE_CLASS);

  /** Set a button's label, plus the listening suffix while a session is live. */
  const label = (button, message, visible) => {
    const base = t(message);
    const listening = visible && voiceLive();
    const text = listening ? `${base} ${t(LABELS.listening)}` : base;
    // Unchanged labels are not rewritten: a screen reader re-announces a
    // focused button's changed label, and sync runs once per frame.
    if (button.getAttribute('aria-label') !== text) {
      button.setAttribute('aria-label', text);
      button.setAttribute('title', text);
    }
    if (listening) button.setAttribute('data-listening', 'true');
    else button.removeAttribute('data-listening');
  };

  // The fold and restore pairs name what they control and its state.
  const isMac = isMacPlatform(windowRef);
  shrinkButton.setAttribute('aria-controls', 'command-dock');
  searchRestore.setAttribute('aria-controls', 'command-dock');
  const expanded = (panel) => {
    // The assistant pair controls whichever surface is open (chat or voice).
    const controlled = panel?.id || 'gev-chat-panel';
    assistantShrink.setAttribute('aria-controls', controlled);
    assistantRestore.setAttribute('aria-controls', controlled);
    shrinkButton.setAttribute('aria-expanded', String(!state.search));
    searchRestore.setAttribute('aria-expanded', String(!state.search));
    assistantShrink.setAttribute('aria-expanded', String(!state.assistant));
    assistantRestore.setAttribute('aria-expanded', String(!state.assistant));
  };

  // Whether an assistant surface was open at the last sync: a fold whose
  // surface then closes is dropped (review r1), or the next CHAT open would
  // render an invisible panel with only a restore button to show for it.
  let assistantWasOpen = assistantOpen();

  const sync = () => {
    if (destroyed) return;
    const dockVisible = dockShown();
    const dockRect = dockVisible ? topmostDockRect() : null;
    const surfaceOpen = assistantOpen();
    // An open that the user asks for (CHAT pressed) shows the assistant; a
    // close drops the fold. The fold is for the surface on screen now.
    if (assistantWasOpen !== surfaceOpen && state.assistant) {
      state = { ...state, assistant: false };
      writeDockShrink(storage, state);
      applyBodyClasses();
    }
    assistantWasOpen = surfaceOpen;
    const panel = surfaceOpen ? openAssistantPanel() : null;
    expanded(panel);

    // The fold button rides the dock itself; the assistant's rides whichever
    // assistant surface is open. Neither is offered for an already-folded half.
    const showShrink = !!dockRect && !state.search;
    setShown(shrinkButton, showShrink);
    if (showShrink) placeAbove(shrinkButton, dockRect);

    const showAssistantShrink = !!panel && !state.assistant;
    setShown(assistantShrink, showAssistantShrink);
    if (showAssistantShrink) placeAbove(assistantShrink, rectOf(panel), panel);

    // Restores: the search bar whenever it is folded; the assistant only
    // while an assistant surface is open (nothing to restore otherwise).
    setShown(searchRestore, state.search);
    setShown(assistantRestore, state.assistant && !!panel);

    label(shrinkButton, LABELS.shrink, !shrinkButton.hidden);
    label(searchRestore, LABELS.showSearch, !searchRestore.hidden);
    label(assistantRestore, LABELS.showAssistant, !assistantRestore.hidden);
    label(assistantShrink, LABELS.shrinkAssistant, !assistantShrink.hidden);

    // A button that was hidden measured as 0 x 0: apply its remembered spot
    // now that it has a size again (and its CSS default when it has none).
    if (!searchRestore.hidden) searchPlacement.apply();
    if (!assistantRestore.hidden) assistantPlacement.apply();
  };

  const applyBodyClasses = () => {
    body.classList.toggle(SEARCH_SHRUNK_CLASS, state.search);
    body.classList.toggle(ASSISTANT_SHRUNK_CLASS, state.assistant);
  };

  const setSearchShrunk = (value) => {
    if (destroyed) return;
    const next = Boolean(value);
    if (state.search !== next) {
      state = { ...state, search: next };
      writeDockShrink(storage, state);
      applyBodyClasses();
    }
    sync();
  };

  const setAssistantShrunk = (value) => {
    if (destroyed) return;
    const next = Boolean(value);
    if (state.assistant !== next) {
      state = { ...state, assistant: next };
      writeDockShrink(storage, state);
      applyBodyClasses();
    }
    sync();
  };

  /** Focus the place-search field once it is rendered again. */
  const focusOmnibar = () => {
    const input = documentRef.getElementById('gev-omnibar-input');
    if (!input || typeof input.focus !== 'function') return;
    if (voiceLive()) return;
    const rects = input.getClientRects?.();
    if (!rects || !rects.length) return;
    input.focus();
  };

  const nextFrame = (callback) => {
    const request = windowRef?.requestAnimationFrame;
    if (typeof request === 'function') {
      request.call(windowRef, () => callback());
      return;
    }
    timers.setTimeout(callback, 0);
  };

  /** Whether keyboard focus sits on `button` or inside the surface it folds. */
  const focusWithin = (...elements) => {
    const active = documentRef.activeElement;
    if (!active || active === body) return false;
    return elements.some(
      (el) => el && (el === active || el.contains?.(active)),
    );
  };
  /** Folding moves focus to the button that brings the surface back. */
  const keepFocus = (wasFocused, restore) => {
    if (!wasFocused || restore.hidden) return;
    try {
      restore.focus({ preventScroll: true });
    } catch {
      restore.focus?.();
    }
  };

  const onClickShrink = (event) => {
    event.preventDefault?.();
    const wasFocused = focusWithin(
      shrinkButton,
      dockElement(),
      documentRef.getElementById('gev-omnibar'),
    );
    setSearchShrunk(true);
    keepFocus(wasFocused, searchRestore);
  };
  const onClickSearchRestore = (event) => {
    event.preventDefault?.();
    setSearchShrunk(false);
    // The dock is laid out again synchronously; the field is focused on the
    // next frame, once the browser has painted it back in.
    nextFrame(() => {
      if (!destroyed) focusOmnibar();
    });
  };
  const onClickAssistantRestore = (event) => {
    event.preventDefault?.();
    setAssistantShrunk(false);
  };
  const onClickAssistantShrink = (event) => {
    event.preventDefault?.();
    const wasFocused = focusWithin(
      assistantShrink,
      documentRef.getElementById('gev-chat-panel'),
      documentRef.getElementById('gev-voice-panel'),
    );
    setAssistantShrunk(true);
    keepFocus(wasFocused, assistantRestore);
  };

  /**
   * Ctrl/Cmd+K or '/' while the bar is folded brings it back BEFORE the
   * Omnibar's own (bubble) listener runs, so that listener finds a rendered
   * field to focus. The event is left alone: the Omnibar still handles it.
   * The guards mirror Omnibar.vue's onGlobalKeydown (review r1): a state in
   * which the Omnibar ignores the shortcut (live voice, an owned screen, an
   * open modal or dialog) leaves the bar folded too. '/' is accepted with
   * Shift, as the Omnibar does: French and German layouts type it with Shift.
   */
  const onKeyDown = (event) => {
    if (destroyed || !state.search) return;
    if (event.defaultPrevented || event.isComposing) return;
    if (body.classList.contains(CLEAN_VIEW_CLASS)) return;
    if (voiceLive()) return;
    if (EXCLUSIVE_SURFACE_CLASSES.some((name) => body.classList.contains(name)))
      return;
    const modals = documentRef.querySelectorAll?.(
      '[aria-modal="true"], dialog[open]',
    );
    if ([...(modals ?? [])].some((modal) => !!rectOf(modal))) return;
    if (documentRef.activeElement?.closest?.('[role="dialog"], dialog')) return;
    const key = event.key;
    const expandKey =
      (key === 'k' || key === 'K') &&
      (isMac
        ? event.metaKey && !event.ctrlKey
        : event.ctrlKey && !event.metaKey) &&
      !event.altKey;
    const slashKey =
      key === '/' &&
      !event.ctrlKey &&
      !event.metaKey &&
      !event.altKey &&
      !isTypingTarget(event.target);
    if (!expandKey && !slashKey) return;
    setSearchShrunk(false);
  };

  const onResize = () => sync();

  // Observers fire on every dock mutation (a chat reply streams many): one
  // sync per frame is enough.
  let syncQueued = false;
  const scheduleSync = () => {
    if (syncQueued || destroyed) return;
    syncQueued = true;
    nextFrame(() => {
      syncQueued = false;
      sync();
    });
  };

  shrinkButton.addEventListener('click', onClickShrink);
  searchRestore.addEventListener('click', onClickSearchRestore);
  assistantRestore.addEventListener('click', onClickAssistantRestore);
  assistantShrink.addEventListener('click', onClickAssistantShrink);
  documentRef.addEventListener('keydown', onKeyDown, true);
  windowRef?.addEventListener?.('resize', onResize);
  windowRef?.addEventListener?.('orientationchange', onResize);

  // The assistant surfaces open and close by attribute (data-chat-open,
  // hidden, style, class): watch the dock, never poll.
  const MutationObserverRef =
    windowRef?.MutationObserver ?? globalThis.MutationObserver;
  let dockObserver = null;
  let rootObserver = null;
  if (typeof MutationObserverRef === 'function') {
    const dock = dockElement();
    if (dock) {
      dockObserver = new MutationObserverRef(() => scheduleSync());
      dockObserver.observe(dock, {
        subtree: true,
        attributes: true,
        attributeFilter: ['data-chat-open', 'hidden', 'style', 'class'],
        // A panel mounts and unmounts (VoiceControl renders v-if): the
        // surface can appear without any attribute of the dock changing.
        childList: true,
      });
    }
    // The page root carries has-omnibar and the live voice session; the body
    // carries clean view and the mobile shell. sync() never writes these.
    rootObserver = new MutationObserverRef(() => scheduleSync());
    const classFilter = { attributes: true, attributeFilter: ['class'] };
    rootObserver.observe(documentElement, classFilter);
    if (body !== documentElement) rootObserver.observe(body, classFilter);
  }

  const ResizeObserverRef =
    windowRef?.ResizeObserver ?? globalThis.ResizeObserver;
  let resizeObserver = null;
  if (typeof ResizeObserverRef === 'function') {
    const dock = dockElement();
    if (dock) {
      resizeObserver = new ResizeObserverRef(() => scheduleSync());
      resizeObserver.observe(dock);
    }
  }

  applyBodyClasses();
  sync();

  // Late controls (Stories' entry, the first-run popup) settle after the
  // shell binds us, without touching the dock: place the corner buttons
  // afresh twice while the page settles. Not a poll: two one-shot timers.
  const settleTimers = SETTLE_MS.map((ms) =>
    timers.setTimeout(() => {
      if (destroyed) return;
      placedFor.delete(shrinkButton);
      placedFor.delete(assistantShrink);
      sync();
    }, ms),
  );

  return {
    setSearchShrunk,
    setAssistantShrunk,
    state: () => ({ search: state.search, assistant: state.assistant }),
    destroy() {
      if (destroyed) return;
      destroyed = true;
      for (const timer of settleTimers) timers.clearTimeout(timer);
      documentRef.removeEventListener('keydown', onKeyDown, true);
      windowRef?.removeEventListener?.('resize', onResize);
      windowRef?.removeEventListener?.('orientationchange', onResize);
      dockObserver?.disconnect();
      rootObserver?.disconnect();
      resizeObserver?.disconnect();
      shrinkButton.removeEventListener('click', onClickShrink);
      searchRestore.removeEventListener('click', onClickSearchRestore);
      assistantRestore.removeEventListener('click', onClickAssistantRestore);
      assistantShrink.removeEventListener('click', onClickAssistantShrink);
      searchPlacement.destroy();
      assistantPlacement.destroy();
      // The buttons belong to DockShrinkButtons.vue: hide them and drop
      // what this controller wrote on them, never remove them.
      for (const button of allButtons) {
        button.hidden = true;
        button.removeAttribute('data-listening');
        for (const side of ['left', 'top', 'right', 'bottom'])
          button.style.removeProperty(side);
        button.removeAttribute('data-moved');
      }
      body.classList.remove(SEARCH_SHRUNK_CLASS, ASSISTANT_SHRUNK_CLASS);
    },
  };
}
