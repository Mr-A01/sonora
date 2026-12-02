import { test } from 'node:test';
import assert from 'node:assert/strict';
import worker from '../src/index.js';
import { serveMedia, parseRangeHeader } from '../src/routes/media.js';
import { downloadFile } from '../src/services/dropbox.js';
import { beginOperation, completeOperation } from '../src/services/storage.js';
import { fakeEnv, seedDropboxAccount, stubExternal } from './harness.js';

const AUDIO = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]);
const COVER = new Uint8Array([9, 9, 9, 9]);

async function setup({ status = 'ready', withCover = true, storeAudio = true } = {}) {
  const env = fakeEnv();
  const accountId = await seedDropboxAccount(env.DB);
  const trackId = crypto.randomUUID();
  const audioPath = `/SONORA/audio/${trackId}/original.mp3`;
  const coverPath = `/SONORA/covers/${trackId}/cover.jpg`;
  await env.DB.prepare(
    `INSERT INTO tracks (id, title, artist, status, duration_seconds, dropbox_account_id, dropbox_path, dropbox_cover_account_id, dropbox_cover_path, ready_at)
     VALUES (?, 'T', 'A', ?, 200, ?, ?, ?, ?, ?)`
  )
    .bind(trackId, status, accountId, audioPath, withCover ? accountId : null, withCover ? coverPath : null, new Date().toISOString())
    .run();
  await beginOperation(env.DB, { trackId, objectKey: audioPath, objectType: 'audio', accountId, contentType: 'audio/mpeg' });
  await completeOperation(env.DB, { trackId, objectKey: audioPath, sizeBytes: AUDIO.length });
  if (withCover) {
    await beginOperation(env.DB, { trackId, objectKey: coverPath, objectType: 'cover', accountId, contentType: 'image/jpeg' });
    await completeOperation(env.DB, { trackId, objectKey: coverPath, sizeBytes: COVER.length });
  }
  const store = new Map();
  if (storeAudio) store.set(audioPath, { bytes: AUDIO });
  if (withCover) store.set(coverPath, { bytes: COVER });
  const stub = stubExternal({ dropboxStore: store });
  return { env, trackId, audioPath, coverPath, store, stub, accountId };
}

test('parseRangeHeader handles open, suffix, and bounded ranges', () => {
  assert.deepEqual(parseRangeHeader('bytes=2-5', 8), { start: 2, end: 5 });
  assert.deepEqual(parseRangeHeader('bytes=6-', 8), { start: 6, end: 7 });
  assert.deepEqual(parseRangeHeader('bytes=-3', 8), { start: 5, end: 7 });
  assert.deepEqual(parseRangeHeader('bytes=0-99', 8), { start: 0, end: 7 }, 'end is clamped to the size');
  assert.equal(parseRangeHeader('bytes=8-', 8), null, 'start at size is unsatisfiable');
  assert.equal(parseRangeHeader('bytes=20-30', 8), null);
  assert.equal(parseRangeHeader('bytes=5-2', 8), null);
  assert.equal(parseRangeHeader('bytes=abc', 8), null);
  assert.equal(parseRangeHeader('bytes=0-1,3-4', 8), null, 'multi-range is not supported');
  assert.equal(parseRangeHeader(null, 8), null);
});

test('cross-origin audio Range requests receive the required CORS headers', async () => {
  const { env, trackId, stub } = await setup();
  try {
    const res = await worker.fetch(
      new Request(`https://sonora.test/api/media/${trackId}`, {
        headers: { origin: 'https://mhdlabs.github.io', range: 'bytes=0-3' },
      }),
      env
    );
    assert.equal(res.status, 206);
    assert.equal(res.headers.get('access-control-allow-origin'), 'https://mhdlabs.github.io');
    assert.match(res.headers.get('access-control-allow-headers') || '', /range/i);
    assert.match(res.headers.get('access-control-allow-methods') || '', /HEAD/i);
    assert.deepEqual(new Uint8Array(await res.arrayBuffer()), new Uint8Array([1, 2, 3, 4]));
    assert.ok(stub.requests.some((r) => r.url.includes('/files/download')),
      'the Worker must proxy the byte-range request to Dropbox');
  } finally {
    stub.restore();
  }
});

test('full download returns 200 with the whole file and no storage credentials', async () => {
  const { env, trackId, stub } = await setup();
  try {
    const res = await worker.fetch(new Request(`https://sonora.test/api/media/${trackId}`), env);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('content-length'), '8');
    assert.equal(res.headers.get('accept-ranges'), 'bytes');
    assert.equal(res.headers.get('content-type'), 'audio/mpeg');
    assert.deepEqual(new Uint8Array(await res.arrayBuffer()), AUDIO);
    const headersText = [...res.headers.entries()].join('\n');
    assert.ok(!/bearer|dropbox|dbx-test-token/i.test(headersText), 'no token or storage URL may leak in headers');
  } finally {
    stub.restore();
  }
});

test('range download returns 206 and forwards the Range to Dropbox', async () => {
  const { env, trackId, stub } = await setup();
  try {
    const res = await worker.fetch(
      new Request(`https://sonora.test/api/media/${trackId}`, { headers: { range: 'bytes=2-5' } }),
      env
    );
    assert.equal(res.status, 206);
    assert.equal(res.headers.get('content-range'), 'bytes 2-5/8');
    assert.equal(res.headers.get('content-length'), '4');
    assert.deepEqual(new Uint8Array(await res.arrayBuffer()), new Uint8Array([3, 4, 5, 6]));
    const download = stub.requests.find((r) => r.url.includes('/files/download'));
    assert.equal(download?.range, 'bytes=2-5', 'the caller Range must reach Dropbox unchanged');
    assert.equal(download?.authorization, 'Bearer dbx-test-token');
  } finally {
    stub.restore();
  }
});

