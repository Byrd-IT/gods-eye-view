// Byrd-IT: saved trips on disk (the GEV "saved trips" half).
//
//   <root>/<id>/meta.json      id, name, owner, created, updated, bytes,
//                              format, onAtLoad, meta (optional)
//   <root>/<id>/content        the file bytes exactly as uploaded
//   <root>/trash/<id>/...      deleted trips, moved here (never unlinked)
//
// <root> is OUTSIDE the git checkout (GEV_TRIPS_DIR, default ~/gev-data/trips)
// so a deploy never touches it and a backup job can copy it. Every function
// re-checks the id against a strict pattern, so no argument can leave <root>:
// the client never supplies a path part, only an id this store generated.
// Writes are atomic (temp file in the same directory, fsync, rename).
//
// Visibility: a trip is its owner's, plus the names in its `sharedWith` list
// (logins from <root>/users.json, names only). Listing returns the caller's
// own trips and the ones shared with them; opening one is the same rule; the
// admin (and a trusted QA viewer, `qa`) may read across owners and never
// write. Only the owner may rename,
// replace, delete or change `sharedWith`; a recipient is view only and may
// save a linked copy of their own (`copiedFrom`). The owner is the caller's
// identity ('local' when GEV is opened by direct LAN address, where the proxy
// sets no login header); 'local' sees only 'local' trips and cannot share.

import {
  closeSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeSync,
} from 'node:fs';
import { randomBytes } from 'node:crypto';
import { homedir } from 'node:os';
import path from 'node:path';
import { cleanUserName } from '../planLibrary/identity.js';

export const TRIPS_DIR_ENV = 'GEV_TRIPS_DIR';
/** Largest stored file, in bytes (one trip). */
export const MAX_TRIP_BYTES = 5 * 1024 * 1024;
/** Most live trips in the store, all users together. */
export const MAX_TRIPS = 500;
/** Largest trip name, in characters. */
export const MAX_NAME = 120;
/** Largest free-form planner `meta` object, serialised, in bytes. */
export const MAX_META_BYTES = 16 * 1024;
/** The formats a trip may be stored in. */
export const FORMATS = Object.freeze(['geojson', 'kml', 'gpx', 'kmz']);
/** The owner of a trip saved without a proxy login (direct LAN address). */
export const LOCAL_OWNER = 'local';

const TRIP_ID = /^tr_[0-9a-f]{16}$/;
const USER = /^[a-z0-9][a-z0-9_-]{0,31}$/;
const BASE64 = /^[A-Za-z0-9+/]*={0,2}$/;
const SWEEP_MS = 3_600_000;

export class TripError extends Error {
  constructor(code, message, status = 400) {
    super(message);
    this.name = 'TripError';
    this.code = code;
    this.status = status;
  }
}

export function defaultRoot(env = process.env) {
  const set = env?.[TRIPS_DIR_ENV];
  return set && path.isAbsolute(set)
    ? set
    : path.join(homedir(), 'gev-data', 'trips');
}

/**
 * The login names a trip may be shared with: a names-only JSON array in
 * <root>/users.json. A missing or unreadable file is an empty list (nothing
 * can be shared until the owner writes it); entries that are not a valid
 * login name are ignored, never repaired.
 * @param {string} [root]
 * @returns {string[]}
 */
export function knownUsers(root = defaultRoot()) {
  let value;
  try {
    value = JSON.parse(
      readFileSync(path.join(path.resolve(root), 'users.json'), 'utf8'),
    );
  } catch {
    return [];
  }
  if (!Array.isArray(value)) return [];
  const out = [];
  for (const entry of value) {
    const name = cleanUserName(entry);
    if (name && !out.includes(name)) out.push(name);
  }
  return out.sort();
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

function readJson(file) {
  try {
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch (error) {
    if (error?.code === 'ENOENT') return null;
    throw error;
  }
}

/** A trip name: trimmed, 1..MAX_NAME characters, no control characters. */
export function cleanName(raw, { required = true } = {}) {
  const name = typeof raw === 'string' ? raw.trim() : '';
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f]/.test(name)) {
    throw new TripError('bad-name', 'The trip name has control characters');
  }
  if (!name) {
    if (required) throw new TripError('name-required', 'A trip needs a name');
    return '';
  }
  if (name.length > MAX_NAME) {
    throw new TripError(
      'bad-name',
      `The trip name is longer than ${MAX_NAME} characters`,
    );
  }
  return name;
}

