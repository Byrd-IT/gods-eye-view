// Byrd-IT: the shared GEV boat list, on disk (card t_18bdc983).
//
//   <root>/list.json            the shared list { version: 1, boats: [...] }
//   <root>/selections/<u>.json  one user's ticks { mmsi: [...], updatedAt }
//
// <root> is OUTSIDE the git checkout (GEV_BOATS_DIR, default ~/gev-data/boats)
// so a deploy never touches it. It is created lazily on first use with mode
// 0700, and every write is atomic (temp file in the same directory, fsync,
// rename) with mode 0600.
//
// One record per MMSI, never two. Removing a boat is a SOFT delete
// (removedBy/removedAt): the record stays on disk so the admin still sees it,
// and adding that MMSI again re-activates the record with the new adder,
// pushing the old one onto `previous` (the last 10, oldest dropped).
//
// A user name arrives already validated by libraryIdentity(); 'local' (GEV
// opened by a direct LAN address, so the proxy sets no login header) is the one
// extra name allowed. Boat names are trimmed and stripped of control and format
// characters, capped at 64 code points: never refused for length.

import {
  closeSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  writeSync,
} from 'node:fs';
import { randomBytes } from 'node:crypto';
import { homedir } from 'node:os';
import path from 'node:path';

export const BOATS_DIR_ENV = 'GEV_BOATS_DIR';
export const LIST_FILE = 'list.json';
export const SELECTION_DIR = 'selections';
/** The boats the list starts with, once (when list.json does not exist). */
export const SEED_BOATS = Object.freeze([
  { mmsi: '369112000', name: 'Annie Girl' },
  { mmsi: '367162710', name: 'Lady D' },
  { mmsi: '303421000', name: 'Sea Pearl' },
]);
export const SEED_USER = 'seed';
/** The caller of a request without a proxy login (direct LAN address). */
export const LOCAL_USER = 'local';
/** Most live boats in the shared list. */
export const MAX_ACTIVE_BOATS = 500;
/** Most MMSI a selection (or one bulk add) may carry. */
export const MAX_SELECTION = 50;
export const MAX_BULK = 50;
/** Longest boat name kept, in code points. */
export const MAX_BOAT_NAME = 64;
/** How many removed records one MMSI keeps in `previous`. */
export const MAX_PREVIOUS = 10;

const MMSI = /^\d{9}$/;
const USER = /^[a-z0-9][a-z0-9_-]{0,31}$/;
/** Control (Cc) and format (Cf: zero-width and bidi) characters are dropped. */
const CONTROL_AND_FORMAT = /[\p{Cc}\p{Cf}]/gu;
const WHITESPACE = /\s+/gu;

export class BoatsError extends Error {
  constructor(code, message, status = 400) {
    super(message);
    this.name = 'BoatsError';
    this.code = code;
    this.status = status;
  }
}

/** Boat store root: an absolute GEV_BOATS_DIR, else ~/gev-data/boats. */
export function defaultRoot(env = process.env) {
  const set = env?.[BOATS_DIR_ENV];
  return set && path.isAbsolute(set)
    ? set
    : path.join(homedir(), 'gev-data', 'boats');
}

/**
 * A 9-digit MMSI as a string, or null. Never repaired: '00369112000' and
 * '36911200' are not the vessel '369112000'.
 * @param {unknown} raw
 * @returns {string|null}
 */
export function cleanMmsi(raw) {
  const text =
    typeof raw === 'number' && Number.isInteger(raw) ? String(raw) : raw;
  return typeof text === 'string' && MMSI.test(text) ? text : null;
}

/**
 * A boat name: whitespace collapsed, control and format characters dropped,
 * trimmed, capped at MAX_BOAT_NAME code points (a surrogate pair is never cut
 * in half). Null for anything that is not a non-empty string.
 * @param {unknown} raw
 * @returns {string|null}
 */
export function cleanBoatName(raw) {
  if (typeof raw !== 'string') return null;
  const name = raw
    .replace(WHITESPACE, ' ')
    .replace(CONTROL_AND_FORMAT, '')
    .trim();
  if (!name) return null;
  const chars = Array.from(name);
  return chars.length > MAX_BOAT_NAME
    ? chars.slice(0, MAX_BOAT_NAME).join('')
    : name;
}

