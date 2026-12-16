import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { Store } from './store.mjs';
import { activate } from './index.mjs';
import { catalogCases, catalogRecord, catalogValue } from './catalog.fixture.mjs';

test('standalone catalog serviceUrl fallback preserves explicit fields, exact metadata, references and access', async () => {
  const root = mkdtempSync(`${tmpdir()}/gss-catalog-test-`);
  const keys = ['GSS_DATA_DIR', 'BURROW_SETTINGS_KEY', 'GSS_LIMITS_JSON'];
  const saved = keys.map(key => process.env[key]);
  let store, close;
  try {
    process.env.GSS_DATA_DIR = root;
    process.env.BURROW_SETTINGS_KEY = Buffer.alloc(32, 7).toString('base64');
    delete process.env.GSS_LIMITS_JSON;
    store = new Store({ directory: root });
    const records = catalogCases.map(entry => store.put(catalogRecord(entry, 'allowed')));
    store.close(); store = null;
    let provider; const tools = new Map();
    close = activate({ agents: { list: async () => [{ id: 'allowed' }] },
      api: Object.fromEntries(['get', 'post', 'put', 'delete'].map(method => [method, () => {}])),
      tools: { register(tool) { tools.set(tool.name, tool); } },
      secretReferences: { register(value) { provider = value; } } });
    const raw = await provider.list();
    assert.equal(JSON.stringify(raw).includes(catalogValue), false);
    for (const [i, record] of records.entries()) {
      const entry = raw.references.find(item => item.reference.startsWith(`{{gss:${record.id}/`) && item.type === 'token');
      assert.ok(entry, catalogCases[i][0]);
      assert.equal(entry.url, catalogCases[i][3], catalogCases[i][0]);
      assert.ok(entry.reference.includes('/sha256/'));
      assert.deepEqual(await provider.resolve(entry.reference), { value: catalogValue });
      const read = await tools.get('gss_read').handler({ id: record.id }, { agentId: 'allowed' });
      assert.equal(read.record.name, record.name);
      assert.equal(read.record.serviceUrl, catalogCases[i][1]);
      assert.deepEqual(read.record.fields.map(({name,type,protected: hidden}) => ({name,type,protected:hidden})), record.fields.map(({name,type,protected: hidden}) => ({name,type,protected:hidden})));
      assert.ok(read.record.fields.filter(field => field.protected).every(field => field.value === undefined));
      await assert.rejects(() => tools.get('gss_read').handler({ id: record.id }, { agentId: 'denied' }), /denied/);
    }
  } finally {
    store?.close(); close?.();
    keys.forEach((key, i) => saved[i] === undefined ? delete process.env[key] : process.env[key] = saved[i]);
    rmSync(root, { recursive: true, force: true });
  }
});

test('catalog pages use packed progress, bounded metadata and transactional revisions', async t => {
  const root = mkdtempSync(`${tmpdir()}/gss-pages-`);
  const previous = process.env.GSS_DATA_DIR;
  process.env.GSS_DATA_DIR = root;
  const writer = new Store({ directory: root });
  let provider, close;
  t.after(() => {
    close?.(); writer.close();
    if (previous === undefined) delete process.env.GSS_DATA_DIR;
    else process.env.GSS_DATA_DIR = previous;
    rmSync(root, { recursive: true, force: true });
  });
  close = activate({ agents: { list: async () => [{ id: 'allowed' }] },
    api: Object.fromEntries(['get', 'post', 'put', 'delete'].map(method => [method, () => {}])),
    tools: { register() {} }, secretReferences: { register(value) { provider = value; } } });
  const page = (after = null, revision = null) => provider.listPage({ after, revision, limit: 3 }, {
    pack(batch) {
      if (revision !== null && revision !== batch.revision) throw Error('stale');
      assert.ok(batch.references.length <= 3);
      return { ...batch, references: batch.references.slice(0, 1), hasMore: batch.hasMore || batch.references.length > 1 };
    },
  });
  assert.equal((await page()).hasMore, false);
  const records = catalogCases.map(entry => writer.put(catalogRecord(entry, 'allowed')));
  const legacy = (await provider.list()).references.sort((a,b) => a.reference < b.reference ? -1 : 1);
  for (const entry of legacy) if (entry.url?.length > 500) {
    delete entry.url;
    entry.unavailableMetadata = { url: 'over_budget' };
  }
  const first = await page();
  const seen = [];
  let current = first;
  for (;;) {
    seen.push(...current.references);
    if (!current.hasMore) break;
    assert.ok(seen.length < legacy.length);
    current = await page(seen.at(-1).reference, first.revision);
  }
  assert.deepEqual(seen, legacy);
  const resume = () => page(first.references[0].reference, first.revision);
  assert.throws(() => writer.transaction(() => { writer.db.exec('DELETE FROM records'); throw Error('rollback'); }), /rollback/);
  writer.audit('fixture', 'ok');
  assert.equal((await resume()).revision, first.revision);
  writer.remove(records[0].id, records[0].version);
  await assert.rejects(resume, /stale/);
  const updated = await page();
  writer.db.prepare('UPDATE records SET data=data WHERE id=?').run(records[1].id);
  await assert.rejects(page(updated.references[0].reference, updated.revision), /stale/);
  await assert.rejects(provider.listPage({}, { signal: AbortSignal.abort() }), { name: 'AbortError' });

  const exact = '🧪'.repeat(250), long = exact + '!';
  for (const [username, url, expected] of [
    [long, long, { unavailableMetadata: { username: 'over_budget', url: 'over_budget' } }],
    [long, '', { url: '', unavailableMetadata: { username: 'over_budget' } }],
    [exact, long, { username: exact, unavailableMetadata: { url: 'over_budget' } }],
    ['', exact, { username: '', url: exact }],
  ]) {
    const fields = ['username', 'url'].flatMap(type => [
      { name: `z-${type}`, type, protected: false, value: 'earlier' },
      { name: `y-${type}`, type, protected: false, value: long },
      { name: `a-${type}`, type, protected: false, value: type === 'username' ? username : url },
      { name: `hidden-${type}`, type, protected: true, value: long },
    ]);
    const record = writer.put(catalogRecord(['budget', 'https://fallback.example/', fields], 'allowed'));
    const matches = item => item.reference.startsWith(`{{gss:${record.id}/`);
    const raw = (await provider.list()).references.filter(matches);
    const batch = await provider.listPage({ after: null, revision: null, limit: 100 }, { pack: value => value });
    const projected = batch.references.filter(matches);
    assert.equal(projected.length, 3);
    for (const { reference, label, type, ...metadata } of projected) {
      assert.deepEqual(metadata, expected);
      assert.deepEqual(raw.find(item => item.reference === reference), { reference, label, type, username, url });
    }
  }
});
