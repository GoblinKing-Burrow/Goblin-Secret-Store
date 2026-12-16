import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, readFileSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { Store, decrypt, encrypt } from "./store.mjs";
const input = {
  name: "fixture",
  template: "token",
  fields: [
    {
      name: "token",
      type: "token",
      protected: true,
      value: "test-only-sensitive-fixture",
    },
  ],
  acl: { mode: "agents", agents: ["one"], active: true },
};
const caller = { agentId: "one", sessionId: "s", conversationId: "c" };
function fixture(t) {
  const directory = mkdtempSync(path.join(os.tmpdir(), "gss-"));
  let s = new Store({ directory });
  t.after(() => {
    s.close();
    rmSync(directory, { recursive: true, force: true });
  });
  return {
    directory,
    get s() {
      return s;
    },
    restart() {
      s.close();
      s = new Store({ directory });
      return s;
    },
  };
}
function issue(store, id, actor, field = "token") {
  return store.agent("use", { id, field }, actor).$burrowManaged;
}
function resolve(store, handle, actor) {
  return store.resolve(handle.reference, { ...actor, version: handle.version });
}

test("deleted-agent cleanup preserves shared credentials, metadata, and portable restore", (t) => {
  const f = fixture(t);
  const { s } = f;
  const remaining = { ...caller, agentId: "two" };
  const similar = { ...caller, agentId: "one-extra" };
  const shared = s.put({
    ...input,
    template: "custom",
    serviceUrl: "https://fixture.example",
    fields: [
      ...input.fields,
      { name: "empty", type: "secret", protected: true, value: "" },
      { name: "label", type: "text", protected: false, value: "public fixture" },
    ],
    acl: { mode: "agents", agents: ["one", "two"], active: true },
  });
  const inactive = s.put({ ...input, name: "inactive", acl: { ...shared.acl, active: false } });
  const exact = s.put(input);
  const unrelated = s.put({ ...input, name: "unrelated", acl: { mode: "agents", agents: ["one-extra"], active: true } });
  const all = s.put({ ...input, name: "all", acl: { mode: "all", agents: [], active: true } });
  const unrelatedBefore = s.raw(unrelated.id);
  const allBefore = s.raw(all.id);
  const deletedHandle = issue(s, shared.id, caller);
  const remainingHandle = issue(s, shared.id, remaining);
  const unrelatedHandle = issue(s, unrelated.id, similar);
  const auditBefore = s.auditPage().events;

  assert.deepEqual(s.removeDeletedAgent("one"), { changed: 3 });
  assert.deepEqual(s.auditPage().events, auditBefore);
  assert.deepEqual(s.raw(unrelated.id), unrelatedBefore);
  assert.deepEqual(s.raw(all.id), allBefore);
  const cleaned = s.raw(shared.id);
  assert.notEqual(cleaned.version, shared.version);
  const expected = { ...shared, version: cleaned.version, acl: { ...shared.acl, agents: ["two"] } };
  assert.deepEqual(s.view(cleaned), expected);
  const { acl, ...expectedAgentRecord } = expected;
  assert.deepEqual(s.agent("read", { id: shared.id }, remaining).record, expectedAgentRecord);
  assert.deepEqual(expectedAgentRecord.fields.map((field) => field.hasValue), [true, false, undefined]);
  const token = input.fields[0].value;
  assert.equal(s.protectedValue(cleaned, cleaned.fields[0]), token);
  assert.equal(s.protectedValue(cleaned, cleaned.fields[1]), "");
  const remainingInactive = s.raw(inactive.id);
  assert.deepEqual(remainingInactive.acl, { ...acl, active: false });
  assert.equal(s.protectedValue(remainingInactive, remainingInactive.fields[0]), token);
  const noGrantees = s.raw(exact.id);
  assert.deepEqual(noGrantees.acl.agents, []);
  assert.equal(s.protectedValue(noGrantees, noGrantees.fields[0]), token);
  assert.throws(() => issue(s, inactive.id, remaining), /denied/);
  assert.throws(() => issue(s, shared.id, caller), /denied/);
  assert.throws(() => resolve(s, deletedHandle, caller), /denied/);
  assert.throws(() => resolve(s, remainingHandle, remaining), /denied/);
  assert.equal(resolve(s, issue(s, shared.id, remaining), remaining), token);
  assert.equal(resolve(s, unrelatedHandle, similar), token);

  const snapshot = s.all();
  assert.deepEqual(s.removeDeletedAgent("one"), { changed: 0 });
  const reopened = f.restart();
  assert.deepEqual(reopened.all(), snapshot);
  assert.equal(resolve(reopened, issue(reopened, shared.id, remaining), remaining), token);

  const { s: restored } = fixture(t);
  const passphrase = "cleanup-fixture-passphrase";
  const { backup } = reopened.backup(passphrase);
  assert.equal(backup.includes(token), false);
  assert.deepEqual(restored.restore(passphrase, backup), { ok: true, restored: snapshot.length });
  const imported = restored.raw(shared.id);
  assert.deepEqual(imported.acl, { ...acl, active: false });
  assert.equal(restored.protectedValue(imported, imported.fields[0]), token);
  assert.equal(restored.protectedValue(imported, imported.fields[1]), "");
  assert.deepEqual(imported.fields[2], cleaned.fields[2]);
  assert.throws(() => issue(restored, shared.id, remaining), /denied/);
});

