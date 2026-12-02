import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  readTags,
  readFlac,
  readMp4,
  readOgg,
  readWav,
  readId3,
  validateArtwork,
  MAX_COVER_BYTES,
  MAX_COVER_DIMENSION,
} from '../src/services/tags.js';
import { probeDuration } from '../src/services/audio.js';
import { processDraft, publishDraft } from '../src/jobs/draftImport.js';
import { createDraft } from '../src/db/drafts.js';
import { fakeEnv, seedDropboxAccount, stubExternal } from './harness.js';
import { makeJpeg, makePng, concat } from './fixtures.js';
import {
  makeFlac,
  makeM4a,
  makeOgg,
  makeWav,
  oggPage,
  flacPicturePayload,
  vorbisCommentPayload,
} from './tag-fixtures.js';

const enc = new TextEncoder();

// --- artwork validation ----------------------------------------------------

test('validateArtwork accepts JPEG and PNG by magic bytes, with dimensions', () => {
  const jpeg = validateArtwork(makeJpeg(12, 9), 'image/jpeg');
  assert.equal(jpeg.mime, 'image/jpeg');
  assert.equal(jpeg.width, 12);
  assert.equal(jpeg.height, 9);
  assert.equal(jpeg.data, jpeg.bytes, 'data and bytes aliases point at the same bytes');
  const png = validateArtwork(makePng(3, 7), 'image/png');
  assert.equal(png.mime, 'image/png');
  assert.equal(png.width, 3);
  assert.equal(png.height, 7);
});

test('validateArtwork trusts magic bytes over the claimed MIME type', () => {
  assert.equal(validateArtwork(makePng(), 'image/jpeg').mime, 'image/png');
  assert.equal(validateArtwork(makeJpeg(), 'image/png').mime, 'image/jpeg');
  assert.equal(validateArtwork(makeJpeg(), null).mime, 'image/jpeg');
});

test('validateArtwork rejects GIF/BMP/WebP and random bytes even when claimed as JPEG', () => {
  const gif = new Uint8Array(200);
  gif.set(enc.encode('GIF89a'), 0);
  assert.equal(validateArtwork(gif, 'image/jpeg'), null);
  const bmp = new Uint8Array(200);
  bmp.set(enc.encode('BM'), 0);
  assert.equal(validateArtwork(bmp, 'image/bmp'), null);
  const webp = new Uint8Array(200);
  webp.set(enc.encode('RIFF'), 0);
  assert.equal(validateArtwork(webp, 'image/webp'), null);
  assert.equal(validateArtwork(new Uint8Array(200).fill(7), 'image/jpeg'), null);
  assert.equal(validateArtwork(new Uint8Array(5), 'image/jpeg'), null, 'tiny input is rejected');
});

test('validateArtwork rejects zero, negative-sized, and oversized dimensions', () => {
  assert.equal(validateArtwork(makeJpeg(0, 5), 'image/jpeg'), null, 'zero width');
  assert.equal(validateArtwork(makeJpeg(2, 0), 'image/jpeg'), null, 'zero height');
  assert.equal(validateArtwork(makeJpeg(MAX_COVER_DIMENSION + 1, 2), 'image/jpeg'), null, 'too wide');
  assert.equal(validateArtwork(makePng(2, MAX_COVER_DIMENSION + 1), 'image/png'), null, 'too tall');
  assert.equal(validateArtwork(makeJpeg(MAX_COVER_DIMENSION, MAX_COVER_DIMENSION), 'image/jpeg').width, MAX_COVER_DIMENSION, 'limit itself is allowed');
});

test('validateArtwork rejects oversized images and undimensionable JPEGs', () => {
  const huge = concat([makePng(), new Uint8Array(MAX_COVER_BYTES)]);
  assert.ok(huge.length > MAX_COVER_BYTES);
  assert.equal(validateArtwork(huge, 'image/png'), null);
  const noSof = makeJpeg().slice(0, 20); // SOI + APP0 only, no SOF marker
  assert.equal(validateArtwork(noSof, 'image/jpeg'), null);
  const truncatedSof = makeJpeg().slice(0, 24); // cuts inside the SOF segment
  assert.equal(validateArtwork(truncatedSof, 'image/jpeg'), null);
});

// --- FLAC ------------------------------------------------------------------

