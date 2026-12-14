/**
 * Batch mode — run many CLI-style commands over ONE CDP connection.
 *
 * Each line is a normal agent-chrome command (`click @e5`, `fill @e3 "hi"`).
 * Blank lines and `#` comments are ignored. Every line is parsed up front, so
 * a typo fails before the first click lands.
 *
 * The same step runner backs the single-command CLI, so `agent-chrome click @e5`
 * and a batch line `click @e5` print exactly the same thing.
 */

import { getSnapshot, probePageResponsive, getFrameSummary } from './snapshot.js';
import { screenshot as capture } from './screenshot.js';
import { saveRefs } from './refs.js';
import { openNewTab } from './tabs.js';
import { connectToTarget, closeTab } from './connection.js';
import { INPUT_COMMANDS, assertMayAct, forget } from './owned.js';
import * as actions from './actions.js';
import { readFile } from 'node:fs/promises';

/** Roles counted as "interactive" in the snapshot stats line */
const INTERACTIVE_ROLES = [
  'button', 'link', 'textbox', 'checkbox', 'radio', 'combobox', 'listbox',
  'menuitem', 'searchbox', 'slider', 'spinbutton', 'switch', 'tab', 'treeitem',
];

/** Backslash escapes recognized outside single quotes */
const ESCAPES = { n: '\n', t: '\t', r: '\r', '0': '\0' };

// ── Parsing ──────────────────────────────────────────────────────────

/**
 * Split a command line into tokens, shell-style.
 * Supports "double quotes" (with \n \t \" \\ escapes), 'single quotes'
 * (literal), and backslash escapes outside quotes.
 * @param {string} line
 * @returns {string[]}
 */
export function tokenize(line) {
  const tokens = [];
  let cur = '';
  let started = false;

  for (let i = 0; i < line.length; i++) {
    const ch = line[i];

    if (ch === '\\') {
      const next = line[++i];
      if (next === undefined) throw new Error('Trailing backslash');
      cur += ESCAPES[next] ?? next;
      started = true;
    } else if (ch === '"' || ch === "'") {
      const quote = ch;
      started = true;
      let closed = false;
      for (i++; i < line.length; i++) {
        const c = line[i];
        if (c === quote) { closed = true; break; }
        if (c === '\\' && quote === '"') {
          const next = line[++i];
          if (next === undefined) break;
          cur += ESCAPES[next] ?? next;
        } else {
          cur += c;
        }
      }
      if (!closed) throw new Error(`Unterminated ${quote === '"' ? 'double' : 'single'} quote`);
    } else if (/\s/.test(ch)) {
      if (started) { tokens.push(cur); cur = ''; started = false; }
    } else {
      cur += ch;
      started = true;
    }
  }

  if (started) tokens.push(cur);
  return tokens;
}

/**
 * Parse one batch line into a command and its arguments.
 * @param {string} line
 * @returns {{cmd: string, args: string[]}|null} null for blank lines and comments
 */
export function parseBatchLine(line) {
  if (line === undefined || line === null) return null;
  const trimmed = String(line).trim();
  if (!trimmed || trimmed.startsWith('#')) return null;

  const tokens = tokenize(trimmed);
  if (tokens.length === 0) return null;

  return { cmd: tokens[0].toLowerCase(), args: tokens.slice(1) };
}

/**
 * Parse snapshot flags. Same dialect as the single-command CLI: with no mode
 * flags the default is -ic (interactive + compact), and -f/--full opts back
 * into the whole tree.
 * @param {string[]} args
 * @returns {{interactive: boolean, compact: boolean, maxDepth: number|undefined, maxChars: number|undefined}}
 */
