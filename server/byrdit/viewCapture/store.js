// Byrd-IT: view captures waiting for the Hermes relay on S3.
//
//   <root>/<id>/image.jpg       the JPEG exactly as received (max 6 MiB)
//   <root>/<id>/meta.json       what to say about it (schema gev-capture/1)
//   <root>/<id>/state.queued    written LAST; content = created_ms
//   <root>/<id>/state.sending   the relay's claim (mv state.queued state.sending)
//   <root>/<id>/state.expired   the server's expiry (mv state.queued state.expired)
//   <root>/<id>/result.json     the relay's answer: sent | failed
//   <root>/.relay-heartbeat     touched by the relay on every run (even idle)
//
// <root> is OUTSIDE the git checkout (GEV_CAPTURE_DIR, default
// ~/gev-data/captures) so a deploy never touches it. This module only stores
// files: it never contacts Hermes, Telegram or anything else.
//
// Every write is atomic (temp file in the same directory, fsync, rename), and
// state.queued is the last file written: a capture directory without it is one
// a crash left behind, never one the relay could pick up half-written.
//
// The relay and this server share the directory, not a lock. rename(2) is
// atomic, so exactly one of them wins a claim/expiry race; the loser re-reads.

import {
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  statSync,
  writeSync,
} from 'node:fs';
import { randomBytes } from 'node:crypto';
import { homedir } from 'node:os';
import path from 'node:path';
import { LibraryError } from '../planLibrary/store.js';

export const CAPTURE_DIR_ENV = 'GEV_CAPTURE_DIR';
export const SCHEMA = 'gev-capture/1';

export const IMAGE_FILE = 'image.jpg';
export const META_FILE = 'meta.json';
export const STATE_QUEUED = 'state.queued';
export const STATE_SENDING = 'state.sending';
export const STATE_EXPIRED = 'state.expired';
export const RESULT_FILE = 'result.json';
export const RELAY_HEARTBEAT = '.relay-heartbeat';

/** Longest accepted image, decoded. */
export const MAX_IMAGE_BYTES = 6 * 1024 * 1024;
/** Longest accepted note (longer is cut, never refused). */
export const MAX_NOTE = 280;
/** Largest context object accepted, as JSON. */
export const MAX_CONTEXT_BYTES = 32 * 1024;
/** A capture still queued after this long never reached the relay. */
export const QUEUE_TIMEOUT_MS = 60_000;
/** A capture stuck in state.sending after this long: the relay died. */
export const SENDING_TIMEOUT_MS = 120_000;
/** The relay is alive when its heartbeat is younger than this. */
export const HEARTBEAT_STALE_MS = 30_000;
/** Per-user POST spacing and window budget. */
export const RATE_MIN_INTERVAL_MS = 3_000;
export const RATE_WINDOW_MS = 600_000;
export const RATE_MAX_IN_WINDOW = 20;

export const CAPTURE_ID = /^[0-9]{8}T[0-9]{6}Z-[0-9a-f]{8}$/;

const MAX_ID_LABEL = 200;
const MAX_SHOWN = 20;
const MAX_SHOWN_SOURCE = 60;
const MAX_SHOWN_TITLE = 60;
const MAX_SHOWN_TEXT = 300;
const MAX_LIST = 80;
const MAX_URL = 2048;
const MAX_LOCALE = 40;
const MAX_CAPTURED_AT = 40;
const MAX_VIEWPORT = 100_000;
const MAX_DPR = 10;
const MAX_REASON = 200;

/** Capture root: an absolute GEV_CAPTURE_DIR, else ~/gev-data/captures. */
export function defaultRoot(env = process.env) {
  const set = env?.[CAPTURE_DIR_ENV];
  return set && path.isAbsolute(set)
    ? set
    : path.join(homedir(), 'gev-data', 'captures');
}

/** `YYYYMMDDTHHMMSSZ-xxxxxxxx`, UTC, 8 lowercase hex. */
export function newCaptureId(ms = Date.now(), random = randomBytes) {
  const stamp = new Date(ms)
    .toISOString()
    .replace(/[-:]/g, '')
    .replace(/\.\d{3}Z$/, 'Z');
  return `${stamp}-${random(4).toString('hex')}`;
}

/** @param {unknown} id */
export function isCaptureId(id) {
  return typeof id === 'string' && CAPTURE_ID.test(id);
}

