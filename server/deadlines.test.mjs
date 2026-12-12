import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, existsSync, readFileSync } from 'node:fs';
import { Store, checkedDeadline } from './store.mjs';
import { activate } from './index.mjs';
const { vaultSession } = await import('data:text/javascript;base64,' + Buffer.from(readFileSync(new URL('../ui/session.js', import.meta.url))).toString('base64'));
const caller = { agentId: 'one', sessionId: 's', conversationId: 'c' };
const input = { name: 'synthetic', template: 'token', fields: [{ name: 'token', type: 'token', protected: true, value: 'disposable-fixture' }], acl: { mode: 'agents', agents: ['one'], active: true } };
function clockFixture(t) {
  const original = Date.now; let now = 1000000;
  Date.now = () => now;
  const root = mkdtempSync('/tmp/gss-deadlines-');
  t.after(() => { Date.now = original; rmSync(root, { recursive: true, force: true }); });
  return { root, get now() { return now; }, set now(value) { now = value; } };
}
for (const kind of ['defaults', 'two-hour', 'exact-safe']) test(`issuance and expiry: ${kind}`, t => {
  const f = clockFixture(t);
  const duration = kind === 'exact-safe' ? Number.MAX_SAFE_INTEGER - f.now : kind === 'two-hour' ? 7200000 : undefined;
  const store = new Store({ directory: f.root, limits: duration ? { sessionMs: duration, refMs: duration } : {} });
  t.after(() => store.close());
  const id = store.put(input).id;
  store.observe({ enabled: false, authenticated: false });
  const session = store.session();
  const handle = store.agent('use', { id, field: 'token' }, caller).$burrowManaged;
  assert.equal(session.expiresAt, f.now + store.limits.sessionMs);
  assert.equal([...store.refs.values()][0].expires, f.now + store.limits.refMs);
  assert.equal(handle.lifetimeMs, store.limits.refMs);
  const ui = vaultSession('deadline-test', kind); ui.set(session);
  assert.ok(ui.current());
  assert.equal(store.authenticated({ auth: { enabled: false, authenticated: false }, headers: { 'x-gss-session': session.session } }), true);
  assert.ok(store.resolve(handle.reference, { ...caller, version: handle.version }));
  f.now += Math.max(store.limits.sessionMs, store.limits.refMs);
  assert.equal(ui.current(), '');
  assert.equal(store.authenticated({ auth: { enabled: false, authenticated: false }, headers: { 'x-gss-session': session.session } }), false);
  assert.throws(() => store.resolve(handle.reference, { ...caller, version: handle.version }));
});
for (const key of ['sessionMs', 'refMs']) test(`activation rejects unsafe ${key} before storage`, t => {
  const f = clockFixture(t), saved = [process.env.GSS_DATA_DIR, process.env.GSS_LIMITS_JSON];
  t.after(() => { for (const [i, k] of ['GSS_DATA_DIR', 'GSS_LIMITS_JSON'].entries()) saved[i] === undefined ? delete process.env[k] : process.env[k] = saved[i]; });
  process.env.GSS_DATA_DIR = f.root + '/uncreated';
  process.env.GSS_LIMITS_JSON = JSON.stringify({ [key]: Number.MAX_SAFE_INTEGER - f.now + 1 });
  assert.throws(() => activate({}), e => e.message === 'invalid_limits' && e.statusCode === 500);
  assert.equal(existsSync(process.env.GSS_DATA_DIR), false);
});
test('clock advance after activation rejects both issuances without state/success audit', t => {
  const f = clockFixture(t), saved = [process.env.GSS_DATA_DIR, process.env.GSS_LIMITS_JSON];
  const originalClose = Store.prototype.close; let store;
  Store.prototype.close = function () { store = this; };
  let close;
  try {
    process.env.GSS_DATA_DIR = f.root;
    process.env.GSS_LIMITS_JSON = JSON.stringify({ sessionMs: Number.MAX_SAFE_INTEGER - f.now, refMs: Number.MAX_SAFE_INTEGER - f.now });
    close = activate({ agents: { list: async () => [] }, api: Object.fromEntries(['get','post','put','delete'].map(k => [k, () => {}])), tools: { register() {} } });
    close(); close = undefined;
  } finally {
    Store.prototype.close = originalClose;
    for (const [i, k] of ['GSS_DATA_DIR', 'GSS_LIMITS_JSON'].entries()) saved[i] === undefined ? delete process.env[k] : process.env[k] = saved[i];
  }
  t.after(() => store.close());
  const id = store.put(input).id, audits = [];
  store.audit = (...args) => audits.push(args);
  f.now++;
  assert.throws(() => store.session(), /invalid_limits/);
  assert.throws(() => store.agent('use', { id, field: 'token' }, caller), e => e.message === 'denied' && e.statusCode === 403);
  assert.equal(store.sessions.size, 0); assert.equal(store.refs.size, 0);
  assert.deepEqual(audits, [['use', 'denied', 'one']]);
});
test('checked arithmetic rejects unsafe clocks/durations without clamping', () => {
  for (const [now, duration] of [[NaN, 1], [Infinity, 1], [1.5, 1], [Number.MAX_SAFE_INTEGER + 1, 1], [1, 0], [1, -1], [1, 1.5], [1, Number.MAX_SAFE_INTEGER]])
    assert.throws(() => checkedDeadline(now, duration), /invalid_limits/);
  assert.equal(checkedDeadline(0, Number.MAX_SAFE_INTEGER), Number.MAX_SAFE_INTEGER);
});