test("interrupting identity cleanup after its first write preserves the entire vault", (t) => {
  const f = fixture(t);
  const acl = { mode: "agents", agents: ["one", "two"], active: true };
  for (const name of ["first fixture", "second fixture"]) f.s.put({ ...input, name, acl });
  const before = f.s.all();
  const auditBefore = f.s.auditPage().events;
  const { signal, status, error, stderr } = spawnSync(process.execPath, [
    "--input-type=module", "-e", `
      const { Store } = await import(process.argv[1]);
      const store = new Store({ directory: process.argv[2] });
      // Connection-local hook proves an UPDATE happened before interrupting it.
      store.db.function("interrupt_cleanup", () => process.kill(process.pid, "SIGKILL"));
      store.db.exec("CREATE TEMP TRIGGER cleanup_interrupt AFTER UPDATE ON records BEGIN SELECT interrupt_cleanup(); END");
      store.removeDeletedAgent("one");
    `, new URL("./store.mjs", import.meta.url).href, f.directory,
  ], { timeout: 10_000, encoding: "utf8" });
  assert.ifError(error);
  assert.equal(signal, "SIGKILL", `Child exited with ${status}: ${stderr}`);

  const reopened = f.restart();
  assert.deepEqual(reopened.all(), before);
  assert.deepEqual(reopened.auditPage().events, auditBefore);
  const remaining = { ...caller, agentId: "two" };
  for (const { id } of before) {
    for (const actor of [caller, remaining]) {
      assert.equal(resolve(reopened, issue(reopened, id, actor), actor), input.fields[0].value);
    }
  }
  const { s: restored } = fixture(t);
  const passphrase = "interruption-fixture-passphrase";
  assert.deepEqual(restored.restore(passphrase, reopened.backup(passphrase).backup), { ok: true, restored: before.length });
  for (const record of restored.all()) {
    assert.deepEqual(record.acl, { ...acl, active: false });
    assert.equal(restored.protectedValue(record, record.fields[0]), input.fields[0].value);
  }
});
test("crypto binding, persistence, modes, CRUD versions and managed revocation", (t) => {
  const f = fixture(t);
  let s = f.s;
  const r = s.put(input);
  assert.equal(JSON.stringify(r).includes(input.fields[0].value), false);
  assert.equal(
    readFileSync(path.join(f.directory, "vault.sqlite")).includes(
      Buffer.from(input.fields[0].value),
    ),
    false,
  );
  assert.equal(
    statSync(path.join(f.directory, "master.key")).mode & 0o777,
    0o600,
  );
  const raw = s.raw(r.id),
    enc = raw.fields[0].encrypted;
  assert.throws(() => decrypt(s.key, enc, "wrong-binding"));
  enc.tag = "AAAA";
  assert.throws(() => decrypt(s.key, enc, "wrong-binding"));
  s = f.restart();
  assert.equal(s.all().length, 1);
  assert.deepEqual(s.agent("list", {}, { agentId: "two" }), { records: [] });
  assert.throws(
    () => s.agent("read", { id: r.id, agentId: "one" }, { agentId: "two" }),
    /denied/,
  );
  const ref = s.agent(
    "use",
    { id: r.id, field: "token" },
    caller,
  ).$burrowManaged;
  assert.equal(
    s.resolve(ref.reference, { ...caller, version: ref.version }),
    input.fields[0].value,
  );
  assert.throws(
    () =>
      s.resolve(ref.reference, {
        ...caller,
        sessionId: "other",
        version: ref.version,
      }),
    /denied/,
  );
  assert.throws(
    () => s.put({ ...input, version: 0 }, r.id),
    /version_conflict/,
  );
  s.setAcl(r.id, {
    version: r.version,
    acl: { mode: "none", agents: [], active: true },
  });
  assert.throws(
    () => s.resolve(ref.reference, { ...caller, version: ref.version }),
    /denied/,
  );
  const audit = JSON.stringify(s.db.prepare("SELECT * FROM audit").all());
  assert.equal(audit.includes(input.fields[0].value), false);
});
test("atomic bootstrap, local session expiry and core transition", (t) => {
  const { s } = fixture(t);
  const req = {
    auth: { enabled: false, authenticated: false },
    body: { password: "test-password-long" },
    headers: {},
  };
  assert.throws(() => s.require(req), /unauthorized/);
  const beforeLogin = Date.now();
  const a = s.login(req, true);
  assert.equal(a.expiresInMs, s.limits.sessionMs);
  assert.ok(a.expiresAt >= beforeLogin + a.expiresInMs);
  assert.ok(a.expiresAt <= Date.now() + a.expiresInMs);
  assert.throws(() => s.login(req, true), /already_initialized/);
  req.headers["x-gss-session"] = a.session;
  assert.equal(s.authenticated(req), true);
  assert.throws(
    () => s.login({ ...req, body: { password: "wrong-password-long" } }),
    /unauthorized/,
  );
  assert.equal(
    s.authenticated({ auth: { enabled: true, authenticated: false } }),
    false,
  );
  assert.equal(
    s.authenticated({ auth: { enabled: true, authenticated: true } }),
    true,
  );
  assert.equal(s.authenticated(req), false);
  const b = s.login(req);
  s.sessions.set(b.session, Date.now() - 1);
  req.headers["x-gss-session"] = b.session;
  assert.equal(s.authenticated(req), false);
  assert.throws(() => s.observe(), /denied/);
});
test("independent portable restore, inactive matching ACLs, validation before replacement", (t) => {
  const a = fixture(t),
    b = fixture(t);
  const r = a.s.put(input);
  const { backup } = a.s.backup("test-passphrase-long");
  assert.equal(backup.includes(input.fields[0].value), false);
  assert.throws(
    () => b.s.restore("wrong-passphrase-long", backup),
    /invalid_backup/,
  );
  assert.equal(b.s.all().length, 0);
  assert.equal(b.s.restore("test-passphrase-long", backup).restored, 1);
  assert.equal(b.s.raw(r.id).acl.active, false);
  assert.deepEqual(b.s.agent("list", {}, caller), { records: [] });
  const restored = b.s.raw(r.id);
  b.s.setAcl(r.id, { version: restored.version, acl: input.acl });
  const ref = b.s.agent(
    "use",
    { id: r.id, field: "token" },
    caller,
  ).$burrowManaged;
  assert.equal(
    b.s.resolve(ref.reference, { ...caller, version: ref.version }),
    input.fields[0].value,
  );
  assert.throws(
    () => b.s.restore("test-passphrase-long", backup.slice(0, -4)),
    /invalid_backup/,
  );
  assert.equal(b.s.all().length, 1);
});
test("expiry limits and all-agent ACL explicit", (t) => {
  const { s } = fixture(t);
  const r = s.put({ ...input, acl: undefined });
  assert.equal(s.agent("list", {}, caller).records.length, 0);
  const updated = s.setAcl(r.id, {
    version: r.version,
    acl: { mode: "all", agents: [], active: true },
  });
  assert.equal(s.agent("list", {}, caller).records.length, 1);
  const ref = s.agent(
    "use",
    { id: r.id, field: "token" },
    caller,
  ).$burrowManaged;
  s.refs.get(ref.reference).expires = 0;
  assert.throws(
    () => s.resolve(ref.reference, { ...caller, version: ref.version }),
    /denied/,
  );
  s.remove(r.id, updated.version);
  assert.equal(s.all().length, 0);
});

