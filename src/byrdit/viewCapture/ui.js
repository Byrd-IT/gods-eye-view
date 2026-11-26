/**
 * Capture control: one button at the start of the bottom corner row
 * (#corner-actions, beside the language picker) that captures what is on
 * screen and sends it to Hermes, and the small popover that previews it and
 * says what happened.
 *
 * Nothing is sent without a click: the button captures and opens the popover,
 * and the popover's Send button is the only thing that posts.
 *
 *   click -> "Capturing…" -> frame + context -> popover (preview, note)
 *         -> Send -> "Sending…" -> "Queued - waiting for Hermes…"
 *         -> "Sending to Telegram…" -> "Sent to Telegram ✓" / "Failed: …"
 *
 * A failure is never silent: it shows in the status line while the popover is
 * open, and is toasted through the shell when it closed in the meantime.
 *
 * Every user-visible string goes through t() (src/i18n), and every element is
 * built without innerHTML so no captured value is ever parsed as markup.
 */
import { t } from '../../i18n/index.js';
import { createCaptureClient } from './client.js';
import { captureFrame } from './frame.js';

export const BUTTON_ID = 'gev-capture-button';
export const ROW_ID = 'corner-actions';
export const POPOVER_CLASS = 'gev-capture-popover';
/** Body classes under which viewCapture.css hides the row and the popover. */
export const HIDING_BODY_CLASSES = Object.freeze([
  'ui-clean-view',
  'recording-mode',
  'scene-playback-mode',
]);
export const BUTTON_CLASS = 'gev-capture-button';
export const LABEL_CLASS = 'gev-capture-label';
export const GLYPH_CLASS = 'gev-capture-glyph';
export const THUMB_CLASS = 'gev-capture-thumb';
export const SUMMARY_CLASS = 'gev-capture-summary';
export const NOTE_CLASS = 'gev-capture-note';
export const SEND_CLASS = 'gev-capture-send';
export const RETRY_CLASS = 'gev-capture-retry';
export const CANCEL_CLASS = 'gev-capture-cancel';
export const STATUS_CLASS = 'gev-capture-status';
export const WARNING_CLASS = 'gev-capture-warning';

/** How often the popover asks the server how a queued capture is doing. */
export const POLL_MS = 1500;
/** How long a capture may stay unclaimed and unanswered before the UI gives up. */
export const POLL_TIMEOUT_MS = 150_000;
/**
 * Once the relay has claimed a capture the SERVER is the judge: it answers
 * sent / failed from result.json, or relay-stopped once state.sending is older
 * than SENDING_TIMEOUT_MS and the capture older than QUEUE_TIMEOUT_MS +
 * SENDING_TIMEOUT_MS (server/byrdit/viewCapture/store.js). This cap only
 * guards against a server that never decides; it must stay well above that
 * window (180 s) so it can never call a live send failed.
 */
export const CLAIMED_POLL_TIMEOUT_MS = 600_000;
/** How long "Sent to Telegram ✓" stays up before the popover closes. */
export const SENT_CLOSE_MS = 4000;
/** A poll that errors this many times in a row is a network failure. */
const POLL_ERROR_LIMIT = 3;
/** The note is one short line; the server trims the same length. */
const NOTE_MAX_LENGTH = 280;

const defaultTimers = {
  setTimeout: (fn, ms) => globalThis.setTimeout(fn, ms),
  clearTimeout: (id) => globalThis.clearTimeout(id),
};

const SVG_NS = 'http://www.w3.org/2000/svg';

/** A compact camera glyph for the button (decorative). */
function cameraGlyph(doc, className) {
  const svg = doc.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('class', className);
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', '1.8');
  svg.setAttribute('stroke-linecap', 'round');
  svg.setAttribute('stroke-linejoin', 'round');
  svg.setAttribute('aria-hidden', 'true');
  svg.setAttribute('focusable', 'false');
  const body = doc.createElementNS(SVG_NS, 'path');
  body.setAttribute(
    'd',
    'M4 8.5h2.2l1.3-2h9l1.3 2H20a1 1 0 0 1 1 1v8.5a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V9.5a1 1 0 0 1 1-1Z',
  );
  const lens = doc.createElementNS(SVG_NS, 'circle');
  lens.setAttribute('cx', '12');
  lens.setAttribute('cy', '13.6');
  lens.setAttribute('r', '3.1');
  svg.append(body, lens);
  return svg;
}

