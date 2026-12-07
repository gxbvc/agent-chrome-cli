/**
 * Snapshot engine — converts CDP's Accessibility.getFullAXTree() into a
 * compact, agent-friendly text representation with clickable refs.
 *
 * Output format matches agent-browser:
 *   - heading "Example Domain" [ref=e1] [level=1]
 *   - paragraph: Some text content
 *   - button "Submit" [ref=e2]
 *   - textbox "Email" [ref=e3]
 *
 * Big pages are truncated to keep the output readable; the whole tree is
 * written to ~/.agent-chrome/cache/snapshots/ and the path is in the footer.
 */
import { mkdirSync, writeFileSync, readdirSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { homedir } from 'node:os';
import { randomBytes } from 'node:crypto';
import { maskTreeValues } from './mask.js';

/** Default character budget for a printed snapshot (~3.7k tokens) */
export const DEFAULT_MAX_CHARS = 15000;

/** Max frames listed by getFrameSummary() before it summarizes the rest */
const MAX_FRAMES_LISTED = 20;

/** Full trees kept in ~/.agent-chrome/cache/snapshots/ before the oldest are dropped */
const MAX_CACHED_SNAPSHOTS = 50;

/** Roles that are interactive and should get refs */
const INTERACTIVE_ROLES = new Set([
  'button', 'link', 'textbox', 'checkbox', 'radio', 'combobox', 'listbox',
  'menuitem', 'menuitemcheckbox', 'menuitemradio', 'option', 'searchbox',
  'slider', 'spinbutton', 'switch', 'tab', 'treeitem',
]);

/** Roles that provide structure/context (get refs for text extraction) */
const CONTENT_ROLES = new Set([
  'heading', 'cell', 'gridcell', 'columnheader', 'rowheader',
  'listitem', 'article', 'region', 'main', 'navigation',
]);

/** Roles that are purely structural (can be filtered in compact mode) */
const STRUCTURAL_ROLES = new Set([
  'generic', 'group', 'list', 'table', 'row', 'rowgroup', 'grid',
  'treegrid', 'menu', 'menubar', 'toolbar', 'tablist', 'tree',
  'directory', 'document', 'application', 'presentation', 'none',
  'Section', 'LabelText', 'section', 'label',
]);

/** Roles to always skip — they're noise */
const SKIP_ROLES = new Set([
  'InlineTextBox', 'LineBreak', 'RootWebArea', 'listMarker',
]);

/**
 * Normalize CDP role values to lowercase agent-browser-style names.
 * CDP returns things like "StaticText", "RootWebArea" — we want "text", etc.
 */
function normalizeRole(cdpRole) {
  const map = {
    'StaticText': 'text',
    'RootWebArea': 'document',
    'InlineTextBox': null, // skip
    'LineBreak': null,
    'GenericContainer': 'generic',
    'Section': 'section',
    'LabelText': 'label',
    'DescriptionList': 'list',
    'DescriptionListTerm': 'term',
    'DescriptionListDetail': 'definition',
    'WebArea': 'document',
  };
  if (map[cdpRole] !== undefined) return map[cdpRole];
  // Lowercase first letter for standard roles
  return cdpRole.charAt(0).toLowerCase() + cdpRole.slice(1);
}

/**
 * Get a property value from a CDP accessibility node.
 */
function getProp(node, name) {
  if (!node.properties) return undefined;
  const prop = node.properties.find(p => p.name === name);
  return prop?.value?.value;
}

/**
 * Build the accessibility tree from CDP's flat node array.
 * Returns a tree of {role, name, backendDOMNodeId, children, properties, value}.
 */
function buildTree(cdpNodes) {
  const nodeMap = new Map();

  for (const node of cdpNodes) {
    const rawRole = node.role?.value || '';
    const role = normalizeRole(rawRole);
    if (role === null) continue; // skip InlineTextBox, etc.

    nodeMap.set(node.nodeId, {
      nodeId: node.nodeId,
      role,
      rawRole: rawRole,
      name: node.name?.value || '',
      value: node.value?.value || '',
      backendDOMNodeId: node.backendDOMNodeId,
      childIds: node.childIds || [],
      children: [],
      properties: node.properties || [],
      description: node.description?.value || '',
    });
  }

  // Link children
  for (const node of nodeMap.values()) {
    for (const childId of node.childIds) {
      const child = nodeMap.get(childId);
      if (child) node.children.push(child);
    }
  }

  // Find root (first node, usually RootWebArea)
  if (cdpNodes.length === 0) return null;
  return nodeMap.get(cdpNodes[0].nodeId) || null;
}

/**
 * Collect all text content from a subtree (for showing inline text).
 */
function collectText(node) {
  if (node.role === 'text') return node.name;
  return node.children.map(collectText).filter(Boolean).join(' ');
}

/**
 * Check if a subtree has any interactive elements (for compact mode pruning).
 */
function hasInteractiveDescendant(node) {
  if (INTERACTIVE_ROLES.has(node.role)) return true;
  return node.children.some(hasInteractiveDescendant);
}

/**
 * Check if a subtree has any meaningful content.
 */
function hasMeaningfulContent(node) {
  if (INTERACTIVE_ROLES.has(node.role)) return true;
  if (CONTENT_ROLES.has(node.role) && node.name) return true;
  if (node.role === 'text' && node.name.trim()) return true;
  return node.children.some(hasMeaningfulContent);
}

/**
 * Render the tree to text lines.
 * @param {object} node - Tree node
 * @param {object} refs - Ref map to populate (mutated)
 * @param {object} opts - {interactive, compact, maxDepth}
 * @param {number} depth - Current depth
 * @param {object} counter - {n: number} for ref numbering
 * @returns {string[]} Lines of output
 */
function renderNode(node, refs, opts, depth, counter) {
  if (!node) return [];
  if (SKIP_ROLES.has(node.rawRole)) {
    // Render children of root directly
    if (node.rawRole === 'RootWebArea') {
      return node.children.flatMap(c => renderNode(c, refs, opts, depth, counter));
    }
    return [];
  }

  // Max depth check
  if (opts.maxDepth !== undefined && depth > opts.maxDepth) return [];

  const role = node.role;
  const name = node.name;
  const isInteractive = INTERACTIVE_ROLES.has(role);
  const isContent = CONTENT_ROLES.has(role);
  const isStructural = STRUCTURAL_ROLES.has(role) || role === 'section' || role === 'label';
  const isText = role === 'text';

  // Interactive-only mode: skip non-interactive subtrees for rendering,
  // but still descend to find interactive elements
  if (opts.interactive) {
    if (isInteractive) {
      const ref = `e${++counter.n}`;
      refs[ref] = { backendDOMNodeId: node.backendDOMNodeId, role, name };
      const indent = '  '.repeat(depth);
      const namePart = name ? ` "${name}"` : '';
      let line = `${indent}- ${role}${namePart} [ref=${ref}]`;
      // Add extra info
      const extra = getExtraInfo(node);
      if (extra) line += ` ${extra}`;
      // Show current value for inputs
      if (node.value) line += `: ${node.value}`;
      return [line];
    }
    // Not interactive — descend but don't render this node
    return node.children.flatMap(c => renderNode(c, refs, opts, 0, counter));
  }

  // Compact mode: skip unnamed structural elements
  if (opts.compact && (isStructural || role === 'none') && !name) {
    if (!hasMeaningfulContent(node)) return [];
    // Has content — render children at this same depth (skip the wrapper)
    return node.children.flatMap(c => renderNode(c, refs, opts, depth, counter));
  }

  const indent = '  '.repeat(depth);
  const lines = [];

  // Text nodes: just show the text inline
  if (isText) {
    const text = name.trim();
    if (!text) return [];
    // In compact mode, skip text nodes that duplicate their parent's name
    // (e.g., link "Foo" > text "Foo" is redundant)
    if (opts.compact && opts._parentName && text === opts._parentName.trim()) return [];
    lines.push(`${indent}- text: ${text}`);
    return lines;
  }

  // Build the line for this node
  const shouldHaveRef = isInteractive || (isContent && name);
  let refStr = '';
  if (shouldHaveRef) {
    const ref = `e${++counter.n}`;
    refs[ref] = { backendDOMNodeId: node.backendDOMNodeId, role, name };
    refStr = ` [ref=${ref}]`;
  }

  const namePart = name ? ` "${name}"` : '';
  const extra = getExtraInfo(node);
  const extraStr = extra ? ` ${extra}` : '';

  // Check if all children are just text — if so, collapse to single line
  const childTexts = node.children.filter(c => c.role === 'text' && c.name.trim());
  const otherChildren = node.children.filter(c => c.role !== 'text' || !c.name.trim());
  const allChildrenAreText = otherChildren.length === 0 && childTexts.length > 0;

  if (allChildrenAreText && !isInteractive) {
    const text = childTexts.map(c => c.name.trim()).join(' ');
    lines.push(`${indent}- ${role}${namePart}${refStr}${extraStr}: ${text}`);
  } else if (node.value && isInteractive) {
    // Show current value for inputs
    lines.push(`${indent}- ${role}${namePart}${refStr}${extraStr}: ${node.value}`);
    // Still render non-text children
    const childOpts2 = opts.compact && name ? { ...opts, _parentName: name } : opts;
    for (const child of node.children) {
      if (child.role !== 'text') {
        lines.push(...renderNode(child, refs, childOpts2, depth + 1, counter));
      }
    }
  } else {
    lines.push(`${indent}- ${role}${namePart}${refStr}${extraStr}`);
    const childOpts = opts.compact && name ? { ...opts, _parentName: name } : opts;
    for (const child of node.children) {
      lines.push(...renderNode(child, refs, childOpts, depth + 1, counter));
    }
  }

  return lines;
}

/**
 * Get extra info string for a node (level, checked, etc.)
 */
function getExtraInfo(node) {
  const parts = [];
  const level = getProp(node, 'level');
  if (level !== undefined) parts.push(`[level=${level}]`);

  const checked = getProp(node, 'checked');
  if (checked !== undefined) parts.push(`[${checked === 'true' || checked === true ? 'checked' : 'unchecked'}]`);

  const selected = getProp(node, 'selected');
  if (selected === true || selected === 'true') parts.push('[selected]');

  const expanded = getProp(node, 'expanded');
  if (expanded !== undefined) parts.push(`[${expanded === true || expanded === 'true' ? 'expanded' : 'collapsed'}]`);

  const required = getProp(node, 'required');
  if (required === true || required === 'true') parts.push('[required]');

  const disabled = getProp(node, 'disabled');
  if (disabled === true || disabled === 'true') parts.push('[disabled]');

  return parts.join(' ');
}

/**
 * Race a promise against a timeout. Rejects with 'timeout' on expiry.
 * The timer is cleared when the promise settles so the process can exit.
 * Promise.race attaches handlers to both inputs, so a late rejection from
 * `promise` never becomes an unhandled rejection.
 */
function withTimeout(promise, ms) {
  let timer;
  return Promise.race([
    Promise.resolve(promise).finally(() => clearTimeout(timer)),
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error('timeout')), ms);
    }),
  ]);
}

