'use strict';
/* SONORA DSP tests — pure helpers in js/dsp.js only. No DOM, no Web Audio. */
const test = require('node:test');
const assert = require('node:assert/strict');
const DSP = require('../js/dsp.js');

test('flat EQ response is identity (0 dB everywhere, preamp 0)', () => {
  const bands = [31, 62, 125, 250, 500, 1000, 2000, 4000, 8000, 16000]
    .map((freq) => ({ freq, q: 1, gain: 0 }));
  for (const f of [20, 100, 1000, 5000, 20000]) {
    assert.ok(Math.abs(DSP.eqResponseDb(bands, 0, f, 48000)) < 1e-9, `f=${f}`);
  }
});

test('preamp shifts the whole response by its dB value', () => {
  const bands = [{ freq: 1000, q: 1, gain: 0 }];
  assert.ok(Math.abs(DSP.eqResponseDb(bands, 6, 1000, 48000) - 6) < 1e-9);
  assert.ok(Math.abs(DSP.eqResponseDb(bands, -3, 100, 48000) + 3) < 1e-9);
});

test('EQ gain boosts at centre frequency and cuts symmetrically', () => {
  const atCentre = DSP.peakDbAt(6, 1000, 1, 1000, 48000);
  const cutCentre = DSP.peakDbAt(-6, 1000, 1, 1000, 48000);
  assert.ok(atCentre > 5.9 && atCentre < 6.1, `boost=${atCentre}`);
  assert.ok(cutCentre > -6.1 && cutCentre < -5.9, `cut=${cutCentre}`);
  const far = DSP.peakDbAt(6, 1000, 1, 16000, 48000);
  assert.ok(Math.abs(far) < 0.6, `far-field should be small, got ${far}`);
});

test('higher Q narrows the response', () => {
  const wide = DSP.peakDbAt(6, 1000, 0.5, 2000, 48000);
  const narrow = DSP.peakDbAt(6, 1000, 4, 2000, 48000);
  assert.ok(wide > narrow, `wide=${wide} narrow=${narrow}`);
});

test('db2gain / gain2db round-trip, no clipping gain invented', () => {
  assert.equal(DSP.db2gain(0), 1);
  assert.ok(Math.abs(DSP.db2gain(6) - 1.995262) < 1e-5);
  assert.ok(Math.abs(DSP.gain2db(2) - 6.0206) < 1e-3);
});

test('stereo width: 100% is identity, 0% is mono, >100% widens', () => {
  const id = DSP.widthMatrix(0.8, 0.2, 100);
  assert.ok(Math.abs(id.left - 0.8) < 1e-12 && Math.abs(id.right - 0.2) < 1e-12);
  const mono = DSP.widthMatrix(0.8, 0.2, 0);
  assert.ok(Math.abs(mono.left - mono.right) < 1e-12);
  assert.ok(Math.abs(mono.left - 0.5) < 1e-12, 'mono is the average');
  const wide = DSP.widthMatrix(0.8, 0.2, 200);
  const origDiff = Math.abs(0.8 - 0.2);
  assert.ok(Math.abs(wide.left - wide.right) > origDiff, 'side doubled');
  assert.ok(Math.abs(wide.left + wide.right - (0.8 + 0.2)) < 1e-12, 'no net gain change');
});

test('stereo width: mono input is unchanged at any width, no polarity flip', () => {
  for (const w of [0, 50, 100, 150, 200]) {
    const out = DSP.widthMatrix(0.5, 0.5, w);
    assert.ok(Math.abs(out.left - 0.5) < 1e-12 && Math.abs(out.right - 0.5) < 1e-12);
  }
  const out = DSP.widthMatrix(0.6, -0.2, 100);
  assert.ok(out.left > 0 && out.right < 0, 'polarity preserved at identity');
});

test('width is clamped to 0..200', () => {
  assert.deepEqual(DSP.widthMatrix(1, 0, 999), DSP.widthMatrix(1, 0, 200));
  assert.deepEqual(DSP.widthMatrix(1, 0, -5), DSP.widthMatrix(1, 0, 0));
});

test('impulse response is deterministic for identical params', () => {
  const params = { sampleRate: 8000, duration: 0.1, decay: 0.5, damping: 0.5, material: 'wood', seed: 42 };
  const a = DSP.makeImpulseData(params);
  const b = DSP.makeImpulseData(params);
  assert.equal(a.length, 800);
  assert.deepEqual(Array.from(a.left), Array.from(b.left));
  assert.deepEqual(Array.from(a.right), Array.from(b.right));
  const c = DSP.makeImpulseData({ ...params, seed: 43 });
  assert.notDeepEqual(Array.from(a.left), Array.from(c.left), 'different seed differs');
  assert.ok(Math.max(...Array.from(a.left).map(Math.abs)) <= 0.9 + 1e-9, 'peak normalised');
});

test('IR cache key is stable and distinguishes params', () => {
  const p = { duration: 1, decay: 1.5, damping: 0.5, material: 'wood', seed: 1, sampleRate: 48000 };
  assert.equal(DSP.irCacheKey(p), DSP.irCacheKey({ ...p }));
  assert.notEqual(DSP.irCacheKey(p), DSP.irCacheKey({ ...p, material: 'glass' }));
  assert.notEqual(DSP.irCacheKey(p), DSP.irCacheKey({ ...p, decay: 2 }));
});

