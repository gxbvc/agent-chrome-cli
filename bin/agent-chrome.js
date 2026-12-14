#!/usr/bin/env node

/**
 * agent-chrome — CLI for AI agents to interact with a running Chrome via CDP.
 *
 * Usage:
 *   agent-chrome tabs                         List all tabs
 *   agent-chrome [--tab t1] batch             Many commands, one connection
 *   agent-chrome [--tab t1] run "<js>"        JS script with browser helpers
 *   agent-chrome [--tab t1] snapshot [-ic]    Accessibility snapshot
 *   agent-chrome [--tab t1] click @e5         Click element
 *   agent-chrome [--tab t1] fill @e3 "text"   Clear and fill
 *   agent-chrome [--tab t1] screenshot        Take screenshot
 *   agent-chrome open <url> [--here]          New tab (current tab); --here navigates the current tab
 *   agent-chrome --help                       Show help
 */

import { getTabs, resolveTab } from '../src/tabs.js';
import { connectToTarget, createTab, closeTab, createWindow, closeWindow, listTargets } from '../src/connection.js';
import { getSnapshot, probePageResponsive, getFrameSummary } from '../src/snapshot.js';
import { saveRefs, saveTabMap, loadTabMap } from '../src/refs.js';
import * as actions from '../src/actions.js';
import * as network from '../src/network.js';
import * as consoleMon from '../src/console-log.js';
import { runBatch, runStep, parseOpenArg, opensNewTab, closeOpened, setKeepTabs, OPEN_USAGE } from '../src/batch.js';
import { configure as configureOwned, markOwned, forget, assertMayAct, isInputCdp, sweepIdle } from '../src/owned.js';
import { runScript } from '../src/run.js';
import { maskCdpResult } from '../src/mask.js';
import { readFile } from 'node:fs/promises';

// ── Parse arguments ──────────────────────────────────────────────────

const args = process.argv.slice(2);
let port = parseInt(process.env.AGENT_CHROME_PORT || '9222', 10);
let tabArg = undefined;
let agentId = process.env.AGENT_CHROME_ID || undefined;
let timeout = parseInt(process.env.AGENT_CHROME_TIMEOUT || '30', 10); // seconds
let timeoutSet = process.env.AGENT_CHROME_TIMEOUT !== undefined;
let allowForeign = false;

// Extract --port, --tab, and --agent-id flags
const positional = [];
for (let i = 0; i < args.length; i++) {
  if (args[i] === '--port' || args[i] === '-p') {
    port = parseInt(args[++i], 10);
  } else if (args[i] === '--tab' || args[i] === '-t') {
    tabArg = args[++i];
  } else if (args[i] === '--agent-id') {
    agentId = args[++i];
  } else if (args[i] === '--allow-foreign') {
    allowForeign = true;
  } else if (args[i] === '--keep-tabs') {
    setKeepTabs(true);
  } else if (args[i] === '--timeout') {
    timeout = parseInt(args[++i], 10);
    timeoutSet = true;
  } else if (args[i].startsWith('--port=')) {
    port = parseInt(args[i].split('=')[1], 10);
  } else if (args[i].startsWith('--tab=')) {
    tabArg = args[i].split('=')[1];
  } else if (args[i].startsWith('--agent-id=')) {
    agentId = args[i].split('=')[1];
  } else if (args[i].startsWith('--timeout=')) {
    timeout = parseInt(args[i].split('=')[1], 10);
    timeoutSet = true;
  } else {
    positional.push(args[i]);
  }
}

const command = positional[0];
const restArgs = positional.slice(1);
configureOwned({ agentId, allowForeign });

// A batch/script is many steps in one process — 30s is a footgun there.
if (!timeoutSet && (command === 'batch' || command === 'run')) timeout = 300;

// ── Help ─────────────────────────────────────────────────────────────