test('audit pagination reaches beyond old 1000 cap with stable date-filtered cursors', t => {
  const { s } = fixture(t);
  const insert = s.db.prepare('INSERT INTO audit(at,action,outcome) VALUES(?,?,?)');
  for (let i = 0; i < 1205; i++) insert.run('2026-09-23T12:00:00.000Z', 'use', 'ok');
  insert.run('2026-09-22T12:00:00.000Z', 'login', 'ok');
  let before, ids = [];
  do {
    const page = s.auditPage({ before, date: '2026-09-23', limit: 100 });
    ids.push(...page.events.map(e => e.id)); before = page.nextCursor;
    if (ids.length === 100) insert.run('2026-09-23T13:00:00.000Z', 'use', 'ok');
  } while (before);
  assert.equal(ids.length, 1205); assert.equal(new Set(ids).size, 1205);
  assert.equal(s.auditPage({ date: '2026-09-21' }).events.length, 0);
  for (const query of [{ limit: 501 }, { before: 'bad' }, { date: '2026-02-30' }]) assert.throws(() => s.auditPage(query), /audit_query_invalid/);
});

test("audit snapshots public credential names at event time and retains them after rename and deletion", (t) => {
  const { s } = fixture(t);
  const created = s.put({ ...input, name: "Original credential" });
  const ref = s.agent("use", { id: created.id, field: "token" }, caller).$burrowManaged;
  s.resolve(ref.reference, { ...caller, version: ref.version });
  const updated = s.put({ ...input, name: "Renamed credential", version: created.version }, created.id);
  s.remove(created.id, updated.version);
  const events = s.auditPage().events.filter(e => e.recordId === created.id);
  assert.deepEqual(events.map(e => [e.action, e.recordName]), [
    ["delete", "Renamed credential"], ["update", "Renamed credential"],
    ["use", "Original credential"], ["issue", "Original credential"],
    ["create", "Original credential"],
  ]);
  assert.equal(JSON.stringify(events).includes(input.fields[0].value), false);
  s.audit("read", "denied", "two");
  assert.equal(s.auditPage().events[0].recordName, null);
});

