#!/usr/bin/env node

/**
 * End-to-end tests for `open` (new tab by default; --here navigates the current
 * tab). Runs the real CLI against a fake CDP endpoint (test/fake-cdp.js) with a
 * throwaway HOME, so it never touches Chrome on :9222 or ~/.agent-chrome.
 * "Session" = --agent-id: each id has its own tab map and its own current tab.
 *
 *   node test/test-open-new-tab.js
 */

import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { startFakeChrome } from './fake-cdp.js';

const BIN = join(dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'agent-chrome.js');

let passed = 0;
let failed = 0;
function assert(cond, msg) {
  if (cond) { passed++; console.log(`  ✓ ${msg}`); }
  else { failed++; console.error(`  ✗ ${msg}`); }
}
function eq(actual, expected, msg) {
  const ok = JSON.stringify(actual) === JSON.stringify(expected);
  assert(ok, ok ? msg : `${msg} (got ${JSON.stringify(actual)}, want ${JSON.stringify(expected)})`);
}

/** Run the CLI as a child process (async: the fake server shares this event loop). */
function cli(env, args, input) {
  return new Promise(resolve => {
    const child = spawn('node', [BIN, '--port', String(env.fake.port), ...args], {
      // KEEP_TABS: the older tests below check where tabs go and stay; the keep/close rules have their own tests
      env: { PATH: process.env.PATH, HOME: env.home, ...(env.noKeep ? {} : { AGENT_CHROME_KEEP_TABS: '1' }), ...(env.extraEnv || {}) },
    });
    let out = '', err = '';
    child.stdout.on('data', d => { out += d; });
    child.stderr.on('data', d => { err += d; });
    child.on('close', code => resolve({ code, out: out.trim(), err: err.trim() }));
    if (input !== undefined) child.stdin.end(input); else child.stdin.end();
  });
}

/** Fresh fake Chrome with three tabs and a throwaway HOME. */
async function scenario(fn) {
  const home = mkdtempSync(join(tmpdir(), 'ac-open-test-'));
  const fake = await startFakeChrome([
    { url: 'https://one.test/' }, { url: 'https://two.test/' }, { url: 'https://three.test/' },
  ]);
  const env = { home, fake };
  try {
    await fn(env);
  } finally {
    await fake.stop();
    rmSync(home, { recursive: true, force: true });
  }
}

function mapOf(env, agent) {
  const p = join(env.home, '.agent-chrome', agent, `${env.fake.port}-tabs.json`);
  return existsSync(p) ? JSON.parse(readFileSync(p, 'utf8')) : null;
}
const idOf = (env, short, agent) => mapOf(env, agent)[short];
const urls = (env) => env.fake.targets.map(t => t.url);
const ORIGINAL = ['https://one.test/', 'https://two.test/', 'https://three.test/'];

/** Give session `agent` a tab map and make `short` its current tab. */
async function seed(env, agent, short) {
  const r = await cli(env, ['--agent-id', agent, '--tab', short, 'get', 'url']);
  assert(r.code === 0, `seed ${agent} on ${short}`);
}