if (!command || command === '--help' || command === '-h' || command === 'help') {
  console.log(`agent-chrome — interact with your running Chrome via CDP

Usage: agent-chrome [--port <port>] [--tab <id>] <command> [args]

Batch & Scripts (many steps, ONE CDP connection — start here):
  batch                         Run commands from stdin, one per line
  batch --file <path>           Run commands from a file
  batch $'click @e1\\nwait 500'  Run inline commands (newline-separated)
  run "<js>"                    Run a JS script with browser helpers
  run --file <path>             Run a JS script from a file
  run                           Run a JS script from stdin

  Batch lines are normal commands below; # comments and blank lines are
  skipped. A failing step prints "step N: <line>: <why>" and exits 1.
  Script helpers: snapshot click fill type select check uncheck focus hover
  upload press scroll scrollIntoView open back forward reload wait getUrl
  getTitle eval screenshot cdp log. Top-level await works; a returned value
  is printed.

    agent-chrome --tab t1 batch <<'EOF'
    open https://example.com
    snapshot
    click @e5
    EOF

    agent-chrome --tab t1 run 'await open("https://example.com"); return await getTitle()'

Tab Management:
  tabs                          List all Chrome tabs with short IDs
  tab new [url] [--keep]        Open a new tab in the BACKGROUND (no focus, window not raised)
  tab close [id]                Close a tab you opened (default: current tab)
  window new [url]              Open a new window (optionally to URL); it comes to the front
  window close [id]             Close window containing tab id (default: current)

How tabs are handled (this is Christian's real Chrome):
  - Tabs you open (open, tab new, a new tab in batch or run) open in the BACKGROUND:
    Christian's screen does not jump. Batch and run close the tabs they opened when they
    finish (--keep-tabs or AGENT_CHROME_KEEP_TABS=1 keeps them). A single open leaves its
    tab for the next command; close it with tab close. A tab you opened and left idle
    for 30 minutes (AGENT_CHROME_IDLE_MIN) is closed by the next agent-chrome call from
    anyone; --keep (open or tab new) exempts it.
  - Input goes ONLY to tabs you opened: click, fill, type, press, select, check, uncheck,
    upload, back, forward, reload, open --here, tab close, window close, and raw Input.*,
    Page.navigate and Target.closeTarget through cdp. On a tab you did not open the command
    is refused. Reading (tabs, snapshot, screenshot, get, eval, wait) works on every tab.
    Open your own tab instead. If Christian told you in this conversation to act in that
    exact tab, add --allow-foreign (or AGENT_CHROME_ALLOW_FOREIGN=1).
  - To show Christian a page, do not open a tab here: use open-on.
  - "Opened by you" means the same owner: AGENT_CHROME_ID or --agent-id, else your herdr pane.

Snapshots:
  snapshot                      Accessibility tree with refs (defaults to -ic)
  snapshot -i, --interactive    Only interactive elements
  snapshot -c, --compact        Remove empty structural elements
  snapshot -f, --full           Whole tree, not just interactive elements
  snapshot --no-compact         Keep empty structural elements
  snapshot -d, --depth <n>      Limit tree depth
  snapshot --max-chars <n>      Character budget before truncating (default: 15000)
  snapshot --no-truncate        Print the whole tree, however large
                                Oversized trees are saved to
                                ~/.agent-chrome/cache/snapshots/ and the path is
                                printed in the truncation footer.

Interactions:
  click @eN                     Click element by ref
  click <x> <y>                 Click at viewport coordinates (raw mouse event)
  fill @eN "text"               Clear field and type text (verifies result)
  fill @eN "text" --append      Insert text without clearing existing value
  type @eN "text"               Append text to field (legacy alias for fill --append)
  select @eN "value"            Select dropdown option
  check @eN                     Check checkbox/radio
  uncheck @eN                   Uncheck checkbox
  focus @eN                     Focus element
  hover @eN                     Hover element
  upload @eN <files...>          Upload file(s) to a file input
  press <key>                   Press key (Enter, Tab, Escape, ArrowDown, ...)
  scroll <dir> [px]             Scroll page (up/down/left/right, default 400px)
  scrollintoview @eN            Scroll element into view

Network Monitoring:
  network start                 Start capturing network requests
  network stop                  Stop capturing and clean up
  network list                  List all captured requests
  network list --type Fetch,XHR Filter by resource type
  network list --url "*/api/*"  Filter by URL glob
  network list --status 200     Filter by status code
  network list --json           Only application/json responses
  network clear                 Clear captured data without stopping
  network get r15               Full details + response body for request r15

Console Monitoring:
  console start                 Start capturing console messages
  console stop                  Stop capturing and clean up
  console list                  List all captured messages
  console list --level error,warning  Filter by level
  console clear                 Clear captured data without stopping
  console get m3                Full details of message m3

Device Emulation:
  emulate                       Mobile view (390×844, default iPhone 14)
  emulate <device>              Named preset (e.g., "iPhone SE", "iPad Pro")
  emulate <width> <height>      Custom mobile viewport
  emulate off                   Reset to normal desktop view

Navigation:
  open <url>                    Open URL in a NEW tab and make it the current tab
                                (prints the tab id; the tab stays open until
                                'tab close'). open now makes a new tab;
                                --here for the old way.
  open <url> --here             Navigate the current tab instead (the old way)
  --tab tN open <url>           Navigate tab tN (explicit tab, unchanged)
  open --new-tab <url>          Same as plain 'open <url>'
                                In batch and run the same rules apply: later
                                steps use the new tab. run: open(url, {here:true})
  back                          Go back
  forward                       Go forward
  reload                        Reload page

Info:
  screenshot [path]             Take screenshot (PNG)
  screenshot --annotate         Screenshot with numbered labels on interactive elements
  screenshot --full             Full-page screenshot
  screenshot --full --annotate  Full-page with annotations
  screenshot --grid [N]         Overlay coordinate grid (default 50px spacing)
  eval|exec|evaluate <js>       Run JavaScript
  eval|exec|evaluate --file <path>  Run JavaScript from file
  cdp <Domain.method> [--params '<json>']
                                Send a raw CDP command; prints the JSON result
  cdp <Domain.method> --session <sid>
                                Target a specific CDP session (e.g. iframe)
  get url                       Get current URL
  get title                     Get page title
  wait <ms>                     Wait milliseconds

Options:
  --port, -p <port>             Chrome debug port (default: 9222, or AGENT_CHROME_PORT)
  --tab, -t <id>                Target tab (e.g., t1). Omit to use last-used tab.
  --agent-id <id>               Isolate cache for parallel agents (or AGENT_CHROME_ID env)
  --keep-tabs                   batch/run: leave the tabs they opened open (or AGENT_CHROME_KEEP_TABS=1)
  --allow-foreign               Allow input on a tab you did not open (only when Christian said so)
  --timeout <seconds>           Process timeout (default: 30, 300 for batch/run,
                                or AGENT_CHROME_TIMEOUT env)
  --help, -h                    Show this help

Prerequisites:
  Start Chrome with: google-chrome --remote-debugging-port=9222
`);
  process.exit(0);
}

