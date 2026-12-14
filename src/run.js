/**
 * Script mode — run a JS script in Node (NOT in the page) with browser
 * helpers bound to one CDP connection.
 *
 *   agent-chrome run "await open('https://example.com'); return await getTitle()"
 *
 * The script body is compiled with AsyncFunction, so top-level `await` works.
 * Helpers are ordinary async functions: they throw on failure, so a script
 * stops at the first bad step. Use `eval(js)` to run code inside the page.
 */

import { getSnapshot, probePageResponsive } from './snapshot.js';
import { maskCdpResult } from './mask.js';
import { screenshot as capture } from './screenshot.js';
import { saveRefs } from './refs.js';
import * as actions from './actions.js';
import { openUrl, closeOpened, keepTabs } from './batch.js';
import { assertMayAct, isInputCdp } from './owned.js';

const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;

/**
 * Build the helper functions exposed to a script.
 * `open(url)` makes a new tab and switches every later helper to it, so
 * `client` and `targetId` are live variables, not constants.
 * @param {CDP.Client} client0
 * @param {{port: number, targetId: string, shortId: string, agentId?: string}} ctx
 * @param {CDP.Client[]} [opened] - filled with the connections `open` makes; the caller closes them
 * @returns {Record<string, Function>}
 */
export function buildHelpers(client0, ctx, opened = [], created = []) {
  const { port, agentId } = ctx;
  let client = client0;
  let targetId = ctx.targetId;
  let shortId = ctx.shortId;
  /** Input only on a tab this session opened (see owned.js). */
  const gate = (what) => assertMayAct(port, targetId, shortId, what);

  /** Page JS evaluation (named separately so it can be aliased) */
  const evalPage = (js) => actions.evaluate(client, js);

  const helpers = {
    /**
     * Accessibility snapshot. Defaults to interactive+compact; pass
     * {interactive: false, compact: false} for the full tree.
     * Refs are saved, so click('@e5') works on the next line.
     * @returns {Promise<string>} the rendered tree
     */
    async snapshot(opts = {}) {
      const probe = await probePageResponsive(client);
      if (!probe.responsive) throw new Error(probe.dialogWarning);
      const { tree, refs } = await getSnapshot(client, { interactive: true, compact: true, ...opts });
      saveRefs(port, targetId, refs, agentId);
      return tree;
    },

    /** click('@e5') or click(420, 312) */
    async click(refOrX, y) {
      gate('click');
      if (typeof y === 'number' || (y !== undefined && /^-?\d+$/.test(String(y)))) {
        return actions.clickAt(client, parseInt(String(refOrX), 10), parseInt(String(y), 10));
      }
      return actions.click(client, port, targetId, String(refOrX), agentId);
    },

    /** fill('@e3', 'text', {append: true}) — throws if the value doesn't land */
    async fill(ref, text, opts = {}) {
      gate('fill');
      const r = await actions.fill(client, port, targetId, String(ref), text ?? '', agentId, opts);
      if (!r.verified) {
        throw new Error(
          `fill not verified for ${ref}: expected ${JSON.stringify(r.expected)}, ` +
          `got ${JSON.stringify(r.after)} (before ${JSON.stringify(r.before)}, method ${r.method})`
        );
      }
      return r;
    },

    /** type('@e3', 'text') — append without clearing */
    type: (ref, text) => (gate('type'), actions.type(client, port, targetId, String(ref), text ?? '', agentId)),

    select: (ref, value) => (gate('select'), actions.select(client, port, targetId, String(ref), value, agentId)),
    check: (ref) => (gate('check'), actions.check(client, port, targetId, String(ref), agentId)),
    uncheck: (ref) => (gate('uncheck'), actions.uncheck(client, port, targetId, String(ref), agentId)),
    focus: (ref) => actions.focus(client, port, targetId, String(ref), agentId),
    hover: (ref) => actions.hover(client, port, targetId, String(ref), agentId),

    /** upload('@e3', '/path/a.png') or upload('@e3', ['/a.png', '/b.png']) */
    upload: (ref, files) =>
      (gate('upload'), actions.upload(client, port, targetId, String(ref), Array.isArray(files) ? files : [files], agentId)),

    press: (key) => (gate('press'), actions.press(client, key)),
    scroll: (direction = 'down', amount = 400) => actions.scroll(client, direction, amount),
    scrollIntoView: (ref) => actions.scrollIntoView(client, port, targetId, String(ref), agentId),

    /**
     * open(url) opens a NEW tab and makes it current (returns {navigated, newTab, tab}).
     * open(url, {here: true}) navigates the current tab instead.
     */
    async open(url, opts = {}) {
      if (typeof url !== 'string' || !url) throw new Error('usage: open(url, {here?: boolean})');
      const env = { client, port, targetId, shortId, agentId, opened, created };
      try {
        return await openUrl(env, { url, here: !!opts.here, newTab: !!opts.newTab });
      } finally {
        ({ client, targetId, shortId } = env);
      }
    },
    back: () => (gate('back'), actions.goBack(client)),
    forward: () => (gate('forward'), actions.goForward(client)),
    reload: () => (gate('reload'), actions.reload(client)),

    wait: (ms = 1000) => actions.wait(ms),
    getUrl: () => actions.getUrl(client),
    getTitle: () => actions.getTitle(client),

    /** Run JavaScript inside the page and return its value */
    eval: evalPage,
    evalPage,

    /**
     * screenshot(), screenshot('/tmp/x.png'), screenshot({full: true}),
     * screenshot('/tmp/x.png', {annotate: true}) → returns the saved path
     */
    async screenshot(pathOrOpts, maybeOpts) {
      const savePath = typeof pathOrOpts === 'string' ? pathOrOpts : undefined;
      const opts = (typeof pathOrOpts === 'object' && pathOrOpts !== null ? pathOrOpts : maybeOpts) || {};
      const { path } = await capture(client, savePath, {
        fullPage: opts.fullPage ?? opts.full ?? false,
        annotate: !!opts.annotate,
        grid: !!opts.grid,
        gridSize: opts.gridSize || 50,
      });
      return path;
    },

    /** Raw CDP escape hatch: cdp('Page.handleJavaScriptDialog', {accept: true}) */
    cdp: async (method, params = {}, sessionId) => {
      if (isInputCdp(method)) gate(method);
      return maskCdpResult(method, await client.send(method, params, sessionId));
    },

    /** Print a line to stdout */
    log: (...parts) => { console.log(...parts); },
  };

  return helpers;
}

