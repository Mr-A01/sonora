import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  STORAGE_STATES,
  beginOperation,
  completeOperation,
  failOperation,
  allStored,
  recordDropboxObject,
  storedObjectsForTrack,
  markObjectDeleted,
} from '../src/services/storage.js';
import { fakeEnv } from './harness.js';

async function seedTrack(db, id) {
  await db.prepare('INSERT INTO tracks (id, title, status) VALUES (?, ?, ?)').bind(id, 'T', 'pending').run();
}

test('begin/complete/fail track a Dropbox audio object through its states', async () => {
  const env = fakeEnv();
  const trackId = crypto.randomUUID();
  await seedTrack(env.DB, trackId);
  const path = `/SONORA/audio/${trackId}/original.mp3`;

  const key = await beginOperation(env.DB, { trackId, objectKey: path, objectType: 'audio', accountId: 'acc-1', contentType: 'audio/mpeg' });
  assert.equal(key, `${trackId}:dropbox:${path}`);
  assert.equal(await allStored(env.DB, trackId, ['audio']), false);

  await completeOperation(env.DB, { trackId, objectKey: path, sizeBytes: 1234, checksum: 'abc' });
  assert.equal(await allStored(env.DB, trackId, ['audio']), true);
  const rows = await storedObjectsForTrack(env.DB, trackId);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].provider, 'dropbox');
  assert.equal(rows[0].object_type, 'audio');
  assert.equal(rows[0].dropbox_account_id, 'acc-1');
  assert.equal(rows[0].content_type, 'audio/mpeg');
  assert.equal(rows[0].size_bytes, 1234);
  assert.equal(rows[0].checksum, 'abc');

  await failOperation(env.DB, { trackId, objectKey: path, error: 'boom' });
  assert.equal(await allStored(env.DB, trackId, ['audio']), false);
  const failed = await storedObjectsForTrack(env.DB, trackId);
  assert.equal(failed[0].state, 'failed');
  assert.equal(failed[0].last_error, 'boom');
});

test('re-beginning an already stored object keeps it stored (idempotent retry)', async () => {
  const env = fakeEnv();
  const trackId = crypto.randomUUID();
  await seedTrack(env.DB, trackId);
  const path = `/SONORA/audio/${trackId}/original.mp3`;
  await beginOperation(env.DB, { trackId, objectKey: path });
  await completeOperation(env.DB, { trackId, objectKey: path, sizeBytes: 10 });
  await beginOperation(env.DB, { trackId, objectKey: path });
  assert.equal(await allStored(env.DB, trackId, ['audio']), true);
});

test('allStored requires every requested object type', async () => {
  const env = fakeEnv();
  const trackId = crypto.randomUUID();
  await seedTrack(env.DB, trackId);
  const audio = `/SONORA/audio/${trackId}/original.mp3`;
  const cover = `/SONORA/covers/${trackId}/cover.jpg`;
  await beginOperation(env.DB, { trackId, objectKey: audio, objectType: 'audio' });
  await completeOperation(env.DB, { trackId, objectKey: audio, sizeBytes: 10 });
  await beginOperation(env.DB, { trackId, objectKey: cover, objectType: 'cover' });
  assert.equal(await allStored(env.DB, trackId, ['audio']), true);
  assert.equal(await allStored(env.DB, trackId, ['audio', 'cover']), false);
  await completeOperation(env.DB, { trackId, objectKey: cover, sizeBytes: 5 });
  assert.equal(await allStored(env.DB, trackId, ['audio', 'cover']), true);
});

test('recordDropboxObject upserts idempotently and storedObjectsForTrack lists both types', async () => {
  const env = fakeEnv();
  const trackId = crypto.randomUUID();
  await seedTrack(env.DB, trackId);
  await recordDropboxObject(env.DB, {
    trackId,
    objectType: 'audio',
    accountId: 'acc-1',
    path: `/SONORA/audio/${trackId}/original.mp3`,
    sizeBytes: 100,
    contentType: 'audio/mpeg',
  });
  await recordDropboxObject(env.DB, {
    trackId,
    objectType: 'audio',
    accountId: 'acc-1',
    path: `/SONORA/audio/${trackId}/original.mp3`,
    sizeBytes: 101,
    contentType: 'audio/mpeg',
  });
  await recordDropboxObject(env.DB, {
    trackId,
    objectType: 'cover',
    accountId: 'acc-1',
    path: `/SONORA/covers/${trackId}/cover.jpg`,
    sizeBytes: 9,
    contentType: 'image/jpeg',
  });
  const rows = await storedObjectsForTrack(env.DB, trackId);
  assert.equal(rows.length, 2, 'the same path recorded twice is one row');
  assert.equal(rows.find((r) => r.object_type === 'audio').size_bytes, 101);
  await markObjectDeleted(env.DB, { trackId, objectKey: `/SONORA/audio/${trackId}/original.mp3` });
  assert.equal((await storedObjectsForTrack(env.DB, trackId)).find((r) => r.object_type === 'audio').state, 'deleted');
});

test('non-Dropbox providers are rejected by the coordination helpers and the schema', async () => {
  const env = fakeEnv();
  const trackId = crypto.randomUUID();
  await seedTrack(env.DB, trackId);
  await assert.rejects(() => beginOperation(env.DB, { trackId, provider: 'r2', objectKey: 'audio/x.mp3' }));
  await assert.rejects(() =>
    env.DB.prepare(
      `INSERT INTO track_storage (track_id, provider, object_key, idempotency_key) VALUES (?, 'r2', 'audio/x.mp3', 'k')`
    )
      .bind(trackId)
      .run()
  );
  assert.ok(STORAGE_STATES.includes('stored'));
});