// ── Timeout guard ────────────────────────────────────────────────────

if (timeout > 0) {
  setTimeout(() => {
    console.error(`✗ Timed out after ${timeout}s. Use --timeout <seconds> to increase.`);
    process.exit(124); // 124 = timeout (same as GNU timeout)
  }, timeout * 1000).unref();
}

// ── Main ─────────────────────────────────────────────────────────────

async function main() {
  try {
    // Close tabs that agents opened and left idle (never a tab nobody here opened).
    await sweepIdle(port, listTargets, closeTab);

    // Commands that don't need a tab connection
    if (command === 'tabs') {
      return await cmdTabs();
    }
    if (command === 'tab') {
      return await cmdTab();
    }
    if (command === 'window') {
      return await cmdWindow();
    }

    // Commands that need a tab but not a live CDP client
    if (command === 'network') {
      const { targetId } = await resolveTab(port, tabArg, agentId);
      return await cmdNetwork(targetId);
    }
    if (command === 'console') {
      const { targetId } = await resolveTab(port, tabArg, agentId);
      return await cmdConsole(targetId);
    }

    // `open` makes a new tab by default, so it must not resolve (or touch)
    // the current tab, which may be in use by another session.
    if (command === 'open') {
      const parsed = parseOpenArg(restArgs);
      if (parsed.help) return console.log(OPEN_USAGE);
      if (opensNewTab(parsed, !!tabArg)) {
        const env = { client: null, port, agentId, opened: [] };
        try {
          const lines = await runStep(env, 'open', restArgs);
          for (const line of lines) console.log(line);
        } finally {
          await closeOpened(env);
        }
        return;
      }
    }

    // All other commands need a tab
    const { targetId, shortId } = await resolveTab(port, tabArg, agentId);
    const client = await connectToTarget(port, targetId);

    const ctx = { port, targetId, shortId, agentId };

    try {
      switch (command) {
        case 'batch': return await cmdBatch(client, ctx);
        case 'run': return await cmdRun(client, ctx);
        case 'snapshot': return await cmdSnapshot(client, targetId, shortId);
        case 'emulate': return await cmdEmulate(client);
        case 'cdp': return await cmdCdp(client);

        // Everything else shares its implementation with batch steps, so a
        // single command and a batch line print exactly the same thing.
        case 'screenshot':
        case 'click':
        case 'fill':
        case 'type':
        case 'select':
        case 'check':
        case 'uncheck':
        case 'focus':
        case 'hover':
        case 'press':
        case 'upload':
        case 'scroll':
        case 'scrollintoview':
        case 'open':
        case 'back':
        case 'forward':
        case 'reload':
        case 'eval': case 'exec': case 'evaluate':
        case 'get':
        case 'wait':
          return await cmdStep(client, ctx, command);

        default:
          error(`Unknown command: ${command}. Run 'agent-chrome --help' for usage.`);
      }
    } finally {
      await client.close();
    }
  } catch (err) {
    error(err.message || String(err));
  }
}

