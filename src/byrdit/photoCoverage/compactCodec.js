// Shared, bounded decoder for the compact coverage envelope (gev-cov-compact/1).
//
// The NAS publisher (tools/cov_nas_publish.py) writes `cells.compact.json` and
// `photos.compact.json` next to the untouched raw documents. Both the browser
// store and the server's keep-set reader use this one decoder, so a file that
// one accepts can never be read differently by the other. Every declared count
// is checked against a hard bound before anything is allocated: a dense
// envelope cannot ask for more memory than the raw document could hold, and
// trailing bytes or over-long varints are errors, never ignored.
export const COMPACT_SCHEMA = 'gev-cov-compact/1';
export const COMPACT_MAX_CELLS = 300_000;
export const COMPACT_MAX_INDICES = 24_000_000;
export const COMPACT_MAX_PER_CELL = 200_000;
export const COMPACT_MAX_PHOTO_ROWS = 160_000;
export const COMPACT_MAX_COLUMNS = 64;
const COMPACT_BASE64 = /^[A-Za-z0-9+/]*={0,2}$/;
const COMPACT_MAX_INDEX = 0x7fffffff;

function compactError() {
  return new Error('Invalid coverage asset');
}

/**
 * Base64 -> bytes, with the alphabet checked first so a bogus string is never
 * decoded and an empty one is never accepted.
 * @param {unknown} text
 * @returns {Uint8Array}
 */
function base64Bytes(text) {
  if (
    typeof text !== 'string' ||
    !text.length ||
    text.length % 4 ||
    !COMPACT_BASE64.test(text)
  )
    throw compactError();
  if (typeof atob === 'function') {
    const raw = atob(text);
    const out = new Uint8Array(raw.length);
    for (let i = 0; i < raw.length; i += 1) out[i] = raw.charCodeAt(i);
    return out;
  }
  if (typeof Buffer !== 'undefined') {
    const buf = Buffer.from(text, 'base64');
    return new Uint8Array(buf.buffer, buf.byteOffset, buf.length);
  }
  throw compactError();
}

/**
 * One unsigned LEB128 varint (at most 5 bytes, so it cannot exceed 2^32-1).
 * @param {Uint8Array} bytes
 * @param {{pos: number}} at
 * @returns {number}
 */
function readVarint(bytes, at) {
  let value = 0;
  for (let shift = 0; shift <= 28; shift += 7) {
    if (at.pos >= bytes.length) throw compactError();
    const byte = bytes[at.pos];
    at.pos += 1;
    value += (byte & 0x7f) * 2 ** shift;
    if (!(byte & 0x80)) {
      if (value > 0xffffffff) throw compactError();
      return value;
    }
  }
  throw compactError();
}

/** cells envelope -> the raw `{...header, k, photos}` document.
 *  With `collect` false it only walks and validates: no row array is built, so
 *  a dense payload cannot cost the caller more than the bytes it already holds. */
function decodeCellsCompact(env, collect) {
  const n = env.n;
  if (!Number.isSafeInteger(n) || n < 1 || n > COMPACT_MAX_CELLS)
    throw compactError();
  const kf = env.k;
  const pf = env.photos;
  if (
    !kf ||
    typeof kf !== 'object' ||
    kf.encoding !== 'delta-varint-b64' ||
    kf.n !== n
  )
    throw compactError();
  if (
    !pf ||
    typeof pf !== 'object' ||
    pf.encoding !== 'zzd-varint-b64' ||
    pf.n !== n
  )
    throw compactError();
  const count = pf.count;
  if (!Number.isSafeInteger(count) || count < 0 || count > COMPACT_MAX_INDICES)
    throw compactError();
  const kbuf = base64Bytes(kf.data);
  const pbuf = base64Bytes(pf.data);
  const kat = { pos: 0 };
  const k = collect ? new Array(n) : null;
  let prev = 0;
  for (let i = 0; i < n; i += 1) {
    const delta = readVarint(kbuf, kat);
    if (i && delta === 0) throw compactError(); // k must stay strictly ascending
    const value = i ? prev + delta : delta;
    if (!Number.isSafeInteger(value) || value > COMPACT_MAX_INDEX)
      throw compactError();
    if (collect) k[i] = value;
    prev = value;
  }
  if (kat.pos !== kbuf.length) throw compactError();
  const pat = { pos: 0 };
  const photos = collect ? new Array(n) : null;
  let seen = 0;
  for (let c = 0; c < n; c += 1) {
    const rows = readVarint(pbuf, pat);
    if (rows > COMPACT_MAX_PER_CELL) throw compactError();
    const row = collect ? new Array(rows) : null;
    let last = 0;
    for (let i = 0; i < rows; i += 1) {
      const delta = readVarint(pbuf, pat);
      // The publisher stores the first index of a row raw; every later index
      // is a zigzag delta from the previous one.
      const zz = delta % 2 ? -((delta + 1) / 2) : delta / 2;
      const value = i ? last + zz : delta;
      if (
        !Number.isSafeInteger(value) ||
        value < 0 ||
        value > COMPACT_MAX_INDEX
      )
        throw compactError();
      if (collect) row[i] = value;
      last = value;
    }
    seen += rows;
    if (seen > count) throw compactError();
    if (collect) photos[c] = row;
  }
  if (pat.pos !== pbuf.length || seen !== count) throw compactError();
  if (!collect) return null;
  const out = { ...env, k, photos };
  delete out.schema;
  delete out.kind;
  delete out.n;
  return out;
}