function atomicWrite(file, data) {
  mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  const fd = openSync(tmp, 'w', 0o600);
  try {
    writeSync(fd, data);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  renameSync(tmp, file);
  try {
    const dirFd = openSync(path.dirname(file), 'r');
    try {
      fsyncSync(dirFd);
    } finally {
      closeSync(dirFd);
    }
  } catch {
    // Directory fsync is best effort (not supported everywhere).
  }
}

function statOrNull(file) {
  try {
    return statSync(file);
  } catch {
    return null;
  }
}

function readJsonOrNull(file) {
  let text;
  try {
    text = readFileSync(file, 'utf8');
  } catch {
    return null;
  }
  try {
    const value = JSON.parse(text);
    return value && typeof value === 'object' && !Array.isArray(value)
      ? value
      : null;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Context sanitiser (CONTRACT §4)
//
// GENERIC by design: nothing here knows about splats, COLMAP, cameras or any
// particular layer. Whatever a module describes about itself is kept as
// strings and numbers; everything unknown is dropped, and nothing malformed is
// ever an error.

/** Control (Cc) and format (Cf, zero-width and bidi) characters are removed. */
const CONTROL_AND_FORMAT = /[\p{Cc}\p{Cf}]/gu;
const WHITESPACE = /\s+/gu;

/** Cap by code point, so a surrogate pair is never cut in half. */
function capChars(value, max) {
  if (value.length <= max) return value;
  return Array.from(value).slice(0, max).join('');
}

/** A cleaned string, or null when the value is not a string. */
/**
 * Hermes turns any `MEDIA:<path or url>` in an outgoing message into an
 * attachment. Text from the browser goes into that message, so the tag word
 * is defused here (and again by the relay): only the relay's own last line
 * may attach a file.
 */
const MEDIA_TAG = /media\s*:/giu;

function cleanText(raw, max, { defuseMedia = true } = {}) {
  if (typeof raw !== 'string') return null;
  // Collapse whitespace FIRST (a newline is whitespace before it is a control
  // character, so "a\nb" becomes "a b", not "ab"), then drop what is left of
  // the control and format characters, then trim and cap.
  let cleaned = raw
    .replace(WHITESPACE, ' ')
    .replace(CONTROL_AND_FORMAT, '')
    .trim();
  if (defuseMedia) cleaned = cleaned.replace(MEDIA_TAG, 'media -');
  return capChars(cleaned, max);
}

function cleanNumber(raw, min, max) {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) return null;
  let value = raw;
  if (min !== undefined && value < min) value = min;
  if (max !== undefined && value > max) value = max;
  return value;
}

function cleanInteger(raw, min, max) {
  const value = cleanNumber(raw, min, max);
  return value === null ? null : Math.round(value);
}

function isPlainObject(raw) {
  return Boolean(raw) && typeof raw === 'object' && !Array.isArray(raw);
}

function cleanShareUrl(raw) {
  // Cap generously, then refuse anything still too long: a truncated URL is a
  // different page, so it must not be kept.
  const url = cleanText(raw, MAX_URL * 2, { defuseMedia: false });
  if (!url || url.length > MAX_URL) return null;
  // A link is kept byte for byte or not at all: one that carries a Hermes
  // MEDIA tag is refused rather than rewritten.
  if (/media\s*:/iu.test(url)) return null;
  if (!url.startsWith('https://') && !url.startsWith('http://')) return null;
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
      return null;
    }
    // A link with a user name or password in it is refused outright: the
    // link goes into the Telegram message, and credentials never may.
    if (parsed.username || parsed.password) return null;
    return url;
  } catch {
    return null;
  }
}

function cleanPage(raw) {
  if (!isPlainObject(raw)) return null;
  const viewport = isPlainObject(raw.viewport)
    ? {
        w: cleanInteger(raw.viewport.w, 0, MAX_VIEWPORT),
        h: cleanInteger(raw.viewport.h, 0, MAX_VIEWPORT),
      }
    : null;
  return {
    share_url: cleanShareUrl(raw.share_url),
    locale: cleanText(raw.locale, MAX_LOCALE),
    viewport,
    dpr: cleanNumber(raw.dpr, 0, MAX_DPR),
    layout:
      raw.layout === 'phone' || raw.layout === 'desktop' ? raw.layout : null,
  };
}

function cleanCamera(raw) {
  if (!isPlainObject(raw)) return null;
  return {
    lat: cleanNumber(raw.lat, -90, 90),
    lon: cleanNumber(raw.lon, -180, 180),
    height_m: cleanNumber(raw.height_m),
    heading_deg: cleanNumber(raw.heading_deg, 0, 360),
    pitch_deg: cleanNumber(raw.pitch_deg, -90, 90),
  };
}

function cleanBasemap(raw) {
  if (!isPlainObject(raw)) return null;
  return {
    id: cleanText(raw.id, MAX_ID_LABEL),
    label: cleanText(raw.label, MAX_ID_LABEL),
  };
}

/** [{ id, label }] — entries without a usable id are dropped. */
function cleanNamedList(raw) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  for (const entry of raw.slice(0, MAX_LIST)) {
    if (!isPlainObject(entry)) continue;
    const id = cleanText(entry.id, MAX_ID_LABEL);
    if (!id) continue;
    out.push({ id, label: cleanText(entry.label, MAX_ID_LABEL) ?? '' });
  }
  return out;
}

