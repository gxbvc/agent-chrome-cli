#!/usr/bin/env node

/**
 * Test batch line parsing: tokenizing, quoting, comments, and flag parsing.
 * No Chrome needed — this only exercises the parsing layer of src/batch.js.
 */

import {
  parseBatchLine,
  tokenize,
  parseSnapshotArgs,
  parseScreenshotArgs,
  parseOpenArg,
  isBatchCommand,
} from '../src/batch.js';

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

function assertEqual(actual, expected, msg) {
  const a = JSON.stringify(actual);
  const e = JSON.stringify(expected);
  assert(a === e, `${msg}${a === e ? '' : `  (got ${a}, want ${e})`}`);
}

function assertThrows(fn, msg) {
  try {
    fn();
    assert(false, `${msg} (did not throw)`);
  } catch {
    assert(true, msg);
  }
}

// ── Test 1: blank lines and comments ─────────────────────────────────

console.log('\nTest 1: Blank lines and comments are skipped');

assertEqual(parseBatchLine(''), null, 'empty line → null');
assertEqual(parseBatchLine('   '), null, 'whitespace-only line → null');
assertEqual(parseBatchLine('\t'), null, 'tab-only line → null');
assertEqual(parseBatchLine('# a comment'), null, 'comment → null');
assertEqual(parseBatchLine('   # indented comment'), null, 'indented comment → null');
assertEqual(parseBatchLine(undefined), null, 'undefined → null');
assertEqual(parseBatchLine(null), null, 'null → null');

// ── Test 2: simple commands ──────────────────────────────────────────

console.log('\nTest 2: Simple commands');

assertEqual(parseBatchLine('snapshot'), { cmd: 'snapshot', args: [] }, 'bare command');
assertEqual(parseBatchLine('  snapshot  '), { cmd: 'snapshot', args: [] }, 'surrounding whitespace trimmed');
assertEqual(parseBatchLine('SNAPSHOT'), { cmd: 'snapshot', args: [] }, 'command is lowercased');
assertEqual(parseBatchLine('snapshot -ic'), { cmd: 'snapshot', args: ['-ic'] }, 'command with a flag');
assertEqual(parseBatchLine('click @e5'), { cmd: 'click', args: ['@e5'] }, 'click with ref');
assertEqual(parseBatchLine('click 420 312'), { cmd: 'click', args: ['420', '312'] }, 'click with coordinates');
assertEqual(parseBatchLine('scroll   down    800'), { cmd: 'scroll', args: ['down', '800'] }, 'runs of spaces collapse');
assertEqual(parseBatchLine('press\tEnter'), { cmd: 'press', args: ['Enter'] }, 'tab separates args');
assertEqual(parseBatchLine('get url'), { cmd: 'get', args: ['url'] }, 'get url');

// ── Test 3: quoting ──────────────────────────────────────────────────

console.log('\nTest 3: Quoting');

assertEqual(parseBatchLine('fill @e3 "hello world"'),
  { cmd: 'fill', args: ['@e3', 'hello world'] }, 'double quotes keep spaces');
assertEqual(parseBatchLine("fill @e3 'hello world'"),
  { cmd: 'fill', args: ['@e3', 'hello world'] }, 'single quotes keep spaces');
assertEqual(parseBatchLine('fill @e3 ""'),
  { cmd: 'fill', args: ['@e3', ''] }, 'empty string is a real argument');
assertEqual(parseBatchLine('fill @e3 "say \\"hi\\""'),
  { cmd: 'fill', args: ['@e3', 'say "hi"'] }, 'escaped double quote inside double quotes');
assertEqual(parseBatchLine(`fill @e3 "it's fine"`),
  { cmd: 'fill', args: ['@e3', "it's fine"] }, 'single quote inside double quotes');
assertEqual(parseBatchLine(`fill @e3 'say "hi"'`),
  { cmd: 'fill', args: ['@e3', 'say "hi"'] }, 'double quote inside single quotes');
assertEqual(parseBatchLine(`fill @e3 'a\\nb'`),
  { cmd: 'fill', args: ['@e3', 'a\\nb'] }, 'single quotes are literal (no escapes)');
