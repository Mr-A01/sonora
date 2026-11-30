/**
 * Dependency-free audio tag readers for Workers (no Buffer, no node APIs).
 * Ported in spirit from the Sonora browser reader (js/id3.js) so the player and
 * the importer agree on tag semantics.
 *
 * readId3() covers ID3v2.3/2.4. readFlac()/readMp4()/readOgg()/readWav()
 * cover their containers, and readTags() dispatches by container magic and
 * returns one normalized shape. All parsers are bounded and never throw on
 * corrupt input; absent fields are null — never invented.
 */
const TAGS = {
  TIT2: 'title',
  TPE1: 'artist',
  TALB: 'album',
  TDRC: 'year',
  TYER: 'year',
  TCON: 'genre',
  TLAN: 'language',
  USLT: 'plainLyrics',
};

function syncsafe(b, o) {
  return (b[o] & 0x7f) * 2097152 + (b[o + 1] & 0x7f) * 16384 + (b[o + 2] & 0x7f) * 128 + (b[o + 3] & 0x7f);
}
function u32(b, o) {
  return b[o] * 16777216 + (b[o + 1] << 16) + (b[o + 2] << 8) + b[o + 3];
}
function decodeUtf16(bytes, littleEndian) {
  let s = '';
  const start = bytes.length >= 2 && ((bytes[0] === 0xff && bytes[1] === 0xfe) || (bytes[0] === 0xfe && bytes[1] === 0xff)) ? 2 : 0;
  if (bytes.length >= 2) littleEndian = bytes[0] === 0xff && bytes[1] === 0xfe ? true : bytes[0] === 0xfe && bytes[1] === 0xff ? false : littleEndian;
  for (let i = start; i + 1 < bytes.length; i += 2) {
    s += String.fromCharCode(littleEndian ? bytes[i] + (bytes[i + 1] << 8) : (bytes[i] << 8) + bytes[i + 1]);
  }
  return s;
}
function decodeText(bytes, encByte) {
  let s;
  if (encByte === 1 || encByte === 2) s = decodeUtf16(bytes, true);
  else if (encByte === 3) s = new TextDecoder('utf-8').decode(bytes);
  else s = new TextDecoder('iso-8859-1').decode(bytes);
  return s.replace(/\0+$/g, '').replace(/^\0+/g, '').trim();
}
function stripUnsync(b) {
  const out = [];
  for (let i = 0; i < b.length; i++) {
    out.push(b[i]);
    if (b[i] === 0xff && b[i + 1] === 0x00) i++;
  }
  return new Uint8Array(out);
}
function findTerminator(b, from, wide) {
  if (wide) {
    for (let i = from; i + 1 < b.length; i += 2) if (b[i] === 0 && b[i + 1] === 0) return i;
  } else {
    for (let i = from; i < b.length; i++) if (b[i] === 0) return i;
  }
  return b.length;
}

/** SYLT gives real word/line timestamps; we only emit line-level synchronization. */
function parseSylt(payload) {
  if (!payload || payload.length < 8) return null;
  const encByte = payload[0];
  const timeFormat = payload[4];
  if (timeFormat !== 2) return null; // only milliseconds are trusted
  let offset = 6;
  const end = findTerminator(payload, offset, encByte === 1 || encByte === 2);
  offset = end + (encByte === 1 || encByte === 2 ? 2 : 1);

  const segments = [];
  while (offset + 4 < payload.length) {
    const textEnd = findTerminator(payload, offset, encByte === 1 || encByte === 2);
    const text = decodeText(payload.slice(offset, textEnd), encByte);
    offset = textEnd + (encByte === 1 || encByte === 2 ? 2 : 1);
    if (offset + 4 > payload.length) break;
    const ms = u32(payload, offset);
    offset += 4;
    if (text) segments.push({ startMs: ms, text });
  }
  if (!segments.length) return null;
  return segments.map((s, i) => ({
    id: `sylt-${i}`,
    start: s.startMs / 1000,
    end: null,
    text: s.text,
  }));
}

/**
 * @param {Uint8Array} bytes full file bytes (bounded by caller)
 * @returns {{ tags: object, cover: {mime:string, data:Uint8Array}|null, syncedLyrics: Array|null, plainLyrics: string|null }}
 */
