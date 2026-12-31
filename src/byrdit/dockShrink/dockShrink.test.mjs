import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { Window } from 'happy-dom';
import {
  ASSISTANT_BUTTON_STORAGE_KEY,
  ASSISTANT_SHRUNK_CLASS,
  DOCK_SHRINK_IDS,
  SEARCH_BUTTON_STORAGE_KEY,
  SEARCH_SHRUNK_CLASS,
  bindDockShrink,
} from './dockShrink.js';
import { DOCK_SHRINK_STORAGE_KEY } from './dockShrinkState.js';

const ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../../..',
);

function fakeStorage(initial = {}) {
  const map = new Map(Object.entries(initial));
  return {
    map,
    getItem: (key) => (map.has(key) ? map.get(key) : null),
    setItem: (key, value) => map.set(key, String(value)),
    removeItem: (key) => map.delete(key),
  };
}

function fakeTimers() {
  let now = 0;
  let nextId = 1;
  const pending = new Map();
  return {
    now: () => now,
    setTimeout(fn, ms) {
      const id = nextId++;
      pending.set(id, { fn, at: now + ms });
      return id;
    },
    clearTimeout(id) {
      pending.delete(id);
    },
    advance(ms) {
      now += ms;
      for (const [id, entry] of [...pending])
        if (entry.at <= now) {
          pending.delete(id);
          entry.fn();
        }
    },
  };
}

const asRect = ({ left, top, right, bottom }) => ({
  left,
  top,
  right,
  bottom,
  x: left,
  y: top,
  width: right - left,
  height: bottom - top,
  toJSON() {
    return { ...this };
  },
});

const DOCK_RECT = { left: 570, top: 770, right: 1030, bottom: 826 };
const BAR_RECT = { left: 570, top: 704, right: 1190, bottom: 762 };

/**
 * A page shaped like the app's dock: #command-dock holding the fork's
 * location bar and #gev-voice-control (omnibar input, chat panel). Rects are
 * stubbed because happy-dom does no layout.
 */
function setup({
  stored = {},
  dockRect = DOCK_RECT,
  barRect = BAR_RECT,
  chatOpen = false,
  hasOmnibar = true,
  width = 1600,
  height = 900,
} = {}) {
  const window = new Window({ url: 'http://localhost/' });
  const { document } = window;
  Object.defineProperty(window, 'innerWidth', {
    value: width,
    configurable: true,
  });
  Object.defineProperty(window, 'innerHeight', {
    value: height,
    configurable: true,
  });
  // Layout is synchronous in the tests: the next frame runs at once.
  Object.defineProperty(window, 'requestAnimationFrame', {
    value: (callback) => {
      callback(0);
      return 1;
    },
    configurable: true,
  });
  if (hasOmnibar) document.documentElement.classList.add('has-omnibar');

  const dock = document.createElement('div');
  dock.id = 'command-dock';
  const bar = document.createElement('div');
  bar.className = 'location-bar';
  const voice = document.createElement('div');
  voice.id = 'gev-voice-control';
  voice.setAttribute('data-chat-open', String(chatOpen));
  const input = document.createElement('input');
  input.id = 'gev-omnibar-input';
  const chatPanel = document.createElement('div');
  chatPanel.id = 'gev-chat-panel';
  chatPanel.hidden = true;
  voice.append(input, chatPanel);
  dock.append(bar, voice);
  document.body.append(dock);
  // DockShrinkButtons.vue teleports the four kit buttons to <body>.
  for (const id of Object.values(DOCK_SHRINK_IDS)) {
    const shell = document.createElement('div');
    shell.innerHTML = `<button type="button" id="${id}" class="gev-dock-shrink-button" hidden></button>`;
    document.body.append(shell.firstElementChild);
  }

  const rectOf = (rect) => () => asRect(rect);
  dock.getBoundingClientRect = rectOf(dockRect);
  bar.getBoundingClientRect = rectOf(barRect);
  voice.getBoundingClientRect = rectOf(DOCK_RECT);
  chatPanel.getBoundingClientRect = rectOf({
    left: 600,
    top: 296,
    right: 1000,
    bottom: 754,
  });

  const storage = fakeStorage(stored);
  const timers = fakeTimers();
  const controller = bindDockShrink({
    documentRef: document,
    windowRef: window,
    storage,
    timers,
  });
  const button = (id) => document.getElementById(id);
  return {
    window,
    document,
    dock,
    bar,
    voice,
    input,
    chatPanel,
    storage,
    timers,
    controller,
    button,
    stored: () =>
      JSON.parse(storage.map.get(DOCK_SHRINK_STORAGE_KEY) ?? 'null'),
    // MutationObserver callbacks land in a microtask in happy-dom.
    tick: async () => {
      await Promise.resolve();
      await new Promise((resolve) => setTimeout(resolve, 0));
    },
    // A real pointer click has a click count (detail 1); detail 0 is the
    // keyboard activation eyePlacement deliberately never swallows.
    click: (element) =>
      element.dispatchEvent(
        new window.MouseEvent('click', {
          bubbles: true,
          cancelable: true,
          detail: 1,
        }),
      ),
    key: (target, init) =>
      target.dispatchEvent(
        new window.KeyboardEvent('keydown', { bubbles: true, ...init }),
      ),
    pointer: (target, type, init) =>
      target.dispatchEvent(
        new window.PointerEvent(type, {
          bubbles: true,
          cancelable: true,
          pointerId: 1,
          pointerType: 'mouse',
          button: 0,
          ...init,
        }),
      ),
  };
}