assertEqual(parseBatchLine('fill @e3 "line1\\nline2"'),
  { cmd: 'fill', args: ['@e3', 'line1\nline2'] }, '\\n becomes a newline in double quotes');
assertEqual(parseBatchLine('fill @e3 a\\ b'),
  { cmd: 'fill', args: ['@e3', 'a b'] }, 'backslash escapes a space outside quotes');
assertEqual(parseBatchLine('fill @e3 pre"quoted"post'),
  { cmd: 'fill', args: ['@e3', 'prequotedpost'] }, 'quotes can be mid-token');
assertEqual(parseBatchLine('fill @e3 "text" --append'),
  { cmd: 'fill', args: ['@e3', 'text', '--append'] }, 'flag after a quoted arg');
assertEqual(parseBatchLine('# "not a command"'), null, 'comment wins over quoting');
assertEqual(parseBatchLine('eval "JSON.stringify({a: 1})"'),
  { cmd: 'eval', args: ['JSON.stringify({a: 1})'] }, 'quoted JS stays one token');
assertEqual(parseBatchLine('eval document.title'),
  { cmd: 'eval', args: ['document.title'] }, 'unquoted JS');
assertEqual(parseBatchLine('upload @e3 "/tmp/my file.png"'),
  { cmd: 'upload', args: ['@e3', '/tmp/my file.png'] }, 'path with a space');

assertThrows(() => parseBatchLine('fill @e3 "unterminated'), 'unterminated double quote throws');
assertThrows(() => parseBatchLine("fill @e3 'unterminated"), 'unterminated single quote throws');
assertThrows(() => parseBatchLine('fill @e3 trailing\\'), 'trailing backslash throws');

// ── Test 4: tokenize directly ────────────────────────────────────────

console.log('\nTest 4: tokenize()');

assertEqual(tokenize(''), [], 'empty string → no tokens');
assertEqual(tokenize('   '), [], 'whitespace → no tokens');
assertEqual(tokenize('a b c'), ['a', 'b', 'c'], 'three bare tokens');
assertEqual(tokenize('"a b" c'), ['a b', 'c'], 'quoted token then bare token');
assertEqual(tokenize('a "" b'), ['a', '', 'b'], 'empty quoted token is kept');
assertEqual(tokenize('"a\\tb"'), ['a\tb'], '\\t becomes a tab inside double quotes');
assertEqual(tokenize('"a\\zb"'), ['azb'], 'unknown escape drops the backslash');

// ── Test 5: known commands ───────────────────────────────────────────

console.log('\nTest 5: Command names');

for (const cmd of ['snapshot', 'screenshot', 'click', 'fill', 'type', 'select', 'check',
  'uncheck', 'focus', 'hover', 'upload', 'press', 'scroll', 'scrollintoview', 'open',
  'back', 'forward', 'reload', 'wait', 'get', 'eval']) {
  assert(isBatchCommand(cmd), `${cmd} is a batch command`);
}
assert(isBatchCommand('exec') && isBatchCommand('evaluate'), 'eval aliases are batch commands');
assert(!isBatchCommand('tabs'), 'tabs is not a batch command');
assert(!isBatchCommand('emulate'), 'emulate is not a batch command');
assert(!isBatchCommand('bogus'), 'bogus is not a batch command');
assert(!isBatchCommand('toString'), 'inherited Object properties are not batch commands');

// ── Test 6: snapshot flags ───────────────────────────────────────────

console.log('\nTest 6: parseSnapshotArgs()');

assertEqual(parseSnapshotArgs([]),
  { interactive: true, compact: true, maxDepth: undefined, maxChars: undefined },
  'no flags → interactive + compact');
assertEqual(parseSnapshotArgs(['-i']).interactive, true, '-i sets interactive');
assertEqual(parseSnapshotArgs(['-c']),
  { interactive: false, compact: true, maxDepth: undefined, maxChars: undefined },
  '-c alone is compact only');
assertEqual(parseSnapshotArgs(['-ic']),
  { interactive: true, compact: true, maxDepth: undefined, maxChars: undefined }, '-ic sets both');