const FLAC_COMMENTS = [
  ['TITLE', 'شب مهتابی'],
  ['ARTIST', 'خواننده'],
  ['ALBUM', 'آلبوم'],
  ['DATE', '2021-05-03'],
  ['GENRE', 'پاپ'],
  ['LYRICS', 'خط اول\nخط دوم'],
];

test('FLAC: STREAMINFO duration, Vorbis comments, year, lyrics, and picture', () => {
  const picture = flacPicturePayload({ image: makeJpeg(4, 3) });
  const { tags, cover, plainLyrics, durationSeconds } = readFlac(
    makeFlac({ comments: FLAC_COMMENTS, picture, durationSeconds: 200 })
  );
  assert.equal(tags.title, 'شب مهتابی');
  assert.equal(tags.artist, 'خواننده');
  assert.equal(tags.album, 'آلبوم');
  assert.equal(tags.year, 2021);
  assert.equal(tags.genre, 'پاپ');
  assert.equal(plainLyrics, 'خط اول\nخط دوم');
  assert.equal(durationSeconds, 200);
  assert.equal(cover.mime, 'image/jpeg');
  assert.equal(cover.width, 4);
});

test('FLAC: DATE without a leading year stays null; keys are case-insensitive', () => {
  const { tags } = readFlac(makeFlac({ comments: [['title', 'T'], ['date', 'May 2021']] }));
  assert.equal(tags.title, 'T');
  assert.equal(tags.year ?? null, null, 'a year that does not lead stays absent');
});

test('FLAC: zero total samples means unknown duration, fields still parsed', () => {
  const { tags, durationSeconds } = readFlac(makeFlac({ comments: [['TITLE', 'T']], durationSeconds: null }));
  assert.equal(tags.title, 'T');
  assert.equal(durationSeconds, null);
});

test('FLAC: truncated and absurd block lengths end parsing gracefully', () => {
  const full = makeFlac({ comments: FLAC_COMMENTS, durationSeconds: 200 });
  const truncated = full.slice(0, full.length - 20);
  const cut = readFlac(truncated);
  assert.equal(cut.durationSeconds, 200, 'STREAMINFO precedes the cut and survives');
  assert.doesNotThrow(() => readFlac(truncated));

  // Patch the comment block length (header at offset 42) to an absurd value.
  const absurd = new Uint8Array(full);
  absurd[43] = 0xff;
  absurd[44] = 0xff;
  absurd[45] = 0xff;
  const parsed = readFlac(absurd);
  assert.equal(parsed.durationSeconds, 200);
  assert.equal(parsed.tags.title ?? null, null, 'the corrupt block is skipped, not guessed');
  assert.doesNotThrow(() => readFlac(absurd));
});

test('FLAC: GIF picture and oversized picture are dropped, fields preserved', () => {
  const gifBytes = concat([enc.encode('GIF89a'), new Uint8Array(100)]);
  const gifPic = flacPicturePayload({ mime: 'image/gif', image: gifBytes });
  const gifResult = readFlac(makeFlac({ comments: [['TITLE', 'T']], picture: gifPic }));
  assert.equal(gifResult.tags.title, 'T');
  assert.equal(gifResult.cover, null);

  const hugePic = flacPicturePayload({ image: concat([makePng(), new Uint8Array(MAX_COVER_BYTES)]) });
  assert.equal(readFlac(makeFlac({ picture: hugePic })).cover, null);
});

test('FLAC: metadata scan is bounded and terminates on many padding blocks', () => {
  const bytes = makeFlac({ durationSeconds: 120, extraPaddingBlocks: 20 });
  const result = readFlac(bytes);
  assert.equal(result.durationSeconds, 120, 'STREAMINFO is read before the block cap');
  assert.equal(result.tags.title ?? null, null);
});

test('FLAC: non-FLAC input returns empty metadata, never throws', () => {
  assert.deepEqual(readFlac(new Uint8Array([1, 2, 3])).tags, {});
  assert.equal(readFlac(new Uint8Array(0)).durationSeconds, null);
});

// --- M4A / MP4 ---------------------------------------------------------------

