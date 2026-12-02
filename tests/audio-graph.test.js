'use strict';
/* Audio-graph integration tests.
   These execute the real js/eq.js against a fake Web Audio
   implementation in a vm: nodes record every connection and every
   parameter target, so the assertions check actual graph behaviour
   (routing, width, dry/wet, limiter, A/B) — not source text.
   Honest limits: no real AudioContext, no audible output, no
   browser playback. Real playback, PWA install and AppImage
   remain unverified and are not claimed here. */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const root = path.join(__dirname, '..');
const DSP = require('../js/dsp.js');
const eqSource = fs.readFileSync(path.join(root, 'js', 'eq.js'), 'utf8');

class FakeParam {
  constructor(value) { this.value = value; this.targets = []; }
  setTargetAtTime(value) { this.targets.push(value); this.value = value; }
  setValueAtTime(value) { this.value = value; }
  lastTarget() { return this.targets[this.targets.length - 1]; }
}

let nodeId = 0;
class FakeNode {
  constructor(kind, ctx) {
    this.kind = kind;
    this.id = nodeId++;
    this.ctx = ctx;
    this.connections = [];
  }
  connect(dest, out = 0, input = 0) { this.connections.push({ dest, out, input }); return dest; }
  disconnect() { this.connections = []; }
}
function gainNode(ctx, value = 1) { const n = new FakeNode('gain', ctx); n.gain = new FakeParam(value); return n; }
function biquadNode(ctx) {
  const n = new FakeNode('biquad', ctx);
  n.type = 'peaking'; n.frequency = new FakeParam(1000); n.Q = new FakeParam(1); n.gain = new FakeParam(0);
  return n;
}
function analyserNode(ctx, fftSize) {
  const n = new FakeNode('analyser', ctx);
  n.fftSize = fftSize; n.frequencyBinCount = fftSize / 2; n.smoothingTimeConstant = 0;
  n.getByteTimeDomainData = (a) => a.fill(128);
  n.getByteFrequencyData = (a) => a.fill(0);
  return n;
}

function makeFakeContext(options = {}) {
  const created = {
    sources: [], gains: [], biquads: [], splitters: [], mergers: [],
    stereoPanners: [], panners: [], convolvers: [], delays: [], compressors: [],
    analysers: [], buffers: [],
  };
  let resumeCalls = 0;
  const ctx = {
    created, resumeCalls: 0, sampleRate: 48000, currentTime: 0,
    state: options.state || 'suspended',
    destination: new FakeNode('destination', null),
    resume() { resumeCalls++; ctx.resumeCalls = resumeCalls; return Promise.resolve(); },
    createMediaElementSource() {
      if (options.throwSource) throw new Error('createMediaElementSource failed');
      const n = new FakeNode('mediaSource', ctx); created.sources.push(n); return n;
    },
    createGain() {
      if (options.throwGainAt && created.gains.length + 1 === options.throwGainAt) throw new Error('createGain failed');
      const n = gainNode(ctx); created.gains.push(n); return n;
    },
    createBiquadFilter() { const n = biquadNode(ctx); created.biquads.push(n); return n; },
    createChannelSplitter(n) { const s = new FakeNode('splitter', ctx); s.channels = n; created.splitters.push(s); return s; },
    createChannelMerger(n) {
      const m = new FakeNode('merger', ctx); m.channels = n;
      /* Match the Web Audio spec: these ChannelMergerNode properties are fixed. */
      Object.defineProperty(m, 'channelCount', {
        configurable: true, get() { return 1; },
        set(value) { if (value !== 1) { const e = new Error('ChannelMergerNode channelCount is immutable'); e.name = 'InvalidStateError'; throw e; } },
      });
      Object.defineProperty(m, 'channelCountMode', {
        configurable: true, get() { return 'explicit'; },
        set(value) { if (value !== 'explicit') { const e = new Error('ChannelMergerNode channelCountMode is immutable'); e.name = 'InvalidStateError'; throw e; } },
      });
      created.mergers.push(m); return m;
    },
    createStereoPanner() { const n = new FakeNode('stereoPanner', ctx); n.pan = new FakeParam(0); created.stereoPanners.push(n); return n; },
    createPanner() {
      const n = new FakeNode('panner', ctx);
      n.positionX = new FakeParam(0); n.positionY = new FakeParam(0); n.positionZ = new FakeParam(0);
      n.setPosition = (x, y, z) => { n.positionX.value = x; n.positionY.value = y; n.positionZ.value = z; };
      created.panners.push(n); return n;
    },
    createConvolver() { const n = new FakeNode('convolver', ctx); n.buffer = null; created.convolvers.push(n); return n; },
    createDelay() { const n = new FakeNode('delay', ctx); n.delayTime = new FakeParam(0); created.delays.push(n); return n; },
    createDynamicsCompressor() {
      const n = new FakeNode('compressor', ctx);
      n.threshold = new FakeParam(0); n.knee = new FakeParam(0); n.ratio = new FakeParam(1);
      n.attack = new FakeParam(0); n.release = new FakeParam(0.25);
      created.compressors.push(n); return n;
    },
    createAnalyser() { const n = analyserNode(ctx, 2048); created.analysers.push(n); return n; },
    createBuffer(channels, length) {
      const b = { numberOfChannels: channels, length, sampleRate: 48000, channelsData: {}, copyToChannel(d, ch) { this.channelsData[ch] = d; } };
      created.buffers.push(b); return b;
    },
  };
  if (options.throwConstructor) {
    return { FakeAudioContext: class { constructor() { throw new Error('AudioContext failed'); } }, created, ctx: null };
  }
  return { FakeAudioContext: class extends Object { constructor() { return ctx; } }, created, ctx };
}