/** Make the button's rect follow the inline spot its drag wrote. */
function followInlineStyle(button, size = 44, fallback = { left: 0, top: 0 }) {
  button.getBoundingClientRect = () => {
    const left = button.style.left
      ? Number.parseFloat(button.style.left)
      : fallback.left;
    const top = button.style.top
      ? Number.parseFloat(button.style.top)
      : fallback.top;
    return asRect({ left, top, right: left + size, bottom: top + size });
  };
}

test('bind expands the bar, offers the fold button on the dock corner', () => {
  const page = setup();
  const shrink = page.button(DOCK_SHRINK_IDS.shrink);
  assert.ok(shrink, 'the fold button exists');
  assert.equal(shrink.hidden, false);
  assert.equal(
    page.document.body.classList.contains(SEARCH_SHRUNK_CLASS),
    false,
  );
  assert.equal(
    page.document.body.classList.contains(ASSISTANT_SHRUNK_CLASS),
    false,
  );
  // 4 px above the topmost dock child (the location bar), flush right.
  assert.equal(shrink.style.left, '1162px');
  assert.equal(shrink.style.top, '672px');
  assert.equal(
    shrink.getAttribute('aria-label'),
    'Shrink the search and AI bar to a button',
  );
  assert.equal(page.button(DOCK_SHRINK_IDS.searchRestore).hidden, true);
  assert.equal(page.button(DOCK_SHRINK_IDS.assistantRestore).hidden, true);
  assert.equal(page.button(DOCK_SHRINK_IDS.assistantShrink).hidden, true);
  page.controller.destroy();
});

test('a corner button never covers another control: it moves along the edge', () => {
  const page = setup();
  // A control sitting exactly on the plain above-right spot (1162,672 28x28),
  // as Stories does at 667x375 and the reset-view button at 375x667.
  const other = page.document.createElement('button');
  other.id = 'some-control';
  other.getBoundingClientRect = () =>
    asRect({ left: 1150, top: 660, right: 1200, bottom: 702 });
  page.document.body.append(other);
  // Shown afresh (fold and unfold): placed again against the new obstacle.
  page.controller.setSearchShrunk(true);
  page.controller.setSearchShrunk(false);
  const shrink = page.button(DOCK_SHRINK_IDS.shrink);
  const left = Number.parseFloat(shrink.style.left);
  const top = Number.parseFloat(shrink.style.top);
  assert.equal(top, 672, 'still just above the bar');
  assert.ok(left + 28 <= 1150, `clear of the control (left ${left})`);
  assert.ok(left >= 570, 'still over the bar');
  // An obstacle that is not shown (visibility hidden) does not count.
  other.style.visibility = 'hidden';
  page.controller.setSearchShrunk(true);
  page.controller.setSearchShrunk(false);
  assert.equal(shrink.style.left, '1162px');
  page.controller.destroy();
});