export function readId3(bytes) {
  const result = { tags: {}, cover: null, syncedLyrics: null, plainLyrics: null, durationSeconds: null };
  if (bytes.length < 10 || bytes[0] !== 0x49 || bytes[1] !== 0x44 || bytes[2] !== 0x33) return result;
  const major = bytes[3];
  if (major !== 3 && major !== 4) return result;
  const flags = bytes[5];
  const tagEnd = Math.min(bytes.length, 10 + syncsafe(bytes, 6));
  if (tagEnd <= 10) return result;

  let body = bytes.slice(10, tagEnd);
  if (flags & 0x80) body = stripUnsync(body);
  let offset = 0;
  if (flags & 0x40) {
    offset = major === 4 ? syncsafe(body, 0) : u32(body, 0) + 4;
  }

  while (offset + 10 <= body.length) {
    const id = String.fromCharCode(body[offset], body[offset + 1], body[offset + 2], body[offset + 3]);
    if (!/^[A-Z0-9]{4}$/.test(id)) break;
    const size = major === 4 ? syncsafe(body, offset + 4) : u32(body, offset + 4);
    if (size < 0 || offset + 10 + size > body.length) break;
    const frame = body.slice(offset + 10, offset + 10 + size);
    offset += 10 + size;

    if (id === 'APIC' && !result.cover) {
      const encByte = frame[0];
      let i = 1;
      let mime = '';
      while (i < frame.length && frame[i] !== 0) mime += String.fromCharCode(frame[i++]);
      i++;
      i++; // picture type
      const descEnd = findTerminator(frame, i, encByte === 1 || encByte === 2);
      i = descEnd + (encByte === 1 || encByte === 2 ? 2 : 1);
      const data = frame.slice(i);
      const validated = validateArtwork(data, mime || null);
      if (validated) result.cover = validated;
      continue;
    }
    if (id === 'SYLT' && !result.syncedLyrics) {
      result.syncedLyrics = parseSylt(frame);
      continue;
    }
    const key = TAGS[id];
    if (!key) continue;
    if (id === 'USLT') {
      const encByte = frame[0];
      let i = 4; // encoding + 3-byte language
      const descEnd = findTerminator(frame, i, encByte === 1 || encByte === 2);
      i = descEnd + (encByte === 1 || encByte === 2 ? 2 : 1);
      const text = decodeText(frame.slice(i), encByte);
      if (text) result.plainLyrics = text;
      continue;
    }
    const text = decodeText(frame.slice(1), frame[0]);
    if (!text) continue;
    if (key === 'year') {
      const match = text.match(/\d{4}/);
      if (match) result.tags.year = Number(match[0]);
    } else {
      result.tags[key] = text;
    }
  }
  return result;
}

/* ------------------------------------------------------------------ */
/* Shared helpers for the container parsers below                      */
/* ------------------------------------------------------------------ */

function u16be(b, o) {
  return (b[o] << 8) | b[o + 1];
}
function u16le(b, o) {
  return b[o] | (b[o + 1] << 8);
}
function u32le(b, o) {
  return (b[o] | (b[o + 1] << 8) | (b[o + 2] << 16) | (b[o + 3] << 24)) >>> 0;
}
function u24be(b, o) {
  return (b[o] << 16) | (b[o + 1] << 8) | b[o + 2];
}
function u64le(b, o) {
  return u32le(b, o) + u32le(b, o + 4) * 4294967296;
}
function ascii(b, o, len) {
  let s = '';
  for (let i = 0; i < len; i++) s += String.fromCharCode(b[o + i]);
  return s;
}
function bytesEq(b, o, arr) {
  for (let i = 0; i < arr.length; i++) if (b[o + i] !== arr[i]) return false;
  return true;
}

/** The normalized shape every parser returns. Extra fields are additive. */
function emptyResult() {
  return { tags: {}, cover: null, syncedLyrics: null, plainLyrics: null, durationSeconds: null };
}

/** Leading 4-digit year only ("2021-05-03" -> 2021, "May 2021" -> null). */
function parseYearText(text) {
  if (typeof text !== 'string') return null;
  const m = text.trim().match(/^(\d{4})/);
  if (!m) return null;
  const year = Number(m[1]);
  return year >= 1900 && year <= 2100 ? year : null;
}

/** Lyrics keep their line breaks; only surrounding whitespace is trimmed. */
function cleanLyricsText(text) {
  if (typeof text !== 'string') return null;
  const cleaned = text.normalize('NFC').replace(/\r\n?/g, '\n').trim();
  return cleaned || null;
}

function decodeUtf8(bytes) {
  return new TextDecoder('utf-8').decode(bytes);
}