assertEqual(parseSnapshotArgs(['--full']),
  { interactive: false, compact: true, maxDepth: undefined, maxChars: undefined },
  '--full drops interactive-only, keeps compact');
assertEqual(parseSnapshotArgs(['--full', '--no-compact']),
  { interactive: false, compact: false, maxDepth: undefined, maxChars: undefined },
  '--full --no-compact is the raw tree');
assertEqual(parseSnapshotArgs(['-d', '3']).maxDepth, 3, '-d 3 sets depth');
assertEqual(parseSnapshotArgs(['--depth=4']).maxDepth, 4, '--depth=4 sets depth');
assertEqual(parseSnapshotArgs(['--max-chars', '500']).maxChars, 500, '--max-chars sets budget');
assertEqual(parseSnapshotArgs(['--no-truncate']).maxChars, 0, '--no-truncate sets maxChars 0');
assertThrows(() => parseSnapshotArgs(['--bogus']), 'unknown snapshot flag throws');
assertThrows(() => parseSnapshotArgs(['-d']), 'missing depth value throws');
assertThrows(() => parseSnapshotArgs(['-d', 'x']), 'non-numeric depth throws');

// ── Test 7: screenshot flags ─────────────────────────────────────────

console.log('\nTest 7: parseScreenshotArgs()');

assertEqual(parseScreenshotArgs([]),
  { path: undefined, fullPage: false, annotate: false, grid: false, gridSize: 50 },
  'no flags → plain viewport screenshot');
assertEqual(parseScreenshotArgs(['/tmp/a.png']).path, '/tmp/a.png', 'positional path');
assertEqual(parseScreenshotArgs(['--full']).fullPage, true, '--full');
assertEqual(parseScreenshotArgs(['--annotate']).annotate, true, '--annotate');
assertEqual(parseScreenshotArgs(['--grid']),
  { path: undefined, fullPage: false, annotate: false, grid: true, gridSize: 50 },
  '--grid defaults to 50px');
assertEqual(parseScreenshotArgs(['--grid', '25']).gridSize, 25, '--grid 25');
assertEqual(parseScreenshotArgs(['--grid=25']).gridSize, 25, '--grid=25');
assertEqual(parseScreenshotArgs(['--grid', '25']).path, undefined, 'grid size is not read as a path');
assertEqual(parseScreenshotArgs(['/tmp/a.png', '--grid', '25']).path, '/tmp/a.png',
  'path survives a grid size');

// ── Test 8: open flags ───────────────────────────────────────────────

console.log('\nTest 8: parseOpenArg()');

assertEqual(parseOpenArg(['https://example.com']), { url: 'https://example.com', here: false, newTab: false, keep: false }, 'plain URL passes through');
assertEqual(parseOpenArg(['--here', 'https://example.com']), { url: 'https://example.com', here: true, newTab: false, keep: false }, '--here before the URL');
assertEqual(parseOpenArg(['https://example.com', '--here']), { url: 'https://example.com', here: true, newTab: false, keep: false }, '--here after the URL');
assertEqual(parseOpenArg(['--help']), { help: true }, '--help is not treated as a URL');
assertEqual(parseOpenArg(['-h']), { help: true }, '-h is not treated as a URL');
assertEqual(parseOpenArg(['--new-tab', 'https://example.com']), { url: 'https://example.com', here: false, newTab: true, keep: false }, '--new-tab is accepted (same as the default)');
assertEqual(parseOpenArg(['https://example.com', '--new-tab']), { url: 'https://example.com', here: false, newTab: true, keep: false }, '--new-tab after the URL');
assertThrows(() => parseOpenArg(['--here', '--new-tab', 'https://example.com']), '--here with --new-tab throws');
assertThrows(() => parseOpenArg(['--bogus', 'https://example.com']), 'unknown flag throws instead of navigating');
assertThrows(() => parseOpenArg(['--here']), '--here without a URL throws');
assertThrows(() => parseOpenArg([]), 'missing url throws');

// ── Summary ──────────────────────────────────────────────────────────

console.log(`\n${passed + failed} tests: ${passed} passed, ${failed} failed\n`);
process.exit(failed > 0 ? 1 : 0);