/**
 * Compile and run a script with the browser helpers in scope.
 * A bare expression (`await getTitle()`) is treated as the return value.
 * If the script returns a value, it is printed.
 *
 * @param {CDP.Client} client
 * @param {{port: number, targetId: string, shortId: string, agentId?: string}} ctx
 * @param {string} source
 * @returns {Promise<any>} the script's return value
 */
export async function runScript(client, ctx, source) {
  const opened = [];
  const created = [];
  const helpers = buildHelpers(client, ctx, opened, created);
  let names = Object.keys(helpers);

  const compile = (body) => {
    try {
      return new AsyncFunction(...names, body);
    } catch (err) {
      // A "use strict" script can't bind a parameter named `eval` — drop it
      // and let the script use evalPage() instead.
      if (err instanceof SyntaxError && /eval or arguments/.test(err.message) && names.includes('eval')) {
        names = names.filter(n => n !== 'eval');
        return new AsyncFunction(...names, body);
      }
      throw err;
    }
  };

  // Try the script as a single expression first so `run "await getTitle()"`
  // prints something. Falls back to a plain statement body.
  let fn;
  try {
    fn = compile(`return (${source}\n);`);
  } catch {
    try {
      fn = compile(source);
    } catch (err) {
      throw new Error(`Script syntax error: ${err.message || String(err)}`);
    }
  }

  let result;
  try {
    result = await fn(...names.map(n => helpers[n]));
  } finally {
    await closeOpened({ opened, created, port: ctx.port }, { closeTabs: !keepTabs() });
  }

  if (result !== undefined) {
    console.log(typeof result === 'object' && result !== null
      ? JSON.stringify(result, null, 2)
      : String(result));
  }

  return result;
}