/** "32.59510, -95.09540 · 412 m", or '' when the context names no camera. */
export function captureSummary(context) {
  const camera = context?.camera;
  const lat = Number(camera?.lat);
  const lon = Number(camera?.lon);
  if (!Number.isFinite(lat) || !Number.isFinite(lon)) return '';
  const where = `${lat.toFixed(5)}, ${lon.toFixed(5)}`;
  const height = Number(camera?.height_m);
  return Number.isFinite(height) ? `${where} · ${Math.round(height)} m` : where;
}

/** A short, log-safe reason from whatever a capture threw. */
function shortReason(error) {
  const text = typeof error?.message === 'string' ? error.message.trim() : '';
  return text
    ? text.length > 120
      ? `${text.slice(0, 117)}...`
      : text
    : 'unknown';
}

/**
 * Mounts the control. Nothing appears until GET /me says this visitor may
 * capture; a failure there leaves it hidden and says so once in the console.
 *
 * @param {object} options
 * @param {Document} options.doc
 * @param {Window} options.win
 * @param {object} options.viewer The viewer to capture.
 * @param {object} [options.client] `{me, send, poll}`; defaults to the real API.
 * @param {Function} [options.buildContext] Builds `gev-capture/1` from the app.
 * @param {Function} [options.capture] Frame capture; defaults to captureFrame.
 * @param {Function} [options.showToast] The shell's toast.
 * @returns {{destroy: Function, ready: Promise<void>, button: Element}}
 */