function loadEQ({ fakeAC = null, audioContextMissing = false } = {}) {
  const store = new Map();
  const sandbox = {
    SonoraDSP: DSP,
    localStorage: {
      getItem: (k) => (store.has(k) ? store.get(k) : null),
      setItem: (k, v) => store.set(k, String(v)),
      removeItem: (k) => store.delete(k),
    },
    document: {
      hidden: false,
      addEventListener: () => {},
      querySelector: () => null,
      querySelectorAll: () => [],
      createElement: () => ({ click: () => {}, setAttribute: () => {}, remove: () => {}, style: {} }),
      body: { appendChild: () => {} },
    },
    matchMedia: () => ({ matches: false, addEventListener: () => {} }),
    requestAnimationFrame: () => 0,
    cancelAnimationFrame: () => {},
    setTimeout, clearTimeout, Promise, Uint8Array, URL, JSON, Math, console,
  };
  sandbox.window = sandbox;
  sandbox.self = sandbox;
  if (!audioContextMissing) sandbox.AudioContext = fakeAC;
  vm.createContext(sandbox);
  vm.runInContext(eqSource, sandbox);
  return { EQ: sandbox.EQ, sandbox };
}

function hasConn(a, b, out, input) {
  return a.connections.some((c) => c.dest === b && (out === undefined || c.out === out) && (input === undefined || c.input === input));
}

/* Gain creation order in init(): input, preamp, widthIn, widthMid,
   widthSide, midL, midR, sideL, sideR, sideToL, sideToR, spatialDry,
   spatialWet, spatialJoin, ambDry, ambWet, ambJoin, revDry, revWet,
   revJoin, master. Verified against the mid/side constants below. */
function gainsOf(created) { return created.gains; }

test('init builds exactly one graph, resumes a suspended context, and exposes the analyser', () => {
  const { FakeAudioContext, created, ctx } = makeFakeContext();
  const { EQ } = loadEQ({ fakeAC: FakeAudioContext });
  const el = { playbackRate: 1, preservesPitch: true };
  EQ.init(el);
  assert.equal(EQ.ready, true);
  assert.equal(created.sources.length, 1, 'one MediaElementAudioSourceNode');
  assert.equal(ctx.resumeCalls, 1, 'suspended context is resumed');
  assert.equal(EQ.analyser, created.analysers.find((a) => a.fftSize === 2048), 'analyser is the 2048-point node');
  assert.equal(EQ.graphOrder.join(','), DSP.GRAPH_ORDER.join(','));
  // Second init for the same element must not build a second graph.
  EQ.init(el);
  assert.equal(created.sources.length, 1, 'no second graph on re-init');
});

test('ChannelMergerNode uses its spec-fixed channel properties without aborting audio init', () => {
  const { FakeAudioContext, created } = makeFakeContext();
  const { EQ } = loadEQ({ fakeAC: FakeAudioContext });
  EQ.init({ playbackRate: 1, preservesPitch: true });
  assert.equal(EQ.ready, true, 'the real immutable ChannelMergerNode properties must not abort graph creation');
  assert.equal(created.mergers.length, 1);
  assert.equal(created.mergers[0].channelCount, 1);
  assert.equal(created.mergers[0].channelCountMode, 'explicit');
});