// ── Command handlers ─────────────────────────────────────────────────

async function cmdTabs() {
  const { tabs } = await getTabs(port, agentId);
  if (tabs.length === 0) {
    console.log('No Chrome page tabs found.');
    return;
  }
  console.log(`${tabs.length} tab${tabs.length > 1 ? 's' : ''}:`);
  for (const tab of tabs) {
    console.log(`  ${tab.shortId}  ${tab.title.slice(0, 60).padEnd(60)}  ${tab.url}`);
  }
}

async function cmdSnapshot(client, targetId, shortId) {
  // Parse snapshot flags. With no mode flags the default is -ic (interactive +
  // compact) — the smallest useful view. --full opts back into the whole tree.
  let interactive = undefined;
  let compact = undefined;
  let maxDepth = undefined;
  let maxChars = undefined;

  for (let i = 0; i < restArgs.length; i++) {
    const arg = restArgs[i];
    if (arg === '-i' || arg === '--interactive') interactive = true;
    else if (arg === '-c' || arg === '--compact') compact = true;
    else if (arg === '-ic' || arg === '-ci') { interactive = true; compact = true; }
    else if (arg === '-f' || arg === '--full') interactive = false;
    else if (arg === '--no-compact') compact = false;
    else if (arg === '--no-truncate') maxChars = 0;
    else if (arg === '-d' || arg === '--depth') maxDepth = parseInt(restArgs[++i], 10);
    else if (arg.startsWith('--depth=')) maxDepth = parseInt(arg.split('=')[1], 10);
    else if (arg === '--max-chars') maxChars = parseInt(restArgs[++i], 10);
    else if (arg.startsWith('--max-chars=')) maxChars = parseInt(arg.split('=')[1], 10);
    else error(`Unknown snapshot flag: ${arg}. Run 'agent-chrome --help' for usage.`);
  }

  if (maxDepth !== undefined && isNaN(maxDepth)) error(`Invalid --depth value. Usage: snapshot -d <n>`);
  if (maxChars !== undefined && isNaN(maxChars)) error(`Invalid --max-chars value. Usage: snapshot --max-chars <n>`);

  // No mode flags at all → interactive + compact
  if (interactive === undefined && compact === undefined) {
    interactive = true;
    compact = true;
  }
  // --full keeps compact on unless it was turned off explicitly
  if (interactive === false && compact === undefined) compact = true;

  // A native dialog blocks the JS thread — getFullAXTree would hang until the
  // process timeout, so probe first and tell the agent how to clear it.
  const probe = await probePageResponsive(client);
  if (!probe.responsive) {
    console.error(probe.dialogWarning);
    process.exit(1);
  }

  const { tree, refs, truncated } = await getSnapshot(client, {
    interactive: !!interactive,
    compact: !!compact,
    maxDepth,
    maxChars,
  });

  // Save refs for subsequent commands
  saveRefs(port, targetId, refs, agentId);

  // Get current URL for context
  const url = await actions.getUrl(client);

  console.log(`[${shortId}] ${url}`);
  console.log(tree); // truncation footer, if any, is part of the tree

  // The default view hides text — say so, or a content-only page reads as blank
  if (tree === '(empty page)' && interactive) {
    console.log('(no interactive elements — run `snapshot --full` to see page text)');
  }

  const frameSummary = await getFrameSummary(client);
  if (frameSummary) console.log(`\n${frameSummary}`);

  // Stats
  const refCount = Object.keys(refs).length;
  const interactiveCount = Object.values(refs).filter(r =>
    ['button','link','textbox','checkbox','radio','combobox','listbox',
     'menuitem','searchbox','slider','spinbutton','switch','tab','treeitem'
    ].includes(r.role)
  ).length;
  const tokens = Math.ceil(tree.length / 4);
  const trunc = truncated ? ', truncated' : '';
  console.log(`\n${refCount} refs (${interactiveCount} interactive), ~${tokens} tokens${trunc}`);
}

