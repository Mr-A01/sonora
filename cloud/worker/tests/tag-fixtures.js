/**
 * Hand-built minimal valid container files for tag-parser tests.
 * These are synthetic byte layouts, not encoder output: they exercise the
 * bounded parsers in src/services/tags.js without any real audio data.
 * No file here contains audible samples; durations come from container
 * headers only.
 */
import { concat, buildId3, makeJpeg, makePng } from './fixtures.js';

const enc = new TextEncoder();

function asciiBytes(s) {
  return enc.encode(s);
}

function be16(n) {
  return new Uint8Array([(n >> 8) & 0xff, n & 0xff]);
}
function be24(n) {
  return new Uint8Array([(n >> 16) & 0xff, (n >> 8) & 0xff, n & 0xff]);
}
function be32(n) {
  return new Uint8Array([(n >>> 24) & 0xff, (n >>> 16) & 0xff, (n >>> 8) & 0xff, n & 0xff]);
}
function le16(n) {
  return new Uint8Array([n & 0xff, (n >> 8) & 0xff]);
}
function le32(n) {
  return new Uint8Array([n & 0xff, (n >> 8) & 0xff, (n >> 16) & 0xff, (n >>> 24) & 0xff]);
}
function le64(n) {
  const lo = n % 4294967296;
  const hi = Math.floor(n / 4294967296);
  return concat([le32(lo), le32(hi)]);
}

function encodeBase64(bytes) {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
  let out = '';
  for (let i = 0; i < bytes.length; i += 3) {
    const b0 = bytes[i];
    const b1 = i + 1 < bytes.length ? bytes[i + 1] : 0;
    const b2 = i + 2 < bytes.length ? bytes[i + 2] : 0;
    out += alphabet[b0 >> 2];
    out += alphabet[((b0 & 0x03) << 4) | (b1 >> 4)];
    out += i + 1 < bytes.length ? alphabet[((b1 & 0x0f) << 2) | (b2 >> 6)] : '=';
    out += i + 2 < bytes.length ? alphabet[b2 & 0x3f] : '=';
  }
  return out;
}

export { encodeBase64 };

/** Vorbis comment payload. `framing` adds the Ogg packet framing byte. */
export function vorbisCommentPayload(comments, { vendor = 'test', framing = false } = {}) {
  const parts = [];
  const vendorBytes = enc.encode(vendor);
  parts.push(le32(vendorBytes.length), vendorBytes, le32(comments.length));
  for (const [key, value] of comments) {
    const cb = enc.encode(`${key}=${value}`);
    parts.push(le32(cb.length), cb);
  }
  if (framing) parts.push(new Uint8Array([1]));
  return concat(parts);
}

/** FLAC PICTURE block payload (big-endian fields). */
export function flacPicturePayload({ type = 3, mime = 'image/jpeg', description = '', image, width = 2, height = 2 }) {
  const mimeBytes = enc.encode(mime);
  const descBytes = enc.encode(description);
  return concat([
    be32(type),
    be32(mimeBytes.length), mimeBytes,
    be32(descBytes.length), descBytes,
    be32(width), be32(height), be32(24), be32(0),
    be32(image.length), image,
  ]);
}

/** One FLAC metadata block: header byte (last flag + type) + 24-bit length. */
function flacBlock(type, payload, last = false) {
  return concat([new Uint8Array([(last ? 0x80 : 0) | type]), be24(payload.length), payload]);
}

/**
 * Minimal FLAC: STREAMINFO + optional Vorbis comment + optional PICTURE.
 * `durationSeconds: null` writes a zero total-sample count (unknown).
 */
