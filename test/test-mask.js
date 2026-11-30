#!/usr/bin/env node

/**
 * Tests for secret-value masking (src/mask.js). No Chrome needed: a fake CDP
 * client answers DOM.resolveNode / Runtime.callFunctionOn from a table of fields.
 *
 * Live check (needs Chrome on :9222): open test/mask-fixture.html and run
 *   agent-chrome --tab tN snapshot
 * The password field and the "API key" field print "[masked, N chars]"; "Name" prints its value.
 */

import { maskValue, isSensitiveDescription, maskTreeValues, maskFieldResult, maskCdpResult } from '../src/mask.js';

let failed = 0;
function assert(cond, msg) {
  if (cond) console.log(`  ✓ ${msg}`);
  else { failed++; console.error(`  ✗ ${msg}`); }
}

// fields by backendNodeId: description the page would give
const fields = {
  1: { tag: 'INPUT', type: 'password', text: 'pw Login word', value: 'hunter2hunter2' },
  2: { tag: 'INPUT', type: 'text', text: 'k k API key', value: 'abcdef123456' },
  3: { tag: 'INPUT', type: 'text', text: 'nm nm Name', value: 'Alice Example' },
  4: { tag: 'TEXTAREA', type: 'textarea', text: 'notes Secret notes', value: 'line1\nline2' },
  5: { tag: 'INPUT', type: 'text', text: 'v1 client_secret Value', value: 'zz112233' },
  6: { tag: 'SELECT', value: 'x' }, // a select named "API version": not an input
};
const fakeClient = {
  DOM: { resolveNode: async ({ backendNodeId }) => ({ object: { objectId: String(backendNodeId) } }) },
  Runtime: {
    callFunctionOn: async ({ objectId }) => {
      const f = fields[objectId];
      return { result: { value: !f || f.tag === 'SELECT' ? null : f } };
    },
    releaseObject: async () => {},
  },
};

console.log('\nTest 1: maskValue');
assert(maskValue('abc') === '[masked, 3 chars]', 'length is shown');
assert(maskValue('') === '', 'empty stays empty');
assert(maskValue('héllo') === '[masked, 5 chars]', 'counts characters, not bytes');

console.log('\nTest 2: isSensitiveDescription');
assert(isSensitiveDescription({ type: 'password', text: 'Name' }), 'password type');
assert(isSensitiveDescription({ type: 'text', text: 'Your API Key' }), 'label with api/key, any case');
assert(isSensitiveDescription({ type: 'text', text: 'access_TOKEN' }), 'token');
assert(isSensitiveDescription({ type: 'text', text: 'client_secret' }), 'secret');
assert(!isSensitiveDescription({ type: 'text', text: 'Name' }), 'plain Name');
assert(!isSensitiveDescription(null), 'null');

console.log('\nTest 3: maskTreeValues');
const node = (id, role, name, value, children = []) =>
  ({ role, name, value, backendDOMNodeId: id, children });
const root = node(0, 'rootwebarea', '', '', [
  node(1, 'textbox', 'Login word', '••••••••••••••', [node(0, 'text', '••••••••••••••', '')]),
  node(2, 'textbox', 'API key', 'abcdef123456'),
  node(3, 'textbox', 'Name', 'Alice Example'),
  node(4, 'textbox', 'Secret notes', 'line1', [node(0, 'generic', '', '', [node(0, 'text', 'line2', '')])]),
  node(5, 'textbox', 'Value', 'zz112233'),
  node(6, 'combobox', 'API version', 'v2'),
  node(7, 'textbox', 'API key empty', ''),
]);
await maskTreeValues(fakeClient, root);
const [pw, key, name, notes, secret, select, empty] = root.children;
assert(pw.value === '[masked, 14 chars]' && pw.children.length === 0, 'password masked, children dropped');
assert(key.value === '[masked, 12 chars]', 'API key masked');
assert(name.value === 'Alice Example', 'Name shown');
assert(notes.value === '[masked, 11 chars]' && notes.children.length === 0, 'textarea masked, multi-line length');
assert(secret.value === '[masked, 8 chars]', 'name attribute client_secret masks a field labelled "Value"');
assert(select.value === 'v2', 'a select is not masked');
assert(empty.value === '', 'empty stays empty');

console.log('\nTest 4: maskFieldResult');
const r1 = await maskFieldResult(fakeClient, 2, { before: 'old', after: 'newvalue', expected: 'newvalue', text: 'newvalue' });
assert(r1.after === '[masked, 8 chars]' && r1.expected === '[masked, 8 chars]' && r1.text === '[masked, 8 chars]' && r1.before === '[masked, 3 chars]', 'fill result masked');
const r2 = await maskFieldResult(fakeClient, 3, { before: 'a', after: 'Bob' });
assert(r2.after === 'Bob', 'normal field result unchanged');

console.log('\nTest 5: maskCdpResult (raw cdp cookie calls)');
const cookieResult = { cookies: [
  { name: 'fx_session', value: 'sessvalue1234567890', domain: '127.0.0.1', path: '/', expires: 1796105746, httpOnly: true, secure: false },
  { name: 'fx_theme', value: 'dark', domain: '127.0.0.1', path: '/a', expires: -1, httpOnly: false, secure: true },
  { name: 'fx_empty', value: '', domain: '127.0.0.1', path: '/' },
] };
const masked = maskCdpResult('Network.getCookies', cookieResult);
assert(masked.cookies[0].value === '[masked, 19 chars]' && masked.cookies[1].value === '[masked, 4 chars]', 'values masked with length');
assert(masked.cookies[2].value === '[masked, 0 chars]', 'empty value shown as 0 chars');
assert(masked.cookies[0].name === 'fx_session' && masked.cookies[0].domain === '127.0.0.1' && masked.cookies[0].path === '/' &&
  masked.cookies[0].expires === 1796105746 && masked.cookies[0].httpOnly === true && masked.cookies[1].secure === true, 'name, domain, path, expires and flags stay');
assert(maskCdpResult('Storage.getCookies', cookieResult).cookies[0].value === '[masked, 19 chars]', 'Storage.getCookies masked');
assert(maskCdpResult('Network.getAllCookies', cookieResult).cookies[1].value === '[masked, 4 chars]', 'Network.getAllCookies masked');
assert(cookieResult.cookies[0].value === 'sessvalue1234567890', 'input object is not changed');
const other = { frameId: 'x' };
assert(maskCdpResult('Page.navigate', other) === other && maskCdpResult('Network.getCookies', undefined) === undefined, 'other methods unchanged');

if (failed) { console.error(`\n${failed} failed`); process.exit(1); }
console.log('\nall passed');
