// The capture control's state machine: when the button shows, where it sits
// in the corner row, what every step says, and that a failure is never
// swallowed.
//
// happy-dom provides the DOM and MutationObserver (the same way
// solunarShell.test.mjs does), the shared fakeDom clock drives the poll
// timers, and one fake fetch stands in for the capture API.
import test from 'node:test';
import assert from 'node:assert/strict';
import { Window } from 'happy-dom';
import { fakeClock, flush } from '../historyUi/fakeDom.mjs';
import { createCaptureClient } from './client.js';
import { createCaptureControl } from './ui.js';

const ID = '20261126T173000Z-0a1b2c3d';
const DATA_URL = 'data:image/jpeg;base64,/9j/4AAQSkZJRg==';
const CUT_URL = 'data:image/jpeg;base64,/9j/4AAQSkZJRgCUT';
const START = 1_700_000_000_000;
const SERVER_MESSAGE =
  'the Hermes relay on S3 has not checked in for 42 s; nothing was sent';

const respond = ({ status = 200, body = null } = {}) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });

/** A region as the overlay would hand it back. */
const boxRegion = (mode = 'box') => ({
  mode,
  box: { x: 100, y: 60, w: 320, h: 180 },
  ...(mode === 'free' ? { ring: [] } : {}),
  view: { width: 1280, height: 800 },
});

/**
 * A select() fake: one entry per call, answered in order. An answer that is a
 * promise is settled by the test (entry.handle.close() or the promise), so a
 * test can hold the overlay open.
 */
function selectFake(...answers) {
  const calls = [];
  let index = 0;
  const fn = (options) => {
    const answer = answers[Math.min(index, answers.length - 1)];
    index += 1;
    const entry = { options, closed: 0 };
    entry.handle = {
      result:
        answer instanceof Promise ? answer : Promise.resolve(answer ?? { kind: 'whole' }),
      close() {
        entry.closed += 1;
      },
    };
    calls.push(entry);
    return entry.handle;
  };
  fn.calls = calls;
  return fn;
}

function harness({
  me,
  post,
  polls,
  capture,
  select,
  crop,
  buildContext,
  enhance,
  readPose,
} = {}) {
  const dom = new Window({ url: 'https://gev.example/' });
  const doc = dom.document;
  doc.body.innerHTML =
    '<div id="corner-actions"><div class="locale-picker"><button class="locale-picker-button">EN</button></div></div>';
  const row = doc.getElementById('corner-actions');
  const picker = row.firstElementChild;
  const clock = fakeClock(START);
  const calls = [];
  const toasts = [];
  const server = {
    me: me ?? { capture: true, relay: { alive: true, age_s: 1 } },
    post: post ?? { status: 201, body: { id: ID, state: 'queued' } },
    polls: polls ?? [],
  };
  const fetchImpl = async (url, init = {}) => {
    const method = init.method ?? 'GET';
    calls.push({ url: String(url), method, init });
    if (String(url).endsWith('/me')) {
      if (server.me instanceof Error) throw server.me;
      return respond({ body: server.me });
    }
    if (method === 'POST') {
      if (server.post instanceof Error) throw server.post;
      return respond(server.post);
    }
    const next = server.polls.shift() ?? {
      status: 200,
      body: { id: ID, state: 'queued' },
    };
    if (next instanceof Error) throw next;
    return respond(next);
  };
  const selectCalls = [];
  const cropCalls = [];
  const control = createCaptureControl({
    doc,
    win: dom,
    viewer: { id: 'viewer' },
    client: createCaptureClient({ fetchImpl }),
    buildContext:
      buildContext ??
      (() => ({
        schema: 'gev-capture/1',
        camera: { lat: 32.595102, lon: -95.095403, height_m: 412.4 },
      })),
    capture:
      capture ??
      (async () => ({
        dataUrl: DATA_URL,
        width: 1920,
        height: 1080,
        view: { width: 1280, height: 800 },
        rect: { left: 0, top: 0, width: 1280, height: 800 },
      })),
    // The existing tests all mean "the owner took the whole view": an overlay
    // that answers `whole` is exactly the behaviour they were written for.
    select: (options) => {
      selectCalls.push(options);
      return (select ?? selectFake({ kind: 'whole' }))(options);
    },
    crop: (options) => {
      cropCalls.push(options);
      return crop
        ? crop(options)
        : Promise.resolve({ dataUrl: CUT_URL, width: 640, height: 360 });
    },
    ...(enhance ? { enhance } : {}),
    ...(readPose ? { readPose } : {}),
    showToast: (message) => toasts.push(message),
    timers: clock.timers,
    now: clock.now,
  });
  return {
    dom,
    doc,
    row,
    picker,
    clock,
    calls,
    server,
    toasts,
    selectCalls,
    cropCalls,
    control,
  };
}

const popoverOf = (doc) => doc.querySelector('.gev-capture-popover');
const statusOf = (doc) =>
  popoverOf(doc)?.querySelector('.gev-capture-status')?.textContent ?? null;