test('a control that appears after binding is avoided once the page settles', () => {
  const page = setup();
  const shrink = page.button(DOCK_SHRINK_IDS.shrink);
  assert.equal(shrink.style.left, '1162px');
  const late = page.document.createElement('button');
  late.id = 'late-control';
  late.getBoundingClientRect = () =>
    asRect({ left: 1150, top: 660, right: 1200, bottom: 702 });
  page.document.body.append(late);
  page.timers.advance(2000);
  assert.ok(
    Number.parseFloat(shrink.style.left) + 28 <= 1150,
    `moved clear (${shrink.style.left})`,
  );
  page.controller.destroy();
});

test('shrinking adds the body class, shows the restore and persists', () => {
  const page = setup();
  page.controller.setSearchShrunk(true);
  assert.equal(
    page.document.body.classList.contains(SEARCH_SHRUNK_CLASS),
    true,
  );
  assert.deepEqual(page.controller.state(), { search: true, assistant: false });
  assert.deepEqual(page.stored(), { search: true, assistant: false });
  const restore = page.button(DOCK_SHRINK_IDS.searchRestore);
  assert.equal(restore.hidden, false);
  assert.equal(
    restore.getAttribute('aria-label'),
    'Show the search and AI bar',
  );
  assert.equal(page.button(DOCK_SHRINK_IDS.shrink).hidden, true);
  // Nothing about the assistant is folded, so its restore stays away.
  assert.equal(page.button(DOCK_SHRINK_IDS.assistantRestore).hidden, true);
  page.controller.destroy();
});

test('a restore click expands the bar and focuses the place-search field', () => {
  const page = setup();
  page.controller.setSearchShrunk(true);
  page.click(page.button(DOCK_SHRINK_IDS.searchRestore));
  assert.equal(
    page.document.body.classList.contains(SEARCH_SHRUNK_CLASS),
    false,
  );
  assert.equal(page.controller.state().search, false);
  assert.equal(page.document.activeElement.id, 'gev-omnibar-input');
  page.controller.destroy();
});

test('a drag moves a restore button and does not expand the bar', () => {
  const page = setup();
  page.controller.setSearchShrunk(true);
  const restore = page.button(DOCK_SHRINK_IDS.searchRestore);
  // The CSS default spot the button sits on before any drag.
  followInlineStyle(restore, 44, { left: 586, top: 600 });
  page.pointer(restore, 'pointerdown', { clientX: 40, clientY: 620 });
  page.pointer(restore, 'pointermove', { clientX: 160, clientY: 540 });
  page.pointer(restore, 'pointerup', { clientX: 160, clientY: 540 });
  // Moved, remembered, still folded. The anchor is measured from the
  // nearest edges (706 from the left, 336 up from the bottom).
  assert.equal(restore.style.left, '706px');
  assert.equal(restore.style.top, '520px');
  assert.deepEqual(
    JSON.parse(page.storage.map.get(SEARCH_BUTTON_STORAGE_KEY)),
    { h: 'left', x: 706, v: 'bottom', y: 336 },
  );
  assert.equal(page.controller.state().search, true);
  assert.equal(
    page.document.body.classList.contains(SEARCH_SHRUNK_CLASS),
    true,
  );
  // The click a browser sends after the drag is swallowed: it never expands.
  page.click(restore);
  assert.equal(page.controller.state().search, true);
  // The eye's own key is untouched by the dock's buttons.
  assert.equal(page.storage.map.has('gev.cleanViewEye.position'), false);
  page.controller.destroy();
});