test('if DSP graph construction fails after source creation, raw audio remains connected to output', () => {
  const { FakeAudioContext, created, ctx } = makeFakeContext({ throwGainAt: 1 });
  const { EQ } = loadEQ({ fakeAC: FakeAudioContext });
  EQ.init({ playbackRate: 1, preservesPitch: true });
  assert.equal(EQ.ready, false, 'failed DSP init is reported as not ready');
  assert.equal(created.sources.length, 1);
  assert.ok(hasConn(created.sources[0], ctx.destination), 'source falls back directly to destination');
  assert.equal(ctx.resumeCalls, 1, 'fallback context is resumed');
});

test('channel routing: single chain source to destination, meters are a tap only', () => {
  const { FakeAudioContext, created, ctx } = makeFakeContext();
  const { EQ } = loadEQ({ fakeAC: FakeAudioContext });
  EQ.init({ playbackRate: 1, preservesPitch: true });
  const g = gainsOf(created);
  const [input, pre] = [g[0], g[1]];
  const [src] = created.sources;
  const eqFilters = created.biquads.slice(0, 10);
  const [bass, treble] = created.biquads.slice(10, 12);
  const [widthIn] = [g[2]];
  const [splitter] = created.splitters;
  const [merger] = created.mergers;
  const [balance] = created.stereoPanners;
  const [spatialJoin, ambJoin, revJoin] = [g[13], g[16], g[19]];
  const [limiter] = created.compressors;
  const [master] = [g[20]];
  const analyser = created.analysers.find((a) => a.fftSize === 2048);
  const [meterL, meterR] = created.analysers.filter((a) => a.fftSize === 512);

  assert.ok(hasConn(src, input), 'source -> inputGain');
  assert.ok(hasConn(input, pre), 'inputGain -> preamp');
  let node = pre;
  for (const f of eqFilters) { assert.ok(hasConn(node, f)); node = f; }
  assert.ok(hasConn(node, bass) && hasConn(bass, treble), 'EQ -> bass -> treble');
  assert.ok(hasConn(treble, widthIn) && hasConn(widthIn, splitter), 'treble -> width -> splitter');
  assert.ok(hasConn(splitter, g[5], 0) && hasConn(splitter, g[6], 1), 'splitter outputs feed mid gains');
  assert.ok(hasConn(splitter, g[7], 0) && hasConn(splitter, g[8], 1), 'splitter outputs feed side gains');
  assert.ok(hasConn(g[5], g[3]) && hasConn(g[6], g[3]), 'mid gains feed the mid sum');
  assert.ok(hasConn(g[7], g[4]) && hasConn(g[8], g[4]), 'side gains feed the side sum');
  assert.ok(hasConn(g[3], merger, 0, 0) && hasConn(g[3], merger, 0, 1), 'mid feeds both merger inputs');
  assert.ok(hasConn(g[9], merger, 0, 0) && hasConn(g[10], merger, 0, 1), 'side feeds both merger inputs');
  assert.ok(hasConn(merger, balance), 'merger -> balance');
  assert.ok(hasConn(balance, g[11]) && hasConn(balance, created.panners[0]), 'balance -> spatial dry + panner');
  assert.ok(hasConn(g[12], spatialJoin), 'spatial wet -> join');
  assert.ok(hasConn(spatialJoin, g[14]) && hasConn(spatialJoin, created.convolvers[0]), 'spatial -> ambience dry + convolver');
  assert.ok(hasConn(ambJoin, g[17]) && hasConn(ambJoin, created.delays[0]), 'ambience -> reverb dry + pre-delay');
  assert.ok(hasConn(revJoin, limiter) && hasConn(limiter, master), 'reverb -> limiter -> master');
  assert.ok(hasConn(master, analyser) && hasConn(analyser, ctx.destination), 'master -> analyser -> destination');
  // Only the analyser may reach the destination.
  const toDest = [...created.sources, ...created.gains, ...created.biquads, ...created.analysers]
    .flatMap((n) => n.connections).filter((c) => c.dest === ctx.destination);
  assert.equal(toDest.length, 1, 'exactly one connection reaches the destination');
  assert.equal(meterL.connections.length, 0, 'meter L has no output path');
  assert.equal(meterR.connections.length, 0, 'meter R has no output path');
  assert.ok(hasConn(master, created.splitters[1]), 'master feeds the meter splitter');
});

test('EQ bands drive the ten peaking filters; disabling zeroes them', () => {
  const { FakeAudioContext, created } = makeFakeContext();
  const { EQ } = loadEQ({ fakeAC: FakeAudioContext });
  EQ.init({ playbackRate: 1, preservesPitch: true });
  const filters = created.biquads.slice(0, 10);
  EQ.setBand(0, 6);
  assert.equal(filters[0].gain.lastTarget(), 6);
  EQ.setBand(9, -3);
  assert.equal(filters[9].gain.lastTarget(), -3);
  assert.equal(filters[0].frequency.lastTarget(), 31, 'band 0 frequency is applied');
  EQ.setEnabled(false);
  assert.equal(filters[0].gain.lastTarget(), 0, 'disabled EQ zeroes band gains');
  EQ.setEnabled(true);
  assert.equal(filters[0].gain.lastTarget(), 6, 're-enabling restores band gains');
});