/**
 * Run one command through the shared batch step runner and print its output.
 */
async function cmdStep(client, ctx, cmd) {
  // An explicit --tab on a single `open` means "navigate that tab".
  const env = { client, ...ctx, explicitTab: cmd === 'open' && !!tabArg };
  try {
    const lines = await runStep(env, cmd, restArgs);
    for (const line of lines) console.log(line);
  } finally {
    await closeOpened(env);
  }
}

async function cmdBatch(client, ctx) {
  const source = await readCommandSource('batch', '\n');
  await runBatch(client, ctx, source.split('\n'));
}

async function cmdRun(client, ctx) {
  const source = await readCommandSource('run', ' ');
  await runScript(client, ctx, source);
}

/**
 * Read a batch/script body from --file, inline args, or stdin.
 * @param {string} cmd - 'batch' or 'run' (used in error messages)
 * @param {string} joiner - how to join inline positional args
 */
async function readCommandSource(cmd, joiner) {
  let filePath;
  const inline = [];

  for (let i = 0; i < restArgs.length; i++) {
    const a = restArgs[i];
    if (a === '--file') {
      filePath = restArgs[++i];
      if (!filePath) error(`Missing file path. Usage: agent-chrome ${cmd} --file <path>`);
    } else if (a.startsWith('--file=')) {
      filePath = a.slice('--file='.length);
      if (!filePath) error(`Missing file path. Usage: agent-chrome ${cmd} --file <path>`);
    } else {
      inline.push(a);
    }
  }

  if (filePath) {
    try {
      return await readFile(filePath, 'utf8');
    } catch (err) {
      error(`Failed to read ${cmd} file "${filePath}": ${err.message || String(err)}`);
    }
  }

  if (inline.length > 0) return inline.join(joiner);

  if (process.stdin.isTTY) {
    error(`No input. Pipe it on stdin, pass it inline, or use: agent-chrome ${cmd} --file <path>`);
  }

  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  const stdin = Buffer.concat(chunks).toString('utf8');
  if (!stdin.trim()) {
    error(`Empty input on stdin. Usage: agent-chrome ${cmd} --file <path>`);
  }
  return stdin;
}

async function cmdCdp(client) {
  requireArg(restArgs[0], 'cdp', `<Domain.method> [--params '<json>']`);
  const method = restArgs[0];
  if (!/^[A-Z][A-Za-z0-9]*\.[a-z][A-Za-z0-9]*$/.test(method)) {
    error(`Invalid CDP method "${method}". Expected form: Domain.method (e.g. Page.navigate).`);
  }

  let params = {};
  let sessionId;
  for (let i = 1; i < restArgs.length; i++) {
    const a = restArgs[i];
    if (a === '--params' && restArgs[i + 1] !== undefined) {
      try { params = JSON.parse(restArgs[++i]); }
      catch (e) { error(`Invalid JSON for --params: ${e.message}`); }
    } else if (a.startsWith('--params=')) {
      try { params = JSON.parse(a.slice('--params='.length)); }
      catch (e) { error(`Invalid JSON for --params: ${e.message}`); }
    } else if (a === '--session' && restArgs[i + 1] !== undefined) {
      sessionId = restArgs[++i];
    } else if (a.startsWith('--session=')) {
      sessionId = a.slice('--session='.length);
    }
  }

  if (isInputCdp(method)) {
    const cur = await resolveTab(port, tabArg, agentId);
    assertMayAct(port, cur.targetId, cur.shortId, method);
  }

  let result;
  try {
    result = maskCdpResult(method, await client.send(method, params, sessionId));
  } catch (err) {
    error(`CDP ${method} failed: ${err.message || err}`);
  }
  if (result !== undefined) {
    console.log(JSON.stringify(result, null, 2));
  }
}