test("existing vault audit schema upgrades additively without inventing names for historical rows", (t) => {
  const f = fixture(t);
  const r = f.s.put(input);
  f.s.db.exec("ALTER TABLE audit DROP COLUMN recordName");
  f.restart();
  assert.equal(f.s.auditPage().events[0].recordName, null);
  const updated = f.s.put({ ...input, name: "New name", version: r.version }, r.id);
  assert.equal(f.s.auditPage().events[0].recordName, updated.name);
  f.restart();
  assert.deepEqual(f.s.auditPage().events.slice(0, 2).map(e => e.recordName), ["New name", null]);
});

test("restore identities reject every stale mutation across repeated and delete/restore cycles", t => {
  const f = fixture(t);
  let s = f.s;
  const original = s.put(input);
  const passphrase = "restore-regression-passphrase";
  const { backup } = s.backup(passphrase);
  const edited = s.put({ ...input, version: original.version, fields: [{ ...input.fields[0], value: "newer-fixture" }] }, original.id);
  const stale = new Set([original.version, edited.version]);
  const ref = s.agent("use", { id: original.id, field: "token" }, caller).$burrowManaged;
  for (let cycle = 0; cycle < 3; cycle++) {
    s.restore(passphrase, backup);
    assert.throws(() => s.resolve(ref.reference, { ...caller, version: ref.version }), /denied/);
    s = f.restart(); // The identity must survive restart, not just an in-memory epoch.
    let current = s.view(s.raw(original.id));
    assert.equal(current.acl.active, false);
    assert.equal(typeof current.version, "string");
    assert.equal(stale.has(current.version), false);
    for (const version of stale) {
      for (const mutate of [
        () => s.put({ ...input, version }, original.id),
        () => s.remove(original.id, version),
        () => s.setAcl(original.id, { version, acl: input.acl }),
      ]) assert.throws(mutate, e => e.message === "version_conflict" && e.statusCode === 409);
      assert.equal(s.raw(original.id).acl.active, false);
      assert.deepEqual(s.agent("list", {}, caller), { records: [] });
    }
    stale.add(current.version);
    // Valid ordinary edit must not reactivate restored grants.
    current = s.put({ ...input, version: current.version }, original.id);
    assert.equal(current.acl.active, false);
    stale.add(current.version);
    current = s.setAcl(original.id, { version: current.version, acl: input.acl });
    const use = s.agent("use", { id: original.id, field: "token" }, caller).$burrowManaged;
    assert.equal(s.resolve(use.reference, { ...caller, version: use.version }), input.fields[0].value);
    stale.add(current.version);
    s.remove(original.id, current.version);
  }
});