const buttonOf = (doc, className) =>
  popoverOf(doc)?.querySelector(className) ?? null;
const regionLineOf = (doc) =>
  popoverOf(doc)?.querySelector('.gev-capture-region') ?? null;
const posts = (h) => h.calls.filter((call) => call.method === 'POST');
const polls = (h) => h.calls.filter((call) => call.method === 'GET' && /captures\/[0-9]/.test(call.url));
const postedContext = (h, index = 0) =>
  JSON.parse(posts(h)[index].init.body).context;

/** Open the popover the way the owner does: one click on the button. */
async function capture(h) {
  h.control.button.click();
  await flush();
}

async function send(h) {
  buttonOf(h.doc, '.gev-capture-send').click();
  await flush();
}

test('the button stays out of the row until /me says this visitor may capture', async () => {
  const off = harness({ me: { capture: false, reason: 'owner-only' } });
  await off.control.ready;
  await flush();
  assert.equal(off.doc.getElementById('gev-capture-button'), null);

  const denied = harness({ me: new Error('offline') });
  await denied.control.ready;
  await flush();
  assert.equal(denied.doc.getElementById('gev-capture-button'), null);
});

test('the button is the first item of the corner row, before the language picker', async () => {
  const h = harness();
  await h.control.ready;
  await flush();
  const button = h.doc.getElementById('gev-capture-button');
  assert.ok(button, 'the button is in the row');
  assert.equal(button.tagName, 'BUTTON');
  assert.equal(button.getAttribute('type'), 'button');
  assert.equal(button.getAttribute('aria-label'), 'Capture this view and send it to Hermes');
  assert.equal(h.row.children[0], button);
  assert.equal(h.row.children[1], h.picker);
  assert.ok(button.querySelector('svg'), 'a camera glyph');
  assert.equal(button.querySelector('.gev-capture-label').textContent, 'CAPTURE');
});

test('the button is put back when Vue re-renders the row', async () => {
  const h = harness();
  await h.control.ready;
  await flush();
  h.row.replaceChildren(h.picker);
  await flush();
  assert.equal(h.row.children[0].id, 'gev-capture-button');
  h.row.replaceChildren(
    h.doc.createElement('div'),
    h.doc.createElement('div'),
    h.picker,
  );
  await flush();
  assert.equal(h.row.children[0].id, 'gev-capture-button');
});

test('one click captures and opens the popover, and sends nothing', async () => {
  const h = harness();
  await h.control.ready;
  await flush();
  h.control.button.click();
  assert.equal(statusOf(h.doc), 'Capturing…', 'feedback starts at once');
  await flush();
  const popover = popoverOf(h.doc);
  assert.equal(popover.hidden, false);
  assert.equal(popover.getAttribute('role'), 'dialog');
  assert.equal(popover.getAttribute('aria-label'), 'Send this view to Hermes');
  assert.equal(popover.querySelector('.gev-capture-thumb').src, DATA_URL);
  assert.match(
    popover.querySelector('.gev-capture-summary').textContent,
    /^32\.59510, -95\.09540 · 412 m$/,
  );
  assert.equal(
    popover.querySelector('.gev-capture-note').getAttribute('placeholder'),
    'What are you pointing at? (optional)',
  );
  assert.equal(posts(h).length, 0, 'opening the popover never sends');
  assert.equal(statusOf(h.doc), '');
});

test('queued -> sending -> sent, with every status text', async () => {
  const h = harness({
    polls: [
      { body: { id: ID, state: 'sending', age_s: 2 } },
      { body: { id: ID, state: 'sent', message_id: 12 } },
    ],
  });
  await h.control.ready;
  await flush();
  await capture(h);
  await send(h);
  assert.equal(statusOf(h.doc), 'Queued - waiting for Hermes…');
  const [post] = posts(h);
  const body = JSON.parse(post.init.body);
  assert.equal(body.image, DATA_URL);
  assert.equal(post.init.headers['x-requested-with'], 'gev');
  assert.equal(post.init.headers['content-type'], 'application/json');

  await h.clock.run(1500);
  assert.equal(statusOf(h.doc), 'Sending to Telegram…');
  await h.clock.run(1500);
  assert.equal(statusOf(h.doc), 'Sent to Telegram ✓');
  assert.equal(
    popoverOf(h.doc).querySelector('.gev-capture-status').getAttribute('data-tone'),
    'success',
  );
  await h.clock.run(4000);
  assert.equal(popoverOf(h.doc).hidden, true, 'the popover closes itself');
  assert.deepEqual(h.toasts, [], 'the open popover already said it');
});

test('the note is optional and Enter sends it', async () => {
  const h = harness({ polls: [{ body: { id: ID, state: 'sent' } }] });
  await h.control.ready;
  await flush();
  await capture(h);
  const note = buttonOf(h.doc, '.gev-capture-note');
  note.dispatchEvent(new h.dom.KeyboardEvent('keydown', { key: 'Enter' }));
  await flush();
  assert.equal(JSON.parse(posts(h)[0].init.body).note, '', 'an empty note posts ""');
});

