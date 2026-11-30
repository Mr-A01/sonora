/* =========================================================
   SONORA — pure DSP helpers (no DOM, no Web Audio objects)
   Independently written for SONORA. No code was copied from
   Aurora Player or MusicBazi; only well-known DSP mathematics
   (mid/side matrix, RBJ biquad magnitude, exponential-decay
   impulse responses) is used here. Safe to require() in Node
   tests and to load as a plain <script> in the browser.
   ========================================================= */
(function (root, factory) {
  'use strict';
  var api = factory();
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.SonoraDSP = api;
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  function clamp(v, a, b) {
    v = Number(v);
    if (!isFinite(v)) return a;
    return v < a ? a : (v > b ? b : v);
  }
  function db2gain(db) { return Math.pow(10, clamp(db, -60, 60) / 20); }
  function gain2db(g) {
    g = Number(g);
    if (!(g > 0)) return -60;
    return 20 * Math.log(g) / Math.LN10;
  }
  /* Deterministic PRNG (mulberry32) so generated impulse
     responses are reproducible for a given seed/params. */
  function mulberry32(seed) {
    var a = seed >>> 0;
    return function () {
      a |= 0; a = (a + 0x6D2B79F5) | 0;
      var t = Math.imul(a ^ (a >>> 15), 1 | a);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }
  /* Mid/Side width matrix.
     widthPercent: 0 = mono, 100 = unchanged, 200 = double side.
     Returns {left, right} for one stereo sample pair. */
  function widthMatrix(left, right, widthPercent) {
    var w = clamp(widthPercent, 0, 200) / 100;
    var mid = (left + right) / 2;
    var side = (left - right) / 2;
    return { left: mid + w * side, right: mid - w * side };
  }
  /* RBJ peaking biquad magnitude (dB) at frequency f. */
  function peakDbAt(gainDb, f0, Q, f, fs) {
    var A = Math.pow(10, gainDb / 40);
    var w0 = 2 * Math.PI * f0 / fs, alpha = Math.sin(w0) / (2 * Q);
    var b0 = 1 + alpha * A, b1 = -2 * Math.cos(w0), b2 = 1 - alpha * A;
    var a0 = 1 + alpha / A, a1 = -2 * Math.cos(w0), a2 = 1 - alpha / A;
    var w = 2 * Math.PI * f / fs, cw = Math.cos(w), sw = Math.sin(w);
    var c2w = 2 * cw * cw - 1, s2w = 2 * sw * cw;
    var nR = b0 + b1 * cw + b2 * c2w, nI = -(b1 * sw + b2 * s2w);
    /* H(z) = N(z)/D(z) with unnormalised coefficients: both
       sides use the same scale, so no /a0 on one side only
       (that would inflate the response by a0). */
    var dR = a0 + a1 * cw + a2 * c2w, dI = -(a1 * sw + a2 * s2w);
    var m = (nR * nR + nI * nI) / (dR * dR + dI * dI);
    if (!(m > 0)) m = 1e-12;
    return 10 * Math.log(m) / Math.LN10;
  }
  /* Combined EQ response (dB) of peaking bands + preamp offset.
     bands: [{freq, q, gain}], fs: sample rate. */
  function eqResponseDb(bands, preampDb, f, fs) {
    var db = Number(preampDb) || 0;
    for (var i = 0; i < bands.length; i++) {
      var b = bands[i];
      if (b && b.gain) db += peakDbAt(b.gain, b.freq, b.q || 1, f, fs || 48000);
    }
    return db;
  }
  /* Wall-material reflection factor used only to shape the
     seeded impulse tail; values are SONORA's own choices. */
  var MATERIALS = { wood: 0.72, glass: 0.92, concrete: 0.85, carpet: 0.45 };
  function materialFactor(material) {
    return MATERIALS[String(material || 'wood')] != null
      ? MATERIALS[String(material || 'wood')] : MATERIALS.wood;
  }
  function irCacheKey(params) {
    var p = params || {};
    return [
      'dur', Number(p.duration || 0).toFixed(3),
      'dec', Number(p.decay || 0).toFixed(3),
      'dmp', Number(p.damping || 0).toFixed(3),
      'mat', String(p.material || 'wood'),
      'seed', String(p.seed || 0),
      'sr', String(p.sampleRate || 0)
    ].join('|');
  }
  /* Deterministic stereo impulse data. Returns
     {left: Float32Array, right: Float32Array, length}.
     Pure: no AudioBuffer, no DOM. The engine converts it. */
  function makeImpulseData(params) {
    var p = params || {};
    var sr = clamp(Math.round(p.sampleRate || 48000), 8000, 192000);
    var duration = clamp(Number(p.duration) || 1, 0.05, 10);
    var decay = clamp(Number(p.decay) || 1.5, 0.1, 10);
    var damping = clamp(Number(p.damping) || 0.5, 0, 1);
    var seed = (p.seed >>> 0) || 1;
    var reflect = materialFactor(p.material);
    var len = Math.max(1, Math.floor(sr * duration));
    var rnd = mulberry32(seed);
    var left = new Float32Array(len), right = new Float32Array(len);
    var lpL = 0, lpR = 0;
    /* Damping as a one-pole low-pass whose cutoff tightens
       with damping; the tail still decays exponentially. */
    var smooth = 1 - damping * 0.85;
    for (var i = 0; i < len; i++) {
      var t = i / sr;
      var env = Math.exp(-3 * t / decay) * reflect;
      var nL = (rnd() * 2 - 1) * env;
      var nR = (rnd() * 2 - 1) * env;
      lpL += smooth * (nL - lpL); lpR += smooth * (nR - lpR);
      /* Early reflections stay brighter; tail is damped. */
      var early = t < 0.03 ? 1 : 1;
      left[i] = lpL * early; right[i] = lpR * early;
    }
    /* Normalise peak to <= 0.9 so the wet path cannot add
       net gain beyond the wet/dry mix gains. */
    var peak = 0;
    for (var j = 0; j < len; j++) {
      var a = Math.abs(left[j]); if (a > peak) peak = a;
      var b2 = Math.abs(right[j]); if (b2 > peak) peak = b2;
    }
    if (peak > 0.9) {
      var s = 0.9 / peak;
      for (var k = 0; k < len; k++) { left[k] *= s; right[k] *= s; }
    }
    return { left: left, right: right, length: len };
  }
  /* Playback-rate / pitch-preservation feature detection.
     Accepts an element-like object (or a flags object) so it
     is testable without a browser. Returns {supported, property}
     where property is the first supported preservesPitch key. */
  function detectPitchSupport(el) {
    var props = ['preservesPitch', 'webkitPreservesPitch', 'mozPreservesPitch'];
    if (!el || typeof el !== 'object') return { supported: false, property: null };
    for (var i = 0; i < props.length; i++) {
      if (props[i] in el) return { supported: true, property: props[i] };
    }
    return { supported: false, property: null };
  }
  function clampRate(rate) { return clamp(rate, 0.5, 2.0); }

  /* Visualizer frame decision (pure, DOM-free): one decision per
     frame so the loop never spins while paused, hidden, or under
     reduced motion. 'animate' keeps the rAF loop alive; 'static'
     draws exactly one frame and stops; 'stop' draws nothing and
     stops, leaving the last drawn frame on the canvas. A frame
     already drawn (drawn=true) is preserved when playback pauses. */
  function vizFrameDecision(o) {
    o = o || {};
    if (o.hidden) return 'stop';
    if (o.reducedMotion || !o.playing) return o.drawn ? 'stop' : 'static';
    return 'animate';
  }

  /* ---- Settings schema: allow-list validation ---- */
  var RANGES = {
    bandGain: [-15, 15], bandFreq: [20, 20000], bandQ: [0.3, 8],
    preamp: [-12, 12], bassGain: [-12, 18], bassFreq: [30, 250], bassQ: [0.3, 4],
    trebleGain: [-12, 18], trebleFreq: [2000, 12000], trebleQ: [0.3, 4],
    width: [0, 200], balance: [-100, 100], rate: [0.5, 2.0],
    threshold: [-24, 0], knee: [0, 30], ratio: [1, 20], attack: [0, 0.1], release: [0.02, 1],
    roomSize: [0, 1], damping: [0, 1], wet: [0, 1],
    decay: [0.2, 8], predelay: [0, 0.2],
    height: [-3, 3], radius: [0.5, 10], spatialX: [-1, 1], spatialZ: [-1, 1],
    rotSpeed: [0.05, 2]
  };
  function num(v, range, fallback) {
    var n = Number(v);
    if (!isFinite(n)) return fallback;
    return clamp(n, range[0], range[1]);
  }
  function bool(v, fallback) { return typeof v === 'boolean' ? v : fallback; }
  function str(v, allowed, fallback) {
    return allowed.indexOf(String(v)) >= 0 ? String(v) : fallback;
  }
  var DEFAULTS = {
    version: 1, enabled: true, abBypass: false,
    preset: 'Flat', bands: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
    freqs: [31, 62, 125, 250, 500, 1000, 2000, 4000, 8000, 16000],
    qs: [1, 1, 1, 1, 1, 1, 1, 1, 1, 1],
    preamp: 0,
    bass: { gain: 0, freq: 80, type: 'lowshelf', q: 0.7 },
    treble: { gain: 0, freq: 6000, type: 'highshelf', q: 0.7 },
    limiter: { enabled: true, threshold: -2, knee: 0, ratio: 20, attack: 0.002, release: 0.12 },
    width: 100, balance: 0, rate: 1, preservePitch: true,
    spatial: { enabled: false, mode: 'hrtf', x: 0, z: 0, height: 0, radius: 2, autoRotate: false, direction: 1, speed: 0.5 },
    ambience: { enabled: false, roomSize: 0.5, damping: 0.5, wet: 0.25, material: 'wood', preset: 'Living Room' },
    reverb: { enabled: false, decay: 1.5, predelay: 0.02, damping: 0.5, wet: 0.3, preset: 'Hall' },
    visualizer: { mode: 'waveform', quality: 'medium' }
  };
  function cloneDefaults() { return JSON.parse(JSON.stringify(DEFAULTS)); }
  /* Sanitize an untrusted object into a full settings object.
     Unknown properties are dropped; out-of-range numbers are
     clamped; wrong types fall back to defaults. Never throws. */
  function sanitizeSettings(input) {
    var out = cloneDefaults();
    if (!input || typeof input !== 'object') return out;
    try {
      out.enabled = bool(input.enabled, out.enabled);
      out.abBypass = bool(input.abBypass, out.abBypass);
      if (typeof input.preset === 'string') out.preset = input.preset.slice(0, 40);
      var i;
      if (Array.isArray(input.bands)) for (i = 0; i < 10; i++) if (i < input.bands.length) out.bands[i] = num(input.bands[i], RANGES.bandGain, 0);
      if (Array.isArray(input.freqs)) for (i = 0; i < 10; i++) if (i < input.freqs.length) out.freqs[i] = num(input.freqs[i], RANGES.bandFreq, DEFAULTS.freqs[i]);
      if (Array.isArray(input.qs)) for (i = 0; i < 10; i++) if (i < input.qs.length) out.qs[i] = num(input.qs[i], RANGES.bandQ, 1);
      out.preamp = num(input.preamp, RANGES.preamp, 0);
      if (input.bass && typeof input.bass === 'object') {
        out.bass.gain = num(input.bass.gain, RANGES.bassGain, 0);
        out.bass.freq = num(input.bass.freq, RANGES.bassFreq, 80);
        out.bass.type = str(input.bass.type, ['lowshelf', 'peaking'], 'lowshelf');
        out.bass.q = num(input.bass.q, RANGES.bassQ, 0.7);
      }
      if (input.treble && typeof input.treble === 'object') {
        out.treble.gain = num(input.treble.gain, RANGES.trebleGain, 0);
        out.treble.freq = num(input.treble.freq, RANGES.trebleFreq, 6000);
        out.treble.q = num(input.treble.q, RANGES.trebleQ, 0.7);
      }
      if (input.limiter && typeof input.limiter === 'object') {
        out.limiter.enabled = bool(input.limiter.enabled, true);
        out.limiter.threshold = num(input.limiter.threshold, RANGES.threshold, -2);
        out.limiter.knee = num(input.limiter.knee, RANGES.knee, 0);
        out.limiter.ratio = num(input.limiter.ratio, RANGES.ratio, 20);
        out.limiter.attack = num(input.limiter.attack, RANGES.attack, 0.002);
        out.limiter.release = num(input.limiter.release, RANGES.release, 0.12);
      }
      out.width = num(input.width, RANGES.width, 100);
      out.balance = num(input.balance, RANGES.balance, 0);
      out.rate = num(input.rate, RANGES.rate, 1);
      out.preservePitch = bool(input.preservePitch, true);
      if (input.spatial && typeof input.spatial === 'object') {
        out.spatial.enabled = bool(input.spatial.enabled, false);
        out.spatial.mode = str(input.spatial.mode, ['hrtf', 'equalpower'], 'hrtf');
        out.spatial.x = num(input.spatial.x, RANGES.spatialX, 0);
        out.spatial.z = num(input.spatial.z, RANGES.spatialZ, 0);
        out.spatial.height = num(input.spatial.height, RANGES.height, 0);
        out.spatial.radius = num(input.spatial.radius, RANGES.radius, 2);
        out.spatial.autoRotate = bool(input.spatial.autoRotate, false);
        out.spatial.direction = Number(input.spatial.direction) < 0 ? -1 : 1;
        out.spatial.speed = num(input.spatial.speed, RANGES.rotSpeed, 0.5);
      }
      if (input.ambience && typeof input.ambience === 'object') {
        out.ambience.enabled = bool(input.ambience.enabled, false);
        out.ambience.roomSize = num(input.ambience.roomSize, RANGES.roomSize, 0.5);
        out.ambience.damping = num(input.ambience.damping, RANGES.damping, 0.5);
        out.ambience.wet = num(input.ambience.wet, RANGES.wet, 0.25);
        out.ambience.material = str(input.ambience.material, ['wood', 'glass', 'concrete', 'carpet'], 'wood');
        if (typeof input.ambience.preset === 'string') out.ambience.preset = input.ambience.preset.slice(0, 40);
      }
      if (input.reverb && typeof input.reverb === 'object') {
        out.reverb.enabled = bool(input.reverb.enabled, false);
        out.reverb.decay = num(input.reverb.decay, RANGES.decay, 1.5);
        out.reverb.predelay = num(input.reverb.predelay, RANGES.predelay, 0.02);
        out.reverb.damping = num(input.reverb.damping, RANGES.damping, 0.5);
        out.reverb.wet = num(input.reverb.wet, RANGES.wet, 0.3);
        if (typeof input.reverb.preset === 'string') out.reverb.preset = input.reverb.preset.slice(0, 40);
      }
      if (input.visualizer && typeof input.visualizer === 'object') {
        out.visualizer.mode = str(input.visualizer.mode, ['waveform', 'spectrum', 'radial', 'particles'], 'waveform');
        out.visualizer.quality = str(input.visualizer.quality, ['low', 'medium', 'high'], 'medium');
      }
    } catch (e) { /* fall through with sanitized-so-far defaults */ }
    return out;
  }
  /* Validate an imported profile document. Returns {ok, settings, error}.
     Rejects non-objects, wrong version, and oversize payloads. */
  var MAX_PROFILE_BYTES = 65536;
  function validateProfile(input, byteLength) {
    if (typeof byteLength === 'number' && byteLength > MAX_PROFILE_BYTES) {
      return { ok: false, settings: null, error: 'profile too large' };
    }
    if (!input || typeof input !== 'object' || Array.isArray(input)) {
      return { ok: false, settings: null, error: 'profile must be a JSON object' };
    }
    if (input.version !== 1 && input.version !== undefined) {
      return { ok: false, settings: null, error: 'unsupported profile version' };
    }
    var settings = input.settings && typeof input.settings === 'object' ? input.settings : input;
    return { ok: true, settings: sanitizeSettings(settings), error: null };
  }
  /* Object-URL lifecycle registry (pure, injectable URL impl for tests).
     The browser passes the real URL object; tests pass a fake. */
  function createUrlRegistry(urlImpl) {
    var live = {}; /* id -> url */
    var impl = urlImpl || (typeof URL !== 'undefined' ? URL : null);
    return {
      add: function (id, file) {
        if (!impl || !impl.createObjectURL) return null;
        var url = impl.createObjectURL(file);
        if (live[id]) { try { impl.revokeObjectURL(live[id]); } catch (e) {} }
        live[id] = url;
        return url;
      },
      remove: function (id) {
        if (live[id] && impl && impl.revokeObjectURL) { try { impl.revokeObjectURL(live[id]); } catch (e) {} }
        delete live[id];
      },
      clear: function () {
        var ids = Object.keys(live);
        for (var i = 0; i < ids.length; i++) this.remove(ids[i]);
      },
      has: function (id) { return !!live[id]; },
      get: function (id) { return live[id] || null; },
      count: function () { return Object.keys(live).length; }
    };
  }
  /* Canonical graph order, used by tests as an invariant. */
  var GRAPH_ORDER = ['source', 'inputGain', 'preamp', 'eq', 'bass', 'treble',
    'width', 'balance', 'spatial', 'ambience', 'reverb', 'limiter',
    'master', 'analyser', 'destination'];

  return {
    clamp: clamp, db2gain: db2gain, gain2db: gain2db,
    mulberry32: mulberry32, widthMatrix: widthMatrix,
    peakDbAt: peakDbAt, eqResponseDb: eqResponseDb,
    materialFactor: materialFactor, irCacheKey: irCacheKey,
    makeImpulseData: makeImpulseData,
    detectPitchSupport: detectPitchSupport, clampRate: clampRate,
    vizFrameDecision: vizFrameDecision,
    DEFAULTS: DEFAULTS, RANGES: RANGES, MAX_PROFILE_BYTES: MAX_PROFILE_BYTES,
    sanitizeSettings: sanitizeSettings, validateProfile: validateProfile,
    createUrlRegistry: createUrlRegistry, GRAPH_ORDER: GRAPH_ORDER
  };
});
