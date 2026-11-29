/**
 * Voice adapter for the BOAT HISTORY card.
 *
 * The card already owns the shared list, the ticks, the history form and the
 * drawn spots. This module adds no state of its own: every action calls the
 * same handle the buttons call, so voice and mouse cannot drift apart.
 *
 * Seven actions, and the order is pinned. The same list is written out in
 * the tool schema (src/voice/actionSchemas.js) and the router
 * (src/voice/gevActions.js BOAT_ACTIONS); boatsVoice.test.mjs checks all
 * three agree, so they cannot drift:
 *
 *   find   the boat directory by name / call sign / MMSI, or by type, flag
 *          and length
 *   list   the shared boat list and this person's ticks
 *   add    add a boat to the shared list (and tick it unless told not to)
 *   tick   tick or untick one boat that is already on the list
 *   spots  the stopped / speed-band spots for a date range
 *   fly    fly the map to a boat's last known position
 *   open   expand the card
 *
 * Every method answers a plain object with `ok` and never throws. A failure
 * is `{ ok: false, code, say }` with a fixed English sentence: a caught
 * error's message, a URL, a header or raw server text never reaches the
 * reply, because those can carry a credential. The client's short error code
 * is the only machine text passed through, and only when it looks like one.
 *
 * Text is English: `src/byrdit/**` is exempt from the unmarked-text scan.
 */

/** The actions, in the order the tool schema pins them. */
export const BOATS_VOICE_ACTIONS = Object.freeze([
  'find',
  'list',
  'add',
  'tick',
  'spots',
  'fly',
  'open',
]);

const MMSI = /^\d{9}$/;
const DAY = /^\d{4}-\d{2}-\d{2}$/;
/** A short error code the client may pass through: lowercase letters and `-`. */
const SAFE_CODE = /^[a-z][a-z-]{0,39}$/;

const MAX_LIMIT = 10;
const DEFAULT_LIMIT = 5;
/** Directory hits a name resolution reads before it asks which boat. */
const RESOLVE_LIMIT = 6;
const MAX_CANDIDATES = 5;
const MAX_TYPES = 15;
const MAX_RANGE_DAYS = 366;
/** Boats one history run may ask about (the card's own limit). */
const MAX_HISTORY_BOATS = 10;
/** The top spots a voice reply lists. */
const TOP_SPOTS = 5;

/** The one line every spots answer carries. */
export const SPOTS_NOTE =
  'Data covers US waters only before 2026-10-12; boats that report rarely show little.';

/** The fixed sentences a failure replies with. */
export const SAY = Object.freeze({
  UNAVAILABLE: 'Boat history is not available right now.',
  NOT_FOUND: 'No boat in the directory matches that.',
  NEEDS_CLARIFICATION: 'Several boats match; which one?',
  NOT_ON_LIST: 'That boat is not on the shared list yet; add it first.',
  DIRECTORY_LOADING:
    'The boat directory is still loading; try again in a minute.',
  DIRECTORY_OFF:
    'The boat directory is not available on this server right now.',
  BAD_QUERY: 'Name a boat, or give a type, a flag or a length to search for.',
  BAD_MMSI: 'An MMSI is nine digits.',
  BAD_TYPE:
    'That boat type is not in the directory; use one of the types listed.',
  BAD_FLAG: 'Use a two-letter country code such as US.',
  BAD_LENGTH: 'A length is a number of feet.',
  BAD_DATES:
    'Use two dates as YYYY-MM-DD, from on or before to, no later than today and no more than a year apart.',
  BAD_SPEED: 'A speed is a number of knots.',
  BAD_BAND: 'A speed band needs a minimum below the maximum.',
  BAD_MODE: 'The mode is stopped or band.',
  BAD_AREA: 'The area is the map view or the Gulf.',
  NO_TICKS: 'Tick a boat or name one.',
  TOO_MANY_BOATS: `One history run reads at most ${MAX_HISTORY_BOATS} boats.`,
  NO_POSITION: 'No last position is known for that boat.',
  TICK_FAILED: 'The tick did not save; the card shows why.',
  ADDED_NOT_TICKED:
    'The boat is on the shared list, but the tick did not save; tick it on the card.',
  NOT_RESTORED:
    'Your earlier ticks could not be put back after this run; tick them again on the card.',
  RUN_FAILED: 'The history run did not finish; the card shows why.',
  FAILED: 'Boat history could not answer that request.',
});