test("legacy numeric revision ciphertext remains readable and migrates on edit/restore", t => {
  const { s } = fixture(t);
  const r = s.raw(s.put(input).id);
  r.version = 2;
  const field = r.fields[0];
  field.encrypted = encrypt(s.key, input.fields[0].value,
    JSON.stringify(["gss-v1", r.id, r.version, field.name, field.type, field.protected]));
  s.db.prepare("UPDATE records SET data=? WHERE id=?").run(JSON.stringify(r), r.id);
  const passphrase = "legacy-regression-passphrase";
  const { backup } = s.backup(passphrase);
  const updated = s.put({ ...s.view(r), version: 2 }, r.id);
  assert.equal(typeof updated.version, "string");
  s.restore(passphrase, backup);
  assert.throws(() => s.setAcl(r.id, { version: 2, acl: input.acl }), /version_conflict/);
  const restored = s.setAcl(r.id, { version: s.raw(r.id).version, acl: input.acl });
  const ref = s.agent("use", { id: restored.id, field: "token" }, caller).$burrowManaged;
  assert.equal(s.resolve(ref.reference, { ...caller, version: ref.version }), input.fields[0].value);
});

test("optional public service URL survives editing, discovery, restart and backup without widening grants", (t) => {
  const f = fixture(t);
  let r = f.s.put({ ...input, serviceUrl: "  https://auth.example.test:9443/application/  " });
  assert.equal(r.serviceUrl, "https://auth.example.test:9443/application/");
  assert.equal(f.s.agent("list", {}, caller).records[0].serviceUrl, r.serviceUrl);
  assert.equal(f.s.agent("read", { id: r.id }, caller).record.serviceUrl, r.serviceUrl);
  assert.deepEqual(f.s.agent("list", {}, { agentId: "unauthorized" }), { records: [] });
  assert.throws(() => f.s.agent("read", { id: r.id }, { agentId: "unauthorized" }), /denied/);
  assert.equal(JSON.stringify(f.s.agent("list", {}, caller)).includes(input.fields[0].value), false);
  const { serviceUrl, ...omitted } = r;
  r = f.s.put({ ...omitted, name: "renamed" }, r.id);
  assert.equal(r.serviceUrl, serviceUrl);
  f.restart();
  assert.equal(f.s.view(f.s.raw(r.id)).serviceUrl, serviceUrl);
  const backup = f.s.backup("backup-passphrase-long").backup;
  f.s.restore("backup-passphrase-long", backup);
  r = f.s.view(f.s.raw(r.id));
  assert.equal(r.serviceUrl, serviceUrl);
  assert.deepEqual(f.s.agent("list", {}, caller), { records: [] });
  r = f.s.put({ ...r, serviceUrl: "" }, r.id);
  assert.equal(r.serviceUrl, "");
});

