import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fetchLoiterCandidates } from './client.js';

function fakeFetch(outcome) {
  return async () => outcome;
}

test('a 200 with a valid body returns the parsed data', async () => {
  const data = await fetchLoiterCandidates({
    fetchImpl: fakeFetch({
      status: 200,
      json: async () => ({ points: [{ id: 'a' }], caveats: ['x'], sources: [{ file: 'a.json' }] }),
    }),
  });
  assert.deepEqual(data, {
    points: [{ id: 'a' }],
    caveats: ['x'],
    sources: [{ file: 'a.json' }],
  });
});

test('a 404 (unauthorized login, or no such route) returns null, not an error', async () => {
  const data = await fetchLoiterCandidates({
    fetchImpl: fakeFetch({ status: 404, json: async () => ({ error: 'not-found' }) }),
  });
  assert.equal(data, null);
});

test('a network failure (fetch throws) returns null', async () => {
  const data = await fetchLoiterCandidates({
    fetchImpl: async () => {
      throw new Error('network down');
    },
  });
  assert.equal(data, null);
});

test('a malformed JSON body returns null', async () => {
  const data = await fetchLoiterCandidates({
    fetchImpl: fakeFetch({
      status: 200,
      json: async () => {
        throw new SyntaxError('bad json');
      },
    }),
  });
  assert.equal(data, null);
});

test('a 200 body missing points[] returns null', async () => {
  const data = await fetchLoiterCandidates({
    fetchImpl: fakeFetch({ status: 200, json: async () => ({ not: 'points' }) }),
  });
  assert.equal(data, null);
});

test('with no fetch implementation available, returns null rather than throwing', async () => {
  const data = await fetchLoiterCandidates({ fetchImpl: undefined });
  assert.equal(data, null);
});