test('suffix and open-ended ranges return 206', async () => {
  const { env, trackId, stub } = await setup();
  try {
    const suffix = await worker.fetch(
      new Request(`https://sonora.test/api/media/${trackId}`, { headers: { range: 'bytes=-3' } }),
      env
    );
    assert.equal(suffix.status, 206);
    assert.equal(suffix.headers.get('content-range'), 'bytes 5-7/8');
    assert.deepEqual(new Uint8Array(await suffix.arrayBuffer()), new Uint8Array([6, 7, 8]));

    const open = await worker.fetch(
      new Request(`https://sonora.test/api/media/${trackId}`, { headers: { range: 'bytes=6-' } }),
      env
    );
    assert.equal(open.headers.get('content-range'), 'bytes 6-7/8');
  } finally {
    stub.restore();
  }
});

test('unsatisfiable and malformed ranges return 416', async () => {
  const { env, trackId, stub } = await setup();
  try {
    for (const range of ['bytes=8-', 'bytes=20-30', 'bytes=abc', 'bytes=0-1,3-4']) {
      const res = await worker.fetch(
        new Request(`https://sonora.test/api/media/${trackId}`, { headers: { range } }),
        env
      );
      assert.equal(res.status, 416, range);
      assert.equal(res.headers.get('content-range'), 'bytes */8', range);
    }
  } finally {
    stub.restore();
  }
});

test('unknown track, unpublished track, and missing object all return 404', async () => {
  const { env, stub } = await setup();
  try {
    const missing = await worker.fetch(new Request(`https://sonora.test/api/media/${crypto.randomUUID()}`), env);
    assert.equal(missing.status, 404);
  } finally {
    stub.restore();
  }

  const draft = await setup({ status: 'needs_review' });
  try {
    const res = await worker.fetch(new Request(`https://sonora.test/api/media/${draft.trackId}`), draft.env);
    assert.equal(res.status, 404, 'unpublished tracks must not stream');
  } finally {
    draft.stub.restore();
  }

  const gone = await setup({ storeAudio: false });
  try {
    // Storage row says stored, but Dropbox has no such path.
    const res = await worker.fetch(new Request(`https://sonora.test/api/media/${gone.trackId}`), gone.env);
    assert.equal(res.status, 404);
  } finally {
    gone.stub.restore();
  }
});

test('cover endpoint serves the cover object and 404s without one', async () => {
  const { env, trackId, stub } = await setup();
  try {
    const res = await worker.fetch(new Request(`https://sonora.test/api/media/${trackId}/cover`), env);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('content-type'), 'image/jpeg');
    assert.deepEqual(new Uint8Array(await res.arrayBuffer()), COVER);
  } finally {
    stub.restore();
  }

  const noCover = await setup({ withCover: false });
  try {
    const res = await worker.fetch(new Request(`https://sonora.test/api/media/${noCover.trackId}/cover`), noCover.env);
    assert.equal(res.status, 404);
  } finally {
    noCover.stub.restore();
  }
});

test('HEAD returns headers only, including for a range', async () => {
  const { env, trackId, stub } = await setup();
  try {
    const full = await worker.fetch(new Request(`https://sonora.test/api/media/${trackId}`, { method: 'HEAD' }), env);
    assert.equal(full.status, 200);
    assert.equal(full.headers.get('content-length'), '8');
    assert.equal(await full.text(), '');

    const ranged = await worker.fetch(
      new Request(`https://sonora.test/api/media/${trackId}`, { method: 'HEAD', headers: { range: 'bytes=2-5' } }),
      env
    );
    assert.equal(ranged.status, 206);
    assert.equal(ranged.headers.get('content-range'), 'bytes 2-5/8');
  } finally {
    stub.restore();
  }
});

test('serveMedia rejects malformed track ids', async () => {
  const { env, stub } = await setup();
  try {
    const res = await serveMedia(new Request('https://sonora.test/'), env, '../escape', 'audio');
    assert.equal(res.status, 400);
  } finally {
    stub.restore();
  }
});

test('Dropbox download passes the body through as a stream without buffering', async () => {
  const env = fakeEnv();
  const accountId = await seedDropboxAccount(env.DB);
  const account = await env.DB.prepare('SELECT * FROM dropbox_accounts WHERE id = ?').bind(accountId).first();
  const stream = new ReadableStream({
    pull(controller) {
      controller.enqueue(new Uint8Array([7, 8, 9]));
      controller.close();
    },
  });
  const original = globalThis.fetch;
  globalThis.fetch = async () => {
    // Plain response-shaped object: downloadFile only needs ok/status/
    // headers/body.
    return { ok: true, status: 200, headers: new Headers({ 'content-length': '3' }), body: stream };
  };
  try {
    const result = await downloadFile(env.DB, env, account, '/SONORA/audio/x/original.mp3');
    // Identity proves pass-through: a buffering implementation would return
    // a copy (a new stream, bytes, or Response), not the upstream stream.
    assert.equal(result.body, stream, 'the upstream stream must be returned untouched');
    assert.equal(result.body.locked, false, 'the body must still be readable by the caller');
    const bytes = new Uint8Array(await new Response(result.body).arrayBuffer());
    assert.deepEqual(bytes, new Uint8Array([7, 8, 9]));
  } finally {
    globalThis.fetch = original;
  }
});