/* ------------------------------------------------------------------ */
/* Artwork validation: magic bytes win over any claimed MIME type.     */
/* ------------------------------------------------------------------ */

/** Covers larger than this are dropped, never stored. Documented limit. */
export const MAX_COVER_BYTES = 512 * 1024;
/** Covers wider or taller than this are dropped. Documented limit. */
export const MAX_COVER_DIMENSION = 4000;

function pngDimensions(b) {
  if (b.length < 24) return null;
  if (b[4] !== 0x0d || b[5] !== 0x0a || b[6] !== 0x1a || b[7] !== 0x0a) return null;
  if (ascii(b, 12, 4) !== 'IHDR') return null;
  return { width: u32(b, 16), height: u32(b, 20) };
}

function jpegDimensions(b) {
  let o = 2; // skip SOI
  const limit = Math.min(b.length, 65536);
  while (o + 4 <= limit) {
    if (b[o] !== 0xff) return null;
    let marker = b[o + 1];
    while (marker === 0xff) {
      o++;
      if (o + 1 >= limit) return null;
      marker = b[o + 1];
    }
    if (marker === 0xd9 || marker === 0xda) return null; // EOI / SOS: no SOF after this
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
      o += 2; // standalone marker, no length field
      continue;
    }
    if (o + 4 > b.length) return null;
    const len = u16be(b, o + 2);
    if (len < 2 || o + 2 + len > b.length) return null;
    if (marker === 0xc0 || marker === 0xc1 || marker === 0xc2) {
      if (len < 7) return null;
      return { height: u16be(b, o + 5), width: u16be(b, o + 7) };
    }
    o += 2 + len;
  }
  return null;
}

/**
 * Validates raw image bytes. Accepts only JPEG/PNG by magic bytes, enforces
 * the size cap and readable dimensions. Returns null for anything invalid,
 * oversized, or undimensionable — metadata is preserved, the cover is not.
 * The returned object carries both `data` (the historical key) and `bytes`.
 */
export function validateArtwork(bytes, claimedMime) {
  void claimedMime; // magic bytes are the only trusted signal
  if (!bytes || bytes.length < 10 || bytes.length > MAX_COVER_BYTES) return null;
  let mime = null;
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) mime = 'image/jpeg';
  else if (bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) mime = 'image/png';
  else return null;
  const dims = mime === 'image/png' ? pngDimensions(bytes) : jpegDimensions(bytes);
  if (!dims) return null;
  const { width, height } = dims;
  if (!Number.isInteger(width) || !Number.isInteger(height) || width < 1 || height < 1) return null;
  if (width > MAX_COVER_DIMENSION || height > MAX_COVER_DIMENSION) return null;
  return { mime, data: bytes, bytes, width, height };
}

/* ------------------------------------------------------------------ */
/* Base64 (no atob dependency; bounded, rejects malformed input)       */
/* ------------------------------------------------------------------ */

const B64_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
const B64_VALUES = new Map([...B64_ALPHABET].map((c, i) => [c, i]));

function decodeBase64(text) {
  if (typeof text !== 'string' || !text) return null;
  let clean = text.replace(/\s+/g, '');
  if (clean.length > 1000000) return null;
  if (clean.length % 4 === 1) return null;
  while (clean.length % 4 !== 0) clean += '=';
  let padding = 0;
  if (clean.endsWith('==')) padding = 2;
  else if (clean.endsWith('=')) padding = 1;
  const out = new Uint8Array((clean.length / 4) * 3 - padding);
  let o = 0;
  for (let i = 0; i < clean.length; i += 4) {
    const quad = [clean[i], clean[i + 1], clean[i + 2], clean[i + 3]];
    const vals = [];
    for (let j = 0; j < 4; j++) {
      if (quad[j] === '=') {
        if (i + 4 !== clean.length || j < 2) return null;
        vals.push(0);
      } else {
        const v = B64_VALUES.get(quad[j]);
        if (v === undefined) return null;
        vals.push(v);
      }
    }
    const triple = (vals[0] << 18) | (vals[1] << 12) | (vals[2] << 6) | vals[3];
    out[o++] = (triple >> 16) & 0xff;
    if (quad[2] !== '=') out[o++] = (triple >> 8) & 0xff;
    if (quad[3] !== '=') out[o++] = triple & 0xff;
  }
  return out;
}

/* ------------------------------------------------------------------ */
/* Vorbis comments (FLAC + Ogg Vorbis/Opus)                            */
/* ------------------------------------------------------------------ */

