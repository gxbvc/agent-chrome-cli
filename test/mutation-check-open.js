#!/usr/bin/env node

/**
 * Mutation check for `open`: break the code on purpose, one way at a time, and
 * confirm test/test-open-new-tab.js (or test-batch-parse.js) fails. The source
 * file is restored after every mutation, even on a crash.
 *
 *   node test/mutation-check-open.js        # exit 0 when every mutation is caught
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');

const MUTATIONS = [
  { name: 'default open navigates the current tab again',
    file: 'src/batch.js', from: 'return !(parsed.here || explicitTab);', to: 'return false;' },
  { name: 'new tab is not made the current tab',
    file: 'src/tabs.js', from: '      map.__last = tab.shortId;\n      saveTabMap(port, map, agentId);\n      return { targetId, shortId: tab.shortId };', to: '      return { targetId, shortId: tab.shortId };' },
  { name: '--here creates a tab',
    file: 'src/batch.js', from: 'return !(parsed.here || explicitTab);', to: 'return !explicitTab;' },
  { name: 'explicit --tab tN open is ignored (opens a new tab)',
    file: 'src/batch.js', from: 'return !(parsed.here || explicitTab);', to: 'return !parsed.here;' },
  { name: '--new-tab throws again',
    file: 'src/batch.js', from: "else if (a === '--new-tab') newTab = true;", to: "else if (a === '--new-tab') throw new Error(\"open does not support --new-tab; use 'agent-chrome tab new <url>'\");" },
  { name: "open writes the new tab into another session's map (agent id dropped)",
    file: 'src/batch.js', from: 'const tab = await openNewTab(env.port, env.agentId);', to: 'const tab = await openNewTab(env.port, undefined);' },
  { name: 'batch keeps using the old connection after open',
    file: 'src/batch.js', from: '  env.client = client;\n', to: '' },
  { name: 'batch saves and resolves refs under the old tab',
    file: 'src/batch.js', from: '  env.targetId = tab.targetId;\n', to: '' },
  { name: 'run helpers keep using the old tab after open()',
    file: 'src/run.js', from: '        ({ client, targetId, shortId } = env);', to: '        void env;' },
  { name: 'open() in run ignores {here: true}',
    file: 'src/run.js', from: 'here: !!opts.here, ', to: 'here: false, ' },
  { name: 'new tab is closed again after open',
    file: 'src/batch.js', from: '    return { navigated: r.navigated, newTab: true, tab: tab.shortId };', to: '    await (await import("./connection.js")).closeTab(env.port, tab.targetId);\n    return { navigated: r.navigated, newTab: true, tab: tab.shortId };' },
];

let missed = 0;
for (const m of MUTATIONS) {
  const path = join(ROOT, m.file);
  const original = readFileSync(path, 'utf8');
  if (!original.includes(m.from)) {
    console.error(`✗ ${m.name}: mutation target not found in ${m.file} (update this script)`);
    missed++;
    continue;
  }
  try {
    writeFileSync(path, original.replace(m.from, m.to));
    const run = (t) => spawnSync('node', [join(ROOT, 'test', t)], { encoding: 'utf8', timeout: 60000 }).status;
    const caught = run('test-open-new-tab.js') !== 0 || run('test-batch-parse.js') !== 0;
    console.log(`${caught ? '✓ caught' : '✗ MISSED'}: ${m.name}`);
    if (!caught) missed++;
  } finally {
    writeFileSync(path, original);
  }
}

console.log(`\n${MUTATIONS.length - missed} of ${MUTATIONS.length} mutations caught`);
process.exit(missed ? 1 : 0);