/** [{ source, title, text }] — the free-form "what is on screen" lines. */
function cleanShown(raw) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  for (const entry of raw.slice(0, MAX_SHOWN)) {
    if (!isPlainObject(entry)) continue;
    const source = cleanText(entry.source, MAX_SHOWN_SOURCE);
    if (!source) continue;
    const title = cleanText(entry.title, MAX_SHOWN_TITLE) ?? '';
    const text = cleanText(entry.text, MAX_SHOWN_TEXT) ?? '';
    if (!title && !text) continue;
    out.push({ source, title, text });
  }
  return out;
}

/**
 * The sanitised context object (CONTRACT §4), or null when the input is not an
 * object at all. Never throws and never echoes anything it did not keep.
 * @param {unknown} input
 */
export function sanitizeCaptureContext(input) {
  if (!isPlainObject(input)) return null;
  return {
    schema: SCHEMA,
    captured_at: cleanText(input.captured_at, MAX_CAPTURED_AT),
    page: cleanPage(input.page),
    camera: cleanCamera(input.camera),
    basemap: cleanBasemap(input.basemap),
    layers_on: cleanNamedList(input.layers_on),
    overlays_on: cleanNamedList(input.overlays_on),
    shown: cleanShown(input.shown),
  };
}

/**
 * The capture note: undefined/null become "", anything that is not a string is
 * refused (CONTRACT §3 `bad-note`), and a string is cleaned like every other
 * text (control chars out, whitespace collapsed) and cut at 280 chars — a long
 * note is shortened, never refused.
 * @param {unknown} raw
 * @returns {string}
 */
export function sanitizeCaptureNote(raw) {
  if (raw === undefined || raw === null) return '';
  if (typeof raw !== 'string') {
    throw new LibraryError('bad-note', 'The capture note must be text', 400);
  }
  return cleanText(raw, MAX_NOTE) ?? '';
}

/** A relay-written reason, kept short and printable. */
function cleanReason(raw) {
  const reason = cleanText(raw, MAX_REASON);
  return reason || null;
}

/**
 * @param {{
 *   root?: string, now?: () => number, newId?: (ms: number) => string,
 *   queueTimeoutMs?: number, sendingTimeoutMs?: number,
 *   heartbeatStaleMs?: number, minIntervalMs?: number,
 *   rateWindowMs?: number, maxPerWindow?: number,
 * }} [options]
 */