/**
 * Parses a Vorbis comment block starting at the vendor-length field.
 * `end` bounds the block; corrupt lengths stop parsing, never throw.
 */
function parseVorbisComments(b, start, end) {
  const out = { fields: {}, plainLyrics: null, pictures: [] };
  let o = start;
  const need = (n) => o + n <= end;
  if (!need(4)) return out;
  const vendorLen = u32le(b, o);
  o += 4;
  if (vendorLen > end - o) return out;
  o += vendorLen;
  if (!need(4)) return out;
  let count = u32le(b, o);
  o += 4;
  if (count > 256) count = 256; // bounded: later comments are ignored
  const lyricsParts = [];
  for (let i = 0; i < count; i++) {
    if (!need(4)) break;
    const len = u32le(b, o);
    o += 4;
    if (len > end - o) break;
    const raw = decodeUtf8(b.slice(o, o + len));
    o += len;
    const eq = raw.indexOf('=');
    if (eq <= 0) continue;
    const key = raw.slice(0, eq).trim().toUpperCase();
    const value = raw.slice(eq + 1);
    if (key === 'TITLE' && out.fields.title == null) out.fields.title = normalizeText(value);
    else if (key === 'ARTIST' && out.fields.artist == null) out.fields.artist = normalizeText(value);
    else if (key === 'ALBUM' && out.fields.album == null) out.fields.album = normalizeText(value);
    else if (key === 'DATE' && out.fields.year == null) out.fields.year = parseYearText(value);
    else if (key === 'GENRE' && out.fields.genre == null) out.fields.genre = normalizeText(value);
    else if (key === 'LYRICS') {
      const cleaned = cleanLyricsText(value);
      if (cleaned) lyricsParts.push(cleaned);
    } else if (key === 'METADATA_BLOCK_PICTURE') {
      const decoded = decodeBase64(value);
      if (decoded) {
        const pic = parsePictureBlock(decoded, 0, decoded.length);
        if (pic) out.pictures.push(pic);
      }
    } else if (key === 'COVERART') {
      const decoded = decodeBase64(value);
      if (decoded) out.pictures.push({ type: 3, bytes: decoded });
    }
  }
  if (lyricsParts.length) out.plainLyrics = lyricsParts.join('\n');
  for (const k of Object.keys(out.fields)) if (out.fields[k] == null) delete out.fields[k];
  return out;
}

/** FLAC PICTURE block payload: type, MIME, description, dims, image bytes. */
function parsePictureBlock(b, start, end) {
  let o = start;
  const need = (n) => o + n <= end;
  if (!need(8)) return null;
  const type = u32(b, o);
  o += 4;
  const mimeLen = u32(b, o);
  o += 4;
  if (mimeLen > end - o) return null;
  o += mimeLen;
  if (!need(4)) return null;
  const descLen = u32(b, o);
  o += 4;
  if (descLen > end - o) return null;
  o += descLen;
  if (!need(20)) return null;
  o += 16; // width, height, colour depth, colour count
  const dataLen = u32(b, o);
  o += 4;
  if (dataLen > end - o) return null;
  return { type, bytes: b.slice(o, o + dataLen) };
}

/** Front-cover (type 3) wins; otherwise the first valid picture wins. */
function selectCover(pictures) {
  const ordered = [...pictures].sort((a, b) => (a.type === 3 ? 0 : 1) - (b.type === 3 ? 0 : 1));
  for (const pic of ordered) {
    const validated = validateArtwork(pic.bytes, null);
    if (validated) return validated;
  }
  return null;
}

function applyComments(result, parsed, pictures) {
  for (const [k, v] of Object.entries(parsed.fields)) {
    if (result.tags[k] == null && v != null) result.tags[k] = v;
  }
  if (!result.plainLyrics && parsed.plainLyrics) result.plainLyrics = parsed.plainLyrics;
  pictures.push(...parsed.pictures);
}

/* ------------------------------------------------------------------ */
/* FLAC                                                                */
/* ------------------------------------------------------------------ */

const MAX_METADATA_BLOCKS = 16;
const MAX_METADATA_BYTES = 1024 * 1024;