test('a long-press puts the moved button back on its CSS spot', () => {
  const page = setup({
    stored: {
      [SEARCH_BUTTON_STORAGE_KEY]: JSON.stringify({
        h: 'left',
        x: 140,
        v: 'top',
        y: 520,
      }),
    },
  });
  page.controller.setSearchShrunk(true);
  const restore = page.button(DOCK_SHRINK_IDS.searchRestore);
  followInlineStyle(restore);
  assert.equal(restore.style.left, '140px', 'the remembered spot applied');
  page.pointer(restore, 'pointerdown', { clientX: 140, clientY: 520 });
  page.timers.advance(700);
  assert.equal(restore.getAttribute('data-reset-pending'), 'true');
  page.pointer(restore, 'pointerup', { clientX: 140, clientY: 520 });
  assert.equal(restore.style.left, '');
  assert.equal(restore.style.top, '');
  assert.equal(page.storage.map.has(SEARCH_BUTTON_STORAGE_KEY), false);
  assert.equal(page.controller.state().search, true, 'reset is not a tap');
  page.controller.destroy();
});

test('a reload keeps the folded state and the remembered button spot', () => {
  const page = setup({
    stored: {
      [DOCK_SHRINK_STORAGE_KEY]: JSON.stringify({
        search: true,
        assistant: false,
      }),
      [SEARCH_BUTTON_STORAGE_KEY]: JSON.stringify({
        h: 'right',
        x: 30,
        v: 'bottom',
        y: 200,
      }),
    },
  });
  const restore = page.button(DOCK_SHRINK_IDS.searchRestore);
  assert.equal(
    page.document.body.classList.contains(SEARCH_SHRUNK_CLASS),
    true,
  );
  assert.equal(restore.hidden, false);
  // 1600 - 44 - 30, 900 - 44 - 200.
  assert.equal(restore.style.left, '1526px');
  assert.equal(restore.style.top, '656px');
  page.controller.destroy();
});

test('Ctrl+K while folded expands before a bubble listener sees it', () => {
  const page = setup();
  page.controller.setSearchShrunk(true);
  const seen = [];
  page.document.addEventListener('keydown', () => {
    seen.push(page.document.body.classList.contains(SEARCH_SHRUNK_CLASS));
  });
  page.key(page.document.body, { key: 'k', ctrlKey: true });
  assert.deepEqual(seen, [false], 'the field is back before the Omnibar runs');
  assert.equal(page.controller.state().search, false);
  page.controller.destroy();
});

test("'/' expands from the page but not from a field", () => {
  const page = setup();
  page.controller.setSearchShrunk(true);
  page.key(page.input, { key: '/' });
  assert.equal(page.controller.state().search, true, 'typing / stays typing');
  page.key(page.document.body, { key: '/' });
  assert.equal(page.controller.state().search, false);
  // A modified slash is not the shortcut either.
  page.controller.setSearchShrunk(true);
  page.key(page.document.body, { key: '/', metaKey: true });
  assert.equal(page.controller.state().search, true);
  page.controller.destroy();
});

test('a live voice session marks the visible buttons and clears afterwards', async () => {
  const page = setup();
  page.controller.setSearchShrunk(true);
  const restore = page.button(DOCK_SHRINK_IDS.searchRestore);
  assert.equal(restore.getAttribute('data-listening'), null);
  page.document.documentElement.classList.add('assistant-voice-mode');
  await page.tick();
  assert.equal(restore.getAttribute('data-listening'), 'true');
  assert.equal(
    restore.getAttribute('aria-label'),
    'Show the search and AI bar (microphone on)',
  );
  page.document.documentElement.classList.remove('assistant-voice-mode');
  await page.tick();
  assert.equal(restore.getAttribute('data-listening'), null);
  assert.equal(
    restore.getAttribute('aria-label'),
    'Show the search and AI bar',
  );
  page.controller.destroy();
});

