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
const START = 1_700_000_000_000;
const SERVER_MESSAGE =
  'the Hermes relay on S3 has not checked in for 42 s; nothing was sent';

const respond = ({ status = 200, body = null } = {}) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });

function harness({ me, post, polls, capture } = {}) {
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
  const control = createCaptureControl({
    doc,
    win: dom,
    viewer: { id: 'viewer' },
    client: createCaptureClient({ fetchImpl }),
    buildContext: () => ({
      schema: 'gev-capture/1',
      camera: { lat: 32.595102, lon: -95.095403, height_m: 412.4 },
    }),
    capture:
      capture ??
      (async () => ({ dataUrl: DATA_URL, width: 1920, height: 1080 })),
    showToast: (message) => toasts.push(message),
    timers: clock.timers,
    now: clock.now,
  });
  return { dom, doc, row, picker, clock, calls, server, toasts, control };
}

const popoverOf = (doc) => doc.querySelector('.gev-capture-popover');
const statusOf = (doc) =>
  popoverOf(doc)?.querySelector('.gev-capture-status')?.textContent ?? null;
const buttonOf = (doc, className) =>
  popoverOf(doc)?.querySelector(className) ?? null;
const posts = (h) => h.calls.filter((call) => call.method === 'POST');
const polls = (h) => h.calls.filter((call) => call.method === 'GET' && /captures\/[0-9]/.test(call.url));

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