test("service URL is optional on legacy records and rejects invalid public metadata atomically", (t) => {
  const { s } = fixture(t);
  let r = s.put(input);
  assert.equal(r.serviceUrl, "");
  const raw = s.raw(r.id); delete raw.serviceUrl;
  s.db.prepare("UPDATE records SET data=? WHERE id=?").run(JSON.stringify(raw), r.id);
  assert.equal(s.agent("list", {}, caller).records[0].serviceUrl, "");
  for (const serviceUrl of [null, 123, {}, "not-a-url", "javascript:alert(1)", "https://user:secret@example.test", "x".repeat(4097)]) {
    assert.throws(() => s.put({ ...r, serviceUrl }, r.id), /invalid_service_url/);
    assert.equal(s.raw(r.id).version, r.version);
  }
  r = s.put({ ...r, serviceUrl: "http://10.10.20.110:9000" }, r.id);
  assert.equal(r.serviceUrl, "http://10.10.20.110:9000");
});

test('protected rename rebinds the stored value, revokes old references, and reports no plaintext', (t) => {
  const f = fixture(t);
  const r = f.s.put(input);
  const previous = f.s.agent('use', { id: r.id, field: 'token' }, caller).$burrowManaged;
  const req = { ...r, fields: [{ name: 'renamed', type: 'token', protected: true, preserveFrom: 'token' }] };
  for (const fields of [
    [{ ...req.fields[0], preserveFrom: undefined, value: '' }],
    [{ ...req.fields[0], preserveFrom: undefined }],
    [{ ...req.fields[0], type: 'password' }],
    [{ ...req.fields[0], value: 'replacement' }],
    [{ ...req.fields[0], clear: true }],
    [req.fields[0], { name: 'token', type: 'token', protected: true }],
  ]) {
    assert.throws(() => f.s.put({ ...req, fields }, r.id), { statusCode: 400 });
    assert.deepEqual(f.s.view(f.s.raw(r.id)), r);
  }
  const renamed = f.s.put(req, r.id);
  assert.notEqual(renamed.version, r.version);
  assert.deepEqual(renamed.fields, [{ name: 'renamed', type: 'token', protected: true, hasValue: true }]);
  assert.throws(() => f.s.put(req, r.id), /version_conflict/);
  assert.throws(() => f.s.resolve(previous.reference, { ...caller, version: previous.version }), /denied/);
  assert.throws(() => f.s.agent('use', { id: r.id, field: 'token' }, caller), /denied/);
  f.restart();
  const issued = f.s.agent('use', { id: r.id, field: 'renamed' }, caller).$burrowManaged;
  assert.equal(f.s.resolve(issued.reference, { ...caller, version: issued.version }), input.fields[0].value);
  assert.equal(JSON.stringify(renamed).includes(input.fields[0].value), false);
  assert.equal(readFileSync(path.join(f.directory, 'vault.sqlite')).includes(Buffer.from(input.fields[0].value)), false);
});

