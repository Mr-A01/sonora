'use strict';
/* Regression tests for service-worker cache isolation.
   These execute the real sw.js in a vm with a fake Cache Storage:
   the activate handler is invoked and the caches it deletes are
   observed. Unrelated caches under the same origin must survive. */
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const root = path.join(__dirname, '..');

function loadWorker(initialKeys) {
  const deleted = [];
  const handlers = {};
  const sandbox = {
    URL,
    Response: class { constructor(body, init) { this.body = body; this.headers = (init && init.headers) || {}; } },
    fetch: async () => { throw new Error('network unavailable in test'); },
    caches: {
      keys: async () => initialKeys.slice(),
      delete: async (name) => { deleted.push(name); return true; },
      open: async () => ({ addAll: async () => {}, put: async () => {} }),
      match: async () => null,
    },
    console,
  };
  sandbox.self = {
    registration: { scope: 'https://example.test/sonora/' },
    location: { href: 'https://example.test/sonora/sw.js', origin: 'https://example.test' },
    addEventListener: (type, fn) => { handlers[type] = fn; },
    skipWaiting: () => {},
    clients: { claim: async () => {} },
  };
  vm.createContext(sandbox);
  vm.runInContext(fs.readFileSync(path.join(root, 'sw.js'), 'utf8'), sandbox);
  return { sandbox, handlers, deleted };
}

test('activate deletes only outdated SONORA-owned caches', async () => {
  const keys = [
    'sonora-shell-v2', // current: kept
    'sonora-shell-v0', // outdated SONORA cache: deleted
    'sonora-legacy', // SONORA-owned, not current: deleted
    'other-app-cache-v1', // unrelated: kept
    'workbox-precache-v2', // unrelated: kept
    'sonora', // no prefix separator: kept (not owned)
  ];
  const { handlers, deleted } = loadWorker(keys);
  assert.equal(typeof handlers.activate, 'function', 'activate handler registered');
  let waited = null;
  await handlers.activate({ waitUntil: (p) => { waited = p; } });
  await waited;
  assert.deepEqual(deleted.sort(), ['sonora-legacy', 'sonora-shell-v0']);
});

test('ownedCacheKeys keeps the current cache and every unrelated name', () => {
  const { sandbox } = loadWorker([]);
  const kept = vm.runInContext(
    "ownedCacheKeys(['sonora-shell-v2','sonora-shell-v0','other','sonora-x'], 'sonora-shell-v2')",
    sandbox,
  );
  assert.deepEqual(kept, ['sonora-shell-v0', 'sonora-x']);
  assert.deepEqual(
    vm.runInContext("ownedCacheKeys([], 'sonora-shell-v2')", sandbox),
    [],
  );
});
