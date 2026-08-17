#!/usr/bin/env node

/**
 * Tests for snapshot truncation and the dialog probe.
 * No running Chrome needed — truncateTree is pure and getSnapshot is driven
 * with a fake CDP client.
 */

import { getSnapshot, truncateTree, probePageResponsive, DEFAULT_MAX_CHARS } from '../src/snapshot.js';
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

let passed = 0;
let failed = 0;

function assert(condition, msg) {
  if (condition) {
    passed++;
    console.log(`  ✓ ${msg}`);
  } else {
    failed++;
    console.error(`  ✗ ${msg}`);
  }
}

// ── Test 1: short trees pass through untouched ───────────────────

console.log('\nTest 1: no truncation under the budget');

const short = ['- button "One" [ref=e1]', '- button "Two" [ref=e2]'].join('\n');
const r1 = truncateTree(short, DEFAULT_MAX_CHARS, '/tmp/full.txt');
assert(r1.truncated === false, 'truncated is false');
assert(r1.tree === short, 'tree is unchanged');
assert(r1.originalLength === undefined, 'originalLength is omitted');
assert(DEFAULT_MAX_CHARS === 15000, 'default budget is 15000 chars');

// Exactly at the budget is not truncated
const exact = 'x'.repeat(100);
assert(truncateTree(exact, 100).truncated === false, 'text exactly at the budget is kept whole');
assert(truncateTree(exact, 99).truncated === true, 'one char over the budget truncates');

// ── Test 2: truncation cuts on a line boundary ───────────────────

console.log('\nTest 2: truncation cuts at a line boundary');

const lines = Array.from({ length: 500 }, (_, i) => `- button "Button number ${i}" [ref=e${i + 1}]`);
const long = lines.join('\n');
const r2 = truncateTree(long, 1000, '/tmp/full.txt');

assert(r2.truncated === true, 'truncated is true');
assert(r2.originalLength === long.length, `originalLength is the full length (${long.length})`);

// The footer is separated from the body by a blank line
const body = r2.tree.split('\n… truncated:')[0].replace(/\n$/, '');
assert(body.length <= 1000, `body respects the budget (${body.length} <= 1000)`);
assert(long.startsWith(body), 'body is a prefix of the full tree');

const bodyLines = body.split('\n');
assert(
  bodyLines.every(l => lines.includes(l)),
  'every kept line is a whole line (no split lines)'
);
assert(bodyLines.length > 1, `kept more than one line (${bodyLines.length})`);

// ── Test 3: footer content ───────────────────────────────────────

console.log('\nTest 3: footer tells the agent where the rest is');

assert(r2.tree.includes('… truncated:'), 'footer marks the truncation');
assert(r2.tree.includes(`of ${lines.length} lines`), 'footer reports the total line count');
assert(r2.tree.includes(`of ${long.length} chars`), 'footer reports the total char count');
assert(r2.tree.includes('Full tree: /tmp/full.txt'), 'footer includes the saved path');
assert(r2.tree.includes('--no-truncate'), 'footer suggests --no-truncate');

const noPath = truncateTree(long, 1000);
assert(noPath.truncated === true, 'truncates without a path too');
assert(!noPath.tree.includes('Full tree:'), 'path line is omitted when there is no path');

// ── Test 4: disabling truncation ─────────────────────────────────

console.log('\nTest 4: truncation can be disabled');

assert(truncateTree(long, 0).tree === long, 'maxChars 0 disables truncation');
assert(truncateTree(long, Infinity).tree === long, 'Infinity disables truncation');
assert(truncateTree(long, undefined, undefined).truncated === false || long.length > DEFAULT_MAX_CHARS,
  'undefined maxChars falls back to the default budget');

// ── Test 5: a single unsplittable line is hard cut ───────────────

console.log('\nTest 5: single huge line');

const oneLine = 'y'.repeat(5000);
const r5 = truncateTree(oneLine, 1000, '/tmp/full.txt');
assert(r5.truncated === true, 'truncated is true');
assert(r5.tree.split('\n')[0].length === 1000, 'hard cut at the budget when there is no newline');

// ── Test 6: getSnapshot writes the full tree to the cache ────────

console.log('\nTest 6: getSnapshot saves oversized trees');

const cacheDir = mkdtempSync(join(tmpdir(), 'agent-chrome-snap-'));

