#!/usr/bin/env node
// Byrd-IT: load one AIS loiter-point candidate research file into the
// server-side store the loiter-candidates API reads (card t_7224d971).
// Re-runnable per file: running it again on the same input overwrites that
// input's output file (same basename), never duplicates it, and never
// touches any other input's output.
//
// Usage:
//   node scripts/load_loiter_candidates.mjs <input.json> [--region NAME]
//
// <input.json> is one of the research files (see server/byrdit/
// loiterCandidates/normalize.js for the two shapes understood). The output
// goes to GEV_LOITER_CANDIDATES_DIR (default ~/gev-data/loiter-candidates)
// as <basename-without-ext>.json, already normalized — the HTTP server only
// reads these, it never parses a raw research file itself.

import { readFileSync } from 'node:fs';
import path from 'node:path';
import { normalizeCandidateFile } from '../server/byrdit/loiterCandidates/normalize.js';
import {
  atomicWriteJson,
  defaultRoot,
} from '../server/byrdit/loiterCandidates/store.js';

function parseArgs(argv) {
  const positional = [];
  let region = null;
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--region') {
      region = argv[i + 1] ?? null;
      i += 1;
    } else {
      positional.push(argv[i]);
    }
  }
  return { input: positional[0], region };
}

function main() {
  const { input, region } = parseArgs(process.argv.slice(2));
  if (!input) {
    console.error(
      'Usage: node scripts/load_loiter_candidates.mjs <input.json> [--region NAME]',
    );
    process.exitCode = 2;
    return;
  }
  const resolved = path.resolve(input);
  const raw = JSON.parse(readFileSync(resolved, 'utf8'));
  const sourceFile = path.basename(resolved);
  const normalized = normalizeCandidateFile(raw, { sourceFile, region });
  const outBase = path.basename(resolved).replace(/\.json$/i, '');
  const outPath = path.join(defaultRoot(), `${outBase}.json`);
  atomicWriteJson(outPath, normalized);
  console.log(
    `loiter-candidates: ${sourceFile} -> ${outPath} (${normalized.points.length} points)`,
  );
}

main();