export function parseSnapshotArgs(args) {
  let interactive = undefined;
  let compact = undefined;
  let maxDepth = undefined;
  let maxChars = undefined;

  const usage = 'snapshot [-i] [-c] [-f] [--no-compact] [-d <n>] [--max-chars <n>] [--no-truncate]';

  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '-i' || a === '--interactive') interactive = true;
    else if (a === '-c' || a === '--compact') compact = true;
    else if (a === '-ic' || a === '-ci') { interactive = true; compact = true; }
    else if (a === '-f' || a === '--full') interactive = false;
    else if (a === '--no-compact') compact = false;
    else if (a === '--no-truncate') maxChars = 0;
    else if (a === '-d' || a === '--depth') maxDepth = parseInt(args[++i], 10);
    else if (a.startsWith('--depth=')) maxDepth = parseInt(a.split('=')[1], 10);
    else if (a === '--max-chars') maxChars = parseInt(args[++i], 10);
    else if (a.startsWith('--max-chars=')) maxChars = parseInt(a.split('=')[1], 10);
    else throw new Error(`Unknown snapshot flag: ${a}. usage: ${usage}`);
  }

  if (maxDepth !== undefined && isNaN(maxDepth)) throw new Error('Invalid --depth value. usage: snapshot -d <n>');
  if (maxChars !== undefined && isNaN(maxChars)) throw new Error('Invalid --max-chars value. usage: snapshot --max-chars <n>');

  // No mode flags at all → interactive + compact
  if (interactive === undefined && compact === undefined) {
    interactive = true;
    compact = true;
  }
  // --full keeps compact on unless it was turned off explicitly
  if (interactive === false && compact === undefined) compact = true;

  return { interactive: !!interactive, compact: !!compact, maxDepth, maxChars };
}

/**
 * Parse screenshot flags: [path] [--full] [--annotate] [--grid [N]]
 * @param {string[]} args
 */
export function parseScreenshotArgs(args) {
  const fullPage = args.includes('--full') || args.includes('-f');
  const annotate = args.includes('--annotate');

  let grid = false;
  let gridSize = 50;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '--grid') {
      grid = true;
      const next = args[i + 1];
      if (next && /^\d+$/.test(next)) gridSize = parseInt(next, 10);
    } else if (a.startsWith('--grid=')) {
      grid = true;
      const val = a.slice('--grid='.length);
      if (/^\d+$/.test(val)) gridSize = parseInt(val, 10);
    }
  }

  // Path is the first positional that isn't a flag or the numeric grid size
  const gridIdx = args.indexOf('--grid');
  const path = args.filter((a, i) => {
    if (a.startsWith('-')) return false;
    if (gridIdx !== -1 && i === gridIdx + 1 && /^\d+$/.test(a)) return false;
    return true;
  })[0] || undefined;

  return { path, fullPage, annotate, grid, gridSize };
}

/**
 * Pull `--file <path>` (or `--file=<path>`) out of an arg list.
 * @returns {{filePath: string|undefined, rest: string[]}}
 */
function extractFileFlag(args, usage) {
  let filePath;
  const rest = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '--file') {
      filePath = args[++i];
      if (!filePath) throw new Error(`usage: ${usage}`);
    } else if (a.startsWith('--file=')) {
      filePath = a.slice('--file='.length);
      if (!filePath) throw new Error(`usage: ${usage}`);
    } else {
      rest.push(a);
    }
  }
  return { filePath, rest };
}

// ── Formatting helpers ───────────────────────────────────────────────

/** Normalize "e5" / "ref=e5" / "@e5" to "@e5" for output */
function refLabel(arg) {
  let key = String(arg);
  if (key.startsWith('@')) return key;
  if (key.startsWith('ref=')) key = key.slice(4);
  return `@${key}`;
}

function requireArg(arg, usage) {
  if (arg === undefined || arg === '') throw new Error(`usage: ${usage}`);
}

export const OPEN_USAGE =
  'usage: open <url> [--here | --new-tab] [--keep]  (opens a NEW tab in the BACKGROUND and makes it current; ' +
  '--here navigates the current tab instead, only a tab you opened; --tab tN open <url> navigates tN, same rule; ' +
  '--keep: the idle sweep never closes this tab; batch and run close the tabs they opened when they finish, ' +
  'unless --keep-tabs)';