/** A stored owner name; never repaired, never invented. */
function checkOwner(owner) {
  if (owner === LOCAL_OWNER) return LOCAL_OWNER;
  if (typeof owner !== 'string' || !USER.test(owner)) {
    throw new TripError('bad-user', 'Bad user name', 400);
  }
  return owner;
}

function checkFormat(raw) {
  if (typeof raw !== 'string' || !FORMATS.includes(raw)) {
    throw new TripError(
      'bad-format',
      `The format must be one of ${FORMATS.join(', ')}`,
    );
  }
  return raw;
}

/**
 * The stored bytes of a trip, from the content the client sent, and a check of
 * what the format promises: GeoJSON must parse, and KMZ travels as base64
 * because the request body is JSON.
 * @param {string} format
 * @param {unknown} content
 * @returns {Buffer}
 */
function contentBytes(format, content) {
  if (typeof content !== 'string' || !content.length) {
    throw new TripError('bad-content', 'The trip has no content');
  }
  if (format === 'kmz') {
    const body = content.replace(/\s+/g, '');
    if (!body.length || !BASE64.test(body)) {
      throw new TripError('bad-content', 'A KMZ trip must be base64 text');
    }
    const bytes = Buffer.from(body, 'base64');
    if (!bytes.length) {
      throw new TripError('bad-content', 'A KMZ trip must be base64 text');
    }
    return bytes;
  }
  const bytes = Buffer.from(content, 'utf8');
  if (format === 'geojson') {
    let parsed;
    try {
      parsed = JSON.parse(content);
    } catch {
      throw new TripError('bad-content', 'A GeoJSON trip must be valid JSON');
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new TripError(
        'bad-content',
        'A GeoJSON trip must be a JSON object',
      );
    }
  }
  return bytes;
}

function checkBytes(bytes, limit = MAX_TRIP_BYTES) {
  if (bytes.length > limit) {
    throw new TripError(
      'too-large',
      `A trip may be at most ${limit / 1024 / 1024} MB`,
      413,
    );
  }
  if (!bytes.length) {
    throw new TripError('bad-content', 'The trip has no content');
  }
}

/** The optional planner inputs: a plain JSON object of bounded size. */
export function cleanMeta(raw) {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    throw new TripError('bad-meta', 'The trip meta must be an object');
  }
  let text;
  try {
    text = JSON.stringify(raw);
  } catch {
    throw new TripError('bad-meta', 'The trip meta is not JSON');
  }
  if (text === undefined || text === 'null') {
    throw new TripError('bad-meta', 'The trip meta is not JSON');
  }
  if (Buffer.byteLength(text) > MAX_META_BYTES) {
    throw new TripError(
      'bad-meta',
      `The trip meta is larger than ${MAX_META_BYTES} bytes`,
    );
  }
  // Round-trip so the stored value is exactly what a reader parses back.
  return JSON.parse(text);
}

/** The content extension a format is stored under (informational only). */
export function extensionOf(format) {
  return format;
}