test('folding only the assistant keeps the search bar alone', async () => {
  const page = setup({ chatOpen: true });
  page.chatPanel.hidden = false;
  await page.tick();
  page.controller.setAssistantShrunk(true);
  assert.equal(
    page.document.body.classList.contains(ASSISTANT_SHRUNK_CLASS),
    true,
  );
  assert.equal(
    page.document.body.classList.contains(SEARCH_SHRUNK_CLASS),
    false,
  );
  const restore = page.button(DOCK_SHRINK_IDS.assistantRestore);
  assert.equal(restore.hidden, false);
  assert.equal(restore.getAttribute('aria-label'), 'Show the AI assistant');
  assert.equal(restore.getAttribute('aria-expanded'), 'false');
  page.click(restore);
  assert.equal(page.controller.state().assistant, false);
  page.controller.destroy();
});

test('an assistant fold ends with its surface: CHAT opens a visible chat again (review r1)', async () => {
  const page = setup({ chatOpen: true });
  page.chatPanel.hidden = false;
  await page.tick();
  page.controller.setAssistantShrunk(true);
  // The user closes the chat from the dock: the fold is dropped and stored.
  page.voice.setAttribute('data-chat-open', 'false');
  page.chatPanel.hidden = true;
  await page.tick();
  assert.equal(page.controller.state().assistant, false);
  assert.deepEqual(page.stored(), { search: false, assistant: false });
  assert.equal(
    page.document.body.classList.contains(ASSISTANT_SHRUNK_CLASS),
    false,
  );
  // Opening it again shows the chat (no invisible panel, no stray restore).
  page.voice.setAttribute('data-chat-open', 'true');
  page.chatPanel.hidden = false;
  await page.tick();
  assert.equal(page.button(DOCK_SHRINK_IDS.assistantRestore).hidden, true);
  assert.equal(page.button(DOCK_SHRINK_IDS.assistantShrink).hidden, false);
  // A fold stored with no surface open is dropped when CHAT is pressed.
  page.voice.setAttribute('data-chat-open', 'false');
  page.chatPanel.hidden = true;
  await page.tick();
  page.controller.setAssistantShrunk(true);
  page.voice.setAttribute('data-chat-open', 'true');
  page.chatPanel.hidden = false;
  await page.tick();
  assert.equal(page.controller.state().assistant, false);
  page.controller.destroy();
});

test('folding by keyboard moves focus to the button that brings it back (review r1)', () => {
  const page = setup();
  const fold = page.button(DOCK_SHRINK_IDS.shrink);
  fold.focus();
  assert.equal(page.document.activeElement, fold);
  fold.click();
  const restore = page.button(DOCK_SHRINK_IDS.searchRestore);
  assert.equal(page.document.activeElement, restore);
  assert.equal(fold.getAttribute('aria-controls'), 'command-dock');
  assert.equal(restore.getAttribute('aria-expanded'), 'false');
  page.controller.destroy();
});

test('the shortcut keeps Omnibar.vue guards: Shift+/ expands, live voice or a modal does not (review r1)', () => {
  const page = setup();
  page.controller.setSearchShrunk(true);
  // French and German layouts type / with Shift: the Omnibar accepts it.
  page.key(page.document.body, { key: '/', shiftKey: true });
  assert.equal(page.controller.state().search, false);
  // A live voice session: the Omnibar ignores the shortcut, so do we.
  page.controller.setSearchShrunk(true);
  page.document.documentElement.classList.add('assistant-voice-mode');
  page.key(page.document.body, { key: 'k', ctrlKey: true });
  assert.equal(page.controller.state().search, true);
  page.document.documentElement.classList.remove('assistant-voice-mode');
  // An open modal keeps its keys.
  const modal = page.document.createElement('div');
  modal.setAttribute('aria-modal', 'true');
  modal.getBoundingClientRect = () =>
    asRect({ left: 100, top: 100, right: 400, bottom: 400 });
  page.document.body.append(modal);
  page.key(page.document.body, { key: '/' });
  assert.equal(page.controller.state().search, true);
  modal.remove();
  page.key(page.document.body, { key: '/' });
  assert.equal(page.controller.state().search, false);
  page.controller.destroy();
});