test('a typed note goes with the capture', async () => {
  const h = harness({ polls: [{ body: { id: ID, state: 'sent' } }] });
  await h.control.ready;
  await flush();
  await capture(h);
  buttonOf(h.doc, '.gev-capture-note').value = 'the new pads';
  await send(h);
  assert.equal(JSON.parse(posts(h)[0].init.body).note, 'the new pads');
});

test('503 relay-down says what the server said, and Send comes back', async () => {
  const h = harness({
    post: {
      status: 503,
      body: { error: 'relay-down', message: SERVER_MESSAGE },
    },
  });
  await h.control.ready;
  await flush();
  await capture(h);
  await send(h);
  assert.equal(statusOf(h.doc), `Failed: ${SERVER_MESSAGE}`);
  assert.equal(buttonOf(h.doc, '.gev-capture-send').disabled, false);
  assert.equal(buttonOf(h.doc, '.gev-capture-retry').hidden, false);
});

test('429 rate-limited is plain words', async () => {
  const h = harness({ post: { status: 429, body: { error: 'rate-limited' } } });
  await h.control.ready;
  await flush();
  await capture(h);
  await send(h);
  assert.equal(statusOf(h.doc), 'Failed: too many captures in a row; wait a moment');
});

test('a request that never arrives is a network failure', async () => {
  const h = harness({ post: new Error('offline') });
  await h.control.ready;
  await flush();
  await capture(h);
  await send(h);
  assert.equal(statusOf(h.doc), 'Failed: network error');
  assert.equal(buttonOf(h.doc, '.gev-capture-send').disabled, false);
});

test('an unknown refusal names its status', async () => {
  const h = harness({ post: { status: 500, body: { error: 'boom' } } });
  await h.control.ready;
  await flush();
  await capture(h);
  await send(h);
  assert.equal(statusOf(h.doc), 'Failed: HTTP 500');
});

test('a poll that fails relay-timeout says Hermes did not pick it up', async () => {
  const h = harness({
    polls: [{ body: { id: ID, state: 'failed', reason: 'relay-timeout' } }],
  });
  await h.control.ready;
  await flush();
  await capture(h);
  await send(h);
  await h.clock.run(1500);
  assert.equal(statusOf(h.doc), 'Failed: Hermes did not pick it up within 60 seconds');
});

test('a poll that fails relay-stopped says it may not have arrived', async () => {
  const h = harness({
    polls: [{ body: { id: ID, state: 'failed', reason: 'relay-stopped' } }],
  });
  await h.control.ready;
  await flush();
  await capture(h);
  await send(h);
  await h.clock.run(1500);
  assert.equal(
    statusOf(h.doc),
    'Failed: the relay stopped while sending; it may not have arrived',
  );
});

test('the reason the relay reported is shown as it came', async () => {
  const h = harness({
    polls: [
      {
        body: { id: ID, state: 'failed', reason: 'telegram said the chat is gone' },
      },
    ],
  });
  await h.control.ready;
  await flush();
  await capture(h);
  await send(h);
  await h.clock.run(1500);
  assert.equal(statusOf(h.doc), 'Failed: telegram said the chat is gone');
});

test('three poll errors in a row are a network failure', async () => {
  const h = harness({
    polls: [
      new Error('offline'),
      new Error('offline'),
      new Error('offline'),
    ],
  });
  await h.control.ready;
  await flush();
  await capture(h);
  await send(h);
  await h.clock.run(1500);
  assert.equal(statusOf(h.doc), 'Queued - waiting for Hermes…', 'one error is tolerated');
  await h.clock.run(1500);
  await h.clock.run(1500);
  assert.equal(statusOf(h.doc), 'Failed: network error');
});

test('150 seconds without an answer gives up loudly', async () => {
  const h = harness();
  await h.control.ready;
  await flush();
  await capture(h);
  await send(h);
  await h.clock.run(150_000);
  assert.equal(
    statusOf(h.doc),
    'Failed: no answer from Hermes after 150 seconds',
  );
});

test('the wait restarts when the relay claims the capture', async () => {
  // 40 s queued (26 polls), then sending: the 150 s budget counts from the
  // claim, so at 150 s after the POST it is still waiting, not failed.
  const queued = Array.from({ length: 26 }, () => ({
    body: { id: ID, state: 'queued' },
  }));
  const sending = Array.from({ length: 200 }, () => ({
    body: { id: ID, state: 'sending' },
  }));
  const h = harness({ polls: [...queued, ...sending] });
  await h.control.ready;
  await flush();
  await capture(h);
  await send(h);
  await h.clock.run(150_000);
  assert.equal(statusOf(h.doc), 'Sending to Telegram…');
  // 195 s after the POST, 155 s after the claim: the server's send window
  // (queue 60 s + send 120 s from creation) is not over, so neither is ours.
  await h.clock.run(45_000);
  assert.equal(statusOf(h.doc), 'Sending to Telegram…');
});