/**
 * Parse the `open` command's arguments: `<url>` plus `--here` or `--new-tab`
 * in any position. Flags look like URLs to requireArg but aren't — catch them
 * before navigate() turns them into https://--help/ and clobbers a tab.
 * @returns {{help: true}|{url: string, here: boolean, newTab: boolean}}
 */
export function parseOpenArg(args) {
  let here = false;
  let newTab = false;
  let keep = false;
  const pos = [];
  for (const a of args) {
    if (a === '--help' || a === '-h') return { help: true };
    if (a === '--here') here = true;
    else if (a === '--new-tab') newTab = true;
    else if (a === '--keep') keep = true;
    else if (a.startsWith('--')) throw new Error(`Unknown open flag: ${a}. ${OPEN_USAGE}`);
    else pos.push(a);
  }
  if (here && newTab) throw new Error('open: --here and --new-tab cannot be used together');
  requireArg(pos[0], 'open <url> [--here | --new-tab]');
  return { url: pos[0], here, newTab, keep };
}

/**
 * Does this `open` leave the current tab alone? True when it opens a new tab:
 * the default, and always with --new-tab. False for --here, and for an
 * explicit `--tab tN` on a single `open` (the caller named the tab).
 */
export function opensNewTab(parsed, explicitTab = false) {
  if (parsed.newTab) return true;
  return !(parsed.here || explicitTab);
}

/**
 * Run `open`. Default: create a new tab, make it this session's current tab,
 * and point `env` (client, targetId, shortId) at it so later steps use it.
 * The new tab is never closed here.
 * @param {object} env - {client, port, targetId, shortId, agentId, opened[], explicitTab}
 * @returns {Promise<{navigated: string, newTab: boolean, tab?: string}>}
 */
export async function openUrl(env, parsed) {
  if (!opensNewTab(parsed, env.explicitTab)) {
    // navigating a tab is input: only a tab this session opened
    assertMayAct(env.port, env.targetId, env.shortId, 'open (navigate)');
    const r = await actions.navigate(env.client, parsed.url);
    return { navigated: r.navigated, newTab: false };
  }

  const tab = await openNewTab(env.port, env.agentId, { keep: !!parsed.keep });
  const client = await connectToTarget(env.port, tab.targetId);
  (env.opened ??= []).push(client);
  (env.created ??= []).push(tab.targetId);
  env.client = client;
  env.targetId = tab.targetId;
  env.shortId = tab.shortId;
  try {
    const r = await actions.navigate(client, parsed.url);
    return { navigated: r.navigated, newTab: true, tab: tab.shortId };
  } catch (err) {
    err.message = `${err.message} (new tab ${tab.shortId} stays open; close it with: agent-chrome tab close ${tab.shortId})`;
    throw err;
  }
}

/**
 * Close the extra connections `open` made. The caller closes env's first client.
 * With `closeTabs` it also closes the tabs this run opened (batch and run: the work
 * is done when they end), unless the caller asked to keep them.
 */
export async function closeOpened(env, { closeTabs = false } = {}) {
  const list = env.opened || [];
  env.opened = [];
  for (const c of list) await c.close().catch(() => {});
  const created = env.created || [];
  env.created = [];
  if (closeTabs) {
    for (const id of created) {
      try { await closeTab(env.port, id); } catch { /* already gone */ }
      forget(env.port, id);
    }
  }
}

/** True when --keep-tabs or AGENT_CHROME_KEEP_TABS=1 asks batch and run to leave their tabs open. */
export function keepTabs() {
  return keepTabsFlag || process.env.AGENT_CHROME_KEEP_TABS === '1';
}
let keepTabsFlag = false;
export function setKeepTabs(v) { keepTabsFlag = !!v; }