test('the assistant fold button rides an open panel', async () => {
  const page = setup({ chatOpen: false });
  assert.equal(page.button(DOCK_SHRINK_IDS.assistantShrink).hidden, true);
  page.voice.setAttribute('data-chat-open', 'true');
  page.chatPanel.hidden = false;
  await page.tick();
  const fold = page.button(DOCK_SHRINK_IDS.assistantShrink);
  assert.equal(fold.hidden, false);
  assert.equal(fold.style.left, '972px'); // 1000 - 28
  assert.equal(fold.style.top, '264px'); // 296 - 28 - 4
  page.click(fold);
  assert.equal(page.controller.state().assistant, true);
  assert.equal(page.button(DOCK_SHRINK_IDS.assistantShrink).hidden, true);
  page.controller.destroy();
});

test('a header control scrolled out of an open chat is not covered later', async () => {
  const page = setup();
  // The chat opens at its newest message: the close button is scrolled away
  // and comes back to top 264, where the button would sit, once scrolled up.
  const close = page.document.createElement('button');
  close.getBoundingClientRect = () =>
    asRect({ left: 972, top: 64, right: 1000, bottom: 92 });
  page.chatPanel.append(close);
  Object.defineProperty(page.chatPanel, 'scrollTop', { value: 200 });
  page.chatPanel.hidden = false;
  page.voice.setAttribute('data-chat-open', 'true');
  await page.tick();
  const fold = page.button(DOCK_SHRINK_IDS.assistantShrink);
  assert.equal(fold.hidden, false);
  const left = parseFloat(fold.style.left);
  const top = parseFloat(fold.style.top);
  assert.equal(
    left < 1000 && left + 28 > 972 && top < 292 && top + 28 > 264,
    false,
    `covers the close button's place (${left},${top})`,
  );
  page.controller.destroy();
});

test('a voice panel that mounts by itself is seen (childList) and shown, with its fold button', async () => {
  const page = setup();
  // A fold stored while nothing was open (review r1): the next surface that
  // opens is shown, not born folded.
  page.controller.setAssistantShrunk(true);
  assert.equal(page.button(DOCK_SHRINK_IDS.assistantRestore).hidden, true);
  // Only the insertion changes: no attribute of the dock moves.
  const panel = page.document.createElement('div');
  panel.id = 'gev-voice-panel';
  panel.getBoundingClientRect = () =>
    asRect({ left: 600, top: 296, right: 1000, bottom: 754 });
  page.voice.append(panel);
  await page.tick();
  assert.equal(page.controller.state().assistant, false);
  assert.equal(page.button(DOCK_SHRINK_IDS.assistantRestore).hidden, true);
  assert.equal(page.button(DOCK_SHRINK_IDS.assistantShrink).hidden, false);
  // Folding it now shows the restore.
  page.controller.setAssistantShrunk(true);
  assert.equal(page.button(DOCK_SHRINK_IDS.assistantRestore).hidden, false);
  assert.equal(page.button(DOCK_SHRINK_IDS.assistantShrink).hidden, true);
  page.controller.destroy();
});

test('clean view leaves the fold state alone and hides via CSS', () => {
  const page = setup();
  page.controller.setSearchShrunk(true);
  page.document.body.classList.add('ui-clean-view');
  assert.equal(page.controller.state().search, true);
  assert.equal(
    page.document.body.classList.contains(SEARCH_SHRUNK_CLASS),
    true,
    'clean view does not expand the bar',
  );
  page.document.body.classList.remove('ui-clean-view');
  assert.equal(
    page.document.body.classList.contains(SEARCH_SHRUNK_CLASS),
    true,
  );
  page.controller.destroy();
});

test('no has-omnibar means no dock: the fold button stays away', () => {
  const page = setup({ hasOmnibar: false });
  assert.equal(page.button(DOCK_SHRINK_IDS.shrink).hidden, true);
  page.controller.destroy();
});