/** A failure reply: a short code, a fixed sentence, and nothing else. */
function fail(code, message, extra = null) {
  const say = message ?? SAY[code] ?? SAY.FAILED;
  // `error` and `say` carry the same fixed sentence, as the sibling
  // adapters' refusals do (overlaysVoice), so the model reads one shape.
  const reply = { ok: false, code, error: say, say };
  return extra && typeof extra === 'object' ? { ...reply, ...extra } : reply;
}

/**
 * A directory that is not 'ready': still building says so; switched off or
 * not readable is said plainly, never as "still loading".
 */
function directoryFailure(status) {
  return status === 'loading'
    ? fail('DIRECTORY_LOADING')
    : fail('UNAVAILABLE', SAY.DIRECTORY_OFF);
}

/** The client's own code, when it is short and shaped like one. */
function safeCode(value) {
  return typeof value === 'string' && SAFE_CODE.test(value) ? value : null;
}

/** A thrown error becomes FAILED; its message is never read into the reply. */
function failure(error) {
  const code = safeCode(error?.code);
  return code ? { ...fail('FAILED'), reason: code } : fail('FAILED');
}

/** A plain object from whatever a caller passed. */
function obj(value) {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value
    : {};
}

/** A trimmed non-empty string, or null. Numbers are read as their digits. */
function text(value) {
  if (typeof value === 'string') {
    const trimmed = value.trim();
    return trimmed === '' ? null : trimmed;
  }
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  return null;
}