/**
 * A user name already validated by libraryIdentity(), plus 'local'.
 * @param {unknown} user
 */
function checkUser(user) {
  if (user === LOCAL_USER) return LOCAL_USER;
  if (typeof user !== 'string' || !USER.test(user)) {
    throw new BoatsError('bad-user', 'Bad user name', 400);
  }
  return user;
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

function readJsonOrNull(file) {
  let text;
  try {
    text = readFileSync(file, 'utf8');
  } catch (error) {
    if (error?.code === 'ENOENT') return null;
    throw error;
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

/**
 * @param {{ root?: string, now?: () => number }} [options]
 */
export function createStore({
  root = defaultRoot(),
  now = () => Date.now(),
} = {}) {
  const listFile = path.join(root, LIST_FILE);
  const selections = path.join(root, SELECTION_DIR);

  const stamp = () => new Date(now()).toISOString();

  /** The list on disk, seeding it once when the file does not exist. */
  function readList() {
    const data = readJsonOrNull(listFile);
    if (data === null) {
      const seeded = {
        version: 1,
        boats: SEED_BOATS.map((boat) => ({
          mmsi: boat.mmsi,
          name: boat.name,
          addedBy: SEED_USER,
          addedAt: stamp(),
        })),
      };
      writeList(seeded);
      return seeded;
    }
    if (!Array.isArray(data.boats)) {
      throw new BoatsError(
        'store-unreadable',
        'The boat list could not be read',
        500,
      );
    }
    return data;
  }

  function writeList(data) {
    atomicWrite(listFile, `${JSON.stringify(data, null, 2)}\n`);
  }

  const isActive = (boat) => !boat.removedAt;
  const activeBoats = (data) => data.boats.filter(isActive);

  /**
   * Only the adder or the admin may remove a boat; a seed boat is the
   * admin's alone (nobody added it).
   */
  function canRemove(boat, user, admin) {
    if (admin) return true;
    if (boat.addedBy === SEED_USER) return false;
    return boat.addedBy === user;
  }

  function publicBoat(boat, user, admin) {
    return {
      mmsi: boat.mmsi,
      name: boat.name,
      addedBy: boat.addedBy,
      addedAt: boat.addedAt,
      canRemove: canRemove(boat, user, admin),
    };
  }

  /** The caller's ticks, never repaired: only 9-digit strings are kept. */
  function selection(user) {
    const who = checkUser(user);
    const data = readJsonOrNull(path.join(selections, `${who}.json`));
    const list = Array.isArray(data?.mmsi) ? data.mmsi : [];
    const mmsi = [];
    for (const entry of list) {
      const value = cleanMmsi(entry);
      if (value && !mmsi.includes(value)) mmsi.push(value);
    }
    return {
      mmsi,
      updatedAt: typeof data?.updatedAt === 'string' ? data.updatedAt : null,
    };
  }

  function writeSelection(user, mmsi) {
    const file = path.join(selections, `${checkUser(user)}.json`);
    atomicWrite(file, `${JSON.stringify({ mmsi, updatedAt: stamp() })}\n`);
  }

  function list(user, { admin = false, removed = false } = {}) {
    const data = readList();
    const active = activeBoats(data);
    const activeMmsi = new Set(active.map((boat) => boat.mmsi));
    const out = {
      boats: active.map((boat) => publicBoat(boat, user, admin)),
      selected: selection(user).mmsi.filter((mmsi) => activeMmsi.has(mmsi)),
    };
    if (admin && removed) {
      out.removed = data.boats
        .filter((boat) => !isActive(boat))
        .map((boat) => ({
          mmsi: boat.mmsi,
          name: boat.name,
          addedBy: boat.addedBy,
          addedAt: boat.addedAt,
          removedBy: boat.removedBy ?? null,
          removedAt: boat.removedAt ?? null,
        }));
    }
    return out;
  }

  /**
   * Add one boat. An active duplicate answers { existed: true }; a removed
   * MMSI is re-activated by the new adder, its old record kept in
   * `previous`.
   * @returns {{ boat: object, existed: boolean }}
   */
  function add(user, body = {}, { admin = false } = {}) {
    const who = checkUser(user);
    const mmsi = cleanMmsi(body?.mmsi);
    if (!mmsi) {
      throw new BoatsError('bad-mmsi', 'mmsi must be a 9-digit number', 400);
    }
    const data = readList();
    const existing = data.boats.find((boat) => boat.mmsi === mmsi);
    if (existing && isActive(existing)) {
      return { boat: publicBoat(existing, who, admin), existed: true };
    }
    if (activeBoats(data).length >= MAX_ACTIVE_BOATS) {
      throw new BoatsError('list-full', 'The boat list is full', 409);
    }
    const name = cleanBoatName(body?.name) ?? existing?.name ?? mmsi;
    let previous = existing?.previous;
    if (Array.isArray(previous) && previous.length > MAX_PREVIOUS) {
      previous = previous.slice(-MAX_PREVIOUS);
    }
    const record = { mmsi, name, addedBy: who, addedAt: stamp() };
    if (existing) {
      const old = { ...existing };
      delete old.previous;
      record.previous = [...(previous ?? []), old].slice(-MAX_PREVIOUS);
    } else if (Array.isArray(previous) && previous.length) {
      record.previous = previous;
    }
    data.boats = existing
      ? data.boats.map((boat) => (boat === existing ? record : boat))
      : [...data.boats, record];
    writeList(data);
    return { boat: publicBoat(record, who, admin), existed: false };
  }

  /**
   * Add up to MAX_BULK boats. A bad entry is refused, never repaired, and the
   * rest still go in.
   */
  function addMany(user, boats, { admin = false } = {}) {
    if (!Array.isArray(boats) || !boats.length || boats.length > MAX_BULK) {
      throw new BoatsError(
        'bad-request',
        `boats must be a list of 1 to ${MAX_BULK} boats`,
        400,
      );
    }
    const out = { added: [], existed: [], refused: [] };
    for (const entry of boats) {
      const asked =
        typeof entry?.mmsi === 'string' ? entry.mmsi.slice(0, 32) : null;
      try {
        const { boat, existed } = add(user, entry ?? {}, { admin });
        (existed ? out.existed : out.added).push(boat);
      } catch (error) {
        if (!(error instanceof BoatsError)) throw error;
        out.refused.push({ mmsi: asked, reason: error.code });
      }
    }
    return out;
  }

  /** Soft delete: the record stays on disk, marked removed. */
  function remove(user, rawMmsi, { admin = false } = {}) {
    const who = checkUser(user);
    const mmsi = cleanMmsi(rawMmsi);
    if (!mmsi) {
      throw new BoatsError('bad-mmsi', 'mmsi must be a 9-digit number', 400);
    }
    const data = readList();
    const boat = data.boats.find(
      (entry) => entry.mmsi === mmsi && isActive(entry),
    );
    if (!boat) throw new BoatsError('not-found', 'No such boat', 404);
    if (!canRemove(boat, who, admin)) {
      throw new BoatsError(
        'forbidden',
        'Only the adder or the admin may remove this boat',
        403,
      );
    }
    boat.removedBy = who;
    boat.removedAt = stamp();
    writeList(data);
    return { mmsi: boat.mmsi, removedAt: boat.removedAt };
  }

  /** The caller's own ticks (active-list members only, at most 50). */
  function select(user, rawMmsi) {
    const who = checkUser(user);
    if (!Array.isArray(rawMmsi) || rawMmsi.length > MAX_SELECTION) {
      throw new BoatsError(
        'bad-request',
        `mmsi must be a list of up to ${MAX_SELECTION} MMSI numbers`,
        400,
      );
    }
    const active = new Set(activeBoats(readList()).map((boat) => boat.mmsi));
    const selected = [];
    for (const entry of rawMmsi) {
      const mmsi = cleanMmsi(entry);
      if (mmsi && active.has(mmsi) && !selected.includes(mmsi)) {
        selected.push(mmsi);
      }
    }
    writeSelection(who, selected.slice(0, MAX_SELECTION));
    return { selected: selected.slice(0, MAX_SELECTION) };
  }

  return {
    root,
    list,
    add,
    addMany,
    remove,
    select,
    selection,
    /** Test and admin helper: the raw list on disk. */
    read: readList,
  };
}