/**
 * Walk a tree and collect Iframe nodes. Does NOT recurse into iframe
 * children — we only expand one level deep.
 */
function collectIframeNodes(node, out) {
  if (node.rawRole === 'Iframe') {
    if (node.backendDOMNodeId) out.push(node);
    return;
  }
  for (const child of node.children) {
    collectIframeNodes(child, out);
  }
}

/**
 * Fetch the AX subtree for a same-origin iframe and return its root tree node.
 * Returns null if the iframe is cross-origin, the frameId can't be resolved,
 * or the AX fetch times out.
 */
async function fetchIframeSubtree(client, backendNodeId) {
  try {
    const { node } = await withTimeout(
      client.DOM.describeNode({ backendNodeId, depth: 0 }),
      2000
    );
    const frameId = node?.frameId || node?.contentDocument?.frameId;
    if (!frameId) return null;

    const { nodes } = await withTimeout(
      client.Accessibility.getFullAXTree({ frameId }),
      2000
    );
    if (!nodes || nodes.length === 0) return null;

    const subtree = buildTree(nodes);
    if (subtree) subtree._isIframeRoot = true;
    return subtree;
  } catch {
    return null;
  }
}

// ── Truncation ──────────────────────────────────────────────────────

/**
 * Truncate a rendered tree at a line boundary and append a footer telling the
 * agent what was cut and where to read the rest. Pure — does no I/O.
 * @param {string} text - Full rendered tree
 * @param {number} maxChars - Character budget. Falsy or Infinity disables truncation.
 * @param {string} [fullPath] - Path the full tree was written to (shown in footer)
 * @returns {{tree: string, truncated: boolean, originalLength?: number}}
 */
