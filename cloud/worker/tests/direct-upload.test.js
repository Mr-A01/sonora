/**
 * Admin direct upload: raw-body streaming into Dropbox upload sessions,
 * bounded head-read tag extraction in the draft job, and the admin-owned
 * draft lifecycle. All provider calls are stubbed (the harness records
 * upload-session chunk sizes and offsets); nothing here talks to
 * Telegram, Dropbox, or Cloudflare for real.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import worker from '../src/index.js';
import { fakeEnv, seedDropboxAccount, stubExternal } from './harness.js';
import { hashPassword } from '../src/lib/crypto.js';
import { makeMp3, makeJpeg } from './fixtures.js';
import { getDraft } from '../src/db/drafts.js';
import { uploadViaSession, MAX_DIRECT_UPLOAD_BYTES, UPLOAD_SESSION_CHUNK_BYTES } from '../src/services/dropbox.js';
import { cappedBodyChunks, PayloadTooLargeError } from '../src/routes/admin.js';

const MiB = 1024 * 1024;

async function createAdmin(env, username = 'admin', password = 'correct horse battery') {
  const { hash, salt, iterations } = await hashPassword(password);
  await env.DB.prepare('INSERT INTO admins (id, username, password_hash, salt, iterations) VALUES (?, ?, ?, ?, ?)')
    .bind(crypto.randomUUID(), username, hash, salt, iterations)
    .run();
  return { username, password };
}

async function login(env, creds) {
  const res = await worker.fetch(
    new Request('https://sonora.test/api/admin/login', {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: 'https://mhdlabs.github.io' },
      body: JSON.stringify(creds),
    }),
    env
  );
  const body = await res.json();
  const header = res.headers.get('set-cookie') || '';
  const cookie = header
    .split(',')
    .map((c) => c.trim().split(';')[0])
    .filter((c) => c.startsWith('sonora_session=') || c.startsWith('sonora_csrf='))
    .join('; ');
  return { res, body, cookie };
}

async function authed(env, username = 'admin') {
  const creds = await createAdmin(env, username);
  const { body, cookie } = await login(env, creds);
  assert.equal(body.ok, true);
  return { cookie, csrf: body.csrfToken };
}

function uploadHeaders(auth, extra = {}) {
  return {
    cookie: auth.cookie,
    origin: 'https://mhdlabs.github.io',
    'x-csrf-token': auth.csrf,
    ...extra,
  };
}

function uploadRequest(auth, body, extraHeaders = {}) {
  // Node's Request constructor does not auto-set Content-Length for a
  // byte-array body; a browser sending a File does. Set it explicitly
  // so the request matches what the SPA actually sends.
  const headers = uploadHeaders(auth, extraHeaders);
  const hasLength = Object.keys(headers).some((k) => k.toLowerCase() === 'content-length');
  if (body instanceof Uint8Array && !hasLength) headers['content-length'] = String(body.length);
  return new Request('https://sonora.test/api/admin/uploads', {
    method: 'POST',
    headers,
    body,
  });
}

async function runQueue(env, body) {
  const calls = { acked: 0, retried: 0 };
  await worker.queue(
    {
      messages: [
        {
          body,
          ack() {
            calls.acked++;
          },
          retry() {
            calls.retried++;
          },
        },
      ],
    },
    env
  );
  return calls;
}

async function* piecesOf(bytes, piece = 3) {
  for (let i = 0; i < bytes.length; i += piece) yield bytes.slice(i, i + piece);
}

// --- Streaming primitives ---

test('uploadViaSession appends in order with contiguous offsets and one finish at the right path', async () => {
  const env = fakeEnv();
  const accountId = await seedDropboxAccount(env.DB);
  const account = await env.DB.prepare('SELECT * FROM dropbox_accounts WHERE id = ?').bind(accountId).first();
  const store = new Map();
  const stub = stubExternal({ dropboxStore: store });
  try {
    const data = new Uint8Array(Array.from({ length: 20 }, (_, i) => i + 1));
    const meta = await uploadViaSession(env.DB, env, account, '/SONORA/audio/t1/original.mp3', piecesOf(data), { chunkSize: 8 });
    assert.equal(meta.size, 20);
    const starts = stub.requests.filter((r) => r.url.includes('/upload_session/start'));
    const appends = stub.requests.filter((r) => r.url.includes('/upload_session/append_v2'));
    const finishes = stub.requests.filter((r) => r.url.includes('/upload_session/finish'));
    assert.equal(starts.length, 1);
    assert.equal(appends.length, 2, 'two full 8-byte chunks are appended');
    assert.deepEqual(appends.map((r) => r.chunkLength), [8, 8]);
    assert.deepEqual(appends.map((r) => r.sessionOffset), [0, 8], 'offsets are contiguous');
    assert.ok(appends.every((r) => r.chunkLength <= UPLOAD_SESSION_CHUNK_BYTES));
    assert.equal(finishes.length, 1, 'finish is called exactly once');
    assert.equal(finishes[0].chunkLength, 4, 'the remainder is committed by finish');
    assert.equal(finishes[0].apiArgParsed.commit.path, '/SONORA/audio/t1/original.mp3');
    assert.equal(finishes[0].sessionOffset, 16);
    assert.deepEqual(store.get('/SONORA/audio/t1/original.mp3').bytes, data, 'assembled bytes are identical');
  } finally {
    stub.restore();
  }
});

test('uploadViaSession refuses an empty source without calling finish', async () => {
  const env = fakeEnv();
  const accountId = await seedDropboxAccount(env.DB);
  const account = await env.DB.prepare('SELECT * FROM dropbox_accounts WHERE id = ?').bind(accountId).first();
  const store = new Map();
  const stub = stubExternal({ dropboxStore: store });
  try {
    async function* empty() {}
    await assert.rejects(() => uploadViaSession(env.DB, env, account, '/SONORA/audio/t1/original.mp3', empty(), { chunkSize: 8 }), /empty/);
    assert.equal(stub.requests.filter((r) => r.url.includes('/upload_session/finish')).length, 0);
    assert.equal(store.size, 0);
  } finally {
    stub.restore();
  }
});

test('uploadViaSession failure mid-append never calls finish and stores nothing', async () => {
  const env = fakeEnv();
  const accountId = await seedDropboxAccount(env.DB);
  const account = await env.DB.prepare('SELECT * FROM dropbox_accounts WHERE id = ?').bind(accountId).first();
  const store = new Map();
  const stub = stubExternal({ dropboxStore: store, failUploadSessionAppendAt: 1 });
  try {
    const data = new Uint8Array(20).fill(7);
    await assert.rejects(() => uploadViaSession(env.DB, env, account, '/SONORA/audio/t1/original.mp3', piecesOf(data), { chunkSize: 8 }));
    assert.equal(stub.requests.filter((r) => r.url.includes('/upload_session/finish')).length, 0);
    assert.equal(store.has('/SONORA/audio/t1/original.mp3'), false);
  } finally {
    stub.restore();
  }
});

test('cappedBodyChunks yields under the cap and fails fast over it without consuming the rest', async () => {
  const okReq = new Request('https://x.test/', { method: 'POST', body: new Uint8Array([1, 2, 3]), duplex: 'half' });
  const got = [];
  for await (const chunk of cappedBodyChunks(okReq, 10)) got.push(...chunk);
  assert.deepEqual(got, [1, 2, 3]);

  const chunks = [new Uint8Array(6).fill(1), new Uint8Array(6).fill(2), new Uint8Array(6).fill(3)];
  const stream = new ReadableStream({
    pull(controller) {
      const next = chunks.shift();
      if (next) controller.enqueue(next);
      else controller.close();
    },
  });
  const bigReq = new Request('https://x.test/', { method: 'POST', body: stream, duplex: 'half' });
  let yielded = 0;
  await assert.rejects(
    (async () => {
      for await (const chunk of cappedBodyChunks(bigReq, 10)) yielded += chunk.length;
    })(),
    (err) => err instanceof PayloadTooLargeError
  );
  assert.equal(yielded, 6, 'only the chunks read before the cap are yielded');
});

// --- Endpoint auth and validation ---

test('upload endpoint requires a session and CSRF', async () => {
  const env = fakeEnv();
  await seedDropboxAccount(env.DB);
  const stub = stubExternal({});
  try {
    const anon = await worker.fetch(
      new Request('https://sonora.test/api/admin/uploads', {
        method: 'POST',
        headers: { 'x-file-name': 'a.mp3', 'content-length': '3' },
        body: new Uint8Array([1, 2, 3]),
      }),
      env
    );
    assert.equal(anon.status, 401);

    const auth = await authed(env);
    const noCsrf = await worker.fetch(
      new Request('https://sonora.test/api/admin/uploads', {
        method: 'POST',
        headers: { cookie: auth.cookie, origin: 'https://mhdlabs.github.io', 'x-file-name': 'a.mp3', 'content-length': '3' },
        body: new Uint8Array([1, 2, 3]),
      }),
      env
    );
    assert.equal(noCsrf.status, 403, 'a mutating admin request without CSRF is refused');
  } finally {
    stub.restore();
  }
});

test('oversized Content-Length is rejected with 413 before any upload or draft creation', async () => {
  const env = fakeEnv();
  await seedDropboxAccount(env.DB);
  const auth = await authed(env);
  const stub = stubExternal({});
  try {
    const res = await worker.fetch(
      uploadRequest(auth, new Uint8Array([1, 2, 3]), {
        'x-file-name': 'big.mp3',
        'x-content-type': 'audio/mpeg',
        'content-length': String(MAX_DIRECT_UPLOAD_BYTES + 1),
      }),
      env
    );
    assert.equal(res.status, 413);
    assert.equal(stub.requests.filter((r) => r.url.includes('upload_session')).length, 0, 'no Dropbox call may happen');
    assert.equal((await env.DB.prepare('SELECT COUNT(*) AS n FROM drafts').first()).n, 0, 'no draft is created');
  } finally {
    stub.restore();
  }
});

test('mid-stream overflow past the cap is rejected with 413, the draft fails, and nothing is stored', async () => {
  const env = fakeEnv();
  await seedDropboxAccount(env.DB);
  const auth = await authed(env);
  const stub = stubExternal({ discardSessionBytes: true });
  try {
    // The declared length stays within the cap, but the body keeps
    // streaming past it: only the mid-stream check can catch this.
    const total = MAX_DIRECT_UPLOAD_BYTES + MiB;
    let produced = 0;
    const stream = new ReadableStream({
      pull(controller) {
        if (produced >= total) {
          controller.close();
          return;
        }
        controller.enqueue(new Uint8Array(MiB));
        produced += MiB;
      },
    });
    const res = await worker.fetch(
      new Request('https://sonora.test/api/admin/uploads', {
        method: 'POST',
        headers: uploadHeaders(auth, {
          'x-file-name': 'big.mp3',
          'x-content-type': 'audio/mpeg',
          'content-length': String(MAX_DIRECT_UPLOAD_BYTES),
        }),
        body: stream,
        duplex: 'half',
      }),
      env
    );
    assert.equal(res.status, 413);
    assert.equal(stub.requests.filter((r) => r.url.includes('/upload_session/finish')).length, 0, 'finish must never run');
    const draft = await env.DB.prepare('SELECT * FROM drafts').first();
    assert.ok(draft, 'a failed draft row records the attempt');
    assert.equal(draft.status, 'failed');
    assert.match(draft.failure_reason, /too_large/);
    const storage = await env.DB.prepare("SELECT state FROM track_storage WHERE state = 'stored'").first();
    assert.equal(storage, null, 'no stored object may remain');
    assert.equal(stub.store.size, 0, 'nothing was committed to Dropbox');
  } finally {
    stub.restore();
  }
});

test('non-audio content, missing filename, and empty bodies are rejected', async () => {
  const env = fakeEnv();
  await seedDropboxAccount(env.DB);
  const auth = await authed(env);
  const stub = stubExternal({});
  try {
    const badType = await worker.fetch(
      uploadRequest(auth, new Uint8Array([1, 2, 3]), { 'x-file-name': 'notes.txt', 'x-content-type': 'text/plain' }),
      env
    );
    assert.equal(badType.status, 415);

    const noName = await worker.fetch(
      uploadRequest(auth, new Uint8Array([1, 2, 3]), { 'x-content-type': 'audio/mpeg' }),
      env
    );
    assert.equal(noName.status, 400);

    const traversal = await worker.fetch(
      uploadRequest(auth, new Uint8Array([1, 2, 3]), { 'x-file-name': '../evil.mp3', 'x-content-type': 'audio/mpeg' }),
      env
    );
    assert.equal(traversal.status, 400, 'path-like filenames are rejected');

    const empty = await worker.fetch(
      uploadRequest(auth, new Uint8Array(0), { 'x-file-name': 'a.mp3', 'x-content-type': 'audio/mpeg', 'content-length': '0' }),
      env
    );
    assert.equal(empty.status, 400);
    assert.equal((await env.DB.prepare('SELECT COUNT(*) AS n FROM drafts').first()).n, 0);
  } finally {
    stub.restore();
  }
});

test('failure mid-upload records a failed storage row and a failed draft, with no stored object', async () => {
  const env = fakeEnv();
  await seedDropboxAccount(env.DB);
  const auth = await authed(env);
  // 9 MiB: two 4 MiB appends + a 1 MiB finish; the second append fails.
  const stub = stubExternal({ failUploadSessionAppendAt: 2 });
  try {
    const bytes = new Uint8Array(9 * MiB).fill(5);
    const res = await worker.fetch(
      uploadRequest(auth, bytes, { 'x-file-name': 'long.mp3', 'x-content-type': 'audio/mpeg' }),
      env
    );
    assert.equal(res.status, 502);
    const draft = await env.DB.prepare('SELECT * FROM drafts').first();
    assert.equal(draft.status, 'failed');
    const row = await env.DB.prepare('SELECT state FROM track_storage').first();
    assert.equal(row.state, 'failed', 'the storage row must be failed, never stored');
    assert.equal(stub.store.size, 0, 'no partial object was committed');
    assert.equal(stub.requests.filter((r) => r.url.includes('/upload_session/finish')).length, 0);
  } finally {
    stub.restore();
  }
});

// --- End-to-end: upload -> draft job (head tags) -> awaiting_review ---

async function uploadAndProcess(env, stub, { bytes, filename, headers = {}, username = 'admin' }) {
  const auth = await authed(env, username);
  const res = await worker.fetch(
    uploadRequest(auth, bytes, { 'x-file-name': filename, 'x-content-type': 'audio/mpeg', ...headers }),
    env
  );
  assert.equal(res.status, 201, `upload must succeed: ${res.status}`);
  const body = await res.json();
  assert.ok(body.draftId);
  const job = await env.DB.prepare('SELECT * FROM jobs ORDER BY created_at DESC LIMIT 1').first();
  assert.ok(job, 'an import job must be enqueued');
  const calls = await runQueue(env, { jobId: job.id, draftId: body.draftId });
  assert.equal(calls.acked, 1);
  const draft = await getDraft(env.DB, body.draftId);
  return { draftId: body.draftId, draft, job };
}

test('upload, head-tag extraction, and review: tags extracted, cover stored, no Telegram involvement', async () => {
  const env = fakeEnv();
  await seedDropboxAccount(env.DB);
  const stub = stubExternal({});
  try {
    const bytes = makeMp3({ seconds: 60, id3: { title: 'Night Signal', artist: 'Aurora', album: 'Northern Lights', cover: makeJpeg() } });
    const { draftId, draft } = await uploadAndProcess(env, stub, { bytes, filename: 'Other - Different.mp3' });
    assert.equal(draft.status, 'awaiting_review');
    assert.equal(draft.source, 'direct_upload');
    assert.equal(draft.owner_id, 'admin:admin');
    assert.equal(draft.telegram_chat_id, null, 'no Telegram chat is involved');
    const meta = JSON.parse(draft.metadata_json);
    assert.equal(meta.fields.title.value, 'Night Signal');
    assert.equal(meta.fields.title.provenance, 'extracted');
    assert.equal(meta.fields.artist.value, 'Aurora');
    assert.equal(meta.duration_seconds, null, 'MP3 duration is not probed from a truncated head');
    assert.equal(meta.file_size_bytes, bytes.length);
    assert.equal(meta.cover_present, true);

    const audioPath = `/SONORA/audio/${draftId}/original.mp3`;
    const coverPath = `/SONORA/covers/${draftId}/cover.jpg`;
    assert.deepEqual(stub.store.get(audioPath).bytes, bytes, 'the full file reached Dropbox via sessions');
    assert.ok(stub.store.has(coverPath), 'the embedded cover was uploaded from the head');
    assert.equal(stub.requests.filter((r) => r.url.includes('/sendMessage')).length, 0, 'no Telegram message is sent for admin drafts');
    const headDownload = stub.requests.find((r) => r.url.includes('/files/download'));
    assert.equal(headDownload?.range, 'bytes=0-1048575', 'tag extraction reads only the first 1 MiB');

    // Admin preview streams it; the public route and signed URLs do not.
    const auth = await authed(env, 'previewer');
    const preview = await worker.fetch(
      new Request(`https://sonora.test/api/admin/drafts/${draftId}/preview`, { headers: { cookie: auth.cookie, origin: 'https://mhdlabs.github.io' } }),
      env
    );
    assert.equal(preview.status, 200);
    assert.equal((await preview.arrayBuffer()).byteLength, bytes.length);
    const pub = await worker.fetch(new Request(`https://sonora.test/api/media/${draftId}`), env);
    assert.equal(pub.status, 404);
    const signed = await worker.fetch(new Request(`https://sonora.test/api/preview/${draftId}?exp=9999999999&sig=${'0'.repeat(64)}`), env);
    assert.equal(signed.status, 404);
  } finally {
    stub.restore();
  }
});

test('filename-derived fallback when the head carries no tags, and admin title/artist win as user-confirmed', async () => {
  const env = fakeEnv();
  await seedDropboxAccount(env.DB);
  const stub = stubExternal({});
  try {
    const plain = makeMp3({ seconds: 60 });
    const { draft } = await uploadAndProcess(env, stub, { bytes: plain, filename: 'Somebody - Lonely Road.mp3' });
    assert.equal(draft.status, 'awaiting_review');
    const meta = JSON.parse(draft.metadata_json);
    assert.equal(meta.fields.title.value, 'Lonely Road');
    assert.equal(meta.fields.title.provenance, 'filename-derived');
    assert.equal(meta.fields.artist.value, 'Somebody');
    assert.equal(meta.cover_present, false);
    assert.equal(meta.duration_seconds, null);

    const tagged = makeMp3({ seconds: 60, id3: { title: 'Tag Title', artist: 'Tag Artist' } });
    const titled = await uploadAndProcess(env, stub, {
      bytes: tagged,
      filename: 'file.mp3',
      headers: { 'x-title': 'Admin Title', 'x-artist': 'Admin Artist' },
      username: 'admin2',
    });
    const meta2 = JSON.parse(titled.draft.metadata_json);
    assert.equal(meta2.fields.title.value, 'Admin Title');
    assert.equal(meta2.fields.title.provenance, 'user-confirmed');
    assert.equal(meta2.fields.artist.value, 'Admin Artist');
  } finally {
    stub.restore();
  }
});

test('FLAC header duration survives the head read; the session uses one chunk for small files', async () => {
  const env = fakeEnv();
  await seedDropboxAccount(env.DB);
  const stub = stubExternal({});
  try {
    // Minimal FLAC: fLaC + STREAMINFO declaring 48000 Hz / 9600000 samples = 200 s.
    const flac = new Uint8Array(42);
    flac.set([0x66, 0x4c, 0x61, 0x43, 0x80, 0x00, 0x00, 0x22], 0);
    flac[18] = 0x0b;
    flac[19] = 0xb8;
    flac[20] = 0x00;
    // total samples: bytes 22..25 with low nibble of 21; set 9,600,000 = 0x00927C00.
    flac[22] = 0x00;
    flac[23] = 0x92;
    flac[24] = 0x7c;
    flac[25] = 0x00;
    const { draft } = await uploadAndProcess(env, stub, { bytes: flac, filename: 'tone.flac', headers: { 'x-content-type': 'audio/flac' } });
    assert.equal(draft.status, 'awaiting_review');
    assert.equal(JSON.parse(draft.metadata_json).duration_seconds, 200, 'STREAMINFO duration is read from the head');
    const appends = stub.requests.filter((r) => r.url.includes('/upload_session/append_v2'));
    assert.equal(appends.length, 0, 'a sub-chunk file needs no append calls');
    assert.equal(stub.requests.filter((r) => r.url.includes('/upload_session/finish')).length, 1);
  } finally {
    stub.restore();
  }
});
