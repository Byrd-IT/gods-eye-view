#!/usr/bin/env node
// Static route candidates are not proof of a GET handler. Probing is opt-in and
// restricted to this reviewed allowlist; even GETs may fetch or mutate caches.
import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { pathToFileURL } from 'node:url';

const SAFE = new Set(['/api/rail/feeds', '/api/transit/feeds']);
const digest = value => createHash('sha256').update(String(value)).digest('hex').slice(0, 16);
const safePath = value => /^\/api\/[a-zA-Z0-9/_-]{1,150}$/.test(value) && !value.includes('//') ? value : null;

export function inventoryText(text, source) {
  const found = [];
  // Literal candidates only; templates and interpolated paths remain skipped.
  for (const match of text.matchAll(/\/api\/[A-Za-z0-9_./$?{}=&%:-]*/g)) {
    const raw = match[0];
    const route = safePath(raw);
    found.push({ path: route || '[dynamic-or-unsafe:' + digest(raw) + ']', source, skipped: route && SAFE.has(route) ? 'not probed by default' : 'unreviewed or dynamic candidate' });
  }
  return found;
}

export function inventoryBrowser(data) {
  const found = [];
  const visit = (node, depth = 0) => {
    if (!node || typeof node !== 'object' || depth > 30) return;
    if (String(node.method || '').toUpperCase() === 'GET' && typeof node.url === 'string') {
      try {
        const url = new URL(node.url, 'http://invalid.local');
        const route = safePath(url.pathname);
        if (route) found.push({ path: SAFE.has(route) ? route : '[browser-path:' + digest(route) + ']', source: 'browser GET', skipped: url.search || url.hash ? 'query or fragment omitted; not probed' : 'unreviewed browser path' });
      } catch { /* ignore invalid URL */ }
    }
    for (const value of Object.values(node)) visit(value, depth + 1);
  };
  visit(data);
  return found;
}

export function validateBase(base) {
  const url = new URL(base);
  if (url.protocol !== 'http:' || url.hostname !== '127.0.0.1' || !['4194', '4195'].includes(url.port) || url.pathname !== '/' || url.search || url.hash || url.username || url.password) throw new Error('Only isolated loopback ports 4194/4195 allowed');
  return url.origin;
}

function shape(value, depth = 0) {
  if (value === null) return { type: 'null' };
  if (Array.isArray(value)) return { type: 'array', length: value.length, ...(value.length && depth < 3 ? { item: shape(value[0], depth + 1) } : {}) };
  if (typeof value === 'object') {
    const fields = {};
    if (depth < 3) for (const key of Object.keys(value).sort().slice(0, 120)) fields[digest(key)] = shape(value[key], depth + 1);
    return { type: 'object', fields };
  }
  return { type: typeof value };
}
function diffShapes(a, b, location, out) {
  if (a.type !== b.type) { out.push(location + ': type'); return; }
  if (a.type === 'array') {
    if (Math.abs(a.length - b.length) > 0.1 * Math.max(a.length, b.length)) out.push(location + ': array lengths >10%');
    if (a.item && b.item) diffShapes(a.item, b.item, location + '[0]', out);
  }
  if (a.fields && b.fields) {
    const keys = Object.keys(a.fields), other = Object.keys(b.fields);
    if (keys.some(k => !other.includes(k)) || other.some(k => !keys.includes(k))) out.push(location + ': keys');
    for (const key of keys.filter(k => other.includes(k))) diffShapes(a.fields[key], b.fields[key], location + '.' + key, out);
  }
}
export function compare(a, b) {
  const out = [];
  if (a.error || b.error || a.skipped || b.skipped) out.push('incomplete comparison');
  for (const key of ['error', 'status', 'contentType', 'bridge', 'reason']) if (a[key] !== b[key]) out.push(key + ' differs');
  if (Object.hasOwn(a, 'body') && Object.hasOwn(b, 'body')) diffShapes(shape(a.body), shape(b.body), '$', out);
  return out;
}
export async function probe(base, route, fetchImpl = fetch) {
  validateBase(base);
  if (!SAFE.has(route)) return { skipped: 'not in reviewed allowlist' };
  try {
    const response = await fetchImpl(base + route, { redirect: 'manual', signal: AbortSignal.timeout(25000) });
    const contentType = (response.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
    const result = { status: response.status, contentType: digest(contentType), bridge: digest(response.headers.get('x-feed-bridge') || ''), reason: digest(response.headers.get('x-feed-reason') || '') };
    const reader = response.body?.getReader();
    let chunks = [], size = 0;
    if (reader) {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        size += value.length;
        if (size > 5_000_000) { await reader.cancel(); return { ...result, error: 'body-too-large' }; }
        chunks.push(value);
      }
    }
    if (contentType.includes('json')) {
      try { result.body = JSON.parse(Buffer.concat(chunks).toString('utf8')); }
      catch { result.error = 'invalid-json'; }
    } else result.body = contentType.includes('html') ? 'html' : contentType.startsWith('text/') ? 'text' : 'binary';
    return result;
  } catch { return { error: 'request-failed' }; }
}
async function walk(dir, root, out) {
  for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
    if (entry.name.startsWith('.') || entry.name === 'node_modules') continue;
    const file = path.join(dir, entry.name);
    if (entry.isDirectory()) await walk(file, root, out);
    else if (entry.isFile() && /\.[cm]?[jt]sx?$/.test(entry.name) && !/\.test\./.test(entry.name)) {
      const text = await fs.readFile(file, 'utf8');
      out.push(...inventoryText(text, path.relative(root, file)));
    }
  }
}
async function main() {
  const args = process.argv.slice(2);
  if (args.some(x => !['--probe', '--browser'].includes(x)) || args.filter(x => x === '--browser').length > 1) throw new Error('Usage: node scripts/api-parity-isolated.mjs [--probe] [--browser] (browser JSON on stdin)');
  const bases = [validateBase(process.env.DEV_URL || 'http://127.0.0.1:4194'), validateBase(process.env.PROD_URL || 'http://127.0.0.1:4195')];
  if (bases[0] === bases[1]) throw new Error('Bases must differ');
  const root = process.cwd(), candidates = [];
  for (const dir of ['src', 'server']) await walk(path.join(root, dir), root, candidates);
  if (args.includes('--browser')) {
    let input = '';
    for await (const chunk of process.stdin) { input += chunk; if (input.length > 10_000_000) throw new Error('Browser input too large'); }
    candidates.push(...inventoryBrowser(JSON.parse(input)));
  }
  const results = [];
  for (const route of [...new Set(candidates.filter(x => SAFE.has(x.path)).map(x => x.path))].sort()) {
    if (!args.includes('--probe')) continue;
    const [a, b] = await Promise.all(bases.map(base => probe(base, route)));
    const differences = compare(a, b);
    results.push({ path: route, dev: { ...a, ...(Object.hasOwn(a, 'body') ? { body: shape(a.body) } : {}) }, prod: { ...b, ...(Object.hasOwn(b, 'body') ? { body: shape(b.body) } : {}) }, differences });
  }
  // Never output raw bodies, query strings, header values, or JSON field names.
  console.log(JSON.stringify({ notes: 'Static candidates are not verified GETs; dynamic routes and queries are skipped. Arrays sample first item; keys hashed; depth 3; no raw values. Probes may affect upstream caches.', candidates, results }, null, 2));
}
if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) main().catch(() => { console.error('Parity inventory failed; check inputs and permissions'); process.exitCode = 1; });