/** photos envelope -> the raw `{...header, photos}` document. With `collect`
 *  false only the header, the bitmaps and the column lengths are checked:
 *  no per-row object is built. */
function decodePhotosCompact(env, collect) {
  const n = env.n;
  if (!Number.isSafeInteger(n) || n < 1 || n > COMPACT_MAX_PHOTO_ROWS)
    throw compactError();
  const head = env.doc;
  if (
    !head ||
    typeof head !== 'object' ||
    Array.isArray(head) ||
    'photos' in head
  )
    throw compactError();
  const columns = env.columns;
  if (
    !Array.isArray(columns) ||
    !columns.length ||
    columns.length > COMPACT_MAX_COLUMNS
  )
    throw compactError();
  const values = env.values;
  if (!Array.isArray(values) || values.length !== columns.length)
    throw compactError();
  const present = new Set();
  for (const name of columns) {
    if (
      typeof name !== 'string' ||
      !name.length ||
      name.length > 64 ||
      present.has(name)
    )
      throw compactError();
    present.add(name);
  }
  for (const column of values)
    if (!Array.isArray(column) || column.length !== n) throw compactError();
  const missing = new Map();
  const absent = env.absent ?? {};
  if (!absent || typeof absent !== 'object' || Array.isArray(absent))
    throw compactError();
  for (const [name, bits] of Object.entries(absent)) {
    if (!present.has(name)) throw compactError();
    const bytes = base64Bytes(bits);
    if (bytes.length !== Math.ceil(n / 8)) throw compactError();
    missing.set(name, bytes);
  }
  if (!collect) return null;
  const photos = new Array(n);
  for (let i = 0; i < n; i += 1) {
    const row = {};
    for (let j = 0; j < columns.length; j += 1) {
      const bits = missing.get(columns[j]);
      if (bits && !(bits[i >> 3] & (1 << (i & 7)))) continue; // the field is absent
      row[columns[j]] = values[j][i];
    }
    photos[i] = row;
  }
  return { ...head, photos };
}

/**
 * Validate a compact envelope exactly the way expandCompact() would, without
 * building the expanded document. Every declared count, varint, per-cell bound,
 * ascending key, exact bitmap length and the trailing-byte rule are checked by
 * the same walk the decoder uses, so a server-side gate can never pass an
 * envelope the browser would refuse — and a dense payload costs the caller no
 * more memory than the bytes it already read.
 * @param {unknown} doc
 * @param {'cells'|'photos'} kind
 */
export function validateCompactEnvelope(doc, kind) {
  if (!doc || typeof doc !== 'object' || Array.isArray(doc))
    throw compactError();
  if (doc.schema !== COMPACT_SCHEMA || doc.kind !== kind) throw compactError();
  if (kind === 'cells') decodeCellsCompact(doc, false);
  else decodePhotosCompact(doc, false);
}

/**
 * The document a coverage fetch returned: a compact envelope of `kind` expanded
 * to the raw shape, or the document itself when it is a legacy raw file.
 * @param {unknown} doc
 * @param {'cells'|'photos'} kind
 * @returns {any}
 */
export function expandCompact(doc, kind) {
  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) return doc;
  if (doc.schema !== COMPACT_SCHEMA) return doc;
  if (doc.kind !== kind) throw new Error('Mismatched coverage model');
  return kind === 'cells'
    ? decodeCellsCompact(doc, true)
    : decodePhotosCompact(doc, true);
}