test('destroy hides the buttons and drops the classes and listeners', () => {
  const page = setup();
  page.controller.setSearchShrunk(true);
  page.controller.destroy();
  // The buttons belong to DockShrinkButtons.vue: hidden, never removed.
  for (const id of Object.values(DOCK_SHRINK_IDS))
    assert.equal(page.document.getElementById(id)?.hidden, true, id);
  assert.equal(
    page.document.body.classList.contains(SEARCH_SHRUNK_CLASS),
    false,
  );
  assert.equal(
    page.document.body.classList.contains(ASSISTANT_SHRUNK_CLASS),
    false,
  );
  page.key(page.document.body, { key: 'k', ctrlKey: true });
  assert.equal(
    page.document.body.classList.contains(SEARCH_SHRUNK_CLASS),
    false,
    'no key listener survives destroy',
  );
  fireResize(page);
  assert.equal(page.button(DOCK_SHRINK_IDS.shrink).hidden, true);
  // A click on the restore after destroy does nothing.
  page.button(DOCK_SHRINK_IDS.searchRestore).click();
  assert.equal(
    page.storage.getItem('gev.dockShrink.state'),
    JSON.stringify({ search: true, assistant: false }),
  );
  // Idempotent.
  assert.doesNotThrow(() => page.controller.destroy());
  page.controller.setSearchShrunk(true);
  assert.equal(
    page.document.body.classList.contains(SEARCH_SHRUNK_CLASS),
    false,
  );
});

function fireResize(page) {
  page.window.dispatchEvent(new page.window.Event('resize'));
}

test('a page without the dock buttons binds nothing', () => {
  const window = new Window({ url: 'http://localhost/' });
  const controller = bindDockShrink({
    documentRef: window.document,
    windowRef: window,
    storage: fakeStorage({ 'gev.dockShrink.state': '{"search":true}' }),
    timers: fakeTimers(),
  });
  assert.deepEqual(controller.state(), { search: false, assistant: false });
  controller.setSearchShrunk(true);
  assert.equal(
    window.document.body.classList.contains(SEARCH_SHRUNK_CLASS),
    false,
  );
  assert.doesNotThrow(() => controller.destroy());
});

// ── styles ───────────────────────────────────────────────────────────────

const css = fs.readFileSync(
  path.join(ROOT, 'src/byrdit/dockShrink/dockShrink.css'),
  'utf8',
);
const rule = (selector) => {
  const at = css.indexOf(`${selector} {`);
  assert.ok(at >= 0, `missing rule: ${selector}`);
  return css.slice(at, css.indexOf('}', at));
};

test('styles: folding hides the dock but not the phone tab bar or panels', () => {
  const folded = rule(
    'body.gev-search-shrunk #command-dock,\nbody.gev-search-shrunk #command-dock *',
  );
  assert.match(folded, /visibility: hidden !important/);
  assert.match(folded, /pointer-events: none !important/);
  // The Omnibar lives outside #command-dock (SceneChromeView.vue): browser
  // QA found it still showing when only the dock folded.
  const omnibar = rule(
    'body.gev-search-shrunk #gev-omnibar,\nbody.gev-search-shrunk #gev-omnibar *',
  );
  assert.match(omnibar, /visibility: hidden !important/);
  assert.match(omnibar, /pointer-events: none !important/);
  const tabBar = rule(
    'body.gev-search-shrunk #command-dock #mobile-tab-bar,\nbody.gev-search-shrunk #command-dock #mobile-tab-bar *',
  );
  assert.match(tabBar, /visibility: visible !important/);
  assert.match(tabBar, /pointer-events: auto !important/);
  // An open assistant surface survives folding the search half.
  assert.match(
    css,
    /body\.gev-search-shrunk:not\(\.gev-assistant-shrunk\) #command-dock :is\(#gev-chat-panel, #gev-voice-panel\)[^{]*\{[^}]*visibility: visible !important/,
  );
  assert.match(
    css,
    /body\.gev-assistant-shrunk #command-dock :is\(#gev-chat-panel, #gev-voice-panel\)[^{]*\{[^}]*visibility: hidden !important/,
  );
});