export function truncateTree(text, maxChars = DEFAULT_MAX_CHARS, fullPath) {
  if (!maxChars || !Number.isFinite(maxChars) || text.length <= maxChars) {
    return { tree: text, truncated: false };
  }

  // Cut at the last newline inside the budget so we never split a tree line.
  let cut = text.lastIndexOf('\n', maxChars);
  if (cut <= 0) cut = maxChars; // single huge line — hard cut
  const kept = text.slice(0, cut);

  const keptLines = kept.split('\n').length;
  const totalLines = text.split('\n').length;

  const footer = [
    `\n… truncated: ${keptLines} of ${totalLines} lines (${kept.length} of ${text.length} chars)`,
  ];
  if (fullPath) footer.push(`Full tree: ${fullPath}  (refs past the cut still work)`);
  footer.push('Narrow it with `snapshot -i`, `snapshot -d <depth>`, or print everything with `snapshot --no-truncate`.');

  return {
    tree: kept + '\n' + footer.join('\n'),
    truncated: true,
    originalLength: text.length,
  };
}

/**
 * Write the full tree to the snapshot cache. Returns the path, or null if the
 * write fails (a failed cache write must never break the snapshot itself).
 * @param {string} text
 * @param {string} [dir] - Override the cache directory (used by tests)
 * @returns {string|null}
 */
