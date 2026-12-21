// Byrd-IT: aliases for private names. The real values live in the private settings file, never in the code.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import {
  ACCOUNT_SITE,
  ACCOUNT_SITE_ALIAS,
  SECURE_URL,
  SECURE_URL_ALIAS,
  SITE_ALIAS,
  SITE_NAME,
  SPLAT_GROUP_ALIAS,
  SPLAT_GROUP_NAME,
  SPLAT_GROUP_PREFIX,
  SPLAT_GROUP_PREFIX_ALIAS,
  idPrefixRegExp,
  withName,
} from './siteAlias.js';

const HERE = new URL('./siteAlias.js', import.meta.url).href;
const GROUPS = new URL('./basemap/overlayGroups.js', import.meta.url).href;

function child(source, env) {
  const clean = { ...process.env };
  for (const key of Object.keys(clean)) if (key.startsWith('VITE_GEV_')) delete clean[key];
  const run = spawnSync(process.execPath, ['--input-type=module', '-e', source], {
    env: { ...clean, ...env },
    encoding: 'utf8',
  });
  assert.equal(run.status, 0, run.stderr);
  return JSON.parse(run.stdout);
}

test('with nothing set, every name is the neutral alias', () => {
  // This process has no VITE_GEV_* value set by the harness.
  assert.equal(SITE_NAME, '');
  assert.equal(SPLAT_GROUP_NAME, '');
  assert.equal(SPLAT_GROUP_PREFIX, SPLAT_GROUP_PREFIX_ALIAS);
  assert.equal(ACCOUNT_SITE, ACCOUNT_SITE_ALIAS);
  assert.equal(SECURE_URL, SECURE_URL_ALIAS);
  assert.equal(withName('Ranch builds', SITE_ALIAS, SITE_NAME), 'Ranch builds');
  assert.equal(withName('Example splats', SPLAT_GROUP_ALIAS, SPLAT_GROUP_NAME), 'Example splats');
});

test('withName swaps only the alias word, and only when a real name is set', () => {
  assert.equal(withName('Ranch builds', 'Ranch', 'Home Ranch'), 'Home Ranch builds');
  assert.equal(withName('Ranch builds', 'Ranch', ''), 'Ranch builds');
  assert.equal(withName('Ranch builds', 'Ranch', 'Ranch'), 'Ranch builds');
});

test('idPrefixRegExp matches the prefix literally and only at the start', () => {
  const rx = idPrefixRegExp('odm-sp-a.b+c-');
  assert.ok(rx.test('odm-sp-a.b+c-1'));
  assert.ok(!rx.test('odm-sp-aXb+c-1'));
  assert.ok(!rx.test('x-odm-sp-a.b+c-1'));
});

test('settings from the private file reach the alias module and the layer groups', () => {
  const got = child(
    `const a = await import(${JSON.stringify(HERE)});
     const g = await import(${JSON.stringify(GROUPS)});
     console.log(JSON.stringify({
       site: a.SITE_NAME, group: a.SPLAT_GROUP_NAME, prefix: a.SPLAT_GROUP_PREFIX, account: a.ACCOUNT_SITE,
       secure: a.SECURE_URL,
       titles: g.OVERLAY_GROUPS.map((x) => x.title),
       match: g.OVERLAY_GROUPS.filter((x) => x.test.test('odm-sp-realprefix-1')).map((x) => x.id),
     }));`,
    {
      VITE_GEV_SITE_NAME: 'Home Ranch',
      VITE_GEV_SPLAT_GROUP_NAME: 'Barn',
      VITE_GEV_SPLAT_GROUP_PREFIX: 'odm-sp-realprefix-',
      VITE_GEV_ACCOUNT_SITE: 'accounts.example.net',
      VITE_GEV_SECURE_URL: 'https://secure.example.net',
    },
  );
  assert.equal(got.site, 'Home Ranch');
  assert.equal(got.group, 'Barn');
  assert.equal(got.prefix, 'odm-sp-realprefix-');
  assert.equal(got.account, 'accounts.example.net');
  assert.equal(got.secure, 'https://secure.example.net');
  assert.ok(got.titles.includes('Home Ranch builds'));
  assert.ok(got.titles.includes('Home Ranch splats'));
  assert.ok(got.titles.includes('Barn splats'));
  // the private group is matched before the general splat group (first match wins)
  assert.deepEqual(got.match.slice(0, 2), ['site-splats', 'ranch-splats']);
});

test('unusable settings fall back to the alias: markup, a non-https address, an over-long value', () => {
  const got = child(
    `const a = await import(${JSON.stringify(HERE)});
     console.log(JSON.stringify({ site: a.SITE_NAME, account: a.ACCOUNT_SITE, secure: a.SECURE_URL, prefix: a.SPLAT_GROUP_PREFIX }));`,
    {
      VITE_GEV_SITE_NAME: '<b>x</b>',
      VITE_GEV_ACCOUNT_SITE: 'a'.repeat(200),
      VITE_GEV_SECURE_URL: 'http://plain.example.net',
      VITE_GEV_SPLAT_GROUP_PREFIX: 'x{y}',
    },
  );
  assert.equal(got.site, '');
  assert.equal(got.account, ACCOUNT_SITE_ALIAS);
  assert.equal(got.secure, SECURE_URL_ALIAS);
  assert.equal(got.prefix, SPLAT_GROUP_PREFIX_ALIAS);
});