function formatValue(value) {
  if (value === undefined) return undefined;
  return typeof value === 'object' && value !== null
    ? JSON.stringify(value, null, 2)
    : String(value);
}

// ── Step handlers ────────────────────────────────────────────────────

/**
 * Each handler takes (env, args) and returns the lines to print.
 * env = {client, port, targetId, shortId, agentId}
 */
const handlers = {
  async snapshot(env, args) {
    const opts = parseSnapshotArgs(args);

    // A native dialog blocks the JS thread — getFullAXTree would hang until the
    // process timeout, so probe first and tell the agent how to clear it.
    const probe = await probePageResponsive(env.client);
    if (!probe.responsive) throw new Error(probe.dialogWarning);

    const { tree, refs, truncated } = await getSnapshot(env.client, opts);

    saveRefs(env.port, env.targetId, refs, env.agentId);

    const url = await actions.getUrl(env.client);
    const lines = [`[${env.shortId}] ${url}`, tree];

    const frameSummary = await getFrameSummary(env.client);
    if (frameSummary) lines.push('', frameSummary);

    const refCount = Object.keys(refs).length;
    const interactiveCount = Object.values(refs)
      .filter(r => INTERACTIVE_ROLES.includes(r.role)).length;
    const tokens = Math.ceil(tree.length / 4);
    lines.push('', `${refCount} refs (${interactiveCount} interactive), ~${tokens} tokens${truncated ? ', truncated' : ''}`);

    return lines;
  },

  async screenshot(env, args) {
    const { path: savePath, ...opts } = parseScreenshotArgs(args);
    const { path, annotations } = await capture(env.client, savePath, opts);

    const lines = [path];
    if (annotations && annotations.length > 0) {
      lines.push('', `${annotations.length} annotated elements:`);
      for (const a of annotations) {
        const name = a.name ? ` "${a.name}"` : '';
        const cx = Math.round(a.box.x + a.box.width / 2);
        const cy = Math.round(a.box.y + a.box.height / 2);
        lines.push(`  @e${a.number}  ${a.role}${name}  (${cx}, ${cy})`);
      }
    }
    return lines;
  },

  async click(env, args) {
    const [a, b] = args;

    // Coordinate form: click <x> <y>
    if (a && b && /^-?\d+$/.test(a) && /^-?\d+$/.test(b)) {
      const { x, y } = await actions.clickAt(env.client, parseInt(a, 10), parseInt(b, 10));
      return `ok click (${x}, ${y})`;
    }

    requireArg(a, 'click @eN | <x> <y>');
    const r = await actions.click(env.client, env.port, env.targetId, a, env.agentId);
    const name = r.name ? ` name=${JSON.stringify(r.name)}` : '';
    return `ok click ${refLabel(a)} role=${r.role}${name}`;
  },

  async fill(env, args) {
    let append = false;
    const pos = [];
    for (const a of args) {
      if (a === '--append' || a === '-a') append = true;
      else pos.push(a);
    }

    const usage = 'fill @eN "text" [--append]';
    requireArg(pos[0], usage);
    if (pos.length < 2) throw new Error(`usage: ${usage}`);
    const text = pos.slice(1).join(' ');

    const r = await actions.fill(env.client, env.port, env.targetId, pos[0], text, env.agentId, { append });
    if (!r.verified) {
      throw new Error(
        `fill not verified for ${refLabel(pos[0])}: expected ${JSON.stringify(r.expected)}, ` +
        `got ${JSON.stringify(r.after)} (before ${JSON.stringify(r.before)}, method ${r.method})`
      );
    }

    const notes = [];
    if (append) notes.push('append');
    if (r.method === 'setter-fallback') notes.push('setter-fallback');
    return `ok fill ${refLabel(pos[0])} ${JSON.stringify(r.after)}${notes.length ? ` (${notes.join(', ')})` : ''}`;
  },

  async type(env, args) {
    const usage = 'type @eN "text"';
    requireArg(args[0], usage);
    if (args.length < 2) throw new Error(`usage: ${usage}`);
    const r = await actions.type(env.client, env.port, env.targetId, args[0], args.slice(1).join(' '), env.agentId);
    return `ok type ${refLabel(args[0])} ${JSON.stringify(r.text)}`;
  },

  async select(env, args) {
    const usage = 'select @eN "value"';
    requireArg(args[0], usage);
    if (args.length < 2) throw new Error(`usage: ${usage}`);
    const r = await actions.select(env.client, env.port, env.targetId, args[0], args.slice(1).join(' '), env.agentId);
    if (r?.note) return `ok select ${refLabel(args[0])}: ${r.note}`;
    return `ok select ${refLabel(args[0])} ${JSON.stringify(r.selected)} value=${r.value}`;
  },

  async check(env, args) {
    requireArg(args[0], 'check @eN');
    await actions.check(env.client, env.port, env.targetId, args[0], env.agentId);
    return `ok check ${refLabel(args[0])}`;
  },

  async uncheck(env, args) {
    requireArg(args[0], 'uncheck @eN');
    await actions.uncheck(env.client, env.port, env.targetId, args[0], env.agentId);
    return `ok uncheck ${refLabel(args[0])}`;
  },

  async focus(env, args) {
    requireArg(args[0], 'focus @eN');
    await actions.focus(env.client, env.port, env.targetId, args[0], env.agentId);
    return `ok focus ${refLabel(args[0])}`;
  },

  async hover(env, args) {
    requireArg(args[0], 'hover @eN');
    await actions.hover(env.client, env.port, env.targetId, args[0], env.agentId);
    return `ok hover ${refLabel(args[0])}`;
  },

  async upload(env, args) {
    const usage = 'upload @eN <file1> [file2] ...';
    requireArg(args[0], usage);
    if (args.length < 2) throw new Error(`usage: ${usage}`);
    const r = await actions.upload(env.client, env.port, env.targetId, args[0], args.slice(1), env.agentId);
    const names = r.uploaded.map(f => f.split('/').pop());
    return `ok upload ${refLabel(args[0])} ${names.join(', ')}`;
  },

  async press(env, args) {
    requireArg(args[0], 'press <key>');
    const r = await actions.press(env.client, args[0]);
    return `ok press ${r.pressed}`;
  },

  async scroll(env, args) {
    const dir = args[0] || 'down';
    const amount = args[1] ? parseInt(args[1], 10) : 400;
    if (Number.isNaN(amount)) throw new Error('usage: scroll <up|down|left|right> [px]');
    const r = await actions.scroll(env.client, dir, amount);
    return `ok scroll ${r.scrolled} ${r.amount}px`;
  },

  async scrollintoview(env, args) {
    requireArg(args[0], 'scrollintoview @eN');
    await actions.scrollIntoView(env.client, env.port, env.targetId, args[0], env.agentId);
    return `ok scrollintoview ${refLabel(args[0])}`;
  },

  async open(env, args) {
    const parsed = parseOpenArg(args);
    if (parsed.help) return OPEN_USAGE;
    const r = await openUrl(env, parsed);
    return `ok open ${r.navigated}${r.newTab ? ` tab=${r.tab}` : ''}`;
  },

  async back(env) {
    await actions.goBack(env.client);
    return `ok back ${await actions.getUrl(env.client)}`;
  },

  async forward(env) {
    await actions.goForward(env.client);
    return `ok forward ${await actions.getUrl(env.client)}`;
  },

  async reload(env) {
    await actions.reload(env.client);
    return 'ok reload';
  },

  async wait(env, args) {
    const ms = args[0] === undefined ? 1000 : parseInt(args[0], 10);
    if (Number.isNaN(ms)) throw new Error('usage: wait <ms>');
    await actions.wait(ms);
    return `ok wait ${ms}ms`;
  },

  async get(env, args) {
    const what = args[0];
    if (what === 'url') return String(await actions.getUrl(env.client));
    if (what === 'title') return String(await actions.getTitle(env.client));
    throw new Error(`Unknown get target: ${what ?? '(none)'}. Use 'url' or 'title'.`);
  },

  async eval(env, args) {
    const usage = 'eval <javascript> | eval --file <path>';
    const { filePath, rest } = extractFileFlag(args, usage);

    let expr;
    if (filePath) {
      try {
        expr = await readFile(filePath, 'utf8');
      } catch (err) {
        throw new Error(`Failed to read JS file "${filePath}": ${err.message || String(err)}`);
      }
    } else {
      requireArg(rest[0], usage);
      expr = rest.join(' ');
    }

    const value = formatValue(await actions.evaluate(env.client, expr));
    return value === undefined ? [] : value;
  },
};