test('a claimed capture follows the server, not a UI clock', async () => {
  // The server answers sending, sending, then sent after ~4 minutes.
  const sending = Array.from({ length: 160 }, () => ({
    body: { id: ID, state: 'sending' },
  }));
  const h = harness({
    polls: [...sending, { body: { id: ID, state: 'sent' } }],
  });
  await h.control.ready;
  await flush();
  await capture(h);
  await send(h);
  await h.clock.run(245_000);
  assert.equal(statusOf(h.doc), 'Sent to Telegram ✓');
});

test('a claimed capture the server never decides gives up as relay-stopped', async () => {
  const sending = Array.from({ length: 500 }, () => ({
    body: { id: ID, state: 'sending' },
  }));
  const h = harness({ polls: sending });
  await h.control.ready;
  await flush();
  await capture(h);
  await send(h);
  await h.clock.run(599_000);
  assert.equal(statusOf(h.doc), 'Sending to Telegram…');
  await h.clock.run(5_000);
  assert.equal(
    statusOf(h.doc),
    'Failed: the relay stopped while sending; it may not have arrived',
  );
});

test('a capture that fails still opens the popover with Retry, Send off', async () => {
  const h = harness({
    capture: async () => {
      throw new Error('renderer unavailable');
    },
  });
  await h.control.ready;
  await flush();
  await capture(h);
  const popover = popoverOf(h.doc);
  assert.equal(popover.hidden, false);
  assert.equal(
    statusOf(h.doc),
    'Failed: could not capture the view (renderer unavailable)',
  );
  assert.equal(buttonOf(h.doc, '.gev-capture-send').disabled, true);
  assert.equal(buttonOf(h.doc, '.gev-capture-retry').hidden, false);
  assert.equal(posts(h).length, 0);
});

test('Retry captures again after a failed capture', async () => {
  let attempt = 0;
  const h = harness({
    capture: async () => {
      attempt += 1;
      if (attempt === 1) throw new Error('no view to capture');
      return { dataUrl: DATA_URL, width: 1920, height: 1080 };
    },
  });
  await h.control.ready;
  await flush();
  await capture(h);
  assert.equal(buttonOf(h.doc, '.gev-capture-send').disabled, true);
  buttonOf(h.doc, '.gev-capture-retry').click();
  await flush();
  assert.equal(buttonOf(h.doc, '.gev-capture-send').disabled, false);
  assert.equal(buttonOf(h.doc, '.gev-capture-thumb').src, DATA_URL);
});

test('a failure after the popover was closed is toasted, never swallowed', async () => {
  const h = harness({
    polls: [{ body: { id: ID, state: 'failed', reason: 'relay-timeout' } }],
  });
  await h.control.ready;
  await flush();
  await capture(h);
  await send(h);
  h.doc.dispatchEvent(new h.dom.KeyboardEvent('keydown', { key: 'Escape' }));
  assert.equal(popoverOf(h.doc).hidden, true, 'Escape closes, polling goes on');
  await h.clock.run(1500);
  assert.deepEqual(h.toasts, [
    'Failed: Hermes did not pick it up within 60 seconds',
  ]);
});

for (const mode of ['ui-clean-view', 'recording-mode', 'scene-playback-mode']) {
  test(`a result reached while ${mode} hides the popover is toasted`, async () => {
    const h = harness({
      polls: [{ body: { id: ID, state: 'failed', reason: 'relay-stopped' } }],
    });
    await h.control.ready;
    await flush();
    await capture(h);
    await send(h);
    h.doc.body.classList.add(mode);
    assert.equal(popoverOf(h.doc).hidden, false, 'still open, only CSS-hidden');
    await h.clock.run(1500);
    assert.deepEqual(h.toasts, [
      'Failed: the relay stopped while sending; it may not have arrived',
    ]);
    h.doc.body.classList.remove(mode);
  });
}

test('a success after the popover was closed is toasted too', async () => {
  const h = harness({ polls: [{ body: { id: ID, state: 'sent' } }] });
  await h.control.ready;
  await flush();
  await capture(h);
  await send(h);
  buttonOf(h.doc, '.gev-capture-cancel').click();
  assert.equal(popoverOf(h.doc).hidden, true);
  await h.clock.run(1500);
  assert.deepEqual(h.toasts, ['Sent to Telegram ✓']);
});

test('a dead relay is warned about in the popover, and Send still works', async () => {
  const h = harness({
    me: { capture: true, relay: { alive: false, age_s: 120 } },
    polls: [{ body: { id: ID, state: 'sent' } }],
  });
  await h.control.ready;
  await flush();
  await capture(h);
  await flush();
  const warning = buttonOf(h.doc, '.gev-capture-warning');
  assert.equal(warning.hidden, false);
  assert.equal(
    warning.textContent,
    'Hermes relay is not answering - sending will fail',
  );
  await send(h);
  assert.equal(posts(h).length, 1, 'a known-dead relay is still allowed to try');
});

