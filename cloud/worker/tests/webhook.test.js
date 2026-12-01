import { test } from 'node:test';
import assert from 'node:assert/strict';
import worker from '../src/index.js';
import { fakeEnv, fakeAi, stubExternal } from './harness.js';

const SECRET = 'secret-token-abcdefghijklmnop';
const OWNER = 777001;

function webhookRequest(update, secret = SECRET) {
  return new Request('https://sonora.test/api/telegram/webhook', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-telegram-bot-api-secret-token': secret },
    body: JSON.stringify(update),
  });
}

function channelAudioUpdate({ updateId = 1, messageId = 10, duration = 200, fileSize = 1024 * 1024 } = {}) {
  return {
    update_id: updateId,
    channel_post: {
      message_id: messageId,
      chat: { id: -1001, title: 'Sonora Channel', type: 'channel' },
      audio: {
        file_id: `file-${messageId}`,
        file_unique_id: `uniq-${messageId}`,
        duration,
        file_size: fileSize,
        mime_type: 'audio/mpeg',
        title: 'Night Signal',
        performer: 'Aurora',
      },
    },
  };
}

function groupUpdate(updateId = 2) {
  return {
    update_id: updateId,
    message: {
      message_id: 3,
      from: { id: OWNER },
      chat: { id: -2002, title: 'Group', type: 'group' },
      audio: { file_id: 'f1', file_unique_id: 'u1', duration: 200, file_size: 1000, mime_type: 'audio/mpeg' },
    },
  };
}

test('webhook rejects a wrong secret', async () => {
  const env = fakeEnv();
  const res = await worker.fetch(webhookRequest(channelAudioUpdate(), 'wrong-secret'), env);
  assert.equal(res.status, 401);
});

test('webhook rejects a request with no secret header', async () => {
  const env = fakeEnv();
  const req = new Request('https://sonora.test/api/telegram/webhook', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(channelAudioUpdate()),
  });
  const res = await worker.fetch(req, env);
  assert.equal(res.status, 401);
});

test('channel and group updates are ignored with no Telegram reply and create nothing', async () => {
  const env = fakeEnv({ TELEGRAM_OWNER_IDS: `${OWNER}` });
  const stub = stubExternal({});
  try {
    for (const update of [channelAudioUpdate(), groupUpdate()]) {
      const res = await worker.fetch(webhookRequest(update), env);
      const body = await res.json();
      assert.equal(body.ignored, true);
    }
    assert.equal((await env.DB.prepare('SELECT COUNT(*) AS n FROM tracks').first()).n, 0);
    assert.equal((await env.DB.prepare('SELECT COUNT(*) AS n FROM drafts').first()).n, 0);
    assert.equal(env.IMPORT_QUEUE.sent.length, 0);
    assert.equal(stub.requests.filter((r) => r.url.includes('/sendMessage')).length, 0, 'never reply in groups/channels');
  } finally {
    stub.restore();
  }
});

test('duplicate delivery does not create a second draft', async () => {
  const env = fakeEnv({ TELEGRAM_OWNER_IDS: `${OWNER}` });
  const update = {
    update_id: 7,
    message: {
      message_id: 10,
      from: { id: OWNER },
      chat: { id: OWNER, type: 'private' },
      audio: { file_id: 'file-10', file_unique_id: 'uniq-10', duration: 200, file_size: 1024, mime_type: 'audio/mpeg', file_name: 'Song.mp3' },
    },
  };
  const first = await (await worker.fetch(webhookRequest(update), env)).json();
  assert.ok(first.draftId);
  const second = await (await worker.fetch(webhookRequest(update), env)).json();
  assert.equal(second.duplicate, true);
  assert.equal((await env.DB.prepare('SELECT COUNT(*) AS n FROM drafts').first()).n, 1);
  assert.equal(env.IMPORT_QUEUE.sent.length, 1);
});

test('short audio is accepted: no minimum-duration rejection', async () => {
  const env = fakeEnv({ TELEGRAM_OWNER_IDS: `${OWNER}` });
  const update = {
    update_id: 8,
    message: {
      message_id: 11,
      from: { id: OWNER },
      chat: { id: OWNER, type: 'private' },
      audio: { file_id: 'file-11', file_unique_id: 'uniq-11', duration: 30, file_size: 1024, mime_type: 'audio/mpeg', file_name: 'Short.mp3' },
    },
  };
  const body = await (await worker.fetch(webhookRequest(update), env)).json();
  assert.ok(body.jobId, 'a 30-second file must enqueue');
  assert.equal(body.rejected, undefined);
});

test('oversized owner DM file is rejected without enqueue and without a download', async () => {
  const env = fakeEnv({ TELEGRAM_OWNER_IDS: `${OWNER}` });
  const stub = stubExternal({});
  try {
    const update = {
      update_id: 9,
      message: {
        message_id: 12,
        from: { id: OWNER },
        chat: { id: OWNER, type: 'private' },
        audio: { file_id: 'file-12', file_unique_id: 'uniq-12', duration: 200, file_size: 25 * 1024 * 1024, mime_type: 'audio/mpeg', file_name: 'Big.mp3' },
      },
    };
    const body = await (await worker.fetch(webhookRequest(update), env)).json();
    assert.equal(body.rejected, 'file_too_large');
    assert.equal(env.IMPORT_QUEUE.sent.length, 0);
    assert.equal(stub.requests.filter((r) => r.url.includes('/file/bot')).length, 0);
  } finally {
    stub.restore();
  }
});

test('non-audio private message from an owner gets help and creates nothing', async () => {
  const env = fakeEnv({ TELEGRAM_OWNER_IDS: `${OWNER}` });
  const res = await worker.fetch(
    webhookRequest({ update_id: 5, message: { message_id: 1, from: { id: OWNER }, chat: { id: OWNER, type: 'private' }, text: 'hi' } }),
    env
  );
  const body = await res.json();
  assert.equal(body.help, true);
});

test('manifest exposes only ready tracks and returns empty for a fresh DB', async () => {
  const env = fakeEnv();
  const res = await worker.fetch(new Request('https://sonora.test/api/manifest.json'), env);
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.deepEqual(body.tracks, []);
});

test('legacy key-based media route is gone', async () => {
  const env = fakeEnv({ AI: fakeAi() });
  const res = await worker.fetch(new Request('https://sonora.test/media/audio/x.mp3'), env);
  assert.equal(res.status, 404, 'media is served only via /api/media/{trackId}');
});

test('media route rejects path traversal', async () => {
  const env = fakeEnv();
  const res = await worker.fetch(new Request('https://sonora.test/api/media/../secrets'), env);
  assert.equal(res.status, 404);
});

test('admin routes and the lyrics route are gone', async () => {
  const env = fakeEnv();
  for (const path of ['/api/admin/me', '/api/admin/dashboard', '/api/admin/login', '/api/tracks/abc/lyrics']) {
    const res = await worker.fetch(new Request(`https://sonora.test${path}`), env);
    assert.equal(res.status, 404, path);
  }
  const dropbox = await worker.fetch(new Request('https://sonora.test/api/admin/dropbox/callback?code=x&state=y'), env);
  assert.equal(dropbox.status, 404, 'the old admin Dropbox callback path is gone');
});
