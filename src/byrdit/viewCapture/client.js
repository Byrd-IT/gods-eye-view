/**
 * The capture API as the browser speaks it (contract §3):
 *
 *   GET  /api/byrdit/captures/me   {capture, reason?, relay?}
 *   POST /api/byrdit/captures      {image, note, context} -> 201 {id, state}
 *   GET  /api/byrdit/captures/<id> {id, state, reason?, message_id?, age_s}
 *
 * Every answer is JSON and never cached. A non-2xx answer becomes a
 * CaptureApiError carrying the server's own error code, HTTP status and
 * message, so the UI can say what happened in plain words; the client never
 * logs bodies, headers or URLs.
 */
export const CAPTURES_PATH = '/api/byrdit/captures';

/** A refusal from the capture API, or a request that never arrived. */
export class CaptureApiError extends Error {
  /**
   * @param {string} code The server's error code, or 'network-error' /
   *   'aborted' when there was no answer at all.
   * @param {number} status The HTTP status (0 when there was no answer).
   * @param {string} [serverMessage] The server's own explanation, if any.
   */
  constructor(code, status, serverMessage = '') {
    super(serverMessage || code);
    this.name = 'CaptureApiError';
    this.code = code;
    this.status = status;
    this.serverMessage = typeof serverMessage === 'string' ? serverMessage : '';
  }
}

const JSON_HEADERS = { accept: 'application/json' };

function baseOf(base) {
  const trimmed = String(base ?? '').replace(/\/+$/, '');
  return `${trimmed}${CAPTURES_PATH}`;
}

async function readBody(response) {
  try {
    const text = await response.text();
    if (!text) return null;
    try {
      return JSON.parse(text);
    } catch {
      return null;
    }
  } catch {
    return null;
  }
}

/**
 * @param {object} [options]
 * @param {Function} [options.fetchImpl] The fetch to use.
 * @param {string} [options.base] An origin prefix, '' for same-origin.
 */
export function createCaptureClient({
  fetchImpl = globalThis.fetch,
  base = '',
} = {}) {
  const root = baseOf(base);

  const request = async (url, init, signal) => {
    let response;
    try {
      response = await fetchImpl(url, signal ? { ...init, signal } : init);
    } catch (error) {
      if (error?.name === 'AbortError') throw new CaptureApiError('aborted', 0);
      throw new CaptureApiError('network-error', 0);
    }
    const body = await readBody(response);
    if (!response.ok) {
      const code =
        typeof body?.error === 'string' && body.error
          ? body.error
          : `http-${response.status}`;
      const message = typeof body?.message === 'string' ? body.message : '';
      throw new CaptureApiError(code, response.status, message);
    }
    if (!body || typeof body !== 'object')
      throw new CaptureApiError('bad-json', response.status);
    return body;
  };

  return {
    /** Whether this visitor may capture, and whether the relay is alive. */
    me(signal) {
      return request(
        `${root}/me`,
        {
          method: 'GET',
          headers: { ...JSON_HEADERS },
          credentials: 'same-origin',
          cache: 'no-store',
        },
        signal,
      );
    },

    /** Queue one capture. `body` is `{image, note, context}`. */
    send(body, signal) {
      return request(
        root,
        {
          method: 'POST',
          headers: {
            ...JSON_HEADERS,
            'content-type': 'application/json',
            'x-requested-with': 'gev',
          },
          credentials: 'same-origin',
          cache: 'no-store',
          body: JSON.stringify(body ?? {}),
        },
        signal,
      );
    },

    /** The state of one capture: queued | sending | sent | failed. */
    poll(id, signal) {
      return request(
        `${root}/${encodeURIComponent(String(id ?? ''))}`,
        {
          method: 'GET',
          headers: { ...JSON_HEADERS },
          credentials: 'same-origin',
          cache: 'no-store',
        },
        signal,
      );
    },
  };
}