export function makeFlac({ comments = [], picture = null, durationSeconds = 180, sampleRate = 44100, extraPaddingBlocks = 0 } = {}) {
  const total = durationSeconds == null ? 0 : Math.round(durationSeconds * sampleRate);
  const streaminfo = new Uint8Array(34);
  streaminfo[0] = 0x10;
  streaminfo[2] = 0x10; // min/max block size 4096
  streaminfo[10] = (sampleRate >> 12) & 0xff;
  streaminfo[11] = (sampleRate >> 4) & 0xff;
  streaminfo[12] = ((sampleRate & 0x0f) << 4) | ((2 - 1) << 1) | ((16 - 1) >> 4);
  streaminfo[13] = (((16 - 1) & 0x0f) << 4) | (Math.floor(total / 4294967296) & 0x0f);
  streaminfo[14] = (total >> 24) & 0xff;
  streaminfo[15] = (total >> 16) & 0xff;
  streaminfo[16] = (total >> 8) & 0xff;
  streaminfo[17] = total & 0xff;
  const blocks = [flacBlock(0, streaminfo, comments.length === 0 && !picture && extraPaddingBlocks === 0)];
  if (comments.length) blocks.push(flacBlock(4, vorbisCommentPayload(comments), !picture && extraPaddingBlocks === 0));
  if (picture) blocks.push(flacBlock(6, picture, extraPaddingBlocks === 0));
  for (let i = 0; i < extraPaddingBlocks; i++) {
    blocks.push(flacBlock(1, new Uint8Array(0), i === extraPaddingBlocks - 1));
  }
  return concat([asciiBytes('fLaC'), ...blocks]);
}

/* ------------------------------------------------------------------ */
/* M4A / MP4                                                           */
/* ------------------------------------------------------------------ */

/** Box type bytes: © is the single byte 0xA9 (MacRoman), never UTF-8. */
function atomTypeBytes(s) {
  const out = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) out[i] = s[i] === '©' ? 0xa9 : s.charCodeAt(i) & 0xff;
  return out;
}

function mp4Box(type, payload) {
  return concat([be32(8 + payload.length), atomTypeBytes(type), payload]);
}

function mp4DataBox(indicator, payload) {
  return mp4Box('data', concat([be32(indicator), be32(0), payload]));
}

function mp4TextItem(type, text) {
  return mp4Box(type, mp4DataBox(1, enc.encode(text)));
}

/**
 * Minimal M4A: ftyp + moov(mvhd + meta(hdlr + ilst)). `atoms` maps item types
 * (©nam, ©ART, ©alb, ©day, ©gen, ©lyr) to text values; `cover` is raw image
 * bytes with a data-type indicator (13 JPEG, 14 PNG).
 */
export function makeM4a({
  atoms = {},
  cover = null,
  coverIndicator = 13,
  mvhdDuration = 180,
  timescale = 1000,
  includeUnknownBox = true,
  genreId = null,
} = {}) {
  const mvhdPayload = concat([
    new Uint8Array(12), // version/flags + creation + modification
    be32(timescale),
    be32(Math.round(mvhdDuration * timescale)), // duration is in timescale units
  ]);
  const mvhd = mp4Box('mvhd', mvhdPayload);
  const items = [];
  for (const [type, text] of Object.entries(atoms)) {
    items.push(mp4TextItem(type, text));
  }
  if (cover) items.push(mp4Box('covr', mp4DataBox(coverIndicator, cover)));
  if (genreId != null) items.push(mp4Box('©gen', mp4DataBox(0, be16(genreId))));
  const hdlr = mp4Box('hdlr', new Uint8Array(24));
  const meta = mp4Box('meta', concat([new Uint8Array(4), hdlr, mp4Box('ilst', concat(items))]));
  const moovChildren = [mvhd, meta];
  if (includeUnknownBox) moovChildren.push(mp4Box('xxxx', new Uint8Array([9, 9, 9, 9])));
  const ftyp = mp4Box('ftyp', concat([asciiBytes('M4A '), be32(0), asciiBytes('M4A '), asciiBytes('mp42')]));
  return concat([ftyp, mp4Box('moov', concat(moovChildren))]);
}

/* ------------------------------------------------------------------ */
/* OGG Vorbis / Opus                                                   */
/* ------------------------------------------------------------------ */

/** One OggS page from explicit segments (each segment must be ≤ 255 bytes). */
export function oggPage({ segments, granule = 0, type = 0, seq = 0, serial = 7 }) {
  for (const seg of segments) {
    if (seg.length > 255) throw new Error('oggPage segment exceeds 255 bytes; split packets with packetSegments first');
  }
  const table = new Uint8Array(segments.map((s) => s.length));
  const header = new Uint8Array(27);
  header.set(asciiBytes('OggS'), 0);
  header[4] = 0; // version
  header[5] = type;
  header.set(le64(granule), 6);
  header.set(le32(serial), 14);
  header.set(le32(seq), 18);
  header[26] = segments.length;
  return concat([header, table, ...segments]);
}