// Aliases matching the single-command CLI
handlers.exec = handlers.eval;
handlers.evaluate = handlers.eval;

/** @returns {boolean} whether `cmd` can run as a batch step */
export function isBatchCommand(cmd) {
  return Object.prototype.hasOwnProperty.call(handlers, cmd);
}

/** @returns {string[]} every batch command name */
export function batchCommands() {
  return Object.keys(handlers);
}

/**
 * Run a single step and return its output lines (nothing is printed here).
 * @param {object} env - {client, port, targetId, shortId, agentId}
 * @param {string} cmd
 * @param {string[]} args
 * @returns {Promise<string[]>}
 */
export async function runStep(env, cmd, args = []) {
  const handler = handlers[cmd];
  if (!handler) {
    throw new Error(`Unknown command: ${cmd}. Run 'agent-chrome --help' for usage.`);
  }
  if (INPUT_COMMANDS.has(cmd)) {
    assertMayAct(env.port, env.targetId, env.shortId, cmd);
  }
  const out = await handler(env, args);
  if (out === undefined || out === null) return [];
  return Array.isArray(out) ? out : [out];
}

/**
 * Run a list of CLI-style command lines over one CDP connection.
 * Output for each step is printed as it completes, so partial progress is
 * visible when a later step fails.
 *
 * @param {CDP.Client} client
 * @param {{port: number, targetId: string, shortId: string, agentId?: string}} ctx
 * @param {string[]} lines
 * @returns {Promise<Array<{step: number, cmd: string, output: string[]}>>}
 * @throws {Error} `step N: <line>: <message>` on the first failing step
 */