async function cmdEmulate(client) {
  const arg0 = restArgs[0];
  const arg1 = restArgs[1];

  if (!arg0) {
    // No args — default mobile
    const result = await actions.emulate(client, 'mobile', null, null);
    console.log(`ok Emulating ${result.emulating} (${result.width}×${result.height} @${result.scale}x)`);
    return;
  }

  // Check if first arg is a number (custom width×height)
  const maybeWidth = parseInt(arg0, 10);
  if (!isNaN(maybeWidth) && arg1) {
    const maybeHeight = parseInt(arg1, 10);
    if (!isNaN(maybeHeight)) {
      const result = await actions.emulate(client, null, maybeWidth, maybeHeight);
      console.log(`ok Emulating ${result.width}×${result.height} @${result.scale}x`);
      return;
    }
  }

  // Named device or "off"
  const device = restArgs.join(' ');
  const result = await actions.emulate(client, device, null, null);
  if (result.width) {
    console.log(`ok Emulating ${result.emulating} (${result.width}×${result.height} @${result.scale}x)`);
  } else {
    console.log(`ok ${result.emulating}`);
  }
}

async function cmdTab() {
  const sub = restArgs[0];
  if (sub === 'new') {
    const url = restArgs.slice(1).filter(a => a !== '--keep')[0] || undefined;
    const { targetId } = await createTab(port, url || 'about:blank');
    markOwned(port, targetId, { keep: restArgs.includes('--keep') });
    // Refresh tab list so the new tab gets a short ID
    const { tabs, map } = await getTabs(port, agentId);
    const newTab = tabs.find(t => t.targetId === targetId);
    const shortId = newTab ? newTab.shortId : '??';
    // Set as last-used tab
    if (newTab) {
      map.__last = newTab.shortId;
      saveTabMap(port, map, agentId);
    }
    console.log(`ok Opened new tab ${shortId}${url ? ` → ${url}` : ''}`);
  } else if (sub === 'close') {
    const closeId = restArgs[1] || tabArg;
    const { tabs, map } = await getTabs(port, agentId);
    let targetId;
    let shortId;

    if (closeId) {
      // Close specific tab
      targetId = map[closeId];
      shortId = closeId;
      if (!targetId) {
        error(`Tab "${closeId}" not found. Run 'agent-chrome tabs' to list tabs.`);
      }
    } else {
      // Close last-used tab
      const resolved = await resolveTab(port, undefined, agentId);
      targetId = resolved.targetId;
      shortId = resolved.shortId;
    }

    if (tabs.length <= 1) {
      error(`Cannot close the last tab. Close the browser window manually.`);
    }

    try { assertMayAct(port, targetId, shortId, 'tab close'); } catch (e) { error(e.message); }
    const { success } = await closeTab(port, targetId);
    if (success) {
      forget(port, targetId);
      console.log(`ok Closed tab ${shortId}`);
    } else {
      error(`Failed to close tab ${shortId}`);
    }
  } else {
    error(`Unknown tab subcommand: ${sub}. Use 'tab new [url]' or 'tab close [id]'.`);
  }
}

async function cmdWindow() {
  const sub = restArgs[0];
  if (sub === 'new') {
    const url = restArgs.slice(1).filter(a => a !== '--keep')[0] || undefined;
    const { targetId } = await createWindow(port, url || 'about:blank');
    markOwned(port, targetId, { keep: restArgs.includes('--keep') });
    // Refresh tab list so the new tab gets a short ID
    const { tabs, map } = await getTabs(port, agentId);
    const newTab = tabs.find(t => t.targetId === targetId);
    const shortId = newTab ? newTab.shortId : '??';
    if (newTab) {
      map.__last = newTab.shortId;
      saveTabMap(port, map, agentId);
    }
    console.log(`ok Opened new window ${shortId}${url ? ` → ${url}` : ''}`);
  } else if (sub === 'close') {
    const closeId = restArgs[1] || tabArg;
    let targetId;
    let shortId;

    const { tabs, map } = await getTabs(port, agentId);

    if (closeId) {
      targetId = map[closeId];
      shortId = closeId;
      if (!targetId) {
        error(`Tab "${closeId}" not found. Run 'agent-chrome tabs' to list tabs.`);
      }
    } else {
      const resolved = await resolveTab(port, undefined, agentId);
      targetId = resolved.targetId;
      shortId = resolved.shortId;
    }

    try { assertMayAct(port, targetId, shortId, 'window close'); } catch (e) { error(e.message); }
    const { closed } = await closeWindow(port, targetId);
    console.log(`ok Closed window containing ${shortId} (${closed} tab${closed !== 1 ? 's' : ''} closed)`);
  } else {
    error(`Unknown window subcommand: ${sub}. Use 'window new [url]' or 'window close [id]'.`);
  }
}