test('a click outside closes the popover, except while sending', async () => {
  const h = harness({ polls: [{ body: { id: ID, state: 'sent' } }] });
  await h.control.ready;
  await flush();
  await capture(h);
  h.doc.body.dispatchEvent(new h.dom.Event('pointerdown', { bubbles: true }));
  assert.equal(popoverOf(h.doc).hidden, true);

  await capture(h);
  await send(h);
  h.doc.body.dispatchEvent(new h.dom.Event('pointerdown', { bubbles: true }));
  assert.equal(popoverOf(h.doc).hidden, false, 'a send in flight keeps it open');
});

test('the note is focused when the popover opens', async () => {
  const h = harness();
  await h.control.ready;
  await flush();
  await capture(h);
  assert.equal(h.doc.activeElement, buttonOf(h.doc, '.gev-capture-note'));
});

test('a second click on the button closes the popover', async () => {
  const h = harness();
  await h.control.ready;
  await flush();
  await capture(h);
  assert.equal(popoverOf(h.doc).hidden, false);
  h.control.button.click();
  assert.equal(popoverOf(h.doc).hidden, true);
  assert.equal(posts(h).length, 0);
});

test('destroy removes the button and the popover, and stops every timer', async () => {
  const h = harness();
  await h.control.ready;
  await flush();
  await capture(h);
  await send(h);
  const before = h.calls.length;
  h.control.destroy();
  assert.equal(h.doc.getElementById('gev-capture-button'), null);
  assert.equal(popoverOf(h.doc), null);
  await h.clock.run(60_000);
  assert.equal(h.calls.length, before, 'no poll fires after destroy');
});

// ── Region select ───────────────────────────
// The overlay asks what to send. The capture is the frozen frame; the image
// is cut from it; the view metadata and the API call are unchanged.

test('cancelling the select overlay goes back to idle: no popover, nothing sent', async () => {
  const select = selectFake({ kind: 'cancel' }, { kind: 'whole' });
  const h = harness({ select });
  await h.control.ready;
  await flush();
  await capture(h);

  assert.equal(select.calls.length, 1, 'the overlay was opened');
  assert.equal(select.calls[0].options.imageUrl, DATA_URL, 'on the captured frame');
  assert.equal(popoverOf(h.doc).hidden, true, 'no popover after a cancel');
  assert.equal(buttonOf(h.doc, '.gev-capture-thumb')?.src ?? '', '');
  assert.equal(posts(h).length, 0, 'nothing was sent');
  assert.equal(h.control.button.classList.contains('is-busy'), false);
  assert.equal(h.control.button.getAttribute('aria-busy'), null);

  // and the next click captures afresh
  await capture(h);
  assert.equal(select.calls.length, 2);
  assert.equal(popoverOf(h.doc).hidden, false);
});

test('whole view in the overlay opens the popover with the full frame', async () => {
  const h = harness({ select: selectFake({ kind: 'whole' }) });
  await h.control.ready;
  await flush();
  await capture(h);

  assert.equal(popoverOf(h.doc).hidden, false);
  assert.equal(buttonOf(h.doc, '.gev-capture-thumb').src, DATA_URL);
  assert.equal(regionLineOf(h.doc).hidden, false);
  assert.equal(regionLineOf(h.doc).textContent, 'Selected area: whole view');
  assert.equal(
    popoverOf(h.doc).querySelector('.gev-capture-summary').nextElementSibling,
    regionLineOf(h.doc),
    'the selection line sits under the summary',
  );
  assert.equal(buttonOf(h.doc, '.gev-capture-whole').hidden, true, 'nothing to undo');

  await send(h);
  const body = JSON.parse(posts(h)[0].init.body);
  assert.equal(body.image, DATA_URL, 'the whole frame is sent');
  const shown = body.context.shown;
  assert.equal(shown.length, 1);
  assert.equal(shown[0].source, 'capture-region');
});

test('a box selection cuts that area out and sends the cut image', async () => {
  const region = boxRegion('box');
  const h = harness({ select: selectFake({ kind: 'region', region }) });
  await h.control.ready;
  await flush();
  await capture(h);

  assert.equal(h.cropCalls.length, 1, 'the crop ran once');
  assert.equal(h.cropCalls[0].dataUrl, DATA_URL, 'cut from the full frame');
  assert.deepEqual(h.cropCalls[0].region, region, 'the region as selected');
  assert.equal(buttonOf(h.doc, '.gev-capture-thumb').src, CUT_URL);
  assert.equal(regionLineOf(h.doc).textContent, 'Selected area: box 640×360 px');
  assert.equal(buttonOf(h.doc, '.gev-capture-whole').hidden, false);

  await send(h);
  const body = JSON.parse(posts(h)[0].init.body);
  assert.equal(body.image, CUT_URL, 'only the cut area is sent');
  assert.equal(body.context.shown.length, 1);
  assert.equal(body.context.shown[0].source, 'capture-region');
});