test('M4A: ilst atoms, covr, mvhd duration, and lyrics', () => {
  const { tags, cover, plainLyrics, durationSeconds } = readMp4(
    makeM4a({
      atoms: {
        '©nam': 'Night Signal',
        '©ART': 'Aurora',
        '©alb': 'Northern Lights',
        '©day': '1999-01-01',
        '©gen': 'Electronic',
        '©lyr': 'first line\nsecond line',
      },
      cover: makePng(5, 6),
      coverIndicator: 14,
      mvhdDuration: 240,
      timescale: 1000,
    })
  );
  assert.equal(tags.title, 'Night Signal');
  assert.equal(tags.artist, 'Aurora');
  assert.equal(tags.album, 'Northern Lights');
  assert.equal(tags.year, 1999);
  assert.equal(tags.genre, 'Electronic');
  assert.equal(plainLyrics, 'first line\nsecond line');
  assert.equal(durationSeconds, 240);
  assert.equal(cover.mime, 'image/png');
  assert.equal(cover.width, 5);
});

test('M4A: covr MIME comes from magic bytes, not the data-type indicator', () => {
  const { cover } = readMp4(makeM4a({ cover: makePng(), coverIndicator: 13 }));
  assert.equal(cover.mime, 'image/png');
});

test('M4A: numeric genre id maps through the standard genre list', () => {
  const { tags } = readMp4(makeM4a({ genreId: 17 }));
  assert.equal(tags.genre, 'Rock');
  const paren = readMp4(makeM4a({ atoms: { '©gen': '(17)' } }));
  assert.equal(paren.tags.genre, 'Rock');
});

test('M4A: zero timescale means unknown duration', () => {
  const { durationSeconds } = readMp4(makeM4a({ mvhdDuration: 240, timescale: 0 }));
  assert.equal(durationSeconds, null);
});

test('M4A: unknown boxes are skipped and truncation is graceful', () => {
  const full = makeM4a({ atoms: { '©nam': 'T', '©ART': 'A' }, mvhdDuration: 90 });
  // Truncation inside the enclosing moov box is strict: a box whose declared
  // size exceeds the buffer is never parsed, so nothing is guessed.
  const cutInsideMoov = full.slice(0, Math.floor(full.length * 0.6));
  assert.doesNotThrow(() => readMp4(cutInsideMoov));
  assert.equal(readMp4(cutInsideMoov).durationSeconds, null);
  // Truncation inside a trailing box after moov leaves moov intact.
  const trailingFree = concat([
    new Uint8Array([0x00, 0x00, 0x00, 0x6c, 0x66, 0x72, 0x65, 0x65]),
    new Uint8Array(100),
  ]);
  const withTrailing = concat([full, trailingFree]);
  const cutTrailing = withTrailing.slice(0, full.length + 50);
  assert.doesNotThrow(() => readMp4(cutTrailing));
  assert.equal(readMp4(cutTrailing).durationSeconds, 90, 'mvhd precedes the cut');
  assert.equal(readMp4(new Uint8Array(40)).durationSeconds, null);
  assert.deepEqual(readMp4(new Uint8Array(40)).tags, {});
});

// --- OGG Vorbis / Opus -------------------------------------------------------

test('OGG Vorbis: comments, METADATA_BLOCK_PICTURE, and granule duration', () => {
  const picture = flacPicturePayload({ image: makeJpeg(2, 2) });
  const { tags, cover, plainLyrics, durationSeconds } = readOgg(
    makeOgg({ comments: FLAC_COMMENTS, picture, durationSeconds: 150, sampleRate: 48000 })
  );
  assert.equal(tags.title, 'شب مهتابی');
  assert.equal(tags.artist, 'خواننده');
  assert.equal(tags.year, 2021);
  assert.equal(plainLyrics, 'خط اول\nخط دوم');
  assert.equal(durationSeconds, 150);
  assert.equal(cover.mime, 'image/jpeg');
});

test('OGG Opus: OpusTags parse and granule duration uses 48 kHz units', () => {
  const { tags, durationSeconds } = readOgg(
    makeOgg({ opus: true, comments: [['TITLE', 'Opus Song'], ['ARTIST', 'Opus Artist']], durationSeconds: 90 })
  );
  assert.equal(tags.title, 'Opus Song');
  assert.equal(durationSeconds, 90);
});

