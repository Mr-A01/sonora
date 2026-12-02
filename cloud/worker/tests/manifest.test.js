/**
 * Manifest endpoint regression tests (production 404 in run 46809920525).
 *
 * GET /api/manifest.json must always return HTTP 200 JSON from the Worker
 * router — never a router 404 — including for an empty database. Only
 * 'ready', non-deleted tracks with a Dropbox object leave this module.
 * The empty-database case is also asserted in webhook.test.js at the
 * router surface; this suite extends it with the envelope shape, the
 * full track contract, exclusion rules, and ordering.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import worker from '../src/index.js';
import { fakeEnv } from './harness.js';

const ORIGIN = 'https://sonora-cloud.test.workers.dev';

async function seedTrack(env, overrides = {}) {
  const row = {
    id: crypto.randomUUID(),
    title: 'Test Title',
    artist: 'Test Artist',
    album: 'Test Album',
    year: 2024,
    genre: 'Pop',
    duration_seconds: 225,
    status: 'ready',
    dropbox_path: '/SONORA/audio/track.mp3',
    dropbox_cover_path: null,
    ready_at: '2026-01-01T00:00:00.000Z',
    deleted_at: null,
    ...overrides,
  };
  await env.DB.prepare(
    `INSERT INTO tracks (id, title, artist, album, year, genre, duration_seconds, status,
       dropbox_path, dropbox_cover_path, ready_at, deleted_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  )
    .bind(
      row.id, row.title, row.artist, row.album, row.year, row.genre, row.duration_seconds,
      row.status, row.dropbox_path, row.dropbox_cover_path, row.ready_at, row.deleted_at
    )
    .run();
  return row;
}

async function fetchManifest(env) {
  const res = await worker.fetch(new Request(`${ORIGIN}/api/manifest.json`), env);
  return { res, body: await res.json() };
}

test('empty D1 database returns 200 with the manifest envelope and tracks: []', async () => {
  const env = fakeEnv();
  const res = await worker.fetch(new Request(`${ORIGIN}/api/manifest.json`), env);
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type') || '', /application\/json/);
  const body = await res.json();
  assert.equal(typeof body._readme, 'string');
  assert.ok(!Number.isNaN(Date.parse(body.generated_at)), 'generated_at must be an ISO date');
  assert.deepEqual(body.tracks, []);
});

test('published tracks are included with the exact player contract and Worker media URLs', async () => {
  const env = fakeEnv();
  const withCover = await seedTrack(env, { title: 'With Cover', dropbox_cover_path: '/SONORA/covers/c.jpg' });
  const noCover = await seedTrack(env, { title: 'No Cover', dropbox_cover_path: null });
  const { res, body } = await fetchManifest(env);
  assert.equal(res.status, 200);
  assert.equal(body.tracks.length, 2);
  const byId = Object.fromEntries(body.tracks.map((t) => [t.id, t]));
  assert.deepEqual(byId[withCover.id], {
    id: withCover.id,
    file: `${ORIGIN}/api/media/${withCover.id}`,
    title: 'With Cover',
    artist: 'Test Artist',
    album: 'Test Album',
    year: 2024,
    genre: 'Pop',
    duration: '3:45',
    cover: `${ORIGIN}/api/media/${withCover.id}/cover`,
  });
  assert.equal(byId[noCover.id].cover, null, 'no cover path means a null cover, not a broken URL');
  assert.equal(byId[noCover.id].file, `${ORIGIN}/api/media/${noCover.id}`);
  assert.doesNotMatch(JSON.stringify(body), /\/SONORA\/|dropbox|refresh_token|access_token/i, 'no storage paths or tokens leak into the manifest');
});

test('draft, deleted, non-ready, and storage-less tracks are excluded', async () => {
  const env = fakeEnv();
  const published = await seedTrack(env, { title: 'Published' });
  await seedTrack(env, { title: 'Awaiting review', status: 'needs_review' });
  await seedTrack(env, { title: 'Pending', status: 'pending' });
  await seedTrack(env, { title: 'Failed', status: 'failed' });
  await seedTrack(env, { title: 'Deleted', deleted_at: '2026-01-02T00:00:00.000Z' });
  await seedTrack(env, { title: 'No storage', dropbox_path: null });
  const { body } = await fetchManifest(env);
  assert.deepEqual(
    body.tracks.map((t) => t.id),
    [published.id],
    'only the ready, non-deleted, stored track is published'
  );
});

test('published tracks are ordered by ready_at descending, then id descending', async () => {
  const env = fakeEnv();
  const older = await seedTrack(env, { title: 'Older', ready_at: '2026-01-01T00:00:00.000Z' });
  const newer = await seedTrack(env, { title: 'Newer', ready_at: '2026-01-03T00:00:00.000Z' });
  const tieA = await seedTrack(env, { id: 'aaaa0000-0000-4000-8000-000000000001', title: 'Tie A', ready_at: '2026-01-02T00:00:00.000Z' });
  const tieB = await seedTrack(env, { id: 'zzzz0000-0000-4000-8000-000000000001', title: 'Tie B', ready_at: '2026-01-02T00:00:00.000Z' });
  const { body } = await fetchManifest(env);
  assert.deepEqual(
    body.tracks.map((t) => t.id),
    [newer.id, tieB.id, tieA.id, older.id]
  );
});

test('unknown manifest-adjacent paths still 404 from the router', async () => {
  const env = fakeEnv();
  for (const path of ['/api/manifest', '/api/manifest.json/', '/api/manifest.json/extra']) {
    const res = await worker.fetch(new Request(`${ORIGIN}${path}`), env);
    assert.equal(res.status, 404, path);
  }
  // The exact route still serves 200 on the same worker.
  const ok = await worker.fetch(new Request(`${ORIGIN}/api/manifest.json`), env);
  assert.equal(ok.status, 200);
});
