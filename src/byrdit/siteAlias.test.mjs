// Byrd-IT: aliases for private names. The real values live in the private settings file, never in the code.
//
// The defaults are read in a child process with a clean environment: this test process may itself run with
// VITE_GEV_* set (a harness, or a shell that exported the settings file), and the alias module reads what
// is there when it loads. Everything the module itself exports is then checked against what the child saw,
// so no test here depends on those variables being unset.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import {
  ACCOUNT_SITE,
  ACCOUNT_SITE_ALIAS,
  SECURE_URL_ALIAS,
  SITE_ALIAS,
  SPLAT_GROUP_ALIAS,
  SPLAT_GROUP_PREFIX_ALIAS,
  accountSite,
  idPrefixRegExp,
} from './siteAlias.js';

const HERE = new URL('./siteAlias.js', import.meta.url).href;
const GROUPS = new URL('./basemap/overlayGroups.js', import.meta.url).href;
const I18N = new URL('../i18n/index.js', import.meta.url).href;

/** Run `source` in a child process with no VITE_GEV_* set, plus `env`; JSON.parse its output. */
function child(source, env) {
  const clean = { ...process.env };
  for (const key of Object.keys(clean))
    if (key.startsWith('VITE_GEV_')) delete clean[key];
  const run = spawnSync(
    process.execPath,
    ['--input-type=module', '-e', source],
    {
      env: { ...clean, ...env },
      encoding: 'utf8',
    },
  );
  assert.equal(run.status, 0, run.stderr);
  return JSON.parse(run.stdout);
}

// The group titles as the panel shows them: t(group.title, group.titleValues).
const I18N_IMPORT = `const i = await import(${JSON.stringify(I18N)});`;
const TITLES = 'g.OVERLAY_GROUPS.map((x) => i.t(x.title, x.titleValues))';

test('with nothing set, every name is the neutral alias and the titles word the aliases', () => {
  const got = child(
    `const a = await import(${JSON.stringify(HERE)});
     const g = await import(${JSON.stringify(GROUPS)});
     ${I18N_IMPORT}
     console.log(JSON.stringify({
       site: a.SITE_NAME, group: a.SPLAT_GROUP_NAME, prefix: a.SPLAT_GROUP_PREFIX,
       account: a.ACCOUNT_SITE, secure: a.SECURE_URL, titles: ${TITLES},
     }));`,
    {},
  );
  assert.equal(got.site, '');
  assert.equal(got.group, '');
  assert.equal(got.prefix, SPLAT_GROUP_PREFIX_ALIAS);
  assert.equal(got.account, ACCOUNT_SITE_ALIAS);
  assert.equal(got.secure, SECURE_URL_ALIAS);
  assert.ok(got.titles.includes(`${SITE_ALIAS} builds`), got.titles.join(', '));
  assert.ok(got.titles.includes(`${SITE_ALIAS} splats`), got.titles.join(', '));
  assert.ok(
    got.titles.includes(`${SPLAT_GROUP_ALIAS} splats`),
    got.titles.join(', '),
  );
});

test('accountSite() reads the setting when it is called, not when the module loads', () => {
  const got = child(
    `const a = await import(${JSON.stringify(HERE)});
     process.env.VITE_GEV_ACCOUNT_SITE = 'accounts.example.net';
     console.log(JSON.stringify({
       atImport: a.ACCOUNT_SITE,
       atCall: a.accountSite(),
       given: a.accountSite({ VITE_GEV_ACCOUNT_SITE: 'ops.example.net' }),
       none: a.accountSite({}),
       unusable: a.accountSite({ VITE_GEV_ACCOUNT_SITE: '<b>x</b>' }),
     }));`,
    {},
  );
  // The server imports the module long before a request answers; the message must still follow the value.
  assert.equal(got.atImport, ACCOUNT_SITE_ALIAS);
  assert.equal(got.atCall, 'accounts.example.net');
  assert.equal(got.given, 'ops.example.net');
  assert.equal(got.none, ACCOUNT_SITE_ALIAS);
  assert.equal(got.unusable, ACCOUNT_SITE_ALIAS);
  // This process's own environment, whatever it is: the same value the constant holds.
  assert.equal(accountSite(), ACCOUNT_SITE);
});

test('idPrefixRegExp matches the prefix literally and only at the start', () => {
  const rx = idPrefixRegExp('odm-sp-a.b+c-');
  assert.ok(rx.test('odm-sp-a.b+c-1'));
  assert.ok(!rx.test('odm-sp-aXb+c-1'));
  assert.ok(!rx.test('x-odm-sp-a.b+c-1'));
});

test('settings from the private file reach the alias module, the layer groups and their titles', () => {
  const got = child(
    `const a = await import(${JSON.stringify(HERE)});
     const g = await import(${JSON.stringify(GROUPS)});
     ${I18N_IMPORT}
     console.log(JSON.stringify({
       site: a.SITE_NAME, group: a.SPLAT_GROUP_NAME, prefix: a.SPLAT_GROUP_PREFIX, account: a.ACCOUNT_SITE,
       secure: a.SECURE_URL,
       keys: g.OVERLAY_GROUPS.map((x) => x.title),
       titles: ${TITLES},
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
  // The keys are the same in every locale; the name is a value, so a catalog can word it its own way.
  assert.ok(got.keys.includes('{site} builds'));
  assert.ok(got.keys.includes('{site} splats'));
  assert.ok(got.keys.includes('{group} splats'));
  assert.ok(got.titles.includes('Home Ranch builds'), got.titles.join(', '));
  assert.ok(got.titles.includes('Home Ranch splats'), got.titles.join(', '));
  assert.ok(got.titles.includes('Barn splats'), got.titles.join(', '));
  // the private group is matched before the general splat group (first match wins)
  assert.deepEqual(got.match.slice(0, 2), ['site-splats', 'ranch-splats']);
});

test('the splat prefix is lower-cased, so a prefix written in capitals still selects its group', () => {
  const got = child(
    `const a = await import(${JSON.stringify(HERE)});
     const g = await import(${JSON.stringify(GROUPS)});
     console.log(JSON.stringify({
       prefix: a.SPLAT_GROUP_PREFIX,
       match: g.OVERLAY_GROUPS.filter((x) => x.test.test('odm-sp-upper-1')).map((x) => x.id),
     }));`,
    { VITE_GEV_SPLAT_GROUP_PREFIX: 'ODM-SP-Upper-' },
  );
  assert.equal(got.prefix, 'odm-sp-upper-');
  // The private group takes the id before the general splat group, so the lower-cased prefix matched.
  assert.equal(got.match[0], 'site-splats');
});

test('unusable settings fall back to the alias: markup, a non-https address, an over-long value', () => {
  const got = child(
    `const a = await import(${JSON.stringify(HERE)});
     const g = await import(${JSON.stringify(GROUPS)});
     ${I18N_IMPORT}
     console.log(JSON.stringify({
       site: a.SITE_NAME, account: a.ACCOUNT_SITE, secure: a.SECURE_URL,
       prefix: a.SPLAT_GROUP_PREFIX, titles: ${TITLES},
     }));`,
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
  assert.ok(got.titles.includes(`${SITE_ALIAS} builds`), got.titles.join(', '));
  assert.ok(
    got.titles.includes(`${SPLAT_GROUP_ALIAS} splats`),
    got.titles.join(', '),
  );
});