test('OGG: comment packet split across pages still parses', () => {
  const longLyrics = 'الف\n'.repeat(80); // forces a >255-byte comment packet
  const { tags, plainLyrics } = readOgg(
    makeOgg({ comments: [['TITLE', 'Split'], ['LYRICS', longLyrics]], splitComment: true })
  );
  assert.equal(tags.title, 'Split');
  assert.equal(plainLyrics, longLyrics.trim());
});

test('OGG: header-only file has unknown duration; corrupt pages stop the walk', () => {
  const idAndComment = oggPage({
    segments: [
      concat([new Uint8Array([0x01]), enc.encode('vorbis'), new Uint8Array(23)]),
      concat([new Uint8Array([0x03]), enc.encode('vorbis'), vorbisCommentPayload([['TITLE', 'H']], { framing: true })]),
    ],
    type: 2,
    seq: 0,
  });
  const headersOnly = readOgg(idAndComment);
  assert.equal(headersOnly.tags.title, 'H');
  assert.equal(headersOnly.durationSeconds, null);

  const full = makeOgg({ comments: [['TITLE', 'T']], durationSeconds: 60 });
  const badMagic = new Uint8Array(full);
  badMagic[0] = 0x00;
  assert.deepEqual(readOgg(badMagic).tags, {});
  assert.equal(readOgg(badMagic).durationSeconds, null);

  const truncated = concat([idAndComment, new Uint8Array(10).fill(0x4f)]);
  assert.doesNotThrow(() => readOgg(truncated));
  assert.equal(readOgg(truncated).tags.title, 'H');
  assert.equal(readOgg(truncated).durationSeconds, null);

  // Absurd segment count on the first page: the walk stops, nothing is guessed.
  const badTable = new Uint8Array(full);
  badTable[26] = 200;
  assert.doesNotThrow(() => readOgg(badTable));
  assert.deepEqual(readOgg(badTable).tags, {});
});

// --- WAV ---------------------------------------------------------------------

test('WAV: LIST/INFO fields and data/byte-rate duration', () => {
  const { tags, durationSeconds } = readWav(
    makeWav({
      info: { INAM: 'WAV Song', IART: 'WAV Artist', IPRD: 'WAV Album', ICRD: '2020-03-04', IGNR: 'Jazz' },
      durationSeconds: 120,
    })
  );
  assert.equal(tags.title, 'WAV Song');
  assert.equal(tags.artist, 'WAV Artist');
  assert.equal(tags.album, 'WAV Album');
  assert.equal(tags.year, 2020);
  assert.equal(tags.genre, 'Jazz');
  assert.equal(durationSeconds, 120);
});

test('WAV: embedded ID3 chunk is authoritative over LIST/INFO', () => {
  const { tags, cover } = readWav(
    makeWav({
      info: { INAM: 'Info Title', IART: 'Info Artist' },
      id3: { title: 'ID3 Title', artist: 'ID3 Artist', cover: makeJpeg(2, 2) },
    })
  );
  assert.equal(tags.title, 'ID3 Title');
  assert.equal(tags.artist, 'ID3 Artist');
  assert.equal(cover.mime, 'image/jpeg');
});

test('WAV: zero byte rate or empty data means unknown duration', () => {
  assert.equal(readWav(makeWav({ byteRate: 0, durationSeconds: 120 })).durationSeconds, null);
  assert.equal(readWav(makeWav({ durationSeconds: null })).durationSeconds, null);
});

test('WAV: non-RIFF input and truncated chunks return empty without throwing', () => {
  assert.deepEqual(readWav(new Uint8Array([1, 2, 3])).tags, {});
  const full = makeWav({ info: { INAM: 'T' }, durationSeconds: 60 });
  const cut = full.slice(0, 30); // cuts inside the fmt chunk
  assert.doesNotThrow(() => readWav(cut));
  assert.equal(readWav(cut).durationSeconds, null);
});

// --- dispatcher + duration wiring -------------------------------------------