async function main() {
  console.log('\nTest 1: default open makes a new tab and it becomes current');
  await scenario(async env => {
    await seed(env, 'A', 't2');
    const r = await cli(env, ['--agent-id', 'A', 'open', 'https://new.test/']);
    eq(r.code, 0, 'exit 0');
    assert(/^ok open https:\/\/new\.test\/ tab=t4$/.test(r.out), `output names the tab id (${r.out})`);
    eq(env.fake.callsTo('Target.createTarget').length, 1, 'one target created');
    eq(urls(env).slice(0, 3), ORIGINAL, 'existing tabs not navigated');
    eq(urls(env)[3], 'https://new.test/', 'new tab holds the URL');
    eq(env.fake.callsTo('Page.navigate').map(c => c.targetId), [env.fake.targets[3].id], 'Page.navigate hit only the new target');
    eq(mapOf(env, 'A').__last, 't4', 'new tab is the current tab');
    eq(env.fake.callsTo('Target.closeTarget').length, 0, 'tab is not auto-closed');
    // an old script keeps working: later commands without --tab use the new page
    const g = await cli(env, ['--agent-id', 'A', 'get', 'url']);
    eq(g.out, 'https://new.test/', 'get url without --tab reads the new tab');
    const s = await cli(env, ['--agent-id', 'A', 'snapshot']);
    assert(s.out.includes('page:https://new.test/') && s.out.startsWith('[t4]'), 'snapshot without --tab reads the new tab');
  });

  console.log('\nTest 2: --here navigates the current tab and creates none');
  for (const argv of [['open', 'https://here.test/', '--here'], ['open', '--here', 'https://here.test/']]) {
    await scenario(async env => {
      await seed(env, 'A', 't2');
      const r = await cli(env, ['--agent-id', 'A', '--allow-foreign', ...argv]);
      eq(r.out, 'ok open https://here.test/', `${argv.slice(1).join(' ')}: old output, no tab id`);
      eq(env.fake.callsTo('Target.createTarget').length, 0, 'no target created');
      eq(urls(env), ['https://one.test/', 'https://here.test/', 'https://three.test/'], 'only the current tab (t2) navigated');
      eq(mapOf(env, 'A').__last, 't2', 'current tab unchanged');
    });
  }

  console.log('\nTest 3: --tab tN open navigates that tab only');
  await scenario(async env => {
    await seed(env, 'A', 't2');
    const r = await cli(env, ['--agent-id', 'A', '--allow-foreign', '--tab', 't3', 'open', 'https://explicit.test/']);
    eq(r.out, 'ok open https://explicit.test/', 'old output');
    eq(env.fake.callsTo('Target.createTarget').length, 0, 'no target created');
    eq(urls(env), ['https://one.test/', 'https://two.test/', 'https://explicit.test/'], 'only t3 navigated');
    eq(mapOf(env, 'A').__last, 't3', '--tab sets the current tab as before');
  });

  console.log('\nTest 4: open --new-tab works (no error) and equals the default');
  for (const argv of [['open', '--new-tab', 'https://nt.test/'], ['open', 'https://nt.test/', '--new-tab']]) {
    await scenario(async env => {
      await seed(env, 'A', 't2');
      const r = await cli(env, ['--agent-id', 'A', ...argv]);
      eq(r.code, 0, `${argv.slice(1).join(' ')}: exit 0`);
      eq(r.out, 'ok open https://nt.test/ tab=t4', 'same output as the default');
      eq(env.fake.callsTo('Target.createTarget').length, 1, 'one target created');
      eq(mapOf(env, 'A').__last, 't4', 'new tab is current');
    });
  }
  await scenario(async env => {
    await seed(env, 'A', 't2');
    const r = await cli(env, ['--agent-id', 'A', '--tab', 't3', 'open', '--new-tab', 'https://nt2.test/']);
    eq(env.fake.callsTo('Target.createTarget').length, 1, '--tab t3 open --new-tab still makes a new tab');
    eq(urls(env).slice(0, 3), ORIGINAL, 'and t3 is not navigated');
    assert(r.code === 0, 'exit 0');
  });
  await scenario(async env => {
    const r = await cli(env, ['--agent-id', 'A', 'open', '--here', '--new-tab', 'https://x.test/']);
    assert(r.code === 1 && /cannot be used together/.test(r.err), '--here with --new-tab is an error');
    eq(env.fake.callsTo('Page.navigate').length, 0, 'and navigates nothing');
  });

  console.log('\nTest 5: a second session is untouched');
  await scenario(async env => {
    await seed(env, 'A', 't1');
    await seed(env, 'B', 't3');
    const bBefore = readFileSync(join(env.home, '.agent-chrome', 'B', `${env.fake.port}-tabs.json`), 'utf8');
    const bTarget = idOf(env, 't3', 'B');
    await cli(env, ['--agent-id', 'A', 'open', 'https://a-only.test/']);
    eq(mapOf(env, 'A').__last, 't4', 'session A now points at its new tab');
    eq(readFileSync(join(env.home, '.agent-chrome', 'B', `${env.fake.port}-tabs.json`), 'utf8'), bBefore, "session B's tab map file is byte-for-byte unchanged");
    eq(mapOf(env, 'B').__last, 't3', "session B's current tab is still t3");
    const g = await cli(env, ['--agent-id', 'B', 'get', 'url']);
    eq(g.out, 'https://three.test/', 'B without --tab still reads its own tab');
    eq(env.fake.targets.find(t => t.id === bTarget).url, 'https://three.test/', "B's page was never navigated");
    // and B opening later does not move A
    await cli(env, ['--agent-id', 'B', 'open', 'https://b-only.test/']);
    eq(mapOf(env, 'A').__last, 't4', "B's open leaves A's current tab alone");
    eq((await cli(env, ['--agent-id', 'A', 'get', 'url'])).out, 'https://a-only.test/', 'A still reads its own new page');
  });

  console.log('\nTest 6: batch — open, then snapshot and click without --tab use the new tab');
  await scenario(async env => {
    await seed(env, 'A', 't2');
    await seed(env, 'B', 't3');
    const r = await cli(env, ['--agent-id', 'A', 'batch'], 'open https://batch.test/\nget url\nsnapshot\nclick @e1\n');
    eq(r.code, 0, `exit 0 (${r.err})`);
    const lines = r.out.split('\n');
    eq(lines[0], 'ok open https://batch.test/ tab=t4', 'open line prints the tab id');
    eq(lines[1], 'https://batch.test/', 'next line reads the new tab');
    assert(r.out.includes('[t4] https://batch.test/') && r.out.includes('page:https://batch.test/'), 'snapshot is of the new tab');
    assert(lines.some(l => l === 'ok click @e1 role=button name="page:https://batch.test/"'), 'click @e1 resolves the ref taken on the new tab');
    const newId = env.fake.targets[3].id;
    eq(env.fake.callsTo('Accessibility.getFullAXTree').map(c => c.targetId), [newId], 'AX tree read only on the new target');
    eq(env.fake.callsTo('Runtime.callFunctionOn').every(c => c.targetId === newId) && env.fake.callsTo('Runtime.callFunctionOn').length > 0, true, 'click ran on the new target');
    assert(existsSync(join(env.home, '.agent-chrome', 'A', `${env.fake.port}-${newId.slice(0, 8)}.refs.json`)), 'refs saved under the new target');
    eq(urls(env).slice(0, 3), ORIGINAL, 'old tabs untouched');
    eq(mapOf(env, 'A').__last, 't4', 'new tab is current after the batch');
    eq(mapOf(env, 'B').__last, 't3', 'session B untouched');
    eq((await cli(env, ['--agent-id', 'A', 'get', 'url'])).out, 'https://batch.test/', 'a later single command still uses it');
  });

  console.log('\nTest 7: batch — two opens, --here, and an outer --tab');
  await scenario(async env => {
    await seed(env, 'A', 't2');
    const r = await cli(env, ['--agent-id', 'A', 'batch'], 'open https://first.test/\nopen https://second.test/\nget url\nopen https://moved.test/ --here\nget url\n');
    eq(r.code, 0, `exit 0 (${r.err})`);
    eq(r.out.split('\n'), [
      'ok open https://first.test/ tab=t4', 'ok open https://second.test/ tab=t5', 'https://second.test/',
      'ok open https://moved.test/', 'https://moved.test/',
    ], 'second open switches to tab 2; --here moves that tab only');
    eq(urls(env), [...ORIGINAL, 'https://first.test/', 'https://moved.test/'], 'tabs: originals untouched, first kept, second moved by --here');
    eq(env.fake.callsTo('Target.createTarget').length, 2, 'two targets created, none closed');
  });
  await scenario(async env => {
    await seed(env, 'A', 't1');
    const r = await cli(env, ['--agent-id', 'A', '--tab', 't3', 'batch'], 'open https://line.test/\nget url\n');
    eq(r.out.split('\n'), ['ok open https://line.test/ tab=t4', 'https://line.test/'], 'a batch `open` line makes a new tab even when the batch started on --tab t3');
    eq(urls(env).slice(0, 3), ORIGINAL, 't3 not navigated');
    const h = await cli(env, ['--agent-id', 'A', '--allow-foreign', '--tab', 't3', 'batch'], 'open https://line2.test/ --here\n');
    eq(h.out, 'ok open https://line2.test/', '--here in a batch navigates the batch tab');
    eq(urls(env)[2], 'https://line2.test/', 't3 navigated by --here');
  });

  console.log('\nTest 8: run — open() makes a new tab; helpers follow it; { here: true } is the old way');
  await scenario(async env => {
    await seed(env, 'A', 't2');
    const r = await cli(env, ['--agent-id', 'A', 'run',
      'const o = await open("https://run.test/"); const t = await snapshot(); return { o, url: await getUrl(), seen: t.includes("page:https://run.test/") };']);
    eq(r.code, 0, `exit 0 (${r.err})`);
    eq(JSON.parse(r.out), { o: { navigated: 'https://run.test/', newTab: true, tab: 't4' }, url: 'https://run.test/', seen: true }, 'open() returns the tab; getUrl and snapshot use it');
    eq(urls(env).slice(0, 3), ORIGINAL, 'old tabs untouched');
    eq(mapOf(env, 'A').__last, 't4', 'new tab is current');
    const h = await cli(env, ['--agent-id', 'A', 'run', 'await open("https://runhere.test/", { here: true }); return await getUrl()']);
    eq(h.out, 'https://runhere.test/', 'open(url, {here:true}) navigates the current tab');
    eq(env.fake.callsTo('Target.createTarget').length, 1, 'and creates no further tab');
  });

  console.log('\nTest 9: open help and bad flags');
  await scenario(async env => {
    const h = await cli(env, ['open', '--help']);
    assert(h.code === 0 && h.out.includes('--here') && h.out.includes('NEW tab'), 'open --help prints the new usage');
    eq(env.fake.calls.length, 0, 'open --help touches no tab');
    const bad = await cli(env, ['open', '--bogus', 'https://x.test/']);
    assert(bad.code === 1 && /Unknown open flag/.test(bad.err), 'unknown flag is an error, not a URL');
    eq(env.fake.callsTo('Page.navigate').length, 0, 'and navigates nothing');
  });

  console.log('\nTest 10: new tabs open in the BACKGROUND');
  await scenario(async env => {
    await cli(env, ['--agent-id', 'A', 'open', 'https://bg.test/']);
    const c = env.fake.callsTo('Target.createTarget');
    eq(c.length, 1, 'one target created');
    eq(c[0].params.background, true, 'createTarget asks for background: true');
    eq(env.fake.callsTo('Target.activateTarget').length + env.fake.callsTo('Page.bringToFront').length, 0, 'nothing activates or raises it');
    await cli(env, ['--agent-id', 'A', 'tab', 'new', 'https://bg2.test/']);
    eq(env.fake.callsTo('Target.createTarget')[1].params.background, true, 'tab new is background too');
  });

  console.log('\nTest 11: batch and run close the tabs they opened; --keep-tabs keeps them');
  await scenario(async env => {
    env.noKeep = true;
    const r = await cli(env, ['--agent-id', 'A', 'batch'], 'open https://b1.test/\nget url\nopen https://b2.test/\nget url\n');
    eq(r.out.split('\n'), ['ok open https://b1.test/ tab=t4', 'https://b1.test/', 'ok open https://b2.test/ tab=t5', 'https://b2.test/'], 'batch output as before');
    eq(env.fake.callsTo('Target.closeTarget').length, 2, 'both tabs the batch opened are closed');
    eq(urls(env), ORIGINAL, 'only the original tabs are left');
    const s = await cli(env, ['--agent-id', 'A', 'run', 'await open("https://r1.test/"); return await getUrl()']);
    eq(s.out, 'https://r1.test/', 'run works');
    eq(urls(env), ORIGINAL, 'run closed its tab too');
    const k = await cli(env, ['--agent-id', 'A', '--keep-tabs', 'batch'], 'open https://k1.test/\n');
    eq(k.code, 0, 'keep-tabs batch ok');
    eq(urls(env), [...ORIGINAL, 'https://k1.test/'], '--keep-tabs leaves the tab');
  });
  await scenario(async env => {
    env.noKeep = true;
    await cli(env, ['--agent-id', 'A', 'open', 'https://single.test/']);
    eq(urls(env), [...ORIGINAL, 'https://single.test/'], 'a single open leaves its tab for the next command');
    const c = await cli(env, ['--agent-id', 'A', 'tab', 'close']);
    assert(c.code === 0 && /Closed tab/.test(c.out), `tab close closes a tab you opened (${c.out || c.err})`);
    eq(urls(env), ORIGINAL, 'and it is gone');
  });

  console.log('\nTest 12: input only on tabs this session opened');
  await scenario(async env => {
    await seed(env, 'A', 't2');
    const noInput = () => env.fake.callsTo('Input.dispatchKeyEvent').length + env.fake.callsTo('Runtime.callFunctionOn').length;
    for (const argv of [['press', 'Enter'], ['click', '@e1'], ['fill', '@e1', 'x'], ['type', '@e1', 'x'], ['reload'], ['back'], ['tab', 'close', 't3'],
                        ['cdp', 'Input.dispatchKeyEvent', '--params', '{"type":"keyDown"}'], ['cdp', 'Page.navigate', '--params', '{"url":"https://x.test/"}']]) {
      const r = await cli(env, ['--agent-id', 'A', ...(argv[0] === 'tab' ? [] : []), ...argv]);
      assert(r.code === 1 && /Refused/.test(r.err), `${argv.slice(0, 2).join(' ')} on a tab it did not open is refused (${(r.err || r.out).slice(0, 60)})`);
    }
    eq(noInput(), 0, 'no key press or click reached the page');
    eq(env.fake.callsTo('Page.navigate').length, 0, 'nothing navigated');
    eq(env.fake.callsTo('Target.closeTarget').length, 0, 'nothing closed');
    const b = await cli(env, ['--agent-id', 'A', 'batch'], 'get url\npress Enter\n');
    assert(b.code === 1 && /Refused/.test(b.err), 'a batch input step is refused too');
    const run = await cli(env, ['--agent-id', 'A', 'run', 'await press("Enter")']);
    assert(run.code === 1 && /Refused/.test(run.err), 'a run helper is refused too');
    // reading works on any tab
    eq((await cli(env, ['--agent-id', 'A', 'get', 'url'])).out, 'https://two.test/', 'get url works on a foreign tab');
    const s = await cli(env, ['--agent-id', 'A', 'snapshot']);
    assert(s.code === 0 && s.out.startsWith('[t2]'), 'snapshot works on a foreign tab');
    const ev = await cli(env, ['--agent-id', 'A', 'eval', 'location.href']);
    eq(ev.code, 0, 'eval (read) works on a foreign tab');
    // the override
    const ok = await cli(env, ['--agent-id', 'A', '--allow-foreign', 'press', 'Enter']);
    eq(ok.code, 0, `--allow-foreign lets it through (${ok.err})`);
    // a tab it opened is fine
    await cli(env, ['--agent-id', 'A', 'open', 'https://mine.test/']);
    const mine = await cli(env, ['--agent-id', 'A', 'press', 'Enter']);
    eq(mine.code, 0, `input on its own tab works (${mine.err})`);
  });
  await scenario(async env => {
    await cli(env, ['--agent-id', 'A', 'open', 'https://a-tab.test/']);
    const idA = env.fake.targets[3].id;
    const b = await cli(env, ['--agent-id', 'B', '--tab', 't4', 'press', 'Enter']);
    assert(b.code === 1 && /Refused/.test(b.err), "another session cannot type into A's tab");
    eq(env.fake.callsTo('Input.dispatchKeyEvent', idA).length, 0, "and no key reached A's tab");
  });

  console.log('\nTest 13: the idle sweep closes only tabs agents opened and left');
  await scenario(async env => {
    env.extraEnv = { AGENT_CHROME_IDLE_MIN: '0.002' };
    await cli(env, ['--agent-id', 'A', 'open', 'https://idle.test/']);
    await cli(env, ['--agent-id', 'A', 'open', 'https://kept.test/', '--keep']);
    await new Promise(r => setTimeout(r, 400));
    const t = await cli(env, ['--agent-id', 'B', 'tabs']);
    eq(urls(env), [...ORIGINAL, 'https://kept.test/'], 'the idle tab is closed; the --keep tab and the original tabs stay');
    assert(t.code === 0, 'tabs still works');
  });

  console.log('\nTest 14: a tab ID that is gone: the error shows no title and no address of any open tab');
  await scenario(async env => {
    const r = await cli(env, ['--agent-id', 'A', '--tab', 't99', 'get', 'url']);
    assert(r.code !== 0 && /not found/.test(r.err) && /agent-chrome tabs/.test(r.err), 'it fails and names the tabs command');
    const said = r.out + r.err;
    assert(env.fake.targets.length === 3 && env.fake.targets.every(t => !said.includes(t.title) && !said.includes(t.url)), 'no title or address in the output');
  });

  console.log(`\n${passed + failed} tests: ${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
}

main().catch(err => { console.error(err); process.exit(1); });