export function createCaptureControl({
  doc = globalThis.document,
  win = globalThis.window,
  viewer,
  client = null,
  buildContext = () => ({ schema: 'gev-capture/1' }),
  capture = (options) => captureFrame(options),
  showToast = () => {},
  timers = defaultTimers,
  now = () => Date.now(),
  pollMs = POLL_MS,
  pollTimeoutMs = POLL_TIMEOUT_MS,
  claimedPollTimeoutMs = CLAIMED_POLL_TIMEOUT_MS,
  sentCloseMs = SENT_CLOSE_MS,
  warn = (message) => globalThis.console?.warn?.(message),
} = {}) {
  const api = client ?? createCaptureClient({ fetchImpl: win?.fetch });

  /** idle | capturing | ready | capture-failed | sending | queued |
   *  relay-sending | sent | failed */
  let phase = 'idle';
  let dataUrl = '';
  let context = null;
  let captureId = null;
  let destroyed = false;
  let pollActive = false;
  let pollTimer = null;
  let closeTimer = null;
  let abortController = null;
  let shown = false;
  let rowObserver = null;
  let rowObserved = null;
  let bodyObserver = null;
  let observerCtor = null;

  // ── Elements ────────────────────────────────
  const button = doc.createElement('button');
  button.id = BUTTON_ID;
  button.type = 'button';
  button.className = BUTTON_CLASS;
  button.setAttribute('aria-haspopup', 'dialog');
  button.setAttribute('aria-expanded', 'false');
  button.setAttribute(
    'aria-label',
    t('Capture this view and send it to Hermes'),
  );
  button.setAttribute('title', t('Capture this view and send it to Hermes'));
  const label = doc.createElement('span');
  label.className = LABEL_CLASS;
  label.textContent = t('CAPTURE');
  button.append(cameraGlyph(doc, GLYPH_CLASS), label);

  let popover = null;
  let thumb = null;
  let summary = null;
  let note = null;
  let send = null;
  let retry = null;
  let cancel = null;
  let status = null;
  let warning = null;

  const busyNow = () =>
    phase === 'capturing' ||
    phase === 'sending' ||
    phase === 'queued' ||
    phase === 'relay-sending';

  function setPhase(next) {
    phase = next;
    const busy = busyNow();
    button.classList.toggle('is-busy', busy);
    if (busy) button.setAttribute('aria-busy', 'true');
    else button.removeAttribute('aria-busy');
    popover?.setAttribute('data-phase', next);
  }

  function setStatus(text, tone = 'info') {
    if (!status) return;
    status.textContent = text;
    status.setAttribute('data-tone', tone);
  }

  function setSendEnabled(on) {
    if (!send) return;
    send.disabled = !on;
    send.classList.toggle('is-disabled', !on);
  }

  function setRetryVisible(on) {
    if (!retry) return;
    retry.hidden = !on;
  }

  function buildPopover() {
    popover = doc.createElement('div');
    popover.className = POPOVER_CLASS;
    popover.setAttribute('role', 'dialog');
    popover.setAttribute('aria-label', t('Send this view to Hermes'));
    popover.hidden = true;
    popover.setAttribute('data-phase', phase);

    thumb = doc.createElement('img');
    thumb.className = THUMB_CLASS;
    thumb.setAttribute('alt', '');
    thumb.setAttribute('decoding', 'async');
    thumb.hidden = true;

    summary = doc.createElement('p');
    summary.className = SUMMARY_CLASS;
    summary.hidden = true;

    note = doc.createElement('input');
    note.type = 'text';
    note.className = NOTE_CLASS;
    note.maxLength = NOTE_MAX_LENGTH;
    note.setAttribute('placeholder', t('What are you pointing at? (optional)'));
    note.setAttribute('aria-label', t('What are you pointing at? (optional)'));

    const actions = doc.createElement('div');
    actions.className = 'gev-capture-actions';
    send = doc.createElement('button');
    send.type = 'button';
    send.className = SEND_CLASS;
    send.textContent = t('Send');
    retry = doc.createElement('button');
    retry.type = 'button';
    retry.className = RETRY_CLASS;
    retry.hidden = true;
    retry.textContent = t('Retry');
    cancel = doc.createElement('button');
    cancel.type = 'button';
    cancel.className = CANCEL_CLASS;
    cancel.textContent = t('Cancel');
    actions.append(send, retry, cancel);

    warning = doc.createElement('p');
    warning.className = WARNING_CLASS;
    warning.hidden = true;
    warning.textContent = t(
      'Hermes relay is not answering - sending will fail',
    );

    status = doc.createElement('p');
    status.className = STATUS_CLASS;
    status.setAttribute('role', 'status');
    status.setAttribute('aria-live', 'polite');
    status.setAttribute('data-tone', 'info');

    popover.append(thumb, summary, note, actions, warning, status);

    send.addEventListener('click', () => {
      void submit();
    });
    retry.addEventListener('click', () => {
      void startCapture();
    });
    cancel.addEventListener('click', () => {
      closePopover();
    });
    note.addEventListener('keydown', (event) => {
      if (event.key === 'Enter' && !event.shiftKey) {
        event.preventDefault();
        void submit();
      } else if (event.key === 'Escape') {
        event.preventDefault();
        closePopover();
      }
    });
    popover.addEventListener('pointerdown', (event) => event.stopPropagation());
    doc.body?.append(popover);
  }

  function ensurePopover() {
    if (!popover) buildPopover();
    return popover;
  }

  const isPhone = () =>
    win?.matchMedia?.('(max-width: 767.98px)')?.matches ??
    Number(win?.innerWidth ?? 1024) <= 767;

  /** Above the corner row on desktop, a bottom sheet on a phone. */
  function positionPopover() {
    if (!popover) return;
    const sheet = isPhone();
    popover.classList.toggle('is-sheet', sheet);
    if (sheet) {
      popover.style.left = '';
      popover.style.right = '';
      popover.style.bottom = '';
      popover.style.width = '';
      return;
    }
    const rect = button.getBoundingClientRect?.() ?? { top: 0, right: 0 };
    const viewWidth = Number(win?.innerWidth ?? 1024);
    const viewHeight = Number(win?.innerHeight ?? 768);
    const width = 320;
    const gap = 8;
    const right = Math.max(
      gap,
      Math.min(
        Math.round(viewWidth - Number(rect.right || 0)),
        viewWidth - width - gap,
      ),
    );
    const bottom = Math.max(
      gap,
      Math.min(
        Math.round(viewHeight - Number(rect.top || 0) + gap),
        viewHeight - 120,
      ),
    );
    popover.style.left = '';
    popover.style.right = `${right}px`;
    popover.style.bottom = `${bottom}px`;
    popover.style.width = `${width}px`;
  }

  function openPopover() {
    ensurePopover();
    positionPopover();
    popover.hidden = false;
    button.setAttribute('aria-expanded', 'true');
    void checkRelay();
    if (dataUrl) note.focus?.();
  }

  function closePopover() {
    if (popover) popover.hidden = true;
    button.setAttribute('aria-expanded', 'false');
  }

  const popoverOpen = () => Boolean(popover) && popover.hidden === false;
  // Open AND on screen: clean view, recording and scene playback hide the
  // corner row and this popover by CSS, so a result reached then must be
  // toasted, or the owner would never see it.
  const popoverShowing = () =>
    popoverOpen() &&
    !HIDING_BODY_CLASSES.some((name) => doc?.body?.classList?.contains(name));

  /** Says the relay is down when the fresh /me answer says so; still allows Send. */
  async function checkRelay() {
    try {
      const info = await api.me();
      if (destroyed || !warning) return;
      const dead = info?.capture === true && info?.relay?.alive === false;
      warning.hidden = !dead;
    } catch {
      // The popover's own actions report what matters; a check that fails
      // changes nothing.
    }
  }

  function failWith(message) {
    pollActive = false;
    if (pollTimer !== null) {
      timers.clearTimeout(pollTimer);
      pollTimer = null;
    }
    setPhase('failed');
    setStatus(message, 'error');
    if (note) note.disabled = false;
    setSendEnabled(Boolean(dataUrl));
    setRetryVisible(true);
    if (!popoverShowing()) showToast(message);
  }

  /** What each §3 refusal says in plain words. */
  function refusalText(error) {
    switch (error?.code) {
      case 'no-identity':
        return t('sign in as the owner to capture');
      case 'owner-only':
        return t('only the owner can capture');
      case 'csrf':
        return t(
          'the page could not prove this request came from the app; reload and try again',
        );
      case 'too-large':
        return t('the image is too large');
      case 'bad-image':
        return t('the image could not be read');
      case 'bad-note':
        return t('the note could not be read');
      case 'bad-context':
        return t('the view details could not be read');
      case 'bad-json':
        return t('the request could not be read');
      case 'rate-limited':
        return t('too many captures in a row; wait a moment');
      case 'relay-down':
        return (
          (error?.serverMessage ?? '').trim() ||
          t('the Hermes relay is not answering')
        );
      case 'network-error':
        return t('network error');
      case 'aborted':
        return t('the request was cancelled');
      default:
        return '';
    }
  }

  function refused(error) {
    const reason = refusalText(error);
    if (reason) {
      failWith(t('Failed: {reason}', { reason }));
      return;
    }
    const statusCode = Number(error?.status ?? 0);
    if (statusCode > 0)
      failWith(t('Failed: HTTP {status}', { status: statusCode }));
    else failWith(t('Failed: network error'));
  }

  function pollFailureText(answer) {
    const reason =
      typeof answer?.reason === 'string' ? answer.reason.trim() : '';
    if (reason === 'relay-timeout')
      return t('Hermes did not pick it up within 60 seconds');
    if (reason === 'relay-stopped')
      return t('the relay stopped while sending; it may not have arrived');
    return reason || t('unknown reason');
  }

  function succeeded() {
    pollActive = false;
    if (pollTimer !== null) {
      timers.clearTimeout(pollTimer);
      pollTimer = null;
    }
    setPhase('sent');
    setStatus(t('Sent to Telegram ✓'), 'success');
    setSendEnabled(false);
    if (note) note.disabled = true;
    setRetryVisible(false);
    if (!popoverShowing()) showToast(t('Sent to Telegram ✓'));
    if (closeTimer !== null) timers.clearTimeout(closeTimer);
    closeTimer = timers.setTimeout(() => {
      closeTimer = null;
      if (!destroyed) closePopover();
    }, sentCloseMs);
  }

  function startPolling() {
    // Unclaimed, the UI gives up after pollTimeoutMs. Once the relay has
    // claimed the capture the server decides (see CLAIMED_POLL_TIMEOUT_MS),
    // so a long queue wait never eats into the send window.
    let deadline = now() + pollTimeoutMs;
    let claimed = false;
    let errors = 0;
    pollActive = true;
    const tick = async () => {
      pollTimer = null;
      if (destroyed || !pollActive) return;
      if (now() >= deadline) {
        failWith(
          claimed
            ? t('Failed: {reason}', {
                reason: pollFailureText({ reason: 'relay-stopped' }),
              })
            : t('Failed: no answer from Hermes after 150 seconds'),
        );
        return;
      }
      let answer = null;
      try {
        answer = await api.poll(captureId, abortController?.signal);
        errors = 0;
      } catch (error) {
        if (destroyed || !pollActive) return;
        if (error?.code === 'aborted') return;
        errors += 1;
        if (errors >= POLL_ERROR_LIMIT) {
          failWith(t('Failed: network error'));
          return;
        }
      }
      if (destroyed || !pollActive) return;
      if (answer) {
        if (answer.state === 'sent') {
          succeeded();
          return;
        }
        if (answer.state === 'failed') {
          failWith(t('Failed: {reason}', { reason: pollFailureText(answer) }));
          return;
        }
        if (answer.state === 'sending') {
          if (!claimed) {
            claimed = true;
            deadline = now() + claimedPollTimeoutMs;
          }
          setPhase('relay-sending');
          setStatus(t('Sending to Telegram…'), 'info');
        }
        // 'queued' keeps "Queued - waiting for Hermes…".
      }
      pollTimer = timers.setTimeout(tick, pollMs);
    };
    pollTimer = timers.setTimeout(tick, pollMs);
  }

  async function submit() {
    if (destroyed || !dataUrl) return;
    if (busyNow() || phase === 'sent') return;
    if (closeTimer !== null) {
      timers.clearTimeout(closeTimer);
      closeTimer = null;
    }
    setPhase('sending');
    setSendEnabled(false);
    setRetryVisible(false);
    if (note) note.disabled = true;
    setStatus(t('Sending…'), 'info');
    abortController = new AbortController();
    let answer;
    try {
      answer = await api.send(
        { image: dataUrl, note: note?.value ?? '', context },
        abortController.signal,
      );
    } catch (error) {
      if (destroyed) return;
      refused(error);
      return;
    }
    if (destroyed) return;
    captureId = answer?.id ?? null;
    if (!captureId) {
      failWith(t('Failed: HTTP {status}', { status: 201 }));
      return;
    }
    setPhase('queued');
    setStatus(t('Queued - waiting for Hermes…'), 'info');
    startPolling();
  }

  async function startCapture() {
    if (destroyed) return;
    if (busyNow()) return;
    ensurePopover();
    if (closeTimer !== null) {
      timers.clearTimeout(closeTimer);
      closeTimer = null;
    }
    abortController = new AbortController();
    dataUrl = '';
    context = null;
    captureId = null;
    setPhase('capturing');
    setSendEnabled(false);
    setRetryVisible(false);
    if (note) note.disabled = true;
    if (thumb) thumb.hidden = true;
    if (summary) summary.hidden = true;
    if (warning) warning.hidden = true;
    setStatus(t('Capturing…'), 'info');
    try {
      const shot = await capture({ viewer });
      if (destroyed) return;
      if (!shot?.dataUrl) throw new Error('empty image');
      dataUrl = shot.dataUrl;
      let built = null;
      try {
        built = await buildContext({ win });
      } catch {
        built = { schema: 'gev-capture/1' };
      }
      context =
        built && typeof built === 'object'
          ? built
          : { schema: 'gev-capture/1' };
      if (destroyed) return;
      setPhase('ready');
      thumb.src = dataUrl;
      thumb.hidden = false;
      const line = captureSummary(context);
      summary.textContent = line;
      summary.hidden = !line;
      note.disabled = false;
      note.value = '';
      setSendEnabled(true);
      setStatus('', 'info');
    } catch (error) {
      if (destroyed) return;
      setPhase('capture-failed');
      setStatus(
        t('Failed: could not capture the view ({reason})', {
          reason: shortReason(error),
        }),
        'error',
      );
      setSendEnabled(false);
      setRetryVisible(true);
    }
    if (destroyed) return;
    openPopover();
  }

  function onButtonClick() {
    if (destroyed) return;
    if (popoverOpen()) {
      closePopover();
      return;
    }
    if (busyNow()) {
      openPopover();
      return;
    }
    void startCapture();
  }

  const onOutsidePointer = (event) => {
    if (!popoverOpen() || busyNow()) return;
    const target = event?.target;
    if (popover?.contains?.(target) || button.contains?.(target)) return;
    closePopover();
  };

  const onDocumentKey = (event) => {
    if (event?.key === 'Escape' && popoverOpen()) {
      event.preventDefault?.();
      closePopover();
    }
  };

  // ── The row ─────────────────────────────────
  function observeBody() {
    if (bodyObserver || destroyed) return;
    observerCtor ??= win?.MutationObserver ?? globalThis.MutationObserver;
    if (!observerCtor) return;
    bodyObserver = new observerCtor(() => placeButton());
    bodyObserver.observe(doc.body, { childList: true, subtree: true });
  }

  function observeRow(row) {
    if (rowObserved === row || destroyed) return;
    observerCtor ??= win?.MutationObserver ?? globalThis.MutationObserver;
    if (!observerCtor) return;
    rowObserver?.disconnect();
    rowObserver = new observerCtor(() => placeButton());
    rowObserver.observe(row, { childList: true });
    rowObserved = row;
  }

  /** The row is Vue's: it may re-render its children. First child, always. */
  function placeButton() {
    if (destroyed || !shown) return;
    const row = doc.getElementById(ROW_ID);
    if (!row) {
      rowObserver?.disconnect();
      rowObserved = null;
      observeBody();
      return;
    }
    bodyObserver?.disconnect();
    bodyObserver = null;
    if (row.children?.[0] !== button) row.prepend(button);
    observeRow(row);
  }

  function show() {
    shown = true;
    button.hidden = false;
    placeButton();
    if (!doc.getElementById(ROW_ID)) observeBody();
  }

  function removeButton() {
    stopObservers();
    button.remove();
  }

  function stopObservers() {
    rowObserver?.disconnect();
    rowObserver = null;
    rowObserved = null;
    bodyObserver?.disconnect();
    bodyObserver = null;
  }

  // ── Lifecycle ───────────────────────────────
  button.addEventListener('click', onButtonClick);
  doc.addEventListener?.('pointerdown', onOutsidePointer, true);
  doc.addEventListener?.('keydown', onDocumentKey, true);

  const ready = (async () => {
    let info = null;
    try {
      info = await api.me();
    } catch (error) {
      if (!destroyed)
        warn('[Capture] availability unknown:', error?.name ?? 'error');
      return;
    }
    if (destroyed) return;
    if (info?.capture === true) show();
    else button.hidden = true;
  })();

  function destroy() {
    if (destroyed) return;
    destroyed = true;
    pollActive = false;
    if (pollTimer !== null) timers.clearTimeout(pollTimer);
    pollTimer = null;
    if (closeTimer !== null) timers.clearTimeout(closeTimer);
    closeTimer = null;
    abortController?.abort?.();
    abortController = null;
    stopObservers();
    button.removeEventListener('click', onButtonClick);
    doc.removeEventListener?.('pointerdown', onOutsidePointer, true);
    doc.removeEventListener?.('keydown', onDocumentKey, true);
    button.remove();
    popover?.remove();
    popover = null;
    shown = false;
  }

  return { destroy, ready, button, element: button };
}