export function readFlac(bytes) {
  const result = emptyResult();
  if (!bytes || bytes.length < 4 || ascii(bytes, 0, 4) !== 'fLaC') return result;
  const pictures = [];
  let o = 4;
  let scanned = 0;
  for (let block = 0; block < MAX_METADATA_BLOCKS; block++) {
    if (o + 4 > bytes.length) break;
    const header = bytes[o];
    const last = (header & 0x80) !== 0;
    const type = header & 0x7f;
    const len = u24be(bytes, o + 1);
    const payloadStart = o + 4;
    if (len > bytes.length - payloadStart) break; // truncated or corrupt length
    scanned += 4 + len;
    if (scanned > MAX_METADATA_BYTES) break;
    const payloadEnd = payloadStart + len;
    if (type === 0 && len >= 34) {
      const p = bytes;
      const sampleRate = (p[payloadStart + 10] << 12) | (p[payloadStart + 11] << 4) | (p[payloadStart + 12] >> 4);
      const totalSamples =
        (p[payloadStart + 13] & 0x0f) * 4294967296 +
        (p[payloadStart + 14] << 24) +
        (p[payloadStart + 15] << 16) +
        (p[payloadStart + 16] << 8) +
        p[payloadStart + 17];
      if (sampleRate > 0 && totalSamples > 0) {
        const seconds = totalSamples / sampleRate;
        if (Number.isFinite(seconds) && seconds <= 86400) result.durationSeconds = Math.round(seconds);
      }
    } else if (type === 4) {
      applyComments(result, parseVorbisComments(bytes, payloadStart, payloadEnd), pictures);
    } else if (type === 6) {
      const pic = parsePictureBlock(bytes, payloadStart, payloadEnd);
      if (pic) pictures.push(pic);
    }
    o = payloadEnd;
    if (last) break;
  }
  result.cover = selectCover(pictures);
  return result;
}

/* ------------------------------------------------------------------ */
/* M4A / MP4                                                           */
/* ------------------------------------------------------------------ */

const MP4_MAX_BOXES = 512;

/** Walks boxes in [start, end): fn(type, payloadStart, payloadEnd). Stops cleanly on corrupt sizes. */
function eachBox(bytes, start, end, counter, fn) {
  let o = start;
  while (o + 8 <= end) {
    if (++counter.n > MP4_MAX_BOXES) return;
    let size = u32(bytes, o);
    let headerLen = 8;
    if (size === 1) {
      if (o + 16 > end) return;
      const hi = u32(bytes, o + 8);
      const lo = u32(bytes, o + 12);
      if (hi !== 0) return; // box larger than this buffer: cannot walk honestly
      size = lo;
      headerLen = 16;
    } else if (size === 0) {
      size = end - o;
    }
    if (size < headerLen || o + size > end) return;
    fn(ascii(bytes, o + 4, 4), o + headerLen, o + size);
    o += size;
  }
}

function parseMvhd(b, s, e) {
  if (e - s < 4) return null;
  const version = b[s];
  let timescale;
  let duration;
  if (version === 1) {
    if (e - s < 32) return null;
    timescale = u32(b, s + 20);
    duration = u32(b, s + 24) * 4294967296 + u32(b, s + 28);
  } else if (version === 0) {
    if (e - s < 20) return null;
    timescale = u32(b, s + 12);
    duration = u32(b, s + 16);
  } else {
    return null;
  }
  if (!timescale || !duration) return null;
  const seconds = duration / timescale;
  if (!Number.isFinite(seconds) || seconds <= 0 || seconds > 86400) return null;
  return Math.round(seconds);
}