test('a free-draw selection says so in the selection line', async () => {
  const h = harness({
    select: selectFake({ kind: 'region', region: boxRegion('free') }),
    crop: async () => ({ dataUrl: CUT_URL, width: 321, height: 123 }),
  });
  await h.control.ready;
  await flush();
  await capture(h);
  assert.equal(
    regionLineOf(h.doc).textContent,
    'Selected area: free draw 321×123 px',
  );
});

test('a cut that fails is surfaced, with Send off and both ways out', async () => {
  const h = harness({
    select: selectFake({ kind: 'region', region: boxRegion() }),
    crop: async () => {
      throw new Error('image could not be loaded');
    },
  });
  await h.control.ready;
  await flush();
  await capture(h);

  const popover = popoverOf(h.doc);
  assert.equal(popover.hidden, false, 'the popover still opens');
  assert.equal(
    statusOf(h.doc),
    'Failed: could not cut out the selected area (image could not be loaded)',
  );
  assert.equal(
    popover.querySelector('.gev-capture-status').getAttribute('data-tone'),
    'error',
  );
  assert.equal(buttonOf(h.doc, '.gev-capture-send').disabled, true);
  assert.equal(buttonOf(h.doc, '.gev-capture-reselect').hidden, false);
  assert.equal(buttonOf(h.doc, '.gev-capture-whole').hidden, false);
  assert.equal(regionLineOf(h.doc).hidden, true, 'nothing was cut');

  // Neither a click on the dead Send nor Enter in the note sends anything.
  buttonOf(h.doc, '.gev-capture-send').click();
  buttonOf(h.doc, '.gev-capture-note').dispatchEvent(
    new h.dom.KeyboardEvent('keydown', { key: 'Enter' }),
  );
  await flush();
  assert.equal(posts(h).length, 0, 'a failed cut never sends the full frame');
});

test('whole view in the popover goes back to the full frame, no new capture', async () => {
  let captures = 0;
  const h = harness({
    select: selectFake({ kind: 'region', region: boxRegion() }),
    capture: async () => {
      captures += 1;
      return {
        dataUrl: DATA_URL,
        width: 1920,
        height: 1080,
        view: { width: 1280, height: 800 },
        rect: { left: 8, top: 12, width: 1280, height: 800 },
      };
    },
  });
  await h.control.ready;
  await flush();
  await capture(h);
  assert.equal(buttonOf(h.doc, '.gev-capture-thumb').src, CUT_URL);

  buttonOf(h.doc, '.gev-capture-whole').click();
  await flush();
  assert.equal(buttonOf(h.doc, '.gev-capture-thumb').src, DATA_URL);
  assert.equal(regionLineOf(h.doc).textContent, 'Selected area: whole view');
  assert.equal(captures, 1, 'the frame was not captured again');
  assert.equal(h.selectCalls.length, 1, 'nor was the overlay reopened');

  await send(h);
  assert.equal(JSON.parse(posts(h)[0].init.body).image, DATA_URL);
});

test('Select area again reopens the overlay on the same frozen frame', async () => {
  let captures = 0;
  const select = selectFake({ kind: 'whole' }, { kind: 'cancel' });
  const h = harness({
    select,
    capture: async () => {
      captures += 1;
      return {
        dataUrl: DATA_URL,
        width: 1920,
        height: 1080,
        view: { width: 1280, height: 800 },
        rect: { left: 0, top: 0, width: 1280, height: 800 },
      };
    },
  });
  await h.control.ready;
  await flush();
  await capture(h);
  assert.equal(buttonOf(h.doc, '.gev-capture-reselect').hidden, false);

  buttonOf(h.doc, '.gev-capture-reselect').click();
  await flush();
  assert.equal(select.calls.length, 2, 'the overlay opened again');
  assert.equal(select.calls[1].options.imageUrl, DATA_URL);
  assert.equal(
    select.calls[1].options.imageUrl,
    select.calls[0].options.imageUrl,
  );
  assert.equal(captures, 1, 'no second capture');
});

test('cancelling Select area again keeps the previous cut', async () => {
  const h = harness({
    select: selectFake({ kind: 'region', region: boxRegion() }, { kind: 'cancel' }),
  });
  await h.control.ready;
  await flush();
  await capture(h);
  const before = {
    src: buttonOf(h.doc, '.gev-capture-thumb').src,
    line: regionLineOf(h.doc).textContent,
  };

  buttonOf(h.doc, '.gev-capture-reselect').click();
  await flush();
  assert.equal(buttonOf(h.doc, '.gev-capture-thumb').src, before.src);
  assert.equal(regionLineOf(h.doc).textContent, before.line);
  assert.equal(popoverOf(h.doc).hidden, false);
  assert.equal(statusOf(h.doc), '');
  assert.equal(buttonOf(h.doc, '.gev-capture-send').disabled, false);

  await send(h);
  assert.equal(JSON.parse(posts(h)[0].init.body).image, before.src);
});