export function createStore({
  root = defaultRoot(),
  now = () => Date.now(),
  newId = () => `tr_${randomBytes(8).toString('hex')}`,
  limits = {},
} = {}) {
  const base = path.resolve(root);
  const trashBase = path.join(base, 'trash');
  const maxTrips = limits.maxTrips ?? MAX_TRIPS;
  const maxBytes = limits.maxBytes ?? MAX_TRIP_BYTES;

  function tripDir(id) {
    if (typeof id !== 'string' || !TRIP_ID.test(id)) {
      throw new TripError('not-found', 'No such trip', 404);
    }
    return path.join(base, id);
  }
  function loadMeta(id) {
    const meta = readJson(path.join(tripDir(id), 'meta.json'));
    if (!meta) throw new TripError('not-found', 'No such trip', 404);
    return meta;
  }
  function saveMeta(id, meta) {
    atomicWrite(
      path.join(tripDir(id), 'meta.json'),
      JSON.stringify(meta, null, 1),
    );
  }
  function liveIds() {
    let names;
    try {
      names = readdirSync(base, { withFileTypes: true });
    } catch (error) {
      if (error?.code === 'ENOENT') return [];
      throw error;
    }
    return names
      .filter((entry) => entry.isDirectory() && TRIP_ID.test(entry.name))
      .map((entry) => entry.name)
      .sort();
  }

  /** A crashed write's temp files (older than an hour). */
  function sweepTmp() {
    const cutoff = Date.now() - SWEEP_MS; // file mtimes are real time
    for (const id of liveIds()) {
      let names = [];
      try {
        names = readdirSync(tripDir(id));
      } catch {
        continue;
      }
      for (const name of names) {
        if (!name.endsWith('.tmp')) continue;
        try {
          const file = path.join(tripDir(id), name);
          if (statSync(file).mtimeMs < cutoff) rmSync(file, { force: true });
        } catch {
          // removed meanwhile
        }
      }
    }
  }

  /** Free 64 random bits, never over an existing trip's directory. */
  function freshId() {
    let id = newId();
    for (let i = 0; !TRIP_ID.test(id) || liveIds().includes(id); i += 1) {
      if (i >= 8) throw new TripError('internal', 'No free trip id', 500);
      id = newId();
    }
    return id;
  }

  function writeRecord(id, record, bytes) {
    atomicWrite(
      path.join(tripDir(id), 'meta.json'),
      JSON.stringify(record, null, 1),
    );
    if (bytes) atomicWrite(path.join(tripDir(id), 'content'), bytes);
  }

  /** Names a trip may be shared with, checked against users.json. */
  function cleanSharedWith(raw, owner) {
    if (raw === undefined) return undefined;
    if (!Array.isArray(raw)) {
      throw new TripError('bad-share', 'Shared-with must be a list of names');
    }
    if (owner === LOCAL_OWNER) {
      throw new TripError(
        'no-share',
        'A trip saved without a login cannot be shared',
      );
    }
    const allowed = knownUsers(base);
    const out = [];
    for (const entry of raw) {
      const name = cleanUserName(entry);
      // A malformed name is refused, never repaired: repairing it would map
      // two different people onto one share.
      if (!name) throw new TripError('bad-share', 'Bad user name');
      if (name === owner) {
        throw new TripError('bad-share', 'A trip is already yours');
      }
      if (name === LOCAL_OWNER || !allowed.includes(name)) {
        throw new TripError(
          'bad-share',
          'That name is not a login on this server',
          400,
        );
      }
      if (!out.includes(name)) out.push(name);
    }
    return out.sort();
  }

  /**
   * Whether a caller may open this trip (owner, a share, the admin, or a
   * trusted QA viewer). QA reads across owners and writes nothing.
   */
  function visible(record, who, admin, qa = false) {
    if (admin || qa) return true;
    if (record.owner === who) return true;
    return Array.isArray(record.sharedWith) && record.sharedWith.includes(who);
  }

  function canChange(owner, record) {
    if (record.owner !== owner) {
      throw new TripError(
        'forbidden',
        'Only the person who saved a trip can change it',
        403,
      );
    }
  }

  /** One record as a caller sees it: `shared` marks someone else's trip. */
  function view(record, who, admin, qa = false) {
    return record.owner === who || admin || qa
      ? record
      : { ...record, shared: true };
  }

  return {
    root: base,

    /** Every login name a trip may be shared with (names only). */
    users() {
      return knownUsers(base);
    },

    /**
     * The caller's own trips and the ones shared with them, newest update
     * first. `admin` with `scope: 'all'` reads across owners instead.
     */
    list(owner, { admin = false, qa = false, scope } = {}) {
      sweepTmp();
      const out = [];
      for (const id of liveIds()) {
        let record;
        try {
          record = loadMeta(id);
        } catch {
          continue;
        }
        if (scope === 'all') {
          if (!admin && !qa) continue;
          out.push(record);
        } else if (visible(record, owner, false, qa)) {
          out.push(view(record, owner, false, qa));
        }
      }
      return out.sort((a, b) => b.updated - a.updated);
    },

    count() {
      return liveIds().length;
    },

    /**
     * One trip: the record and its stored content. GeoJSON, KML and GPX come
     * back as text; KMZ comes back as base64, the way it was sent. A caller
     * with no claim on it sees exactly what a caller sees for a trip that is
     * not there.
     */
    get(owner, id, { admin = false, qa = false } = {}) {
      const record = loadMeta(id);
      if (!visible(record, owner, admin, qa)) {
        throw new TripError('not-found', 'No such trip', 404);
      }
      let bytes;
      try {
        bytes = readFileSync(path.join(tripDir(id), 'content'));
      } catch (error) {
        if (error?.code === 'ENOENT') {
          throw new TripError('not-found', 'No such trip', 404);
        }
        throw error;
      }
      return {
        record: view(record, owner, admin, qa),
        content:
          record.format === 'kmz'
            ? bytes.toString('base64')
            : bytes.toString('utf8'),
      };
    },

    create(owner, body) {
      const who = checkOwner(owner);
      const name = cleanName(body?.name);
      const format = checkFormat(body?.format);
      const bytes = contentBytes(format, body?.content);
      checkBytes(bytes, maxBytes);
      const meta = cleanMeta(body?.meta);
      const onAtLoad = body?.onAtLoad === true;
      const sharedWith = cleanSharedWith(body?.sharedWith, who) ?? [];
      if (liveIds().length >= maxTrips) {
        throw new TripError(
          'too-many',
          'Too many saved trips: delete some first',
          409,
        );
      }
      const id = freshId();
      const t = now();
      const record = {
        id,
        name,
        owner: who,
        created: t,
        updated: t,
        bytes: bytes.length,
        format,
        onAtLoad,
        sharedWith,
        ...(meta === undefined ? {} : { meta }),
      };
      mkdirSync(tripDir(id), { recursive: true, mode: 0o700 });
      writeRecord(id, record, bytes);
      return record;
    },

    /** Rename, replace the file, change the share list. Owner only. */
    update(owner, id, body, { admin = false, qa = false } = {}) {
      const who = checkOwner(owner);
      const record = loadMeta(id);
      if (!visible(record, who, admin, qa)) {
        throw new TripError('not-found', 'No such trip', 404);
      }
      // The admin reads across owners; nobody but the owner writes.
      canChange(who, record);
      const next = { ...record, updated: now() };
      let bytes;
      if (body?.name !== undefined) next.name = cleanName(body.name);
      if (body?.content !== undefined) {
        next.format = checkFormat(body?.format ?? record.format);
        bytes = contentBytes(next.format, body.content);
        checkBytes(bytes, maxBytes);
        next.bytes = bytes.length;
      } else if (body?.format !== undefined) {
        // A format with no content would relabel the bytes, not change them.
        throw new TripError(
          'bad-content',
          'Replacing the format needs the content',
        );
      }
      if (body?.sharedWith !== undefined) {
        next.sharedWith = cleanSharedWith(body.sharedWith, who) ?? [];
      }
      if (body?.meta !== undefined) {
        const meta = cleanMeta(body.meta);
        if (meta === undefined) delete next.meta;
        else next.meta = meta;
      }
      if (body?.onAtLoad !== undefined) next.onAtLoad = body.onAtLoad === true;
      writeRecord(id, next, bytes);
      return next;
    },

    /**
     * The recipient's own copy of a trip they may open: a new trip, owned by
     * them, carrying `copiedFrom`. The original is never altered.
     */
    copy(owner, id, { admin = false, qa = false } = {}) {
      const who = checkOwner(owner);
      const { record, content } = this.get(who, id, { admin, qa });
      // The admin reads across owners and writes nothing: a copy is a new
      // record, and only an owner or a recipient makes one.
      if (record.owner !== who) {
        const shared =
          Array.isArray(record.sharedWith) && record.sharedWith.includes(who);
        if (!shared) {
          throw new TripError(
            'forbidden',
            'Only a recipient can copy a trip',
            403,
          );
        }
      }
      const copiedFrom =
        record.copiedFrom?.tripId === undefined
          ? { tripId: record.id, owner: record.owner, name: record.name }
          : { ...record.copiedFrom };
      const copy = this.create(who, {
        name: record.name,
        format: record.format,
        content,
        ...(record.meta === undefined ? {} : { meta: record.meta }),
        onAtLoad: record.onAtLoad === true,
      });
      const updated = { ...copy, copiedFrom };
      saveMeta(copy.id, updated);
      return updated;
    },

    /** Soft delete: the whole trip directory moves under trash/, kept. */
    remove(owner, id, { admin = false, qa = false } = {}) {
      const who = checkOwner(owner);
      const record = loadMeta(id);
      if (!visible(record, who, admin, qa)) {
        throw new TripError('not-found', 'No such trip', 404);
      }
      canChange(who, record);
      const removed = { ...record, deletedAt: now(), deletedBy: who };
      // Record the removal first, then move: a crash leaves a trip that is
      // either live with a stale deletedAt or gone, never a half move.
      saveMeta(id, removed);
      const target = path.join(trashBase, id);
      mkdirSync(trashBase, { recursive: true, mode: 0o700 });
      renameSync(tripDir(id), target);
      return removed;
    },
  };
}