/** Standard ID3v1 genre list, used only for numeric ©gen values. */
const ID3_GENRES = [
  'Blues', 'Classic Rock', 'Country', 'Dance', 'Disco', 'Funk', 'Grunge', 'Hip-Hop', 'Jazz', 'Metal',
  'New Age', 'Oldies', 'Other', 'Pop', 'R&B', 'Rap', 'Reggae', 'Rock', 'Techno', 'Industrial',
  'Alternative', 'Ska', 'Death Metal', 'Pranks', 'Soundtrack', 'Euro-Techno', 'Ambient', 'Trip-Hop', 'Vocal', 'Jazz+Funk',
  'Fusion', 'Trance', 'Classical', 'Instrumental', 'Acid', 'House', 'Game', 'Sound Clip', 'Gospel', 'Noise',
  'Alternative Rock', 'Bass', 'Soul', 'Punk', 'Space', 'Meditative', 'Instrumental Pop', 'Instrumental Rock', 'Ethnic', 'Gothic',
  'Darkwave', 'Techno-Industrial', 'Electronic', 'Pop-Folk', 'Eurodance', 'Dream', 'Southern Rock', 'Comedy', 'Cult', 'Gangsta',
  'Top 40', 'Christian Rap', 'Pop/Funk', 'Jungle', 'Native US', 'Cabaret', 'New Wave', 'Psychadelic', 'Rave', 'Showtunes',
  'Trailer', 'Lo-Fi', 'Tribal', 'Acid Punk', 'Acid Jazz', 'Polka', 'Retro', 'Musical', 'Rock & Roll', 'Hard Rock',
  'Folk', 'Folk-Rock', 'National Folk', 'Swing', 'Fast Fusion', 'Bebob', 'Latin', 'Revival', 'Celtic', 'Bluegrass',
  'Avantgarde', 'Gothic Rock', 'Progressive Rock', 'Psychedelic Rock', 'Symphonic Rock', 'Slow Rock', 'Big Band', 'Chorus', 'Easy Listening', 'Acoustic',
  'Humour', 'Speech', 'Chanson', 'Opera', 'Chamber Music', 'Sonata', 'Symphony', 'Booty Bass', 'Primus', 'Porn Groove',
  'Satire', 'Slow Jam', 'Club', 'Tango', 'Samba', 'Folklore', 'Ballad', 'Power Ballad', 'Rhythmic Soul', 'Freestyle',
  'Duet', 'Punk Rock', 'Drum Solo', 'Acapella', 'Euro-House', 'Dance Hall', 'Goa', 'Drum & Bass', 'Club-House', 'Hardcore',
  'Terror', 'Indie', 'BritPop', 'Negerpunk', 'Polsk Punk', 'Beat', 'Christian Gangsta Rap', 'Heavy Metal', 'Black Metal', 'Crossover',
  'Contemporary Christian', 'Christian Rock', 'Merengue', 'Salsa', 'Thrash Metal', 'Anime', 'JPop', 'Synthpop',
];

const MP4_TEXT_KEYS = {
  '©nam': 'title',
  '©ART': 'artist',
  '©alb': 'album',
};

function parseIlst(bytes, start, end, result, counter) {
  const pictures = [];
  eachBox(bytes, start, end, counter, (itemType, itemStart, itemEnd) => {
    eachBox(bytes, itemStart, itemEnd, counter, (childType, childStart, childEnd) => {
      if (childType !== 'data') return;
      if (childEnd - childStart < 8) return;
      const indicator = u32(bytes, childStart);
      const payloadStart = childStart + 8;
      const payload = bytes.slice(payloadStart, childEnd);
      if (itemType === 'covr') {
        pictures.push({ type: 3, bytes: payload });
        return;
      }
      if (itemType === '©lyr') {
        const text = cleanLyricsText(decodeUtf8(payload));
        if (text && !result.plainLyrics) result.plainLyrics = text;
        return;
      }
      if (itemType === '©day') {
        const year = parseYearText(decodeUtf8(payload));
        if (year != null && result.tags.year == null) result.tags.year = year;
        return;
      }
      if (itemType === '©gen') {
        if (result.tags.genre != null) return;
        if (indicator === 1 || payload.length > 2) {
          const text = normalizeText(decodeUtf8(payload));
          if (text) {
            const paren = text.match(/^\((\d+)\)$/);
            result.tags.genre = paren ? ID3_GENRES[Number(paren[1])] || null : text;
            if (result.tags.genre == null) delete result.tags.genre;
          }
        } else if (payload.length === 2) {
          const genre = ID3_GENRES[u16be(bytes, payloadStart)] || null;
          if (genre) result.tags.genre = genre;
        }
        return;
      }
      const field = MP4_TEXT_KEYS[itemType];
      if (field && indicator === 1 && result.tags[field] == null) {
        const text = normalizeText(decodeUtf8(payload));
        if (text) result.tags[field] = text;
      }
    });
  });
  if (!result.cover) result.cover = selectCover(pictures);
}

export function readMp4(bytes) {
  const result = emptyResult();
  if (!bytes || bytes.length < 8) return result;
  const counter = { n: 0 };
  let moov = null;
  eachBox(bytes, 0, bytes.length, counter, (type, s, e) => {
    if (type === 'moov' && !moov) moov = [s, e];
  });
  if (!moov) return result;
  eachBox(bytes, moov[0], moov[1], counter, (type, s, e) => {
    if (type === 'mvhd') {
      const duration = parseMvhd(bytes, s, e);
      if (duration != null) result.durationSeconds = duration;
    } else if (type === 'meta') {
      // meta children follow a 4-byte version/flags field.
      eachBox(bytes, s + 4, e, counter, (type2, s2, e2) => {
        if (type2 === 'ilst') parseIlst(bytes, s2, e2, result, counter);
      });
    }
  });
  return result;
}

