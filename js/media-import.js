/* SONORA direct online import helpers (pure, no DOM, no network).
   Validates a pasted URL, derives a display title from it, and reports
   whether it looks like a direct audio file. Playback, CORS probing and
   the audio-element fallback live in js/app.js; this module only answers
   questions that can be unit-tested without a browser. Safe to require()
   in Node tests and to load as a plain <script> in the browser. */
(function (root, factory) {
  'use strict';
  var api = factory();
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.SonoraImport = api;
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  var MAX_URL_LENGTH = 2048;
  var AUDIO_EXTS = {
    mp3: true, wav: true, flac: true, ogg: true, oga: true,
    m4a: true, aac: true, opus: true, webm: true, mp4: true
  };

  function extOf(pathname) {
    var m = String(pathname || '').toLowerCase().match(/\.([a-z0-9]+)$/);
    return m ? m[1] : '';
  }

  /* Validate a pasted URL for direct import. Only absolute http(s) URLs
     are accepted: relative paths, javascript:, data:, blob: and other
     schemes can never be fetched as playable cross-origin audio from
     the player, so they are rejected with a reason instead of failing
     silently inside the audio element. Returns
     { ok: true, url } or { ok: false, reason } where reason is one of
     'empty' | 'too-long' | 'not-a-url' | 'bad-scheme' | 'no-host'. */
  function validateImportUrl(raw) {
    var text = String(raw == null ? '' : raw).trim();
    if (!text) return { ok: false, reason: 'empty' };
    if (text.length > MAX_URL_LENGTH) return { ok: false, reason: 'too-long' };
    var parsed;
    try {
      parsed = new URL(text);
    } catch (e) {
      return { ok: false, reason: 'not-a-url' };
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return { ok: false, reason: 'bad-scheme' };
    }
    if (!parsed.hostname) return { ok: false, reason: 'no-host' };
    return { ok: true, url: parsed.href };
  }

  /* True when the URL path ends in a known audio extension. A false
     result is only a warning: extensionless media endpoints (the Worker
     /api/media/<id> URLs, signed URLs with query strings) are playable
     too, so callers must not reject on this alone. */
  function hasAudioExtension(url) {
    try {
      return !!AUDIO_EXTS[extOf(new URL(url).pathname)];
    } catch (e) {
      return false;
    }
  }

  /* Human-readable title from a URL: last path segment, decoded,
     extension stripped, separators turned into spaces. Falls back to
     the hostname, then to a generic label. Never throws. */
  function importTitleFromUrl(url) {
    var fallback = 'Imported track';
    var parsed;
    try {
      parsed = new URL(url);
    } catch (e) {
      return fallback;
    }
    var seg = String(parsed.pathname || '').split('/').filter(Boolean).pop() || '';
    try {
      seg = decodeURIComponent(seg);
    } catch (e) { /* keep the raw segment */ }
    seg = seg.replace(/\.[a-z0-9]+$/i, '').replace(/[-_+]+/g, ' ').trim();
    if (seg) return seg.slice(0, 80);
    if (parsed.hostname) return parsed.hostname.slice(0, 80);
    return fallback;
  }

  return {
    MAX_URL_LENGTH: MAX_URL_LENGTH,
    AUDIO_EXTS: AUDIO_EXTS,
    validateImportUrl: validateImportUrl,
    hasAudioExtension: hasAudioExtension,
    importTitleFromUrl: importTitleFromUrl
  };
});