function saveFullSnapshot(text, dir) {
  try {
    const target = dir || join(homedir(), '.agent-chrome', 'cache', 'snapshots');
    mkdirSync(target, { recursive: true });
    // 2026-08-10T14-32-05-812Z-a1b2c3.txt — millisecond stamp sorts
    // chronologically; the random suffix keeps concurrent runs from colliding.
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const name = `${stamp}-${randomBytes(3).toString('hex')}.txt`;
    const path = join(target, name);
    writeFileSync(path, text);
    pruneSnapshots(target, name);
    return path;
  } catch {
    return null;
  }
}

/**
 * Keep only the newest MAX_CACHED_SNAPSHOTS files. Names sort chronologically,
 * and the file just written is never a candidate.
 */
function pruneSnapshots(dir, keepName) {
  try {
    const files = readdirSync(dir).filter(f => f.endsWith('.txt') && f !== keepName).sort();
    for (const stale of files.slice(0, -(MAX_CACHED_SNAPSHOTS - 1))) {
      try { unlinkSync(join(dir, stale)); } catch { /* raced with another run */ }
    }
  } catch {
    // pruning is housekeeping — never let it break a snapshot
  }
}

// ── Dialog probe ────────────────────────────────────────────────────

/**
 * Check whether the page's JS thread answers. A native dialog (alert, confirm,
 * prompt, beforeunload) blocks it, and every later command hangs until the
 * dialog is handled.
 * @param {CDP.Client} client
 * @param {number} [timeoutMs=500]
 * @returns {Promise<{responsive: boolean, dialogWarning?: string}>}
 */
export async function probePageResponsive(client, timeoutMs = 500) {
  try {
    await withTimeout(
      client.Runtime.evaluate({ expression: '1', returnByValue: true }),
      timeoutMs
    );
    return { responsive: true };
  } catch {
    return {
      responsive: false,
      dialogWarning: [
        `⚠ Page JS did not respond in ${timeoutMs}ms — a native dialog `
          + `(alert/confirm/prompt/beforeunload) is blocking the thread. Nothing else will work until it is cleared.`,
        `  Accept it:  agent-chrome cdp Page.handleJavaScriptDialog --params '{"accept":true}'`,
        `  Dismiss it: agent-chrome cdp Page.handleJavaScriptDialog --params '{"accept":false}'`,
        `  If that says "No dialog is showing", the dialog opened before this session attached.`,
        `  Navigating cancels it: agent-chrome open <url> --here   (see docs/dialogs.md)`,
      ].join('\n'),
    };
  }
}

// ── Frame tree ──────────────────────────────────────────────────────

function originOf(url) {
  try {
    return new URL(url).origin;
  } catch {
    return null;
  }
}

function shortenUrl(url, max = 80) {
  if (!url) return '(no url)';
  return url.length > max ? url.slice(0, max - 1) + '…' : url;
}

/** Flatten the CDP frame tree depth-first into {frame, depth} entries. */
function flattenFrames(node, depth, out) {
  if (!node || !node.frame) return;
  out.push({ frame: node.frame, depth });
  for (const child of node.childFrames || []) {
    flattenFrames(child, depth + 1, out);
  }
}

/**
 * Find iframes in the main document that Page.getFrameTree does not report.
 * Chrome runs cross-origin iframes out of process, and those never show up in
 * the page target's frame tree — they are exactly the frames the snapshot
 * cannot reach, so they matter most.
 * @returns {Promise<Array<{url: string, name: string}>>}
 */
async function findOutOfProcessFrames(client, knownUrls) {
  try {
    const { result } = await withTimeout(client.Runtime.evaluate({
      expression: `JSON.stringify([...document.querySelectorAll('iframe,frame')]
        .map(f => ({ url: f.src || '', name: f.name || '' })))`,
      returnByValue: true,
    }), 2000);
    const found = JSON.parse(result?.value || '[]');
    return found.filter(f => f.url && !f.url.startsWith('about:') && !knownUrls.has(f.url));
  } catch {
    return [];
  }
}

