import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { atomicWriteJson, loadCandidates } from './store.js';

function withRoot(fn) {
  const dir = mkdtempSync(path.join(tmpdir(), 'loiter-store-'));
  try {
    fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test('an empty or missing directory yields zero points, never throws', () => {
  withRoot((root) => {
    const empty = loadCandidates(root);
    assert.deepEqual(empty.points, []);
    assert.deepEqual(empty.sources, []);
  });
  // A directory that was never created at all.
  const missing = loadCandidates(path.join('/nonexistent', 'loiter-xyz'));
  assert.deepEqual(missing.points, []);
});

test('merges every *.json file under root, non-json files ignored', () => {
  withRoot((root) => {
    atomicWriteJson(path.join(root, 'al.json'), {
      points: [{ id: 'a' }],
      scope: 'AL',
      method: 'm1',
      generatedFrom: 'al-raw.json',
    });
    atomicWriteJson(path.join(root, 'fl.json'), {
      points: [{ id: 'b' }, { id: 'c' }],
      scope: 'FL',
      method: 'm2',
      generatedFrom: 'fl-raw.json',
    });
    writeFileSync(path.join(root, 'notes.txt'), 'ignore me');
    const { points, sources } = loadCandidates(root);
    assert.equal(points.length, 3);
    assert.equal(sources.length, 2);
    assert.deepEqual(
      sources.map((s) => s.file).sort(),
      ['al.json', 'fl.json'],
    );
  });
});

test('a corrupt file is skipped, the rest still loads', () => {
  withRoot((root) => {
    atomicWriteJson(path.join(root, 'good.json'), {
      points: [{ id: 'x' }],
      scope: null,
      method: null,
      generatedFrom: 'good-raw.json',
    });
    writeFileSync(path.join(root, 'bad.json'), '{not valid json');
    const { points, sources } = loadCandidates(root);
    assert.equal(points.length, 1);
    assert.equal(sources.length, 1);
  });
});

test('re-running the loader on the same file is picked up on the very next read (no caching)', () => {
  withRoot((root) => {
    const file = path.join(root, 'al.json');
    atomicWriteJson(file, {
      points: [{ id: 'a' }],
      scope: null,
      method: null,
      generatedFrom: 'al-raw.json',
    });
    const first = loadCandidates(root);
    assert.equal(first.points.length, 1);
    // Re-run the loader (simulated): same file, more points, possibly in
    // the same millisecond as the write above.
    atomicWriteJson(file, {
      points: [{ id: 'a' }, { id: 'a2' }],
      scope: null,
      method: null,
      generatedFrom: 'al-raw.json',
    });
    const second = loadCandidates(root);
    assert.equal(second.points.length, 2);
  });
});

test('atomicWriteJson leaves no .tmp files behind and is readable immediately', () => {
  withRoot((root) => {
    const file = path.join(root, 'x.json');
    atomicWriteJson(file, { points: [], scope: null, method: null, generatedFrom: 'x' });
    const names = readdirSync(root);
    assert.ok(names.includes('x.json'));
    assert.ok(!names.some((n) => n.endsWith('.tmp')));
    const parsed = JSON.parse(readFileSync(file, 'utf8'));
    assert.deepEqual(parsed.points, []);
  });
});