test('stereo width: 100% identity, 0% mono, 200% doubled side, with correct mid/side constants', () => {
  const { FakeAudioContext, created } = makeFakeContext();
  const { EQ } = loadEQ({ fakeAC: FakeAudioContext });
  EQ.init({ playbackRate: 1, preservesPitch: true });
  const g = gainsOf(created);
  assert.deepEqual([g[5].gain.value, g[6].gain.value, g[7].gain.value, g[8].gain.value], [0.5, 0.5, 0.5, -0.5]);
  const [sideToL, sideToR] = [g[9], g[10]];
  EQ.setWidth(100);
  assert.deepEqual([sideToL.gain.lastTarget(), sideToR.gain.lastTarget()], [1, -1]);
  EQ.setWidth(0);
  assert.ok(sideToL.gain.lastTarget() === 0);
  assert.ok(sideToR.gain.lastTarget() === 0, '-0 from -w is numerically zero');
  EQ.setWidth(200);
  assert.deepEqual([sideToL.gain.lastTarget(), sideToR.gain.lastTarget()], [2, -2]);
  // The same matrix, computed on real samples by the pure DSP module:
  assert.deepEqual(DSP.widthMatrix(1, 0, 100), { left: 1, right: 0 }, '100% is identity');
  assert.deepEqual(DSP.widthMatrix(1, 0, 0), { left: 0.5, right: 0.5 }, '0% is mono');
  assert.deepEqual(DSP.widthMatrix(0.7, 0.7, 200), { left: 0.7, right: 0.7 }, 'mono input unchanged at any width');
  assert.deepEqual(DSP.widthMatrix(1, 0, 200), { left: 1.5, right: -0.5 }, '200% doubles the side');
});

test('dry/wet mixing sums to unity for ambience, reverb and spatial', () => {
  const { FakeAudioContext, created } = makeFakeContext();
  const { EQ } = loadEQ({ fakeAC: FakeAudioContext });
  EQ.init({ playbackRate: 1, preservesPitch: true });
  const g = gainsOf(created);
  const [spatialDry, spatialWet, ambDry, ambWet, revDry, revWet] = [g[11], g[12], g[14], g[15], g[17], g[18]];
  EQ.setAmbience({ enabled: true, wet: 0.25 });
  assert.deepEqual([ambDry.gain.lastTarget(), ambWet.gain.lastTarget()], [0.75, 0.25]);
  EQ.setReverb({ enabled: true, wet: 0.3 });
  assert.deepEqual([revDry.gain.lastTarget(), revWet.gain.lastTarget()], [0.7, 0.3]);
  EQ.setSpatial({ enabled: true });
  assert.deepEqual([spatialDry.gain.lastTarget(), spatialWet.gain.lastTarget()], [0.35, 0.65]);
  EQ.setAmbience({ enabled: false });
  EQ.setReverb({ enabled: false });
  EQ.setSpatial({ enabled: false });
  assert.deepEqual([ambWet.gain.lastTarget(), revWet.gain.lastTarget(), spatialWet.gain.lastTarget()], [0, 0, 0]);
  assert.deepEqual([ambDry.gain.lastTarget(), revDry.gain.lastTarget(), spatialDry.gain.lastTarget()], [1, 1, 1]);
});

test('limiter configuration is applied, and transparent params replace it when disabled', () => {
  const { FakeAudioContext, created } = makeFakeContext();
  const { EQ } = loadEQ({ fakeAC: FakeAudioContext });
  EQ.init({ playbackRate: 1, preservesPitch: true });
  const [lim] = created.compressors;
  EQ.setLimiter({ enabled: true, threshold: -6, knee: 5, ratio: 12, attack: 0.01, release: 0.3 });
  assert.deepEqual(
    [lim.threshold.lastTarget(), lim.knee.lastTarget(), lim.ratio.lastTarget(), lim.attack.lastTarget(), lim.release.lastTarget()],
    [-6, 5, 12, 0.01, 0.3],
  );
  EQ.setLimiter({ enabled: false });
  assert.deepEqual(
    [lim.threshold.lastTarget(), lim.knee.lastTarget(), lim.ratio.lastTarget(), lim.attack.lastTarget(), lim.release.lastTarget()],
    [0, 0, 1, 0, 0.25],
    'disabled limiter is transparent, never disconnected',
  );
});