export function createStore({
  root = defaultRoot(),
  now = () => Date.now(),
  newId = (ms) => newCaptureId(ms),
  queueTimeoutMs = QUEUE_TIMEOUT_MS,
  sendingTimeoutMs = SENDING_TIMEOUT_MS,
  heartbeatStaleMs = HEARTBEAT_STALE_MS,
  minIntervalMs = RATE_MIN_INTERVAL_MS,
  rateWindowMs = RATE_WINDOW_MS,
  maxPerWindow = RATE_MAX_IN_WINDOW,
} = {}) {
  const base = path.resolve(root);
  const heartbeatFile = path.join(base, RELAY_HEARTBEAT);
  /** user -> [accepted POST timestamps], oldest first. In memory only. */
  const posted = new Map();

  function captureDir(id) {
    if (!isCaptureId(id)) {
      throw new LibraryError('bad-id', 'The capture id is malformed', 400);
    }
    return path.join(base, id);
  }

  function ageSeconds(file) {
    const stat = statOrNull(file);
    if (!stat) return null;
    return Math.max(0, (now() - stat.mtimeMs) / 1000);
  }

  /** Create an id no capture directory uses yet (64 random bits, still checked). */
  function allocateId(ms) {
    let id = newId(ms);
    for (let attempt = 0; existsSync(captureDir(id)); attempt += 1) {
      if (attempt >= 8) {
        throw new LibraryError('internal', 'No free capture id', 500);
      }
      id = newId(ms);
    }
    return id;
  }

  function statusOf(id, { allowExpire = true } = {}) {
    const dir = captureDir(id);
    if (!statOrNull(dir)) {
      throw new LibraryError('not-found', 'No such capture', 404);
    }
    const meta = readJsonOrNull(path.join(dir, META_FILE));
    const createdMs =
      meta && Number.isFinite(meta.created_ms) ? meta.created_ms : null;
    const stateAge = (file) => {
      const age = ageSeconds(file);
      return age === null ? null : Math.round(age);
    };
    // age_s: how old the capture is. From meta.created_ms when it is readable,
    // else from a state file a crash left behind, else 0.
    let ageS = null;
    if (createdMs !== null) {
      ageS = Math.max(0, Math.round((now() - createdMs) / 1000));
    }
    if (ageS === null) {
      for (const file of [STATE_SENDING, STATE_QUEUED, STATE_EXPIRED]) {
        const age = stateAge(path.join(dir, file));
        if (age !== null) {
          ageS = age;
          break;
        }
      }
    }
    if (ageS === null) ageS = 0;

    const result = readJsonOrNull(path.join(dir, RESULT_FILE));
    if (result) {
      if (result.state === 'sent') {
        const messageId =
          typeof result.message_id === 'number' ||
          typeof result.message_id === 'string'
            ? result.message_id
            : null;
        return { id, state: 'sent', message_id: messageId, age_s: ageS };
      }
      if (result.state === 'failed') {
        return {
          id,
          state: 'failed',
          reason: cleanReason(result.reason) ?? 'failed',
          age_s: ageS,
        };
      }
    }

    const sending = stateAge(path.join(dir, STATE_SENDING));
    if (sending !== null) {
      // rename(2) keeps the queued file's mtime, so unless the relay stamps
      // its claim time, state.sending looks as old as the capture. Stopped
      // therefore also needs the capture to be older than the whole queue
      // window plus the send window: a claim made at the last queued second
      // still gets its full 120 s before it is called stopped.
      const sinceCreated =
        createdMs === null ? null : (now() - createdMs) / 1000;
      const stopped =
        sending > sendingTimeoutMs / 1000 &&
        (sinceCreated === null ||
          sinceCreated > (queueTimeoutMs + sendingTimeoutMs) / 1000);
      return stopped
        ? { id, state: 'failed', reason: 'relay-stopped', age_s: ageS }
        : { id, state: 'sending', age_s: ageS };
    }

    const queued = stateAge(path.join(dir, STATE_QUEUED));
    if (queued !== null) {
      if (queued > queueTimeoutMs / 1000) {
        try {
          renameSync(
            path.join(dir, STATE_QUEUED),
            path.join(dir, STATE_EXPIRED),
          );
        } catch (error) {
          // The relay claimed it (or a sibling reader expired it) first: our
          // rename lost, so answer from what the directory says now.
          if (error?.code !== 'ENOENT' || !allowExpire) throw error;
          return statusOf(id, { allowExpire: false });
        }
        return { id, state: 'failed', reason: 'relay-timeout', age_s: ageS };
      }
      return { id, state: 'queued', age_s: ageS };
    }

    if (statOrNull(path.join(dir, STATE_EXPIRED))) {
      return { id, state: 'failed', reason: 'relay-timeout', age_s: ageS };
    }
    // A directory with image/meta but no state file at all: a write that never
    // finished. It is not a capture (nothing can ever be sent), so 404.
    throw new LibraryError('not-found', 'No such capture', 404);
  }

  return {
    root: base,

    /** { alive, age_s }: the relay's heartbeat is younger than the threshold. */
    relayStatus() {
      const stat = statOrNull(heartbeatFile);
      if (!stat) return { alive: false, age_s: null };
      const age = Math.max(0, (now() - stat.mtimeMs) / 1000);
      return { alive: age < heartbeatStaleMs / 1000, age_s: Math.round(age) };
    },

    /**
     * The in-memory per-user POST budget. Throws 429 when the last accepted
     * post is younger than minIntervalMs, or when maxPerWindow posts were
     * accepted inside rateWindowMs.
     */
    admitPost(user) {
      const at = now();
      const recent = (posted.get(user) ?? []).filter(
        (time) => at - time <= rateWindowMs,
      );
      if (recent.length && at - recent[recent.length - 1] < minIntervalMs) {
        throw new LibraryError(
          'rate-limited',
          'Slow down: wait a few seconds between captures',
          429,
        );
      }
      if (recent.length >= maxPerWindow) {
        throw new LibraryError(
          'rate-limited',
          'Too many captures: try again later',
          429,
        );
      }
      recent.push(at);
      posted.set(user, recent);
    },

    /** Write image, meta, then state.queued LAST. Returns the capture id. */
    create({ user, note = '', context = null, image }) {
      const ms = now();
      const id = allocateId(ms);
      const dir = captureDir(id);
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      atomicWrite(path.join(dir, IMAGE_FILE), image);
      const meta = {
        schema: SCHEMA,
        id,
        created_at: new Date(ms).toISOString(),
        created_ms: ms,
        user,
        note,
        context,
        image: IMAGE_FILE,
        image_bytes: image.length,
      };
      atomicWrite(path.join(dir, META_FILE), JSON.stringify(meta, null, 1));
      atomicWrite(path.join(dir, STATE_QUEUED), String(ms));
      return { id, meta };
    },

    /** The public status of one capture (CONTRACT §3). */
    status(id) {
      return statusOf(id);
    },
  };
}