test('profile validation: valid, version, oversize, malformed', () => {
  const ok = DSP.validateProfile({ version: 1, settings: { width: 120, rate: 1.25 } }, 100);
  assert.equal(ok.ok, true);
  assert.equal(ok.settings.width, 120);
  assert.equal(ok.settings.rate, 1.25);
  assert.equal(DSP.validateProfile({ version: 2, settings: {} }, 10).ok, false);
  assert.equal(DSP.validateProfile({ version: 1 }, DSP.MAX_PROFILE_BYTES + 1).ok, false);
  assert.equal(DSP.validateProfile(null, 10).ok, false);
  assert.equal(DSP.validateProfile([1, 2], 10).ok, false);
  assert.equal(DSP.validateProfile('nope', 10).ok, false);
});

test('sanitize drops unknown props, clamps ranges, keeps defaults on bad types', () => {
  const s = DSP.sanitizeSettings({
    width: 999, balance: -999, rate: 9, preamp: 'loud',
    evil: 'x', bass: { gain: 99, type: 'hacksaw', freq: 1 },
    spatial: { mode: 'bogus', x: 5 },
    visualizer: { mode: 'hologram', quality: 'ultra' },
    limiter: { threshold: -99, ratio: 0 },
  });
  assert.equal(s.width, 200);
  assert.equal(s.balance, -100);
  assert.equal(s.rate, 2);
  assert.equal(s.preamp, 0);
  assert.equal(s.evil, undefined);
  assert.equal(s.bass.gain, 18);
  assert.equal(s.bass.type, 'lowshelf');
  assert.equal(s.bass.freq, 30);
  assert.equal(s.spatial.mode, 'hrtf');
  assert.equal(s.spatial.x, 1);
  assert.equal(s.visualizer.mode, 'waveform');
  assert.equal(s.visualizer.quality, 'medium');
  assert.equal(s.limiter.threshold, -24);
  assert.equal(s.limiter.ratio, 1);
  /* Defaults are not mutated by sanitizing. */
  assert.equal(DSP.DEFAULTS.width, 100);
});

test('sanitize preserves A/B and limiter-enabled flags (engine neutralises, not data)', () => {
  const s = DSP.sanitizeSettings({ abBypass: true, limiter: { enabled: false }, bands: [5, 0, 0, 0, 0, 0, 0, 0, 0, 0] });
  assert.equal(s.abBypass, true);
  assert.equal(s.limiter.enabled, false);
  assert.equal(s.bands[0], 5);
});

test('pitch support detection: standard, webkit, moz, none', () => {
  assert.deepEqual(DSP.detectPitchSupport({ preservesPitch: true }), { supported: true, property: 'preservesPitch' });
  assert.deepEqual(DSP.detectPitchSupport({ webkitPreservesPitch: true }), { supported: true, property: 'webkitPreservesPitch' });
  assert.deepEqual(DSP.detectPitchSupport({ mozPreservesPitch: true }), { supported: true, property: 'mozPreservesPitch' });
  assert.deepEqual(DSP.detectPitchSupport({}), { supported: false, property: null });
  assert.deepEqual(DSP.detectPitchSupport(null), { supported: false, property: null });
  assert.equal(DSP.clampRate(0.1), 0.5);
  assert.equal(DSP.clampRate(3), 2);
  assert.equal(DSP.clampRate(1.25), 1.25);
});

test('object-URL registry: add/replace/remove/clear revoke exactly once each', () => {
  const revoked = [];
  const fake = {
    createObjectURL: (f) => 'blob:' + f.name,
    revokeObjectURL: (u) => { revoked.push(u); },
  };
  const reg = DSP.createUrlRegistry(fake);
  const u1 = reg.add('a', { name: 'one.mp3' });
  assert.equal(u1, 'blob:one.mp3');
  assert.equal(reg.count(), 1);
  const u2 = reg.add('a', { name: 'two.mp3' });
  assert.deepEqual(revoked, ['blob:one.mp3'], 'replace revokes the old URL');
  assert.equal(reg.get('a'), u2);
  reg.remove('a');
  assert.deepEqual(revoked, ['blob:one.mp3', 'blob:two.mp3']);
  assert.equal(reg.count(), 0);
  reg.add('x', { name: 'x.mp3' });
  reg.add('y', { name: 'y.mp3' });
  reg.clear();
  assert.equal(reg.count(), 0);
  assert.equal(revoked.length, 4);
  reg.remove('missing'); /* no throw, no revoke */
  assert.equal(revoked.length, 4);
});

test('graph order invariant matches the documented pipeline', () => {
  assert.deepEqual(DSP.GRAPH_ORDER, ['source', 'inputGain', 'preamp', 'eq', 'bass', 'treble',
    'width', 'balance', 'spatial', 'ambience', 'reverb', 'limiter',
    'master', 'analyser', 'destination']);
});

test('visualizer frame decision: animate only while playing and visible', () => {
  const d = DSP.vizFrameDecision;
  assert.equal(d({ playing: true, reducedMotion: false, hidden: false, drawn: false }), 'animate');
  assert.equal(d({ playing: true, reducedMotion: false, hidden: false, drawn: true }), 'animate');
  // Paused: one static frame if nothing drawn yet, then stop (last frame preserved).
  assert.equal(d({ playing: false, reducedMotion: false, hidden: false, drawn: false }), 'static');
  assert.equal(d({ playing: false, reducedMotion: false, hidden: false, drawn: true }), 'stop');
  // Reduced motion: same static-once/stop rule, even while playing.
  assert.equal(d({ playing: true, reducedMotion: true, hidden: false, drawn: false }), 'static');
  assert.equal(d({ playing: true, reducedMotion: true, hidden: false, drawn: true }), 'stop');
  // Hidden tab: never render, regardless of playback state.
  assert.equal(d({ playing: true, reducedMotion: false, hidden: true, drawn: false }), 'stop');
  assert.equal(d({ playing: false, reducedMotion: true, hidden: true, drawn: false }), 'stop');
  assert.equal(d({}), 'static', 'missing flags default to paused, not animating');
});
