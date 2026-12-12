import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { activate } from './index.mjs';
import { Store } from './store.mjs';

const defaults = { records: 1000, fields: 64, valueBytes: 65536,
  bodyBytes: 16 * 1024 * 1024, audit: 10000, refs: 10000,
  sessionMs: 3600000, refMs: 60000 };
const cases = [
  ['omitted', undefined, {}], ['empty object', '{}', {}],
  ['valid overrides', JSON.stringify({ records: 7, fields: 3, sessionMs: 1234, refMs: 5678 }),
    { records: 7, fields: 3, sessionMs: 1234, refMs: 5678 }],
  ...['3', '0', 'true', 'false', 'null', '[]', '[1]', '""', '"text"',
    '{', '{"unknown":1}', '{"fields":0}', '{"fields":-1}',
    '{"fields":1.5}', '{"fields":"2"}', '{"fields":9007199254740992}']
    .map(raw => [`reject ${raw}`, raw, null]),
];
for (const [label, raw, overrides] of cases) {
  test(`actual activation limits: ${label}`, async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), 'gss-limits-'));
    const directory = path.join(root, 'vault');
    const saved = [process.env.GSS_DATA_DIR, process.env.GSS_LIMITS_JSON];
    let close;
    // Observe the real Store at close, without bypassing activation or route setup.
    const originalClose = Store.prototype.close;
    let actualLimits;
    Store.prototype.close = function () {
      actualLimits = { ...this.limits };
      return originalClose.call(this);
    };
    let registrations = 0;
    const context = {
      agents: { list: async () => [] },
      api: Object.fromEntries(['get', 'post', 'put', 'delete'].map(method =>
        [method, () => { registrations++; }])),
      tools: { register() { registrations++; } },
    };
    try {
      process.env.GSS_DATA_DIR = directory;
      if (raw === undefined) delete process.env.GSS_LIMITS_JSON;
      else process.env.GSS_LIMITS_JSON = raw;
      if (overrides === null) {
        assert.throws(() => activate(context), error =>
          error.message === 'invalid_limits' && error.statusCode === 500);
        assert.equal(existsSync(directory), false);
        assert.equal(registrations, 0);
        assert.equal(actualLimits, undefined);
      } else {
        close = activate(context);
        await Promise.resolve();
        assert.ok(existsSync(directory));
        assert.ok(registrations > 0);
        close(); close = undefined;
        assert.deepEqual(actualLimits, { ...defaults, ...overrides });
      }
    } finally {
      close?.();
      Store.prototype.close = originalClose;
      for (const [index, key] of ['GSS_DATA_DIR', 'GSS_LIMITS_JSON'].entries()) {
        if (saved[index] === undefined) delete process.env[key];
        else process.env[key] = saved[index];
      }
      rmSync(root, { recursive: true, force: true });
    }
  });
}