test('readTags dispatches by magic bytes and keeps the normalized shape', () => {
  const flac = readTags(makeFlac({ comments: [['TITLE', 'F']], durationSeconds: 10 }));
  assert.equal(flac.tags.title, 'F');
  assert.equal(flac.durationSeconds, 10);
  assert.equal(flac.cover, null);
  assert.equal(flac.syncedLyrics, null);
  assert.equal(flac.plainLyrics, null);

  const m4a = readTags(makeM4a({ atoms: { '©nam': 'M' }, mvhdDuration: 20 }));
  assert.equal(m4a.tags.title, 'M');
  assert.equal(m4a.durationSeconds, 20);

  const ogg = readTags(makeOgg({ comments: [['TITLE', 'O']], durationSeconds: 30 }));
  assert.equal(ogg.tags.title, 'O');
  assert.equal(ogg.durationSeconds, 30);

  const wav = readTags(makeWav({ info: { INAM: 'W' }, durationSeconds: 40 }));
  assert.equal(wav.tags.title, 'W');
  assert.equal(wav.durationSeconds, 40);

  const garbage = readTags(new Uint8Array(100).fill(3));
  assert.deepEqual(garbage.tags, {});
  assert.equal(garbage.durationSeconds, null);
  assert.equal(garbage.cover, null);

  // readId3 keeps its historical shape (plus the additive duration field).
  const id3 = readId3(makeFlac({ comments: [['TITLE', 'F']] }));
  assert.deepEqual(id3.tags, {}, 'readId3 stays ID3-only; readTags dispatches');
});

test('probeDuration reports M4A, OGG/Opus, and WAV durations from real headers', () => {
  assert.equal(probeDuration(makeM4a({ mvhdDuration: 125 }), 'm4a'), 125);
  assert.equal(probeDuration(makeOgg({ durationSeconds: 75 }), 'ogg'), 75);
  assert.equal(probeDuration(makeOgg({ opus: true, durationSeconds: 75 }), 'opus'), 75);
  assert.equal(probeDuration(makeWav({ durationSeconds: 95 }), 'wav'), 95);
  assert.equal(probeDuration(new Uint8Array(200), 'm4a'), null, 'garbage M4A stays unknown');
  assert.equal(probeDuration(new Uint8Array(200), 'wav'), null, 'garbage WAV stays unknown');
});

// --- pipeline wiring ----------------------------------------------------------

test('FLAC draft publishes a ready track from STREAMINFO and Vorbis tags', async () => {
  const env = fakeEnv();
  const trackId = crypto.randomUUID();
  await createDraft(env.DB, {
    id: trackId,
    ownerId: 777001,
    fileId: 'file-1',
    chatId: 777001,
    messageId: 77,
    idempotencyKey: `telegram:${trackId}`,
    ownerSequence: 1,
  });
  await env.DB.prepare(
    `INSERT INTO tracks (id, telegram_chat_id, telegram_message_id, status, source_metadata, duration_seconds)
     VALUES (?, ?, ?, 'pending', ?, ?)`
  )
    .bind(
      trackId,
      '777001',
      77,
      JSON.stringify({ fileId: 'f1', filename: 'song.flac', durationSeconds: null }),
      null
    )
    .run();
  await env.DB.prepare('UPDATE drafts SET metadata_json = ? WHERE id = ?')
    .bind(JSON.stringify({ fields: {}, duration_seconds: null, filename: 'song.flac', mime_type: 'audio/flac', ext: 'flac' }), trackId)
    .run();
  const picture = flacPicturePayload({ image: makeJpeg(2, 2) });
  const bytes = makeFlac({
    comments: [['TITLE', 'FLAC Song'], ['ARTIST', 'FLAC Artist'], ['DATE', '2019']],
    picture,
    durationSeconds: 200,
  });
  await seedDropboxAccount(env.DB);
  const store = new Map();
  const stub = stubExternal({ telegramBytes: bytes, dropboxStore: store });
  try {
    const result = await processDraft(env, trackId, { ext: 'flac' });
    assert.equal(result.status, 'awaiting_review');
    const published = await publishDraft(env, trackId);
    assert.equal(published.ok, true);
    const row = await env.DB.prepare('SELECT * FROM tracks WHERE id = ?').bind(trackId).first();
    assert.equal(row.title, 'FLAC Song');
    assert.equal(row.artist, 'FLAC Artist');
    assert.equal(row.year, 2019);
    assert.equal(row.duration_seconds, 200);
    assert.equal(row.dropbox_path, `/SONORA/audio/${trackId}/original.flac`);
    assert.equal(row.dropbox_cover_path, `/SONORA/covers/${trackId}/cover.jpg`);
    assert.ok(store.has(row.dropbox_cover_path));
  } finally {
    stub.restore();
  }
});