/** A finite number from a number or a numeric string, else null. */
function number(value) {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

/** `{ given, ok, value }`: absent, refused, or a number. */
function measure(value) {
  if (value === undefined || value === null || value === '') {
    return { given: false, ok: true, value: null };
  }
  const parsed = number(value);
  return { given: true, ok: parsed !== null, value: parsed };
}

/** A limit, clamped to 1..10 with the card's own default. */
function limitOf(value) {
  const parsed = number(value);
  if (parsed === null) return DEFAULT_LIMIT;
  return Math.min(MAX_LIMIT, Math.max(1, Math.trunc(parsed)));
}

const round = (value, places) => {
  const factor = 10 ** places;
  return Math.round(value * factor) / factor;
};

/** A date-ish value as YYYY-MM-DD, or null. */
function dateOnly(value) {
  if (typeof value !== 'string') {
    const stamp = number(value);
    if (stamp === null) return null;
    const date = new Date(stamp);
    return Number.isFinite(date.getTime())
      ? date.toISOString().slice(0, 10)
      : null;
  }
  const trimmed = value.trim();
  const head = trimmed.slice(0, 10);
  return DAY.test(head) ? head : null;
}

/** The sentence for a bad date pair, or null when the pair is usable. */
function dateProblem(from, to, todayMs) {
  if (!DAY.test(from) || !DAY.test(to)) return SAY.BAD_DATES;
  const fromMs = Date.parse(`${from}T00:00:00Z`);
  const toMs = Date.parse(`${to}T00:00:00Z`);
  if (!Number.isFinite(fromMs) || !Number.isFinite(toMs)) return SAY.BAD_DATES;
  // Date.parse rolls a nonsense day over (2026-02-31 -> March); refuse it.
  if (new Date(fromMs).toISOString().slice(0, 10) !== from)
    return SAY.BAD_DATES;
  if (new Date(toMs).toISOString().slice(0, 10) !== to) return SAY.BAD_DATES;
  if (fromMs > toMs) return SAY.BAD_DATES;
  const today = new Date(todayMs).toISOString().slice(0, 10);
  if (to > today) return SAY.BAD_DATES;
  if (toMs - fromMs > MAX_RANGE_DAYS * 86_400_000) return SAY.BAD_DATES;
  return null;
}

/**
 * The one row shape every reply uses. Null fields are left out; `onList` and
 * `ticked` are always there, because they are the two answers a person asks.
 * @param {object} row a directory record or a shared-list row
 * @param {{ onList?: boolean, ticked?: boolean }} [flags]
 */
export function boatRow(row, { onList = false, ticked = false } = {}) {
  const mmsi = String(row?.mmsi ?? '');
  const out = { mmsi };
  const name = text(row?.name);
  if (name) out.name = name;
  const type = text(row?.typeName ?? row?.type);
  if (type) out.type = type;
  const lengthFt = number(row?.lengthFt);
  if (lengthFt !== null) out.lengthFt = round(lengthFt, 1);
  const flag = text(row?.flag);
  if (flag) out.flag = flag;
  // Same-name boats are told apart by call sign as well as type and length.
  const callSign = text(row?.callSign);
  if (callSign) out.callSign = callSign;
  const lastSeen = dateOnly(row?.lastSeen);
  if (lastSeen) out.lastSeen = lastSeen;
  const daysSeen = number(row?.daysSeen);
  if (daysSeen !== null) out.daysSeen = Math.trunc(daysSeen);
  out.onList = onList === true;
  out.ticked = ticked === true;
  return out;
}

/** A position from a directory row, or null. */
function positionOf(row) {
  const position = row?.lastPosition;
  if (!position || typeof position !== 'object') return null;
  const lat = number(position.lat);
  const lon = number(position.lon);
  if (lat === null || lon === null) return null;
  if (lat < -90 || lat > 90 || lon < -180 || lon > 180) return null;
  return { lat, lon };
}

/**
 * @param {{
 *   panel?: () => object|null,
 *   client?: object|null,
 *   flyTo?: ((spot: { lat: number, lon: number }) => any)|null,
 *   now?: () => number,
 * }} [deps]
 */
export function createBoatsVoice({
  panel = null,
  client = null,
  flyTo = null,
  now = () => Date.now(),
} = {}) {
  /** The card's handle, or null when the page has no card. */
  function handle() {
    if (typeof panel !== 'function') return null;
    try {
      const found = panel();
      return found && typeof found === 'object' ? found : null;
    } catch {
      return null;
    }
  }

  /**
   * Re-read the card's shared list and ticks from the server. The card fills
   * them once, asynchronously, at start and on its own loads, so before a
   * voice tick or run acts on the card's copy it is brought up to date: a
   * boat added elsewhere, or a first load still in flight, would otherwise
   * be refused by the card while the server list has it.
   */
  async function refreshCard(card) {
    if (typeof card?.load !== 'function') return;
    try {
      await card.load();
    } catch {
      // A failed read leaves the card as it was; the result check below
      // reports a tick that did not land.
    }
  }

  /** Every action runs the same way: check, act, answer, never throw. */
  async function guard(run) {
    try {
      return await run();
    } catch (error) {
      return failure(error);
    }
  }

  /**
   * The facets, kept once the directory answers 'ready'. A loading or
   * unreadable answer is not kept, so a find made once the index is built
   * reads the real types and flags instead of a stale "still loading".
   */
  let facetsOnce = null;
  async function facets() {
    if (facetsOnce) return facetsOnce;
    const answer = await client.facets();
    const read =
      answer && typeof answer === 'object'
        ? answer
        : { status: 'off', types: [], flags: [] };
    if (read.status === 'ready') facetsOnce = read;
    return read;
  }

  /** The type facet's own spelling of a case-insensitive name, or null. */
  function typeName(name, list) {
    const wanted = name.toLowerCase();
    const hit = (Array.isArray(list) ? list : []).find(
      (row) => String(row?.name ?? '').toLowerCase() === wanted,
    );
    return hit ? String(hit.name) : null;
  }

  /** The flag facet's own spelling of a case-insensitive code, or null. */
  function flagName(name, list) {
    if (!/^[a-z]{2}$/i.test(name)) return null;
    const wanted = name.toLowerCase();
    const hit = (Array.isArray(list) ? list : []).find(
      (row) => String(row?.name ?? '').toLowerCase() === wanted,
    );
    return hit ? String(hit.name) : null;
  }

  /** The shared list; a read failure leaves it empty rather than failing a find. */
  async function sharedList() {
    try {
      const answer = await client.list();
      return {
        boats: Array.isArray(answer?.boats) ? answer.boats : [],
        selected: Array.isArray(answer?.selected)
          ? answer.selected.map(String)
          : [],
      };
    } catch {
      return { boats: [], selected: [] };
    }
  }

  /** One boat's directory record by MMSI, or null. */
  async function directoryBoat(mmsi) {
    const answer = await client.search({ q: mmsi, sort: 'name', limit: 1 });
    if (!answer || answer.status !== 'ready') return null;
    const rows = Array.isArray(answer.boats) ? answer.boats : [];
    return rows.find((row) => String(row?.mmsi ?? '') === mmsi) ?? null;
  }

  /**
   * One boat from the directory by name, call sign or MMSI prefix.
   * @returns {Promise<{ boat?: object, failure?: object }>}
   */
  async function searchOne(query, list) {
    const answer = await client.search({
      q: query,
      sort: 'name',
      limit: RESOLVE_LIMIT,
    });
    if (!answer || answer.status !== 'ready') {
      return { failure: directoryFailure(answer?.status) };
    }
    const rows = Array.isArray(answer.boats) ? answer.boats : [];
    if (!rows.length) return { failure: fail('NOT_FOUND') };
    if (rows.length === 1) return { boat: rows[0] };
    const wanted = String(query).toLowerCase();
    const exact = rows.filter(
      (row) =>
        String(row?.name ?? '')
          .trim()
          .toLowerCase() === wanted,
    );
    if (exact.length === 1) return { boat: exact[0] };
    // A call sign or a full MMSI names one boat even when a name prefix
    // matches others too.
    const byId = rows.filter(
      (row) =>
        String(row?.callSign ?? '')
          .trim()
          .toLowerCase() === wanted || String(row?.mmsi ?? '') === wanted,
    );
    if (byId.length === 1) return { boat: byId[0] };
    const onList = new Set(list.boats.map((row) => String(row?.mmsi ?? '')));
    const ticked = new Set(list.selected);
    return {
      failure: fail('NEEDS_CLARIFICATION', SAY.NEEDS_CLARIFICATION, {
        candidates: rows.slice(0, MAX_CANDIDATES).map((row) =>
          boatRow(row, {
            onList: onList.has(String(row?.mmsi ?? '')),
            ticked: ticked.has(String(row?.mmsi ?? '')),
          }),
        ),
      }),
    };
  }

  /**
   * One boat the caller named: `mmsi` first, else `query` (required).
   * `listFirst` is for tick and spots: the shared list is the truth there.
   */
  async function resolve(a, listFirst) {
    const raw = a.mmsi === undefined || a.mmsi === null ? null : text(a.mmsi);
    if (raw !== null) {
      if (!MMSI.test(raw)) return { failure: fail('BAD_VALUE', SAY.BAD_MMSI) };
      const list = await sharedList();
      const listed =
        list.boats.find((row) => String(row?.mmsi) === raw) ?? null;
      // tick and spots are about the shared list: an unlisted boat is out.
      if (listFirst && !listed) return { failure: fail('NOT_ON_LIST') };
      const known = await directoryBoat(raw);
      if (known) return { boat: known, onList: listed !== null };
      if (listed) return { boat: listed, onList: true };
      // Adding a bare MMSI is allowed: the name comes later from AIS.
      return { boat: { mmsi: raw }, onList: false };
    }
    const query = text(a.query);
    if (!query) return { failure: fail('BAD_VALUE', SAY.BAD_QUERY) };
    const list = await sharedList();
    if (listFirst) {
      const wanted = query.toLowerCase();
      const byName = list.boats.filter(
        (row) =>
          String(row?.name ?? '')
            .trim()
            .toLowerCase() === wanted,
      );
      if (byName.length === 1) return { boat: byName[0], onList: true };
      if (!byName.length && MMSI.test(query)) {
        const byMmsi = list.boats.find((row) => String(row?.mmsi) === query);
        if (byMmsi) return { boat: byMmsi, onList: true };
      }
    }
    const found = await searchOne(query, list);
    if (found.failure) return found;
    const mmsi = String(found.boat?.mmsi ?? '');
    const listed = list.boats.find((row) => String(row?.mmsi) === mmsi) ?? null;
    if (listFirst && !listed) return { failure: fail('NOT_ON_LIST') };
    return listed
      ? { boat: found.boat, onList: true }
      : { boat: found.boat, onList: false };
  }

  /** The row flags for one MMSI against a shared list. */
  function flagsFor(mmsi, list) {
    const key = String(mmsi ?? '');
    return {
      onList: list.boats.some((row) => String(row?.mmsi) === key),
      ticked: list.selected.includes(key),
    };
  }

  return {
    /**
     * Search the boat directory.
     * @param {{ query?: string, type?: string, flag?: string, minFt?: number,
     *   maxFt?: number, limit?: number }} [args]
     */
    async find(args = {}) {
      return guard(async () => {
        if (!client) return fail('UNAVAILABLE');
        const a = obj(args);
        const query = text(a.query);
        const type = text(a.type);
        const flag = text(a.flag);
        const minFt = measure(a.minFt);
        const maxFt = measure(a.maxFt);
        if (!minFt.ok || !maxFt.ok) return fail('BAD_VALUE', SAY.BAD_LENGTH);
        if (
          !query &&
          !type &&
          !flag &&
          minFt.value === null &&
          maxFt.value === null
        ) {
          return fail('BAD_VALUE', SAY.BAD_QUERY);
        }
        let typePick = null;
        let flagPick = null;
        if (type || flag) {
          const f = await facets();
          if (!f || f.status !== 'ready') return directoryFailure(f?.status);
          if (type) {
            typePick = typeName(type, f.types);
            if (!typePick) {
              return fail('BAD_VALUE', SAY.BAD_TYPE, {
                types: (Array.isArray(f.types) ? f.types : [])
                  .map((row) => String(row?.name ?? ''))
                  .filter(Boolean)
                  .slice(0, MAX_TYPES),
              });
            }
          }
          if (flag) {
            flagPick = flagName(flag, f.flags);
            if (!flagPick) return fail('BAD_VALUE', SAY.BAD_FLAG);
          }
        }
        const answer = await client.search({
          q: query ?? undefined,
          type: typePick ?? undefined,
          flag: flagPick ?? undefined,
          lenMin: minFt.value ?? undefined,
          lenMax: maxFt.value ?? undefined,
          sort: 'name',
          limit: limitOf(a.limit),
        });
        if (!answer || answer.status !== 'ready') {
          return directoryFailure(answer?.status);
        }
        const list = await sharedList();
        const rows = (Array.isArray(answer.boats) ? answer.boats : []).map(
          (row) => boatRow(row, flagsFor(row?.mmsi, list)),
        );
        const total = number(answer.total);
        return {
          ok: true,
          total: total === null ? rows.length : Math.trunc(total),
          boats: rows,
        };
      });
    },

    /** The shared list and this person's ticks. */
    async list() {
      return guard(async () => {
        if (!client) return fail('UNAVAILABLE');
        const answer = await client.list();
        const boats = Array.isArray(answer?.boats) ? answer.boats : [];
        const selected = Array.isArray(answer?.selected)
          ? answer.selected.map(String)
          : [];
        const rows = boats.map((row) =>
          boatRow(row, {
            onList: true,
            ticked: selected.includes(String(row?.mmsi ?? '')),
          }),
        );
        return {
          ok: true,
          boats: rows,
          ticked: rows.filter((row) => row.ticked).length,
        };
      });
    },

    /**
     * Add a boat to the shared list and, unless `ticked` is false, tick it.
     * @param {{ query?: string, mmsi?: string, ticked?: boolean }} [args]
     */
    async add(args = {}) {
      return guard(async () => {
        if (!client) return fail('UNAVAILABLE');
        const a = obj(args);
        const found = await resolve(a, false);
        if (found.failure) return found.failure;
        const boat = found.boat ?? {};
        const mmsi = String(boat.mmsi ?? '');
        if (!MMSI.test(mmsi)) return fail('BAD_VALUE', SAY.BAD_MMSI);
        const name = text(boat.name);
        const answer = await client.add({
          mmsi,
          ...(name ? { name } : {}),
        });
        const added = answer?.boat ?? boat;
        // The card must show the new boat before a tick can land on it.
        const card = handle();
        if (typeof card?.load === 'function') {
          try {
            await card.load();
          } catch {
            // A list read that fails leaves the tick below to the client.
          }
        }
        let ticked = false;
        if (a.ticked !== false) {
          try {
            if (typeof card?.tick === 'function') {
              const after = await card.tick([mmsi], true);
              ticked = Array.isArray(after) && after.map(String).includes(mmsi);
            } else {
              const list = await client.list();
              const wanted = new Set(
                (Array.isArray(list?.selected) ? list.selected : []).map(
                  String,
                ),
              );
              wanted.add(mmsi);
              const saved = await client.select([...wanted]);
              ticked = (saved?.selected ?? []).map(String).includes(mmsi);
            }
          } catch {
            ticked = false;
          }
        }
        const tickMissed = a.ticked !== false && !ticked;
        return {
          ok: true,
          boat: boatRow(added, { onList: true, ticked }),
          existed: answer?.existed === true,
          ticked,
          // The boat is on the list; only the tick failed. Say so, so the
          // model never claims the boat is ticked.
          ...(tickMissed ? { say: SAY.ADDED_NOT_TICKED } : {}),
        };
      });
    },

    /**
     * Tick or untick one boat that is already on the shared list.
     * @param {{ query?: string, mmsi?: string, ticked?: boolean }} [args]
     */
    async tick(args = {}) {
      return guard(async () => {
        if (!client) return fail('UNAVAILABLE');
        const a = obj(args);
        const want = a.ticked !== false;
        const found = await resolve(a, true);
        if (found.failure) return found.failure;
        const mmsi = String(found.boat?.mmsi ?? '');
        if (!MMSI.test(mmsi)) return fail('BAD_VALUE', SAY.BAD_MMSI);
        const card = handle();
        let selected = [];
        if (typeof card?.tick === 'function') {
          await refreshCard(card);
          const after = await card.tick([mmsi], want);
          selected = Array.isArray(after) ? after.map(String) : [];
        } else {
          const list = await client.list();
          const wanted = new Set(
            (Array.isArray(list?.selected) ? list.selected : []).map(String),
          );
          if (want) wanted.add(mmsi);
          else wanted.delete(mmsi);
          const saved = await client.select([...wanted]);
          selected = (saved?.selected ?? []).map(String);
        }
        const ticked = selected.includes(mmsi);
        // Only what was saved is reported: a tick that did not land is a
        // failure, never ok with the opposite state.
        if (ticked !== want) return fail('FAILED', SAY.TICK_FAILED);
        return {
          ok: true,
          boat: boatRow(found.boat, { onList: true, ticked }),
          ticked,
          tickedCount: selected.length,
        };
      });
    },

    /**
     * The stopped or speed-band spots for a date range.
     * @param {{ query?: string, mmsi?: string, from?: string, to?: string,
     *   mode?: string, minKn?: number, maxKn?: number, stopMaxKn?: number,
     *   area?: string }} [args]
     */
    async spots(args = {}) {
      return guard(async () => {
        const a = obj(args);
        const card = handle();
        if (!card || typeof card.run !== 'function') return fail('UNAVAILABLE');
        // The ticks the run reads are the card's copy: bring it up to date.
        await refreshCard(card);
        const values = card.state?.values ?? {};

        const wantsBoat =
          (a.mmsi !== undefined && a.mmsi !== null) || Boolean(text(a.query));
        let named = null;
        let mmsiList = [];
        if (wantsBoat) {
          if (!client) return fail('UNAVAILABLE');
          const found = await resolve(a, true);
          if (found.failure) return found.failure;
          named = found.boat;
          mmsiList = [String(named?.mmsi ?? '')];
        } else {
          mmsiList = [...(card.state?.selected ?? [])].map(String);
          if (!mmsiList.length) return fail('BAD_VALUE', SAY.NO_TICKS);
        }
        if (mmsiList.length > MAX_HISTORY_BOATS) {
          return fail('BAD_VALUE', SAY.TOO_MANY_BOATS);
        }

        const fromGiven = text(a.from);
        const toGiven = text(a.to);
        const from = fromGiven ?? String(values.from ?? '');
        const to = toGiven ?? String(values.to ?? '');
        if (fromGiven !== null || toGiven !== null) {
          const problem = dateProblem(from, to, now());
          if (problem) return fail('BAD_VALUE', problem);
        }

        const modeGiven = text(a.mode);
        if (
          modeGiven !== null &&
          modeGiven !== 'stopped' &&
          modeGiven !== 'band'
        ) {
          return fail('BAD_VALUE', SAY.BAD_MODE);
        }
        const mode = modeGiven ?? (values.mode === 'band' ? 'band' : 'stopped');

        const minKn = measure(a.minKn);
        const maxKn = measure(a.maxKn);
        const stopMaxKn = measure(a.stopMaxKn);
        if (!minKn.ok || !maxKn.ok || !stopMaxKn.ok) {
          return fail('BAD_VALUE', SAY.BAD_SPEED);
        }
        if (mode === 'band') {
          const lo = minKn.value ?? number(values.minKn);
          const hi = maxKn.value ?? number(values.maxKn);
          if (lo === null || hi === null || !(lo < hi)) {
            return fail('BAD_VALUE', SAY.BAD_BAND);
          }
        }

        const areaGiven = text(a.area);
        if (
          areaGiven !== null &&
          areaGiven !== 'view' &&
          areaGiven !== 'gulf'
        ) {
          return fail('BAD_VALUE', SAY.BAD_AREA);
        }

        await card.open?.();
        const applied = {};
        if (fromGiven !== null) applied.from = from;
        if (toGiven !== null) applied.to = to;
        if (modeGiven !== null) applied.mode = mode;
        if (stopMaxKn.value !== null) applied.stopMaxKn = stopMaxKn.value;
        if (minKn.value !== null) applied.minKn = minKn.value;
        if (maxKn.value !== null) applied.maxKn = maxKn.value;
        if (areaGiven !== null) applied.area = areaGiven;
        if (typeof card.apply === 'function') card.apply(applied);
        // A named boat is run on its own, then the person's own ticks come
        // back: a one-boat question must not wipe the rest of their ticks.
        let previous = null;
        if (named) {
          if (typeof card.setSelection !== 'function')
            return fail('UNAVAILABLE');
          previous = [...(card.state?.selected ?? [])].map(String);
          const chosen = await card.setSelection([String(named.mmsi)]);
          if (
            !Array.isArray(chosen) ||
            chosen.length !== 1 ||
            String(chosen[0]) !== String(named.mmsi)
          ) {
            if (previous) await card.setSelection(previous);
            return fail('FAILED', SAY.TICK_FAILED);
          }
        }

        let answer = null;
        let restored = true;
        try {
          answer = await card.run();
        } finally {
          if (previous) {
            const back = await card.setSelection(previous);
            const held = new Set((Array.isArray(back) ? back : []).map(String));
            restored =
              held.size === previous.length &&
              previous.every((mmsi) => held.has(mmsi));
          }
        }
        if (!answer) return fail('FAILED', SAY.RUN_FAILED);
        const spots = Array.isArray(answer.spots) ? answer.spots : [];
        const names = Object.fromEntries(
          (Array.isArray(card.state?.boats) ? card.state.boats : []).map(
            (row) => [String(row?.mmsi ?? ''), text(row?.name)],
          ),
        );
        const top = [];
        for (const spot of spots) {
          if (top.length >= TOP_SPOTS) break;
          const lat = number(spot?.lat);
          const lon = number(spot?.lon);
          // A spot without a position cannot be shown or flown to: leave it.
          if (lat === null || lon === null) continue;
          const first = dateOnly(spot?.first);
          const last = dateOnly(spot?.last);
          top.push({
            rank: Math.trunc(number(spot?.rank) ?? top.length + 1),
            lat: round(lat, 4),
            lon: round(lon, 4),
            visits: Math.trunc(number(spot?.visits) ?? 0),
            hours: round(number(spot?.hours) ?? 0, 1),
            boats: Math.trunc(
              number(spot?.boatCount) ??
                (Array.isArray(spot?.boats) ? spot.boats.length : 0),
            ),
            // When the boats were there: the person asked "when", not only
            // "where".
            ...(first ? { first } : {}),
            ...(last ? { last } : {}),
          });
        }
        const boats = (Array.isArray(answer.boats) ? answer.boats : []).map(
          (line) => {
            const reports = line?.reports ?? {};
            const mmsi = String(line?.mmsi ?? '');
            const name = names[mmsi];
            return {
              mmsi,
              ...(name ? { name } : {}),
              reports: Math.trunc(
                (number(reports.noaa) ?? 0) + (number(reports.live) ?? 0),
              ),
              visits: Math.trunc(number(line?.visits) ?? 0),
            };
          },
        );
        return {
          ok: true,
          from,
          to,
          mode,
          spotCount: spots.length,
          spots: top,
          boats,
          note: SPOTS_NOTE,
          ...(restored ? {} : { ticksRestored: false, say: SAY.NOT_RESTORED }),
        };
      });
    },

    /**
     * Fly the map to a boat's last known position.
     * @param {{ query?: string, mmsi?: string }} [args]
     */
    async fly(args = {}) {
      return guard(async () => {
        if (!client || typeof flyTo !== 'function') return fail('UNAVAILABLE');
        const a = obj(args);
        const found = await resolve(a, false);
        if (found.failure) return found.failure;
        const boat = found.boat ?? {};
        const mmsi = String(boat.mmsi ?? '');
        if (!MMSI.test(mmsi)) return fail('BAD_VALUE', SAY.BAD_MMSI);
        // A row read from the list carries no position: ask the directory.
        let position = positionOf(boat);
        let row = boat;
        if (!position) {
          const known = await directoryBoat(mmsi);
          if (known) {
            row = known;
            position = positionOf(known);
          }
        }
        if (!position) return fail('NO_POSITION');
        await flyTo({ lat: position.lat, lon: position.lon });
        const lastSeen = dateOnly(row?.lastSeen);
        return {
          ok: true,
          boat: boatRow(row, { onList: found.onList === true }),
          lat: position.lat,
          lon: position.lon,
          ...(lastSeen ? { lastSeen } : {}),
        };
      });
    },

    /** Expand the card. */
    async open() {
      return guard(async () => {
        const card = handle();
        if (!card || typeof card.open !== 'function')
          return fail('UNAVAILABLE');
        await card.open();
        return {
          ok: true,
          open:
            typeof card.isOpen === 'function' ? card.isOpen() === true : true,
        };
      });
    },
  };
}