/**
 * Summarize the page's frame tree so an agent knows what the snapshot could
 * not reach. Returns null for a single-frame page, or when the frame tree
 * can't be read.
 * @param {CDP.Client} client
 * @param {number} [maxFrames=20]
 * @returns {Promise<string|null>}
 */
export async function getFrameSummary(client, maxFrames = MAX_FRAMES_LISTED) {
  let frameTree;
  try {
    ({ frameTree } = await withTimeout(client.Page.getFrameTree(), 2000));
  } catch {
    return null;
  }

  const inTree = [];
  flattenFrames(frameTree, 0, inTree);
  if (inTree.length === 0) return null;

  const mainOrigin = originOf(inTree[0].frame.url);
  const knownUrls = new Set(inTree.map(f => f.frame.url));
  const oopifs = await findOutOfProcessFrames(client, knownUrls);

  // One flat list: tree frames keep their nesting depth, out-of-process ones
  // hang off the main frame.
  const frames = [
    ...inTree.map(({ frame, depth }) => ({ url: frame.url, name: frame.name, depth, inTree: true })),
    ...oopifs.map(f => ({ url: f.url, name: f.name, depth: 1, inTree: false })),
  ];
  if (frames.length <= 1) return null; // no iframes — nothing worth printing

  const shown = frames.slice(0, maxFrames);
  let unreachable = 0;

  const lines = [`${frames.length} frames:`];
  for (const f of shown) {
    const isMain = f.inTree && f.depth === 0;
    const origin = originOf(f.url);
    const isCross = !isMain && (!f.inTree || (origin !== null && mainOrigin !== null && origin !== mainOrigin));
    if (isCross) unreachable++;
    const label = isMain ? 'main' : (f.name ? `"${f.name}"` : 'iframe');
    lines.push(`${'  '.repeat(f.depth + 1)}${label}  ${shortenUrl(f.url)}${isCross ? '  [cross-origin]' : ''}`);
  }

  const hidden = frames.length - shown.length;
  if (hidden > 0) lines.push(`  … ${hidden} more frame${hidden === 1 ? '' : 's'} not listed`);
  if (unreachable > 0) {
    lines.push(`  Cross-origin frames have no refs — click them with \`click <x> <y>\` (see docs/iframes.md).`);
  }

  return lines.join('\n');
}

// ── Snapshot ────────────────────────────────────────────────────────

/**
 * Get an enhanced snapshot of the page. Same-origin iframes are expanded one
 * level deep — their AX subtree is inlined under the Iframe node. Cross-origin
 * iframes are left empty; coordinate clicks (`click <x> <y>`) still work.
 *
 * Output over `maxChars` is written to the snapshot cache and truncated at a
 * line boundary, with the cache path in the footer.
 * @param {CDP.Client} client - CDP client connected to a tab
 * @param {object} opts - {interactive?, compact?, maxDepth?, maxChars?, snapshotDir?}
 * @returns {Promise<{tree: string, refs: Record<string, {backendDOMNodeId: number, role: string, name: string}>, truncated: boolean, fullPath?: string, originalLength?: number}>}
 */
export async function getSnapshot(client, opts = {}) {
  const { Accessibility } = client;
  const maxChars = opts.maxChars === undefined ? DEFAULT_MAX_CHARS : opts.maxChars;

  const { nodes } = await Accessibility.getFullAXTree();
  const root = buildTree(nodes);

  if (!root) {
    return { tree: '(empty page)', refs: {}, truncated: false };
  }

  // Expand same-origin iframes one level deep. Subtrees are attached as
  // children of the Iframe node; rendering picks them up via _isIframeRoot.
  const iframeNodes = [];
  collectIframeNodes(root, iframeNodes);
  for (const iframeNode of iframeNodes) {
    const subtree = await fetchIframeSubtree(client, iframeNode.backendDOMNodeId);
    if (subtree) iframeNode.children.push(subtree);
  }

  // Secret fields (password type, or named key/token/secret/password/api) print as
  // "[masked, N chars]" (src/mask.js).
  await maskTreeValues(client, root);

  const refs = {};
  const counter = { n: 0 };
  const lines = renderNode(root, refs, opts, 0, counter);

  const full = lines.join('\n') || '(empty page)';

  if (!maxChars || !Number.isFinite(maxChars) || full.length <= maxChars) {
    return { tree: full, refs, truncated: false };
  }

  // Too big — stash the whole thing so the agent can read it if it needs to.
  const fullPath = saveFullSnapshot(full, opts.snapshotDir);
  const { tree, truncated, originalLength } = truncateTree(full, maxChars, fullPath);
  return { tree, refs, truncated, fullPath: fullPath || undefined, originalLength };
}