async function cmdNetwork(targetId) {
  const sub = restArgs[0];
  if (sub === 'start') {
    const result = network.startNetworkCollector(port, targetId, agentId);
    if (result.alreadyRunning) {
      console.log(`ℹ Network collector already running (pid ${result.pid})`);
    } else {
      console.log(`ok Network collector started (pid ${result.pid})`);
    }
  } else if (sub === 'stop') {
    const result = network.stopNetworkCollector(port, targetId, agentId);
    if (result.notRunning) {
      console.log('ℹ Network collector is not running');
    } else {
      console.log(`ok Network collector stopped (pid ${result.pid})`);
    }
  } else if (sub === 'clear') {
    network.clearNetworkData(port, targetId, agentId);
    console.log('ok Network data cleared');
  } else if (sub === 'list') {
    const filters = {};
    for (let i = 1; i < restArgs.length; i++) {
      const a = restArgs[i];
      if (a === '--type' && restArgs[i + 1]) filters.type = restArgs[++i];
      else if (a === '--url' && restArgs[i + 1]) filters.url = restArgs[++i];
      else if (a === '--status' && restArgs[i + 1]) filters.status = restArgs[++i];
      else if (a === '--json') filters.json = true;
      else if (a.startsWith('--type=')) filters.type = a.split('=')[1];
      else if (a.startsWith('--url=')) filters.url = a.split('=')[1];
      else if (a.startsWith('--status=')) filters.status = a.split('=')[1];
    }
    const { total, requests } = network.listNetworkRequests(port, targetId, agentId, filters);
    if (total === 0) {
      console.log('No network requests captured. Is the collector running? Use: network start');
    } else {
      console.log(network.formatNetworkList(total, requests));
    }
  } else if (sub === 'get') {
    requireArg(restArgs[1], 'network get', 'rN');
    const req = await network.getNetworkRequest(port, targetId, agentId, restArgs[1]);
    console.log(network.formatNetworkDetail(req));
  } else {
    error(`Unknown network subcommand: ${sub}. Use start, stop, list, clear, or get.`);
  }
}

async function cmdConsole(targetId) {
  const sub = restArgs[0];
  if (sub === 'start') {
    const result = consoleMon.startConsoleCollector(port, targetId, agentId);
    if (result.alreadyRunning) {
      console.log(`ℹ Console collector already running (pid ${result.pid})`);
    } else {
      console.log(`ok Console collector started (pid ${result.pid})`);
    }
  } else if (sub === 'stop') {
    const result = consoleMon.stopConsoleCollector(port, targetId, agentId);
    if (result.notRunning) {
      console.log('ℹ Console collector is not running');
    } else {
      console.log(`ok Console collector stopped (pid ${result.pid})`);
    }
  } else if (sub === 'clear') {
    consoleMon.clearConsoleData(port, targetId, agentId);
    console.log('ok Console data cleared');
  } else if (sub === 'list') {
    const filters = {};
    for (let i = 1; i < restArgs.length; i++) {
      const a = restArgs[i];
      if (a === '--level' && restArgs[i + 1]) filters.level = restArgs[++i];
      else if (a.startsWith('--level=')) filters.level = a.split('=')[1];
    }
    const { total, messages } = consoleMon.listConsoleMessages(port, targetId, agentId, filters);
    if (total === 0) {
      console.log('No console messages captured. Is the collector running? Use: console start');
    } else {
      console.log(consoleMon.formatConsoleList(total, messages));
    }
  } else if (sub === 'get') {
    requireArg(restArgs[1], 'console get', 'mN');
    const msg = consoleMon.getConsoleMessage(port, targetId, agentId, restArgs[1]);
    console.log(consoleMon.formatConsoleDetail(msg));
  } else {
    error(`Unknown console subcommand: ${sub}. Use start, stop, list, clear, or get.`);
  }
}

// ── Helpers ──────────────────────────────────────────────────────────

function requireArg(arg, cmd, usage) {
  if (!arg) {
    error(`Missing argument. Usage: agent-chrome ${cmd} ${usage}`);
  }
}

function error(msg) {
  console.error(`✗ ${msg}`);
  process.exit(1);
}

main();
