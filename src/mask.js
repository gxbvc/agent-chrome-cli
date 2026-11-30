/**
 * Masking of secret input values (Misc brief, Security, Nov 29).
 *
 * The value of an input[type=password], and of any input or textarea whose
 * name, id, label, placeholder or aria-label contains key, token, secret,
 * password or api (case-insensitive), is shown as "[masked, N chars]".
 * An empty value stays empty. Nothing else changes.
 *
 * Judged from the DOM element behind the node (attributes and labels), not from
 * printed text. Used by snapshot (field values) and by fill/type (before/after).
 * Page TEXT that shows a key is not handled here.
 */

export const SENSITIVE = /key|token|secret|password|api/i;
const BULLETS = /^[•●*]+$/; // what Chrome's accessibility tree shows for a password value

export const chars = (s) => Array.from(String(s ?? '')).length;

/** "[masked, N chars]" for a non-empty value; '' stays ''. */
export function maskValue(value) {
  if (value === undefined || value === null || value === '') return value ?? '';
  return `[masked, ${chars(value)} chars]`;
}

/** True for an input or textarea description that must be masked. */
export function isSensitiveDescription(d) {
  if (!d) return false;
  if (d.type === 'password') return true;
  return SENSITIVE.test(d.text || '');
}

/**
 * Read name, id, label, placeholder, aria-label and type of the INPUT or TEXTAREA
 * behind a backendDOMNodeId. Returns null for any other element, throws when the
 * node cannot be reached.
 * @returns {Promise<{tag: string, type: string, text: string, value: string}|null>}
 */
export async function describeField(client, backendNodeId) {
  const { DOM, Runtime } = client;
  const { object } = await DOM.resolveNode({ backendNodeId });
  if (!object || !object.objectId) throw new Error('node gone');
  try {
    const r = await Runtime.callFunctionOn({
      objectId: object.objectId,
      returnByValue: true,
      functionDeclaration: `function() {
        const tag = this.tagName;
        if (tag !== 'INPUT' && tag !== 'TEXTAREA') return null;
        const g = (k) => this.getAttribute(k) || '';
        const t = [g('name'), g('id'), g('placeholder'), g('aria-label')];
        if (this.labels) for (const l of this.labels) t.push(l.textContent || '');
        for (const id of g('aria-labelledby').split(/\\s+/)) {
          const x = id && document.getElementById(id);
          if (x) t.push(x.textContent || '');
        }
        return { tag, type: String(this.type || '').toLowerCase(), text: t.filter(Boolean).join(' '), value: this.value || '' };
      }`,
    });
    if (r.exceptionDetails) throw new Error('describe failed');
    return r.result?.value ?? null;
  } finally {
    await Runtime.releaseObject({ objectId: object.objectId }).catch(() => {});
  }
}

/**
 * Mask the printed value of a fill/type result when the field is sensitive.
 * Verification has already happened; this only changes what is returned.
 */
export async function maskFieldResult(client, backendNodeId, result) {
  let sensitive = false;
  try {
    sensitive = isSensitiveDescription(await describeField(client, backendNodeId));
  } catch {
    // cannot judge: fail closed only when the value looks like a password
    sensitive = BULLETS.test(String(result.after ?? ''));
  }
  if (!sensitive) return result;
  const out = { ...result };
  for (const k of ['before', 'after', 'expected', 'text']) {
    if (typeof out[k] === 'string') out[k] = maskValue(out[k]);
  }
  return out;
}

const FIELD_ROLES = new Set(['textbox', 'searchbox', 'spinbutton', 'combobox']);

/**
 * Walk a snapshot tree (as built by buildTree) and mask the value of every
 * sensitive field in place. Masked nodes lose their children so the same text
 * does not print again (a textarea's content is also a StaticText child).
 */
export async function maskTreeValues(client, root) {
  const todo = [];
  const walk = (n) => {
    if (!n) return;
    if (n.value && FIELD_ROLES.has(n.role)) todo.push(n);
    for (const c of n.children) walk(c);
  };
  walk(root);

  for (const n of todo) {
    let sensitive;
    let length = chars(n.value);
    try {
      const d = n.backendDOMNodeId ? await describeField(client, n.backendDOMNodeId) : undefined;
      if (d === undefined) throw new Error('no node');
      // d === null: a select or other element, not an input or textarea
      sensitive = d !== null && (isSensitiveDescription(d) || SENSITIVE.test(n.name || ''));
      if (sensitive && d.value) length = chars(d.value);
    } catch {
      // cannot reach the element: judge from the accessibility tree
      sensitive = BULLETS.test(n.value) || (n.role !== 'combobox' && SENSITIVE.test(n.name || ''));
    }
    if (sensitive) {
      n.value = `[masked, ${length} chars]`;
      n.children = [];
    }
  }
}

/**
 * Cookie values in the result of the raw CDP calls that return cookies (Misc brief, Security,
 * Nov 29). Each value becomes "[masked, N chars]"; name, domain, path, expires and flags stay.
 * Other methods come back unchanged.
 */
const COOKIE_METHODS = new Set(['Network.getCookies', 'Network.getAllCookies', 'Storage.getCookies']);

export function maskCdpResult(method, result) {
  if (!COOKIE_METHODS.has(method) || !result || !Array.isArray(result.cookies)) return result;
  return {
    ...result,
    cookies: result.cookies.map((c) => (c && typeof c.value === 'string' ? { ...c, value: maskValue(c.value) || '[masked, 0 chars]' } : c)),
  };
}