test('protected replacement, clear and legacy empty metadata survive edit, backup and restore', (t) => {
  const f = fixture(t);
  const initial = f.s.put(input);
  const replacement = 'replacement-only-fixture';
  const next = f.s.put({ ...initial, fields: [{ name: 'new-token', protected: true, type: 'password', value: replacement }] }, initial.id);
  const ref = f.s.agent('use', { id: next.id, field: 'new-token' }, caller).$burrowManaged;
  assert.equal(f.s.resolve(ref.reference, { ...caller, version: ref.version }), replacement);
  const cleared = f.s.put({ ...next, fields: [{ name: 'new-token', protected: true, type: 'password', clear: true }] }, next.id);
  assert.equal(cleared.fields[0].hasValue, false);
  assert.throws(() => f.s.resolve(ref.reference, { ...caller, version: ref.version }), /denied/);
  assert.throws(() => f.s.agent('use', { id: cleared.id, field: 'new-token' }, caller), /denied/);
  const emptyRename = f.s.put({ ...cleared, fields: [{ name: 'moved', protected: true, type: 'password', preserveFrom: 'new-token' }] }, cleared.id);
  assert.equal(emptyRename.fields[0].hasValue, false);
  const legacy = f.s.put({ ...input, fields: [{ ...input.fields[0], value: '' }] });
  const edited = f.s.put({ ...legacy, name: 'edited', fields: legacy.fields }, legacy.id);
  assert.equal(edited.fields[0].hasValue, false);
  const passphrase = 'test-only-backup-passphrase';
  const { backup } = f.s.backup(passphrase);
  f.restart().restore(passphrase, backup);
  assert.equal(f.s.view(f.s.raw(legacy.id)).fields[0].hasValue, false);
  assert.equal(f.s.view(f.s.raw(cleared.id)).fields[0].hasValue, false);
});

test('simultaneous renames preserve source row identity rather than target field names', (t) => {
  const { s } = fixture(t);
  const r = s.put({ ...input, fields: [input.fields[0], { ...input.fields[0], name: 'second', value: 'second-fixture' }] });
  const swapped = s.put({ ...r, fields: [{ name: 'second', type: 'token', protected: true, preserveFrom: 'token' }, { name: 'token', type: 'token', protected: true, preserveFrom: 'second' }] }, r.id);
  for (const [field, expected] of [['second', input.fields[0].value], ['token', 'second-fixture']]) {
    const ref = s.agent('use', { id: swapped.id, field }, caller).$burrowManaged;
    assert.equal(s.resolve(ref.reference, { ...caller, version: ref.version }), expected);
  }
});

test('multiline values survive an unrelated edit and reopen; malformed protected text rejects atomically', (t) => {
  const f = fixture(t);
  const publicValue = '  first\r\nsecond\nthird\r🧪  ';
  const protectedValue = '  synthetic\r\nprotected\nvalue 🧪\r  ';
  const acl = { mode: 'agents', agents: ['one'], active: true };
  const record = f.s.put({ name: 'Fixture', template: 'custom', acl, fields: [
    { name: 'public', type: 'text', protected: false, value: publicValue },
    { name: 'token', type: 'token', protected: true, value: protectedValue },
  ] });
  const renamed = f.s.put({ ...record, name: 'Renamed fixture' }, record.id);
  for (const value of ['\ud800', 'invalid \udc00 suffix']) {
    assert.throws(() => f.s.put({ ...renamed, fields: [renamed.fields[0], { ...renamed.fields[1], value }] }, record.id), { message: 'invalid_value_unicode', statusCode: 400 });
  }
  f.restart();
  const reopened = f.s.view(f.s.raw(record.id));
  assert.deepEqual(reopened, renamed);
  assert.equal(reopened.fields[0].value, publicValue);
  assert.equal(reopened.fields[1].value, undefined);
  assert.equal(resolve(f.s, issue(f.s, record.id, caller), caller), protectedValue);
  assert.deepEqual(reopened.acl, acl);
  assert.throws(() => issue(f.s, record.id, { ...caller, agentId: 'other' }), /denied/);
});

