/**
 * Saved trips in the Import list: the list is fetched when the page loads and
 * merged into the same list that shows this session's imported files, marked
 * "Saved" with the owner's name. Nothing is drawn until it is opened.
 *
 * Opening a saved trip builds a File from the stored content and hands it to
 * the file import's own `importFiles`, so it then behaves exactly like a
 * dropped file: show/hide, fly to, remove.
 *
 * Saving takes a file already imported in this session (the import keeps the
 * File it was given) and posts its bytes back as a trip.
 */
import { formatNumber, t } from '../../i18n/index.js';
import { MAX_TRIP_BYTES, TRIP_FORMATS, TripsError } from './client.js';
import { kmlFromTripsGeoJson } from './styling.js';

/** Content type per format, for the File the import pipeline reads. */
const MIME = Object.freeze({
  geojson: 'application/geo+json',
  kml: 'application/vnd.google-earth.kml+xml',
  gpx: 'application/gpx+xml',
  kmz: 'application/vnd.google-earth.kmz',
});

/** The format a file name promises, or null. */
export function tripFormatOfName(name) {
  const ext = /\.([a-z0-9]+)$/i.exec(String(name ?? ''))?.[1]?.toLowerCase();
  if (ext === 'geojson' || ext === 'json') return 'geojson';
  if (ext === 'kml' || ext === 'kmz' || ext === 'gpx') return ext;
  return null;
}