test('the stored context is never mutated: one more entry per send', async () => {
  const shared = {
    schema: 'gev-capture/1',
    shown: [{ source: 'app', title: 'Camera', text: 'the pads' }],
  };
  const h = harness({
    post: new Error('offline'),
    buildContext: () => shared,
    select: selectFake({ kind: 'region', region: boxRegion() }),
  });
  await h.control.ready;
  await flush();
  await capture(h);
  await send(h);
  assert.equal(statusOf(h.doc), 'Failed: network error');
  await send(h);

  assert.equal(posts(h).length, 2, 'both sends were attempted');
  assert.equal(shared.shown.length, 1, 'the stored context was not touched');
  for (const index of [0, 1]) {
    const shown = postedContext(h, index).shown;
    assert.equal(shown.length, 2, `post ${index + 1} adds exactly one entry`);
    assert.equal(shown[0].source, 'capture-region', 'the selection goes first');
    assert.equal(shown[1].source, 'app');
  }
});

test('the selection entry survives a full shown list (the server keeps 20)', async () => {
  const many = Array.from({ length: 20 }, (_, index) => ({
    source: 'app',
    title: `Layer ${index}`,
    text: 'on',
  }));
  const h = harness({
    buildContext: () => ({ schema: 'gev-capture/1', shown: many }),
    select: selectFake({ kind: 'region', region: boxRegion() }),
  });
  await h.control.ready;
  await flush();
  await capture(h);
  await send(h);
  const shown = postedContext(h).shown;
  assert.equal(shown.length, 21);
  assert.equal(
    shown.slice(0, 20).filter((entry) => entry.source === 'capture-region')
      .length,
    1,
    'the selection is inside the first 20 the server keeps',
  );
});

test('Escape while Select area again is open leaves the popover as it was', async () => {
  let release;
  const pending = new Promise((resolve) => {
    release = resolve;
  });
  const select = selectFake({ kind: 'region', region: boxRegion() }, pending);
  const h = harness({ select });
  await h.control.ready;
  await flush();
  await capture(h);
  const src = buttonOf(h.doc, '.gev-capture-thumb').src;
  buttonOf(h.doc, '.gev-capture-reselect').click();
  await flush();
  assert.equal(select.calls.length, 2);
  h.doc.dispatchEvent(
    new h.dom.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }),
  );
  release({ kind: 'cancel' });
  await flush();
  assert.equal(popoverOf(h.doc).hidden, false, 'the popover stayed open');
  assert.equal(buttonOf(h.doc, '.gev-capture-thumb').src, src);
  assert.equal(buttonOf(h.doc, '.gev-capture-send').disabled, false);
});

test('nothing is posted without a click on Send', async () => {
  const h = harness({ select: selectFake({ kind: 'region', region: boxRegion() }) });
  await h.control.ready;
  await flush();
  await capture(h);
  assert.equal(popoverOf(h.doc).hidden, false);
  await h.clock.run(30_000);
  await flush();
  assert.equal(posts(h).length, 0, 'a selection alone sends nothing');
});

test('the CAPTURE button starts nothing while the overlay is open', async () => {
  let release;
  const pending = new Promise((resolve) => {
    release = resolve;
  });
  const select = selectFake(pending);
  const h = harness({ select });
  await h.control.ready;
  await flush();
  h.control.button.click();
  await flush();

  assert.equal(select.calls.length, 1);
  assert.equal(h.control.button.getAttribute('aria-busy'), 'true', 'busy while selecting');
  h.control.button.click();
  await flush();
  assert.equal(select.calls.length, 1, 'no second overlay');
  assert.equal(popoverOf(h.doc).hidden, true, 'and no popover under it');

  release({ kind: 'cancel' });
  await flush();
  assert.equal(popoverOf(h.doc).hidden, true);
});

test('destroy while the overlay is open closes it', async () => {
  let release;
  const pending = new Promise((resolve) => {
    release = resolve;
  });
  const select = selectFake(pending);
  const h = harness({ select });
  await h.control.ready;
  await flush();
  h.control.button.click();
  await flush();
  assert.equal(select.calls.length, 1);

  h.control.destroy();
  assert.equal(select.calls[0].closed, 1, 'the overlay was closed');
  assert.equal(h.doc.getElementById('gev-capture-button'), null);
  assert.equal(popoverOf(h.doc), null);
  release({ kind: 'cancel' });
  await flush();
  assert.equal(posts(h).length, 0);
});

// ── Sharp grab, clean copy and ground corners (card t_640afb38) ─────────────

const SHARP_URL = 'data:image/jpeg;base64,/9j/4AAQSkZJRgSHARP';
const CLEAN_URL = 'data:image/jpeg;base64,/9j/4AAQSkZJRgCLEAN';
const GEO_OK = {
  schema: 'gev-capture-region/1',
  mode: 'box',
  of: 'drawn box',
  px: { x: 100, y: 60, w: 320, h: 180, view_w: 1280, view_h: 800 },
  status: 'ok',
  pick_method: 'depth',
  corners: {},
  bounds: { west: -95.1561, east: -95.1501, south: 32.6865, north: 32.6902 },
  width_ft: 1840.2,
  height_ft: 1330.5,
  area_acres: 56.214,
};