/** Splits one packet into Ogg segments (≤255 bytes; a final empty segment terminates exact multiples). */
function packetSegments(packet) {
  const out = [];
  let at = 0;
  while (at < packet.length) {
    const n = Math.min(255, packet.length - at);
    out.push(packet.slice(at, at + n));
    at += n;
  }
  if (packet.length > 0 && packet.length % 255 === 0) out.push(new Uint8Array(0));
  return out;
}

function vorbisIdPacket(sampleRate = 44100) {
  return concat([
    new Uint8Array([0x01]), asciiBytes('vorbis'),
    le32(0), new Uint8Array([2]), le32(sampleRate),
    le32(0), le32(0), le32(0),
    new Uint8Array([0x08, 0x01]),
  ]);
}

function opusHeadPacket() {
  return concat([
    asciiBytes('OpusHead'),
    new Uint8Array([1, 2]), le16(0), le32(48000), le16(0), new Uint8Array([0]),
  ]);
}

/**
 * OGG file: BOS page (identification + comment packets), then one audio page
 * whose granule position encodes the duration. `splitComment` forces the
 * comment packet to span two pages (continuation).
 */
export function makeOgg({
  comments = [],
  durationSeconds = 180,
  sampleRate = 44100,
  opus = false,
  splitComment = false,
  picture = null,
} = {}) {
  const allComments = [...comments];
  if (picture) allComments.push(['METADATA_BLOCK_PICTURE', encodeBase64(picture)]);
  const idPacket = opus ? opusHeadPacket() : vorbisIdPacket(sampleRate);
  const commentPacket = opus
    ? concat([asciiBytes('OpusTags'), vorbisCommentPayload(allComments)])
    : concat([new Uint8Array([0x03]), asciiBytes('vorbis'), vorbisCommentPayload(allComments, { framing: true })]);
  const rate = opus ? 48000 : sampleRate;
  const granule = Math.round(durationSeconds * rate);
  const audioPacket = new Uint8Array(60).fill(0xaa);
  const commentSegments = packetSegments(commentPacket);
  if (splitComment) {
    // First page holds only the opening 255-byte segment, so the packet
    // continues onto the next page (header type flag 1).
    return concat([
      oggPage({ segments: [idPacket], type: 2, seq: 0 }),
      oggPage({ segments: [commentSegments[0]], type: 0, seq: 1 }),
      oggPage({ segments: [...commentSegments.slice(1), audioPacket], type: 1, seq: 2, granule }),
    ]);
  }
  return concat([
    oggPage({ segments: [idPacket, ...commentSegments], type: 2, seq: 0 }),
    oggPage({ segments: [audioPacket], type: 0, seq: 1, granule }),
  ]);
}

/* ------------------------------------------------------------------ */
/* WAV                                                                 */
/* ------------------------------------------------------------------ */

function wavChunk(id, payload) {
  const parts = [asciiBytes(id), le32(payload.length), payload];
  if (payload.length % 2 === 1) parts.push(new Uint8Array([0]));
  return concat(parts);
}

/**
 * Minimal WAV: fmt + optional LIST/INFO + optional embedded ID3 chunk +
 * data. `durationSeconds` sizes the data chunk from the byte rate.
 */
export function makeWav({
  info = {},
  id3 = null,
  durationSeconds = 180,
  byteRate = 176400,
  sampleRate = 44100,
} = {}) {
  const fmt = concat([
    le16(1), le16(2), le32(sampleRate), le32(byteRate), le16(4), le16(16),
  ]);
  const chunks = [wavChunk('fmt ', fmt)];
  const infoEntries = Object.entries(info);
  if (infoEntries.length) {
    const subs = infoEntries.map(([key, value]) => {
      const text = enc.encode(value);
      return wavChunk(key, concat([text, new Uint8Array([0])]));
    });
    chunks.push(wavChunk('LIST', concat([asciiBytes('INFO'), ...subs])));
  }
  if (id3) chunks.push(wavChunk('ID3 ', buildId3(id3)));
  const dataSize = durationSeconds == null ? 0 : Math.round(durationSeconds * byteRate);
  chunks.push(wavChunk('data', new Uint8Array(dataSize)));
  const body = concat(chunks);
  return concat([asciiBytes('RIFF'), le32(4 + body.length), asciiBytes('WAVE'), body]);
}

export { makeJpeg, makePng };