/* ------------------------------------------------------------------ */
/* OGG Vorbis / Opus                                                   */
/* ------------------------------------------------------------------ */

const OGG_MAX_PAGES = 1000000;
const OGG_PACKET_CAP = 1024 * 1024;

export function readOgg(bytes) {
  const result = emptyResult();
  if (!bytes || bytes.length < 27 || ascii(bytes, 0, 4) !== 'OggS') return result;
  const pictures = [];
  let sampleRate = null;
  let lastGranule = null;
  let packets = [];
  let packetChunks = [];
  let packetLen = 0;
  let collecting = true;

  let o = 0;
  let pages = 0;
  while (o + 27 <= bytes.length && pages < OGG_MAX_PAGES) {
    if (ascii(bytes, o, 4) !== 'OggS') break;
    const granuleHi = u32le(bytes, o + 10);
    const granuleLo = u32le(bytes, o + 6);
    const granule = granuleLo + granuleHi * 4294967296;
    const nSeg = bytes[o + 26];
    const tableStart = o + 27;
    if (tableStart + nSeg > bytes.length) break;
    let payloadLen = 0;
    for (let i = 0; i < nSeg; i++) payloadLen += bytes[tableStart + i];
    const payloadStart = tableStart + nSeg;
    if (payloadStart + payloadLen > bytes.length) break;
    // Granule -1 (all bits set) marks header pages with no sample position.
    if (!(granuleHi === 0xffffffff && granuleLo === 0xffffffff) && granule > 0) lastGranule = granule;

    if (collecting && packets.length < 2) {
      let segStart = payloadStart;
      for (let i = 0; i < nSeg; i++) {
        const segLen = bytes[tableStart + i];
        if (packetLen + segLen <= OGG_PACKET_CAP) {
          packetChunks.push(bytes.slice(segStart, segStart + segLen));
          packetLen += segLen;
        }
        segStart += segLen;
        if (segLen < 255) {
          const total = packetChunks.reduce((n, c) => n + c.length, 0);
          const packet = new Uint8Array(total);
          let at = 0;
          for (const c of packetChunks) {
            packet.set(c, at);
            at += c.length;
          }
          packets.push(packet);
          packetChunks = [];
          packetLen = 0;
          if (packets.length >= 2) break;
        }
      }
      if (packetLen >= OGG_PACKET_CAP) collecting = false;
    }
    o = payloadStart + payloadLen;
    pages++;
  }

  if (packets[0]) {
    const first = packets[0];
    if (first.length >= 7 && first[0] === 0x01 && ascii(first, 1, 6) === 'vorbis' && first.length >= 16) {
      sampleRate = u32le(first, 12);
      if (!sampleRate) sampleRate = null;
    } else if (first.length >= 8 && ascii(first, 0, 8) === 'OpusHead') {
      sampleRate = 48000; // Opus granule positions are always 48 kHz units
    }
  }
  if (packets[1]) {
    const second = packets[1];
    if (second.length >= 7 && second[0] === 0x03 && ascii(second, 1, 6) === 'vorbis') {
      applyComments(result, parseVorbisComments(second, 7, second.length), pictures);
    } else if (second.length >= 8 && ascii(second, 0, 8) === 'OpusTags') {
      applyComments(result, parseVorbisComments(second, 8, second.length), pictures);
    }
  }
  if (sampleRate && lastGranule) {
    const seconds = lastGranule / sampleRate;
    if (Number.isFinite(seconds) && seconds > 0 && seconds <= 86400) result.durationSeconds = Math.round(seconds);
  }
  result.cover = selectCover(pictures);
  return result;
}

/* ------------------------------------------------------------------ */
/* WAV                                                                 */
/* ------------------------------------------------------------------ */

function decodeInfoText(b) {
  let end = b.length;
  while (end > 0 && b[end - 1] === 0) end--;
  const slice = b.slice(0, end);
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(slice);
  } catch {
    return new TextDecoder('iso-8859-1').decode(slice);
  }
}

const WAV_INFO_KEYS = {
  INAM: 'title',
  IART: 'artist',
  IPRD: 'album',
  ICRD: 'year',
  IGNR: 'genre',
};