/** A file name for a stored trip: its name plus the format's extension. */
export function tripFileName(name, format) {
  const base = String(name ?? 'trip')
    .replace(/[\\/:*?"<>|\u0000-\u001f]/g, ' ')
    .trim()
    .slice(0, 120);
  return `${base || 'trip'}.${format}`;
}

function base64Of(bytes) {
  let binary = '';
  const chunk = 0x8000;
  for (let at = 0; at < bytes.length; at += chunk) {
    binary += String.fromCharCode(...bytes.subarray(at, at + chunk));
  }
  return btoa(binary);
}

function bytesOfBase64(text) {
  const binary = atob(text);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

/**
 * A stored trip's content as the File the import pipeline reads. A trips-style
 * GeoJSON (features with a `kind`) is converted to KML so its per-feature
 * colour and size survive; everything else is handed over byte for byte.
 * @param {{name: string, format: string}} trip
 * @param {string} content
 * @returns {{file: File, format: string}}
 */
export function fileForTrip(trip, content) {
  const format = TRIP_FORMATS.includes(trip.format) ? trip.format : 'geojson';
  if (format === 'kmz') {
    const bytes = bytesOfBase64(content);
    return {
      file: new File([bytes], tripFileName(trip.name, 'kmz'), {
        type: MIME.kmz,
      }),
      format,
    };
  }
  if (format === 'geojson') {
    let geojson = null;
    try {
      geojson = JSON.parse(content);
    } catch {
      geojson = null;
    }
    const kml = geojson ? kmlFromTripsGeoJson(geojson) : null;
    if (kml) {
      return {
        file: new File([kml], tripFileName(trip.name, 'kml'), {
          type: MIME.kml,
        }),
        format: 'kml',
      };
    }
  }
  return {
    file: new File([content], tripFileName(trip.name, format), {
      type: MIME[format],
    }),
    format,
  };
}

/**
 * The stored form of a File this session imported: text for GeoJSON, KML and
 * GPX, base64 for KMZ.
 * @param {File} file
 * @returns {Promise<{format: string, content: string, bytes: number}>}
 */
export async function storedForm(file) {
  const format = tripFormatOfName(file?.name) ?? 'geojson';
  if (format === 'kmz') {
    const bytes = new Uint8Array(await file.arrayBuffer());
    return { format, content: base64Of(bytes), bytes: bytes.length };
  }
  const text = await file.text();
  return {
    format,
    content: text,
    bytes: new TextEncoder().encode(text).length,
  };
}

const defaultAsk = (message, initial) => {
  const window = globalThis.window;
  if (typeof window?.prompt !== 'function') return initial;
  const answer = window.prompt(message, initial);
  return answer === null ? null : answer;
};

const defaultConfirm = (message) => {
  const window = globalThis.window;
  if (typeof window?.confirm !== 'function') return true;
  return window.confirm(message);
};

/** The text for a server or client error code. */
export function errorText(code) {
  switch (code) {
    case 'too-large':
      return t('That trip is larger than {size} MB', {
        size: formatNumber(MAX_TRIP_BYTES / 1024 / 1024),
      });
    case 'offline':
      return t('The server could not be reached');
    case 'too-many':
      return t('Too many saved trips: delete some first');
    case 'forbidden':
      return t('Only the person who saved a trip can change it');
    case 'not-found':
      return t('That trip is gone. The list was reloaded');
    default:
      return t('The change could not be saved');
  }
}

/**
 * @param {{ client: object, geoImport: object,
 *   present?: () => void, ask?: Function, confirm?: Function,
 *   window?: object }} deps
 *   `geoImport` is the file import's handle (initGeoFileImport's return).
 *   `present()` asks the shell to re-render the Import list.
 */
export function createTripsSession({
  client,
  geoImport,
  present = () => {},
  ask = defaultAsk,
  confirm = defaultConfirm,
}) {
  let user = 'local';
  let trips = [];
  let hint = '';
  let destroyed = false;
  let loading = null;

  const findTrip = (id) => trips.find((trip) => trip?.id === id) || null;

  /** The saved rows, in the list's own row shape. */
  function rows() {
    return trips.map((trip) => ({
      id: trip.id,
      saved: true,
      owner: trip.owner,
      name: trip.name,
      savedLabel: `${t('Saved')} · ${trip.owner}`,
      title: `${trip.name} — ${t('Saved')}, ${trip.owner}, ${trip.format.toUpperCase()}`,
      actions: [
        {
          icon: 'folder_open',
          label: t('Open {name}', { name: trip.name }),
          action: 'open',
        },
        ...(trip.owner === user
          ? [
              {
                icon: 'delete',
                label: t('Delete {name}', { name: trip.name }),
                action: 'delete',
              },
            ]
          : []),
      ],
    }));
  }

  /**
   * The import list's view with the saved trips under it, and a Save action
   * on every file this session imported.
   */
  function merge(view) {
    const rows_ = (view?.rows ?? []).map((row) => ({
      ...row,
      actions: [
        ...(row.actions ?? []),
        {
          icon: 'bookmark_add',
          label: t('Save {name} as a trip', { name: row.name }),
          action: 'save',
        },
      ],
    }));
    return { rows: [...rows_, ...rows()], hint: hint || view?.hint || '' };
  }

  function setHint(text) {
    hint = text || '';
    present();
  }

  async function refresh() {
    try {
      trips = await client.list();
    } catch (error) {
      trips = [];
      setHint(errorText(error?.code ?? 'http'));
      return trips;
    }
    present();
    return trips;
  }

  /** Load the identity and the list; open the trips marked onAtLoad. */
  function load() {
    if (loading) return loading;
    loading = (async () => {
      try {
        user = (await client.me()).user;
      } catch {
        user = 'local';
      }
      const listed = await refresh();
      const open = listed.filter((trip) => trip?.onAtLoad === true);
      if (open.length) await openMany(open.map((trip) => trip.id));
      return listed;
    })();
    return loading;
  }

  async function openMany(ids) {
    const files = [];
    for (const id of ids) {
      try {
        const { trip, content } = await client.get(id);
        files.push(fileForTrip(trip, content).file);
      } catch (error) {
        setHint(errorText(error?.code ?? 'http'));
      }
    }
    if (!files.length) return [];
    return geoImport.importFiles(files);
  }

  /** Open one saved trip through the same pipeline as a dropped file. */
  async function open(id) {
    const outcomes = await openMany([id]);
    return outcomes[0] ?? null;
  }

  /**
   * Save one imported file as a trip. The import keeps the File it was given,
   * so its bytes are read again from there.
   */
  async function saveImported(importId) {
    const imported = (geoImport.list?.() ?? []).find(
      (item) => item.id === importId,
    );
    if (!imported) return null;
    const file = geoImport.source?.(importId) ?? null;
    if (!file) {
      setHint(t('That file can no longer be read'));
      return null;
    }
    const fallback = String(imported.name ?? file.name ?? 'trip').replace(
      /\.[a-z0-9]+$/i,
      '',
    );
    const name = ask(t('Name this trip'), fallback);
    if (name === null || !String(name).trim()) return null;
    try {
      const { format, content, bytes } = await storedForm(file);
      if (bytes > MAX_TRIP_BYTES) {
        setHint(errorText('too-large'));
        return null;
      }
      const trip = await client.create({
        name: String(name).trim(),
        format,
        content,
      });
      await refresh();
      setHint(t('Saved {name}', { name: trip.name }));
      return trip;
    } catch (error) {
      setHint(errorText(error?.code ?? 'http'));
      return null;
    }
  }

  /** Delete a trip this caller owns, after a confirm. */
  async function remove(id) {
    const trip = findTrip(id);
    if (!trip || trip.owner !== user) return false;
    if (!confirm(t('Delete {name}', { name: trip.name }))) return false;
    try {
      await client.remove(id);
      trips = trips.filter((entry) => entry.id !== id);
      setHint('');
      return true;
    } catch (error) {
      setHint(errorText(error?.code ?? 'http'));
      return false;
    }
  }

  return {
    load,
    refresh,
    merge,
    rows,
    open,
    saveImported,
    remove,
    /** The actions the Import list's buttons call, registered by the shell. */
    actions: () => ({
      openSavedTrip: (id) => void open(id),
      deleteSavedTrip: (id) => void remove(id),
      saveGeoImportAsTrip: (id) => void saveImported(id),
    }),
    state: () => ({ user, trips: trips.slice(), hint, destroyed }),
    destroy() {
      destroyed = true;
      trips = [];
    },
  };
}

export { MAX_TRIP_BYTES, TripsError };
