// The capture API as the browser speaks it: request shapes (contract §3) and
// the error code / status / server message a refusal reports.
import test from 'node:test';
import assert from 'node:assert/strict';
import { CaptureApiError, createCaptureClient } from './client.js';

const ID = '20261126T173000Z-0a1b2c3d';

function answer(body, { status = 200 } = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8' },
  });
}

/** A fetch that records every call and answers from a queue. */
function recorder(replies) {
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    calls.push({ url: String(url), init });
    const next = replies.shift();
    if (typeof next === 'function') return next(url, init);
    return next;
  };
  return { calls, fetchImpl };
}

test('me asks only whether this visitor may capture', async () => {
  const { calls, fetchImpl } = recorder([
    answer({ capture: true, relay: { alive: true, age_s: 2 } }),
  ]);
  const client = createCaptureClient({ fetchImpl });
  const info = await client.me();
  assert.deepEqual(info, { capture: true, relay: { alive: true, age_s: 2 } });
  assert.equal(calls.length, 1);
  const { url, init } = calls[0];
  assert.equal(url, '/api/byrdit/captures/me');
  assert.equal(init.method, 'GET');
  assert.equal(init.headers.accept, 'application/json');
  assert.equal(init.credentials, 'same-origin');
  assert.equal(init.cache, 'no-store');
  assert.equal(init.body, undefined);
});

test('send posts the image, the note and the context as JSON, as a state change', async () => {
  const { calls, fetchImpl } = recorder([
    answer({ id: ID, state: 'queued' }, { status: 201 }),
  ]);
  const client = createCaptureClient({ fetchImpl });
  const body = {
    image: 'data:image/jpeg;base64,AAAA',
    note: '',
    context: { schema: 'gev-capture/1' },
  };
  const answerBody = await client.send(body);
  assert.deepEqual(answerBody, { id: ID, state: 'queued' });
  const { url, init } = calls[0];
  assert.equal(url, '/api/byrdit/captures');
  assert.equal(init.method, 'POST');
  assert.equal(init.headers.accept, 'application/json');
  assert.equal(init.headers['content-type'], 'application/json');
  // The state-change header the server demands (admitsStateChange).
  assert.equal(init.headers['x-requested-with'], 'gev');
  assert.equal(init.credentials, 'same-origin');
  assert.equal(init.cache, 'no-store');
  assert.deepEqual(JSON.parse(init.body), body);
});

test('poll reads one capture by id, without the state-change header', async () => {
  const { calls, fetchImpl } = recorder([
    answer({ id: ID, state: 'sending', age_s: 3 }),
  ]);
  const client = createCaptureClient({ fetchImpl });
  const state = await client.poll(ID);
  assert.equal(state.state, 'sending');
  const { url, init } = calls[0];
  assert.equal(url, `/api/byrdit/captures/${ID}`);
  assert.equal(init.method, 'GET');
  assert.equal(init.headers['x-requested-with'], undefined);
  assert.equal(init.cache, 'no-store');
});

test('a refusal carries the server code, status and message', async () => {
  const { fetchImpl } = recorder([
    answer(
      {
        error: 'relay-down',
        message: 'the Hermes relay on S3 has not checked in for 42 s',
      },
      { status: 503 },
    ),
  ]);
  const client = createCaptureClient({ fetchImpl });
  await assert.rejects(
    client.send({ image: 'x', note: '', context: {} }),
    (error) => {
      assert.ok(error instanceof CaptureApiError);
      assert.equal(error.code, 'relay-down');
      assert.equal(error.status, 503);
      assert.equal(
        error.serverMessage,
        'the Hermes relay on S3 has not checked in for 42 s',
      );
      return true;
    },
  );
});

test('a refusal with no JSON body still names its status', async () => {
  const { fetchImpl } = recorder([
    new Response('<html>nope</html>', { status: 502 }),
  ]);
  const client = createCaptureClient({ fetchImpl });
  await assert.rejects(client.me(), (error) => {
    assert.equal(error.code, 'http-502');
    assert.equal(error.status, 502);
    assert.equal(error.serverMessage, '');
    return true;
  });
});

test('a request that never arrives is a network error, not a throw through', async () => {
  const fetchImpl = async () => {
    throw new TypeError('Failed to fetch');
  };
  const client = createCaptureClient({ fetchImpl });
  await assert.rejects(client.send({}), (error) => {
    assert.equal(error.code, 'network-error');
    assert.equal(error.status, 0);
    return true;
  });
});

test('an aborted request says so', async () => {
  const fetchImpl = async () => {
    const error = new Error('aborted');
    error.name = 'AbortError';
    throw error;
  };
  const client = createCaptureClient({ fetchImpl });
  await assert.rejects(client.poll(ID), (error) => {
    assert.equal(error.code, 'aborted');
    return true;
  });
});

test('a 2xx that is not JSON is a bad answer, not a crash', async () => {
  const { fetchImpl } = recorder([new Response('not json', { status: 200 })]);
  const client = createCaptureClient({ fetchImpl });
  await assert.rejects(client.me(), (error) => {
    assert.equal(error.code, 'bad-json');
    assert.equal(error.status, 200);
    return true;
  });
});

test('a base origin prefixes every path', async () => {
  const { calls, fetchImpl } = recorder([answer({ capture: false })]);
  const client = createCaptureClient({ fetchImpl, base: 'https://s4.example/' });
  await client.me();
  assert.equal(calls[0].url, 'https://s4.example/api/byrdit/captures/me');
});