test('A/B bypass neutralises DSP but keeps the limiter for output safety', () => {
  const { FakeAudioContext, created } = makeFakeContext();
  const { EQ } = loadEQ({ fakeAC: FakeAudioContext });
  EQ.init({ playbackRate: 1, preservesPitch: true });
  const g = gainsOf(created);
  const filters = created.biquads.slice(0, 10);
  const [lim] = created.compressors;
  EQ.setBand(0, 6);
  EQ.setWidth(200);
  EQ.setBalance(50);
  EQ.setAmbience({ enabled: true, wet: 0.25 });
  EQ.setLimiter({ enabled: true, threshold: -6, ratio: 12 });
  EQ.setAB(true);
  assert.equal(filters[0].gain.lastTarget(), 0, 'bypass zeroes EQ gains');
  assert.equal(g[1].gain.lastTarget(), 1, 'bypass restores unity preamp');
  assert.deepEqual([g[9].gain.lastTarget(), g[10].gain.lastTarget()], [1, -1], 'bypass restores neutral width');
  assert.equal(g[14 + 1].gain.lastTarget(), 0, 'bypass closes the ambience wet path');
  assert.equal(lim.threshold.lastTarget(), -6, 'limiter is retained during bypass');
  assert.equal(lim.ratio.lastTarget(), 12);
  EQ.setAB(false);
  assert.equal(filters[0].gain.lastTarget(), 6, 'leaving bypass restores the curve');
  assert.equal(g[15].gain.lastTarget(), 0.25, 'leaving bypass restores the wet mix');
});

test('rate and pitch preservation are applied to the element', () => {
  const { FakeAudioContext } = makeFakeContext();
  const { EQ } = loadEQ({ fakeAC: FakeAudioContext });
  const el = { playbackRate: 1, preservesPitch: true };
  EQ.init(el);
  EQ.setRate(1.5);
  assert.equal(el.playbackRate, 1.5);
  assert.equal(el.preservesPitch, true);
  EQ.setPreservePitch(false);
  assert.equal(el.preservesPitch, false);
  assert.equal(EQ.getPitchSupport().supported, true);
  EQ.setRate(9);
  assert.equal(el.playbackRate, 2, 'rate is clamped to 2x');
});

test('graceful failure: no Web Audio, throwing source, or throwing context never breaks init', () => {
  const el = { playbackRate: 1 };
  const noAC = loadEQ({ audioContextMissing: true });
  assert.doesNotThrow(() => noAC.EQ.init(el));
  assert.equal(noAC.EQ.ready, false);
  assert.equal(noAC.EQ.analyser, null);

  const throwingSource = makeFakeContext({ throwSource: true });
  const srcEnv = loadEQ({ fakeAC: throwingSource.FakeAudioContext });
  assert.doesNotThrow(() => srcEnv.EQ.init(el));
  assert.equal(srcEnv.EQ.ready, false);

  const throwingCtx = makeFakeContext({ throwConstructor: true });
  const ctxEnv = loadEQ({ fakeAC: throwingCtx.FakeAudioContext });
  assert.doesNotThrow(() => ctxEnv.EQ.init(el));
  assert.equal(ctxEnv.EQ.ready, false);
  assert.equal(el.playbackRate, 1, 'element state is untouched by a failed init');
});

test('local-file object URLs: registry revokes exactly once, never decodes', () => {
  let created = 0;
  const revoked = [];
  let decodeCalls = 0;
  const fakeURL = {
    createObjectURL: (f) => { created++; return `blob:${f.name}`; },
    revokeObjectURL: (u) => { revoked.push(u); },
    decodeAudioData: () => { decodeCalls++; },
  };
  const reg = DSP.createUrlRegistry(fakeURL);
  const a = reg.add('a', { name: 'one.mp3' });
  const b = reg.add('a', { name: 'two.mp3' });
  assert.notEqual(a, b, 'replacing a file mints a new URL');
  assert.deepEqual(revoked, [a], 'replace revokes the old URL');
  // Simulating playLocal: the element takes the URL, nothing is decoded.
  const el = { src: '' };
  el.src = reg.get('a');
  assert.equal(el.src, b);
  reg.remove('a');
  assert.deepEqual(revoked, [a, b]);
  reg.add('x', { name: 'x.mp3' });
  reg.add('y', { name: 'y.mp3' });
  reg.clear();
  assert.equal(created, 4);
  assert.equal(revoked.length, 4, 'clear revokes every live URL exactly once');
  assert.equal(decodeCalls, 0, 'no whole-file decoding anywhere in the local-file path');
});
