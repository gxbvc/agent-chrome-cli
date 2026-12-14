/**
 * Which tabs did this session open?
 *
 * The browser is Christian's real Chrome. A tab that an agent opens must not
 * steal his focus, must go away when the work is done, and an agent must never
 * type into a tab it did not open itself. This file keeps the list that makes
 * the last two rules possible:
 *
 *   ~/.agent-chrome/owned-<port>.json   { targetId: { owner, opened, used, keep } }
 *
 * - owner: who opened the tab: AGENT_CHROME_ID, else --agent-id, else the herdr pane
 *   (HERDR_PANE_ID, then HERDR_TAB_ID), else "anon". Two agents in two herdr tabs
 *   are two owners, so one cannot type into the other's tab.
 * - used: last time any command of the owner touched the tab (ms).
 * - keep: the opener asked to keep the tab (`open URL --keep`): the idle sweep skips it.
 *
 * Reading (snapshot, screenshot, get, eval, wait, tabs) works on every tab.
 * Input (click, fill, type, press, select, check, uncheck, upload, back, forward,
 * reload, navigating a tab with `open --here`, `tab close`, raw Input.* CDP) needs
 * a tab this owner opened, unless the caller adds --allow-foreign.
 */
import { homedir } from 'node:os';
import { join } from 'node:path';
import { readFileSync, writeFileSync, renameSync, mkdirSync } from 'node:fs';
import { randomBytes } from 'node:crypto';

/** Commands that send input to a page or change what a tab shows. */
export const INPUT_COMMANDS = new Set([
  'click', 'fill', 'type', 'press', 'select', 'check', 'uncheck', 'upload',
  'back', 'forward', 'reload',
]);

/** CDP methods that act on a page like a person would. */
export function isInputCdp(method) {
  return /^(Input\.|Page\.(navigate|navigateToHistoryEntry|reload|close|bringToFront)\b|Target\.(closeTarget|activateTarget)\b)/.test(method || '');
}

let allowForeign = process.env.AGENT_CHROME_ALLOW_FOREIGN === '1';
let explicitOwner = process.env.AGENT_CHROME_ID || undefined;

/** Called once by the CLI after it has parsed its flags. */
export function configure({ agentId, allowForeign: allow } = {}) {
  if (agentId) explicitOwner = agentId;
  if (allow) allowForeign = true;
}

export function ownerId() {
  return explicitOwner || process.env.HERDR_PANE_ID || process.env.HERDR_TAB_ID || 'anon';
}

export function idleMs() {
  const min = parseFloat(process.env.AGENT_CHROME_IDLE_MIN || '30');
  return (Number.isFinite(min) && min > 0 ? min : 30) * 60 * 1000;
}

function ownedPath(port) {
  const dir = join(homedir(), '.agent-chrome');
  mkdirSync(dir, { recursive: true });
  return join(dir, `owned-${port}.json`);
}

function load(port) {
  try {
    const d = JSON.parse(readFileSync(ownedPath(port), 'utf8'));
    return d && typeof d === 'object' ? d : {};
  } catch {
    return {};
  }
}

function save(port, data) {
  const p = ownedPath(port);
  const tmp = `${p}.${randomBytes(6).toString('hex')}.tmp`;
  writeFileSync(tmp, JSON.stringify(data, null, 2));
  renameSync(tmp, p);
}

/** Record that this owner opened `targetId`. */
export function markOwned(port, targetId, { keep = false } = {}) {
  const data = load(port);
  const now = Date.now();
  data[targetId] = { owner: ownerId(), opened: now, used: now, ...(keep ? { keep: true } : {}) };
  save(port, data);
}

/** Remember that the owner used the tab just now (no-op for tabs it does not own). */
export function touch(port, targetId) {
  const data = load(port);
  const e = data[targetId];
  if (e && e.owner === ownerId()) {
    e.used = Date.now();
    save(port, data);
  }
}

export function forget(port, targetId) {
  const data = load(port);
  if (data[targetId]) {
    delete data[targetId];
    save(port, data);
  }
}

export function isOwned(port, targetId) {
  const e = load(port)[targetId];
  return !!e && e.owner === ownerId();
}

export function ownerOf(port, targetId) {
  return load(port)[targetId]?.owner;
}

/**
 * Refuse input on a tab this owner did not open.
 * @throws {Error} with the reason and what to do instead
 */
export function assertMayAct(port, targetId, shortId, what) {
  if (allowForeign) return;
  if (isOwned(port, targetId)) return;
  const owner = ownerOf(port, targetId);
  const who = owner ? `another session (${owner})` : 'nobody here (it was open before, or Christian opened it)';
  throw new Error(
    `Refused: ${what} on tab ${shortId || targetId}, which this session did not open (opened by ${who}). ` +
    `agent-chrome only sends input to tabs it opened itself. ` +
    `Open your own tab: agent-chrome open URL (it opens in the background). ` +
    `To show Christian something, use open-on. ` +
    `If Christian told you in this conversation to act in that exact tab, repeat the command with --allow-foreign.`
  );
}

/**
 * Close the tabs agents opened and left idle, and forget tabs that are gone.
 * Never throws. `exceptTargetId` is the tab the current command is about to use.
 * @param {number} port
 * @param {(port:number)=>Promise<Array<{id:string}>>} listTargets
 * @param {(port:number, id:string)=>Promise<any>} closeTab
 */
export async function sweepIdle(port, listTargets, closeTab, exceptTargetId) {
  try {
    const data = load(port);
    const ids = Object.keys(data);
    if (ids.length === 0) return { closed: 0 };
    const live = new Set((await listTargets(port)).map(t => t.id));
    const now = Date.now();
    const limit = idleMs();
    let closed = 0;
    let changed = false;
    for (const id of ids) {
      if (!live.has(id)) {
        delete data[id];
        changed = true;
        continue;
      }
      const e = data[id];
      if (id === exceptTargetId || e.keep) continue;
      if (now - (e.used || e.opened || 0) > limit) {
        try {
          await closeTab(port, id);
          closed++;
        } catch { /* leave the entry; try next time */ continue; }
        delete data[id];
        changed = true;
      }
    }
    if (changed) save(port, data);
    return { closed };
  } catch {
    return { closed: 0 };
  }
}