export function readWav(bytes) {
  const result = emptyResult();
  if (!bytes || bytes.length < 12 || ascii(bytes, 0, 4) !== 'RIFF' || ascii(bytes, 8, 4) !== 'WAVE') return result;
  let byteRate = null;
  let dataSize = null;
  const infoFields = {};
  let id3Result = null;
  let o = 12;
  let chunks = 0;
  while (o + 8 <= bytes.length && chunks < 256) {
    chunks++;
    const id = ascii(bytes, o, 4);
    const size = u32le(bytes, o + 4);
    const dataStart = o + 8;
    if (size > bytes.length - dataStart) break;
    const dataEnd = dataStart + size;
    if (id === 'fmt ' && size >= 16) {
      byteRate = u32le(bytes, dataStart + 8);
    } else if (id === 'data' && dataSize == null) {
      dataSize = size;
    } else if (id === 'LIST' && size >= 4 && ascii(bytes, dataStart, 4) === 'INFO') {
      let p = dataStart + 4;
      let subChunks = 0;
      while (p + 8 <= dataEnd && subChunks < 64) {
        subChunks++;
        const subId = ascii(bytes, p, 4);
        const subSize = u32le(bytes, p + 4);
        const subStart = p + 8;
        if (subSize > dataEnd - subStart) break;
        const field = WAV_INFO_KEYS[subId];
        if (field) {
          const text = decodeInfoText(bytes.slice(subStart, subStart + subSize));
          if (field === 'year') {
            const year = parseYearText(text);
            if (year != null) infoFields.year = year;
          } else {
            const cleaned = normalizeText(text);
            if (cleaned) infoFields[field] = cleaned;
          }
        }
        p = subStart + subSize + (subSize % 2);
      }
    } else if ((id === 'ID3 ' || id === 'id3 ') && !id3Result) {
      id3Result = readId3(bytes.slice(dataStart, dataEnd));
    }
    o = dataEnd + (size % 2);
  }
  // An embedded ID3 chunk is authoritative; LIST/INFO fills the gaps.
  if (id3Result) {
    Object.assign(result.tags, id3Result.tags);
    if (id3Result.syncedLyrics) result.syncedLyrics = id3Result.syncedLyrics;
    if (id3Result.plainLyrics) result.plainLyrics = id3Result.plainLyrics;
    if (id3Result.cover) result.cover = id3Result.cover;
  }
  for (const [k, v] of Object.entries(infoFields)) {
    if (result.tags[k] == null) result.tags[k] = v;
  }
  if (byteRate && dataSize) {
    const seconds = dataSize / byteRate;
    if (Number.isFinite(seconds) && seconds > 0 && seconds <= 86400) result.durationSeconds = Math.round(seconds);
  }
  return result;
}

/* ------------------------------------------------------------------ */
/* Dispatcher                                                          */
/* ------------------------------------------------------------------ */

function isMp4Container(bytes) {
  if (bytes.length < 8) return false;
  const size = u32(bytes, 0);
  if (size !== 0 && size !== 1 && size < 8) return false;
  const type = ascii(bytes, 4, 4);
  return type === 'ftyp' || type === 'moov' || type === 'free' || type === 'skip' || type === 'wide' || type === 'mdat';
}

/**
 * Reads tags from any supported container, dispatching on magic bytes.
 * MP3 files (ID3-prefixed or bare frames) go through readId3 and report
 * durationSeconds null — frame-walk duration stays in audio.js.
 */
export function readTags(bytes) {
  if (!bytes || bytes.length < 4) return emptyResult();
  if (ascii(bytes, 0, 4) === 'fLaC') return readFlac(bytes);
  if (ascii(bytes, 0, 4) === 'OggS') return readOgg(bytes);
  if (ascii(bytes, 0, 4) === 'RIFF' && bytes.length >= 12 && ascii(bytes, 8, 4) === 'WAVE') return readWav(bytes);
  if (isMp4Container(bytes)) return readMp4(bytes);
  return readId3(bytes);
}

/** Normalizes Unicode (NFC) while preserving Persian/Arabic characters. */
export function normalizeText(value) {
  if (typeof value !== 'string') return null;
  const trimmed = value.normalize('NFC').replace(/\s+/g, ' ').trim();
  return trimmed || null;
}

/** Conservative filename heuristic: never guesses artist when evidence is weak. */
export function parseFilename(name) {
  const base = String(name || '').replace(/\.[a-z0-9]+$/i, '').replace(/[_]+/g, ' ').trim();
  if (!base) return { title: null, artist: null };
  const parts = base.split(/\s+-\s+/);
  if (parts.length >= 2) return { artist: normalizeText(parts[0]), title: normalizeText(parts.slice(1).join(' - ')) };
  return { title: normalizeText(base), artist: null };
}