function enhanceFake(answer) {
  const calls = [];
  const fn = async (options) => {
    calls.push(options);
    return typeof answer === 'function' ? answer(options) : answer;
  };
  fn.calls = calls;
  return fn;
}

test('a box with the sharp grab: the sharp image, its clean copy and the corners go', async () => {
  const pose = { position: { x: 1, y: 2, z: 3 }, direction: { x: 0, y: 0, z: -1 } };
  const enhance = enhanceFake({
    image: { dataUrl: SHARP_URL, width: 1600, height: 1139 },
    clean: { dataUrl: CLEAN_URL, width: 1600, height: 1139 },
    geo: GEO_OK,
  });
  const h = harness({
    select: selectFake({ kind: 'region', region: boxRegion('box') }),
    enhance,
    readPose: () => pose,
  });
  await h.control.ready;
  await flush();
  await capture(h);

  assert.equal(enhance.calls.length, 1);
  assert.deepEqual(enhance.calls[0].region, boxRegion('box'));
  assert.deepEqual(enhance.calls[0].view, { width: 1280, height: 800 });
  assert.equal(enhance.calls[0].pose, pose, 'the pose read right after the capture');
  assert.equal(buttonOf(h.doc, '.gev-capture-thumb').src, SHARP_URL);
  assert.equal(regionLineOf(h.doc).textContent, 'Selected area: box 1600×1139 px');

  await send(h);
  const body = JSON.parse(posts(h)[0].init.body);
  assert.equal(body.image, SHARP_URL);
  assert.equal(body.image_clean, CLEAN_URL);
  assert.deepEqual(body.context.region, GEO_OK);
  assert.equal(body.context.shown[0].source, 'capture-region');
  assert.equal(body.context.shown[1].source, 'capture-region-geo');
  assert.match(
    body.context.shown[1].text,
    /^W -95\.156100 · E -95\.150100 · S 32\.686500 · N 32\.690200 · 1,840 × 1,331 ft · 56\.21 acres/,
  );
});

test('a sharp grab that answers no image keeps the frozen cut but still says why', async () => {
  const geo = { ...GEO_OK, status: 'unavailable', reason: 'the view moved after the capture; corners not picked', bounds: null, corners: null };
  const h = harness({
    select: selectFake({ kind: 'region', region: boxRegion('box') }),
    enhance: enhanceFake({ image: null, clean: null, geo }),
  });
  await h.control.ready;
  await flush();
  await capture(h);
  await send(h);
  const body = JSON.parse(posts(h)[0].init.body);
  assert.equal(body.image, CUT_URL, 'the frozen-frame cut');
  assert.equal(body.image_clean, undefined, 'no clean copy without a sharp grab');
  assert.equal(body.context.region.status, 'unavailable');
  assert.match(body.context.shown[1].text, /^not measured: the view moved/);
});

test('a sharp grab that throws changes nothing: the frozen cut is sent as before', async () => {
  const h = harness({
    select: selectFake({ kind: 'region', region: boxRegion('box') }),
    enhance: async () => {
      throw new Error('boom');
    },
  });
  await h.control.ready;
  await flush();
  await capture(h);
  await send(h);
  const body = JSON.parse(posts(h)[0].init.body);
  assert.equal(body.image, CUT_URL);
  assert.equal(body.context.region, undefined);
  assert.equal(body.context.shown.length, 1);
});

test('whole view runs the sharp grab with no region; Whole view in the popover again', async () => {
  const enhance = enhanceFake((options) => ({
    image: { dataUrl: SHARP_URL, width: 1280, height: 800 },
    clean: { dataUrl: CLEAN_URL, width: 1280, height: 800 },
    geo: { ...GEO_OK, mode: options.region ? 'box' : 'whole' },
  }));
  const h = harness({
    select: selectFake({ kind: 'region', region: boxRegion('box') }),
    enhance,
  });
  await h.control.ready;
  await flush();
  await capture(h);
  buttonOf(h.doc, '.gev-capture-whole').click();
  await flush();
  assert.equal(enhance.calls.length, 2);
  assert.equal(enhance.calls[1].region, null);
  assert.equal(regionLineOf(h.doc).textContent, 'Selected area: whole view');
  await send(h);
  const body = JSON.parse(posts(h)[0].init.body);
  assert.equal(body.image, SHARP_URL);
  assert.equal(body.image_clean, CLEAN_URL);
  assert.equal(body.context.region.mode, 'whole');
});

test('a camera moving across the frame capture hands no pose to the sharp grab', async () => {
  let n = 0;
  const enhance = enhanceFake({ image: null, clean: null, geo: null });
  const h = harness({
    select: selectFake({ kind: 'region', region: boxRegion('box') }),
    enhance,
    readPose: () => {
      n += 1;
      return { position: { x: n, y: 0, z: 0 }, direction: { x: 0, y: 0, z: -1 } };
    },
  });
  await h.control.ready;
  await flush();
  await capture(h);
  assert.equal(n, 2, 'read before and after the frame');
  assert.equal(enhance.calls[0].pose, null);
});
