import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { activate } from "./index.mjs";
import { Store } from "./store.mjs";

const auth = { enabled: true, authenticated: true };
const passphrase = "synthetic-backup-passphrase";
const caller = { agentId: "remaining", sessionId: "s", conversationId: "c" };
const field = (name) => ({ name, type: "token", protected: true, value: `synthetic-${name}` });
function fixture(t, corruption) {
  const directory = mkdtempSync(path.join(os.tmpdir(), "gss-quarantine-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const store = new Store({ directory });
  const records = ["first", "second"].map(name => store.put({
    name, template: "custom", fields: [field("intact"), field("damaged")],
    acl: { mode: "agents", agents: ["deleted", "later-deleted", caller.agentId], active: true },
  })).sort((a, b) => a.id.localeCompare(b.id));
  const [bad, good] = records;
  const row = store.raw(bad.id);
  const envelope = row.fields[1].encrypted;
  if (corruption === "invalid-envelope") envelope.iv = null;
  else {
    // Synthetic disk integrity fault, retaining a valid envelope shape.
    const tag = Buffer.from(envelope.tag, "base64");
    tag[0] ^= 1;
    envelope.tag = tag.toString("base64");
  }
  store.db.prepare("UPDATE records SET data=? WHERE id=?").run(JSON.stringify(row), bad.id);
  return { directory, store, row, bad, good };
}

for (const corruption of ["invalid-envelope", "authentication-failure"]) {
  test(`startup quarantines only the unreadable record (${corruption})`, async t => {
    const { directory, store, row, bad, good } = fixture(t, corruption);
    store.close();
    const routes = new Map(), tools = new Map();
    let refs, onDeleted;
    const directoryResult = Promise.withResolvers();
    const savedDir = process.env.GSS_DATA_DIR;
    let close;
    try {
      process.env.GSS_DATA_DIR = directory;
      close = activate({
        api: Object.fromEntries(["get", "put", "post", "delete"].map(method => [method, (p, handler) => routes.set(`${method} ${p}`, handler)])),
        agents: { list: () => directoryResult.promise, onDeleted: callback => { onDeleted = callback; } },
        tools: { register: tool => tools.set(tool.name, tool) },
        secretReferences: { register: provider => { refs = provider; } },
      });
    } finally {
      if (savedDir === undefined) delete process.env.GSS_DATA_DIR;
      else process.env.GSS_DATA_DIR = savedDir;
    }
    try {
      const goodRef = `{{gss:${good.id}/intact}}`;
      const badRef = `{{gss:${bad.id}/intact}}`;
      const request = (route, body, id) => routes.get(route)({ auth, body, params: { id } });
      const catalog = refs.list();
      // A healthy field on the damaged record is also denied, including a
      // configured reference requested while startup reconciliation is pending.
      const rejected = assert.rejects(refs.resolve(badRef), /denied/);
      directoryResult.resolve([{ id: caller.agentId }, { id: "later-deleted" }]);
      await rejected;
      assert.equal((await request("get /status")).status, 200);
      assert.equal((await catalog).references.length, 2);
      assert.ok((await catalog).references.every(entry => entry.reference.startsWith(`{{gss:${good.id}/`)));
      assert.deepEqual(await refs.resolve(goodRef), { value: "synthetic-intact" });
      const managed = tools.get("gss_use");
      assert.deepEqual((await tools.get("gss_list").handler({}, caller)).records.map(record => record.id), [good.id]);
      await assert.rejects(tools.get("gss_read").handler({ id: bad.id }, caller), /denied/);
      await assert.rejects(managed.handler({ id: bad.id, field: "intact" }, caller), /denied/);
      const handle = (await managed.handler({ id: good.id, field: "intact" }, caller)).$burrowManaged;
      assert.equal(await managed.resolveProtectedReference(handle.reference, { ...caller, version: handle.version }), "synthetic-intact");
      const result = await request("get /records/:id", undefined, bad.id);
      assert.equal(result.status, 200);
      const view = result.body.record;
      assert.equal(view.quarantined, true);
      assert.notEqual(view.version, row.version);
      assert.deepEqual(view.acl, { ...row.acl, active: false, agents: ["later-deleted", caller.agentId] });
      assert.ok(view.fields.every(entry => !Object.hasOwn(entry, "encrypted")));
      assert.equal(Object.hasOwn(view, "quarantineBindingVersion"), false);
      const edit = await request("put /records/:id", { version: view.version }, bad.id);
      assert.deepEqual([edit.status, edit.body], [409, { error: "record_quarantined" }]);
      const grant = await request("put /records/:id/acl", { version: view.version, acl: row.acl }, bad.id);
      assert.deepEqual([grant.status, grant.body], [409, { error: "record_quarantined" }]);
      const backup = await request("post /backup", { passphrase });
      assert.deepEqual([backup.status, backup.body], [409, { error: "backup_quarantined_records" }]);
      await onDeleted({ agentId: "later-deleted" });
      assert.deepEqual(await refs.resolve(goodRef), { value: "synthetic-intact" });
      await assert.rejects(managed.resolveProtectedReference(handle.reference, { ...caller, version: handle.version }), /denied/);
    } finally {
      close();
    }
    const reopened = new Store({ directory });
    try {
      const after = reopened.raw(bad.id);
      assert.equal(after.quarantineBindingVersion, row.version);
      assert.deepEqual(after.fields, row.fields);
      assert.deepEqual(after.acl, { ...row.acl, active: false, agents: [caller.agentId] });
      assert.deepEqual(reopened.raw(good.id).acl.agents, [caller.agentId]);
      assert.equal(reopened.auditPage().events.filter(event => event.action === "quarantine").length, 1);
    } finally {
      reopened.close();
    }
  });
}

test("unexpected write failure rolls back quarantine, audit and revocation together", t => {
  const { store, bad, good } = fixture(t, "authentication-failure");
  try {
    const handle = store.agent("use", { id: bad.id, field: "intact" }, caller).$burrowManaged;
    const consume = () => store.resolve(handle.reference, { ...caller, version: handle.version });
    assert.equal(consume(), "synthetic-intact");
    const records = store.all(), audit = store.auditPage().events;
    // The bad row sorts first. A later write failure must undo its quarantine.
    store.db.exec(`CREATE TEMP TRIGGER fail_cleanup BEFORE UPDATE ON records
      WHEN old.id = '${good.id}' BEGIN SELECT RAISE(ABORT, 'fixture write failure'); END`);
    assert.throws(() => store.removeDeletedAgent("deleted"), /fixture write failure/);
    assert.deepEqual(store.all(), records);
    assert.deepEqual(store.auditPage().events, audit);
    assert.equal(consume(), "synthetic-intact");
    store.db.exec("DROP TRIGGER fail_cleanup");
    assert.deepEqual(store.removeDeletedAgent("deleted"), { changed: 2 });
    assert.throws(consume, /denied/);
  } finally {
    store.close();
  }
});