/** Build a fake Accessibility.getFullAXTree() payload with N buttons. */
function fakeClient(buttonCount) {
  const nodes = [{
    nodeId: '1',
    role: { value: 'RootWebArea' },
    name: { value: 'Fake page' },
    backendDOMNodeId: 1,
    childIds: Array.from({ length: buttonCount }, (_, i) => String(i + 2)),
  }];
  for (let i = 0; i < buttonCount; i++) {
    nodes.push({
      nodeId: String(i + 2),
      role: { value: 'button' },
      name: { value: `Do the important thing number ${i}` },
      backendDOMNodeId: i + 2,
      childIds: [],
    });
  }
  return { Accessibility: { getFullAXTree: async () => ({ nodes }) } };
}

const big = await getSnapshot(fakeClient(1000), { interactive: true, compact: true, snapshotDir: cacheDir });

assert(big.truncated === true, 'oversized snapshot is truncated');
assert(big.tree.length < big.originalLength, 'printed tree is shorter than the original');
assert(typeof big.fullPath === 'string', 'fullPath is returned');
assert(big.tree.includes(big.fullPath), 'footer points at fullPath');
assert(Object.keys(big.refs).length === 1000, 'all 1000 refs are kept despite truncation');

const saved = readFileSync(big.fullPath, 'utf8');
assert(saved.length === big.originalLength, 'saved file holds the full tree');
assert(saved.includes('[ref=e1000]'), 'saved file contains refs past the cut');
assert(readdirSync(cacheDir).length === 1, 'exactly one file was written');

// Small pages are not saved or truncated
const small = await getSnapshot(fakeClient(3), { interactive: true, compact: true, snapshotDir: cacheDir });
assert(small.truncated === false, 'small snapshot is not truncated');
assert(small.fullPath === undefined, 'small snapshot writes no file');
assert(readdirSync(cacheDir).length === 1, 'no extra file written for the small snapshot');

// --no-truncate path
const whole = await getSnapshot(fakeClient(1000), { interactive: true, compact: true, maxChars: 0, snapshotDir: cacheDir });
assert(whole.truncated === false, 'maxChars 0 prints the whole tree');
assert(whole.tree.length === big.originalLength, 'whole tree matches the original length');

// ── Test 7: the cache is capped ──────────────────────────────────

console.log('\nTest 7: snapshot cache keeps only the newest 50 files');

const bigClient = fakeClient(1000);
for (let i = 0; i < 60; i++) {
  await getSnapshot(bigClient, { interactive: true, compact: true, snapshotDir: cacheDir });
}
const cached = readdirSync(cacheDir);
assert(cached.length === 50, `cache holds 50 files after 61 oversized snapshots (${cached.length})`);

const newest = cached.sort().at(-1);
const lastRun = await getSnapshot(bigClient, { interactive: true, compact: true, snapshotDir: cacheDir });
assert(lastRun.fullPath.endsWith(readdirSync(cacheDir).sort().at(-1)), 'the newest file is the latest snapshot');
assert(readdirSync(cacheDir).sort().at(-1) !== newest, 'a new file was added, not reused');
assert(readdirSync(cacheDir).length === 50, 'cache stays at 50');

rmSync(cacheDir, { recursive: true, force: true });

// ── Test 8: dialog probe ─────────────────────────────────────────

console.log('\nTest 8: probePageResponsive');

const live = await probePageResponsive({
  Runtime: { evaluate: async () => ({ result: { value: 1 } }) },
}, 200);
assert(live.responsive === true, 'responsive page reports responsive');
assert(live.dialogWarning === undefined, 'no warning for a responsive page');

const blocked = await probePageResponsive({
  Runtime: { evaluate: () => new Promise(() => {}) }, // never settles — dialog open
}, 100);
assert(blocked.responsive === false, 'blocked page reports unresponsive');
assert(
  blocked.dialogWarning.includes('Page.handleJavaScriptDialog'),
  'warning names Page.handleJavaScriptDialog'
);
assert(blocked.dialogWarning.includes('"accept":true'), 'warning shows the accept params');

// ── Summary ──────────────────────────────────────────────────────

console.log(`\n${passed + failed} tests: ${passed} passed, ${failed} failed\n`);
process.exit(failed > 0 ? 1 : 0);