export async function runBatch(client, ctx, lines) {
  const env = {
    client,
    port: ctx.port,
    targetId: ctx.targetId,
    shortId: ctx.shortId,
    agentId: ctx.agentId,
    created: [],
  };

  const source = Array.isArray(lines) ? lines : String(lines).split('\n');

  // Parse everything up front so a typo fails before the first click lands
  const steps = [];
  for (const line of source) {
    const raw = String(line).trim();
    if (!raw || raw.startsWith('#')) continue;

    const n = steps.length + 1;
    let parsed;
    try {
      parsed = parseBatchLine(raw);
    } catch (err) {
      throw new Error(`step ${n}: ${raw}: ${err.message || String(err)}`);
    }
    if (!parsed) continue;
    if (!isBatchCommand(parsed.cmd)) {
      throw new Error(`step ${n}: ${raw}: Unknown command "${parsed.cmd}". Available: ${batchCommands().join(', ')}`);
    }
    steps.push({ ...parsed, raw });
  }

  const results = [];
  try {
    for (let i = 0; i < steps.length; i++) {
      const step = steps[i];
      let out;
      try {
        out = await runStep(env, step.cmd, step.args);
      } catch (err) {
        throw new Error(`step ${i + 1}: ${step.raw}: ${err.message || String(err)}`);
      }
      for (const line of out) console.log(line);
      results.push({ step: i + 1, cmd: step.cmd, output: out });
    }
  } finally {
    await closeOpened(env, { closeTabs: !keepTabs() });
  }

  return results;
}