const denied = { message: "denied", statusCode: 403 };
for (const mutation of ["put", "setAcl", "remove"]) {
  test(`${mutation} reclaims only committed record handles at capacity`, (t) => {
    const { s } = fixture(t);
    s.limits.refs = 3;
    const r = s.put(input);
    const old = [issue(s, r.id, caller), issue(s, r.id, caller)];
    const sibling = s.put(input);
    const keep = issue(s, sibling.id, caller);
    const mutate = version => mutation === "remove"
      ? s.remove(r.id, version)
      : mutation === "put" ? s.put({ ...r, version, name: "updated" }, r.id)
      : s.setAcl(r.id, { version, acl: { ...r.acl, active: false } });
    assert.throws(() => mutate("stale"), /version_conflict/);
    const commit = t.mock.method(s.db, "exec", function (sql) {
      if (sql === "COMMIT") throw Error("synthetic commit failure");
      return Object.getPrototypeOf(this).exec.call(this, sql);
    });
    assert.throws(() => mutate(r.version), /synthetic commit failure/);
    commit.mock.restore();
    for (const handle of old) {
      assert.throws(() => resolve(s, handle, { ...caller, sessionId: "other" }), denied);
      assert.equal(resolve(s, handle, caller), input.fields[0].value);
    }
    assert.throws(() => issue(s, sibling.id, caller), denied);
    mutate(r.version);
    assert.deepEqual([...s.refs.keys()], [keep.reference]);
    for (const handle of old) assert.throws(() => resolve(s, handle, caller), denied);
    assert.equal(resolve(s, keep, caller), input.fields[0].value);
    issue(s, sibling.id, caller);
    issue(s, sibling.id, caller);
    assert.throws(() => issue(s, sibling.id, caller), denied);
    s.refs.get(keep.reference).expires = 0;
    issue(s, sibling.id, caller);
    assert.equal(s.refs.has(keep.reference), false);
  });
}

test("agent cleanup drops rotated records and exact caller even without ACL changes", (t) => {
  const { s } = fixture(t);
  s.limits.refs = 3;
  const other = { ...caller, agentId: "one-extra" };
  const shared = s.put({ ...input, acl: { ...input.acl, agents: [caller.agentId, other.agentId] } });
  const all = s.put({ ...input, acl: { mode: "all", agents: [], active: true } });
  const rotated = issue(s, shared.id, other);
  const revoked = issue(s, all.id, caller);
  const keep = issue(s, all.id, other);
  s.db.exec("CREATE TEMP TRIGGER abort_cleanup AFTER UPDATE ON records BEGIN SELECT RAISE(ABORT,'synthetic rollback'); END");
  assert.throws(() => s.removeDeletedAgent(caller.agentId), /synthetic rollback/);
  assert.equal(resolve(s, rotated, other), input.fields[0].value);
  assert.equal(resolve(s, revoked, caller), input.fields[0].value);
  s.db.exec("DROP TRIGGER abort_cleanup");
  assert.deepEqual(s.removeDeletedAgent(caller.agentId), { changed: 1 });
  assert.deepEqual([...s.refs.keys()], [keep.reference]);
  assert.throws(() => resolve(s, rotated, other), denied);
  assert.throws(() => resolve(s, revoked, caller), denied);
  const onlyAll = { ...caller, agentId: "all-only" };
  const transient = issue(s, all.id, onlyAll);
  assert.deepEqual(s.removeDeletedAgent(onlyAll.agentId), { changed: 0 });
  assert.throws(() => resolve(s, transient, onlyAll), denied);
  assert.equal(resolve(s, keep, other), input.fields[0].value);
  issue(s, shared.id, other);
  issue(s, all.id, other);
});