test('styles: the buttons look like the eye and sit between dock and sheets', () => {
  const base = rule(
    ':is(#gev-dock-shrink, #gev-search-restore, #gev-assistant-restore, #gev-assistant-shrink)',
  );
  assert.match(base, /position: fixed/);
  assert.match(base, /z-index: 151/);
  assert.match(base, /border-radius: 50%/);
  assert.match(base, /border: 1px solid rgba\(255, 255, 255, 0\.3\)/);
  assert.match(base, /background: rgba\(8, 10, 14, 0\.72\)/);
  assert.match(base, /color: #d9f7ff/);
  assert.match(base, /touch-action: none/);
  assert.match(
    css,
    /#gev-search-restore,\n#gev-assistant-restore \{\n {2}width: 44px;\n {2}height: 44px;/,
  );
  assert.match(css, /\[hidden\] \{\n {2}display: none !important;/);
});

test('styles: clean view, recording, cockpit, playback and sheets hide them', () => {
  const hidden = css.slice(
    css.indexOf('body.ui-clean-view :is('),
    css.indexOf('/* ── a live voice session'),
  );
  for (const body of [
    'body.ui-clean-view',
    'body.recording-mode',
    'body.cockpit-mode',
    'body.scene-playback-mode',
    'body.mobile-shell[data-mobile-sheet]',
  ])
    assert.ok(hidden.includes(body), body);
  assert.match(hidden, /display: none !important/);
});

test('styles: the listening dot is red, pulses, and respects reduced motion', () => {
  // ::before: the kit draws every button's tap area with ::after.
  assert.match(css, /\[data-listening='true'\]::before \{/);
  assert.match(css, /background: #ff4d4d/);
  assert.match(css, /width: 10px/);
  assert.match(css, /@keyframes gev-dock-shrink-listening/);
  assert.match(css, /@media \(prefers-reduced-motion: reduce\)/);
});

test('styles: default spots follow the dock on desktop and the tab bar on phones', () => {
  assert.match(
    css,
    /body:not\(\.mobile-shell\) #gev-search-restore \{\n {2}left: calc\(50% - var\(--omnibar-dock-width, 460px\) \/ 2 \+ 6px\);\n {2}bottom: calc\(var\(--omnibar-dock-raised, 74px\) \+ 6px\);/,
  );
  assert.match(
    css,
    /body:not\(\.mobile-shell\) #gev-assistant-restore \{\n {2}left: calc\(50% - var\(--omnibar-dock-width, 460px\) \/ 2 \+ 58px\);/,
  );
  assert.match(
    css,
    /body:not\(\.mobile-shell\):not\(\.gev-search-shrunk\) #gev-assistant-restore \{\n {2}bottom: calc\(var\(--omnibar-dock-raised, 74px\) \+ 140px\);/,
  );
  assert.match(
    css,
    /body\.mobile-shell #gev-search-restore \{\n {2}left: calc\(12px \+ env\(safe-area-inset-left, 0px\)\);\n {2}bottom: calc\(var\(--mobile-tab-space, 58px\) \+ 16px\);/,
  );
  assert.match(
    css,
    /body\.mobile-shell:not\(\.gev-search-shrunk\) #gev-assistant-restore \{/,
  );
});

test('styles: the sheet is imported with the fork styles, after controls', () => {
  const app = fs.readFileSync(path.join(ROOT, 'style.css'), 'utf8');
  const fork = app.indexOf("@import './src/byrdit/dockShrink/dockShrink.css';");
  const clean = app.indexOf("@import './src/byrdit/cleanView/cleanView.css';");
  assert.ok(fork >= 0, 'dockShrink.css is imported');
  assert.ok(clean >= 0 && fork > clean, 'after cleanView.css');
});
