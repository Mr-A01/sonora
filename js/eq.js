/* =========================================================
   SONORA — Audio Studio: one unified Web Audio engine
   Pipeline (single graph, single MediaElementAudioSource):
     MediaElementSource -> InputGain -> Preamp -> 10x BiquadFilter
       -> Bass -> Treble -> StereoWidth (Mid/Side) -> Balance
       -> Spatial (dry + PannerNode) -> Ambience (dry + Convolver)
       -> Reverb (pre-delay + Convolver) -> Limiter
       -> Master (unity; element volume stays the master)
       -> Analyser -> Destination
     Meter tap: Master -> ChannelSplitter -> 2x Analyser (no output).

   HTMLAudioElement playback is preserved: remote streams and
   local object URLs both go through the same <audio> element.
   If Web Audio init fails, plain element playback continues.
   No AudioWorklet: the graph is native nodes only (see docs).
   No second graph is ever created for the same element.

   window.EQ (back-compatible) plus the Audio Studio API:
     init, setBand, setPreamp, setPreset, setEnabled, getPreset,
     getBands, apply, serialize, restore, mount, toggle, isOpen,
     enabled/analyser/ready, onChange
     setBandFreq, setBandQ, setBass, setTreble, setWidth,
     setBalance, setRate, setPreservePitch, applyRate,
     setLimiter, setSpatial, setAmbience, setReverb, setAB,
     setVisualizer, getSettings, getMeters, profiles API,
     getPitchSupport, refreshPanel
   ========================================================= */
(function () {
'use strict';
var DSP = window.SonoraDSP || null;
var FREQS = [31, 62, 125, 250, 500, 1000, 2000, 4000, 8000, 16000];
var FLBL = ['31', '62', '125', '250', '500', '1k', '2k', '4k', '8k', '16k'];
var MIN_DB = -15, MAX_DB = 15, PRE_MIN = -12, PRE_MAX = 12;
var AUDIO_KEY = 'sonora-audio-v1';
var PROFILE_KEY = 'sonora-audio-profiles-v1';
var LEGACY_PRESET_KEY = 'sonora-eq-presets';
var PRESETS = {
  'Flat': [0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
  'Bass Boost': [7, 6, 4, 2, 0, 0, 0, 0, 0, 0],
  'Deep Bass': [12, 10, 7, 4, 2, 0, 0, 0, 0, 0],
  'Sub Bass': [14, 12, 9, 5, 2, 0, 0, 0, 0, 0],
  'Treble': [0, 0, 0, 0, 0, 0, 2, 4, 6, 7],
  'Bright': [0, 0, 0, 0, 0, 1, 3, 5, 7, 9],
  'Vocal': [-3, -2, 0, 2, 4, 4, 3, 1, 0, -1],
  'Rock': [5, 4, 2, 0, -1, -1, 0, 2, 4, 5],
  'Jazz': [-2, -1, 0, 1, 2, 2, 1, 0, -1, -2],
  'Electronic': [6, 5, 3, 1, 0, -1, 0, 2, 5, 6],
  'Loudness': [8, 7, 4, 0, -2, -1, 0, 3, 6, 8],
  'Vocal+': [-4, -3, -1, 3, 5, 5, 4, 2, 0, -2],
  'Night': [-6, -4, -2, 0, 1, 2, 2, 1, 0, -2]
};
var AMBIENCE_PRESETS = {
  'Small Room': { roomSize: 0.2, damping: 0.6, wet: 0.18, material: 'wood' },
  'Living Room': { roomSize: 0.5, damping: 0.5, wet: 0.25, material: 'wood' },
  'Studio': { roomSize: 0.35, damping: 0.7, wet: 0.2, material: 'carpet' },
  'Hall': { roomSize: 0.75, damping: 0.35, wet: 0.32, material: 'concrete' },
  'Cathedral': { roomSize: 0.95, damping: 0.25, wet: 0.38, material: 'concrete' },
  'Cave': { roomSize: 0.9, damping: 0.15, wet: 0.35, material: 'glass' }
};
var REVERB_PRESETS = {
  'Room': { decay: 0.6, predelay: 0.01, damping: 0.6, wet: 0.22 },
  'Hall': { decay: 1.5, predelay: 0.02, damping: 0.5, wet: 0.3 },
  'Plate': { decay: 1.1, predelay: 0.005, damping: 0.35, wet: 0.28 },
  'Cathedral': { decay: 3.5, predelay: 0.04, damping: 0.3, wet: 0.35 },
  'Cave': { decay: 5.0, predelay: 0.06, damping: 0.15, wet: 0.32 }
};
function clamp(v, a, b) { v = Number(v); if (!isFinite(v)) return a; return v < a ? a : (v > b ? b : v); }
function db2g(db) { return Math.pow(10, db / 20); }
function defaults() {
  if (DSP) return DSP.sanitizeSettings(null);
  return { version: 1, enabled: true, abBypass: false, preset: 'Flat',
    bands: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0], freqs: FREQS.slice(), qs: [1, 1, 1, 1, 1, 1, 1, 1, 1, 1],
    preamp: 0, bass: { gain: 0, freq: 80, type: 'lowshelf', q: 0.7 },
    treble: { gain: 0, freq: 6000, type: 'highshelf', q: 0.7 },
    limiter: { enabled: true, threshold: -2, knee: 0, ratio: 20, attack: 0.002, release: 0.12 },
    width: 100, balance: 0, rate: 1, preservePitch: true,
    spatial: { enabled: false, mode: 'hrtf', x: 0, z: 0, height: 0, radius: 2, autoRotate: false, direction: 1, speed: 0.5 },
    ambience: { enabled: false, roomSize: 0.5, damping: 0.5, wet: 0.25, material: 'wood', preset: 'Living Room' },
    reverb: { enabled: false, decay: 1.5, predelay: 0.02, damping: 0.5, wet: 0.3, preset: 'Hall' },
    visualizer: { mode: 'waveform', quality: 'medium' } };
}
var state = defaults();
var custom = {};
var profiles = {};
var restoredFromV1 = false;
var ctx = null, src = null, filters = [];
var inputGain = null, preNode = null, bassNode = null, trebleNode = null;
var widthIn = null, widthSplitter = null, widthMid = null, widthSide = null, sideToL = null, sideToR = null, widthMerger = null;
var balanceNode = null, spatialDry = null, spatialWet = null, panner = null, spatialJoin = null;
var ambDry = null, ambWet = null, ambConv = null, ambJoin = null;
var revDry = null, revWet = null, revDelay = null, revConv = null, revJoin = null;
var limiterNode = null, masterNode = null, analyserNode = null;
var meterSplitter = null, meterL = null, meterR = null;
var audioEl = null, ready = false, open = false, host = null;
var onChange = null;
var selectedBand = 0;
var saveT = null, irT = null;
var irCache = {}; var irOrder = [];
var meterSmooth = { l: 0, r: 0 };
var spatialRaf = 0, spatialAngle = 0, spatialLast = 0;
var reducedMotion = false;
try { reducedMotion = !!(window.matchMedia && matchMedia('(prefers-reduced-motion: reduce)').matches); } catch (e) {}

function loadCustom() { try { custom = JSON.parse(localStorage.getItem(LEGACY_PRESET_KEY) || '{}') || {}; } catch (e) { custom = {}; } }
function saveCustom() { try { localStorage.setItem(LEGACY_PRESET_KEY, JSON.stringify(custom)); } catch (e) {} }
function loadProfiles() { try { var d = JSON.parse(localStorage.getItem(PROFILE_KEY) || 'null'); profiles = (d && d.profiles && typeof d.profiles === 'object') ? d.profiles : {}; } catch (e) { profiles = {}; } }
function saveProfiles() { try { localStorage.setItem(PROFILE_KEY, JSON.stringify({ version: 1, profiles: profiles })); } catch (e) {} }
function loadAudioStore() {
  try {
    var d = JSON.parse(localStorage.getItem(AUDIO_KEY) || 'null');
    if (d && typeof d === 'object') {
      state = DSP ? DSP.sanitizeSettings(d.settings || d) : d;
      if (d.custom && typeof d.custom === 'object') { for (var k in d.custom) custom[k] = d.custom[k]; }
      restoredFromV1 = true;
    }
  } catch (e) { /* malformed store: keep safe defaults, never reset app state */ }
}
function persistAudio() {
  if (saveT) return;
  saveT = setTimeout(function () {
    saveT = null;
    try { localStorage.setItem(AUDIO_KEY, JSON.stringify({ version: 1, settings: state, custom: custom })); } catch (e) {}
  }, 150);
}
function notify() { persistAudio(); try { if (typeof onChange === 'function') onChange(); } catch (e) {} }
loadCustom(); loadProfiles(); loadAudioStore();

function smooth(param, value, tc) {
  if (!param) return;
  try { param.setTargetAtTime(value, ctx.currentTime, tc || 0.03); }
  catch (e) { try { param.value = value; } catch (e2) {} }
}
function dspActive() { return state.enabled && !state.abBypass; }

/* ---------- graph ---------- */
function init(el) {
  if (ready || !el) return;
  audioEl = el;
  var AC = window.AudioContext || window.webkitAudioContext;
  if (!AC) return;
  var outputConnected = false;
  try {
    ctx = new AC();
    try { src = ctx.createMediaElementSource(el); } catch (e) { src = null; }
    if (!src) { ctx = null; return; }
    var i, f;
    inputGain = ctx.createGain(); inputGain.gain.value = 1;
    preNode = ctx.createGain(); preNode.gain.value = 1;
    src.connect(inputGain); inputGain.connect(preNode);
    var node = preNode;
    for (i = 0; i < FREQS.length; i++) {
      f = ctx.createBiquadFilter();
      f.type = 'peaking'; f.frequency.value = state.freqs[i]; f.Q.value = state.qs[i]; f.gain.value = 0;
      filters.push(f); node.connect(f); node = f;
    }
    bassNode = ctx.createBiquadFilter();
    trebleNode = ctx.createBiquadFilter();
    node.connect(bassNode); bassNode.connect(trebleNode); node = trebleNode;
    /* Stereo width: force dual-mono up-mix before the splitter so a
       mono source cannot be mistaken for a silent right channel. */
    widthIn = ctx.createGain(); widthIn.channelCount = 2; widthIn.channelCountMode = 'explicit'; widthIn.channelInterpretation = 'speakers';
    widthSplitter = ctx.createChannelSplitter(2);
    widthMid = ctx.createGain(); widthSide = ctx.createGain();
    var midL = ctx.createGain(); midL.gain.value = 0.5;
    var midR = ctx.createGain(); midR.gain.value = 0.5;
    var sideL = ctx.createGain(); sideL.gain.value = 0.5;
    var sideR = ctx.createGain(); sideR.gain.value = -0.5;
    sideToL = ctx.createGain(); sideToR = ctx.createGain();
    /* ChannelMergerNode already has immutable channelCount=1 and
       channelCountMode='explicit'. Its two inputs become L/R outputs.
       Never assign those read-only-by-spec channel properties: Firefox
       and Chromium throw InvalidStateError and would abort the whole graph. */
    widthMerger = ctx.createChannelMerger(2);
    node.connect(widthIn); widthIn.connect(widthSplitter);
    widthSplitter.connect(midL, 0); midL.connect(widthMid);
    widthSplitter.connect(midR, 1); midR.connect(widthMid);
    widthSplitter.connect(sideL, 0); sideL.connect(widthSide);
    widthSplitter.connect(sideR, 1); sideR.connect(widthSide);
    widthMid.connect(widthMerger, 0, 0); widthMid.connect(widthMerger, 0, 1);
    widthSide.connect(sideToL); sideToL.connect(widthMerger, 0, 0);
    widthSide.connect(sideToR); sideToR.connect(widthMerger, 0, 1);
    node = widthMerger;
    balanceNode = (ctx.createStereoPanner) ? ctx.createStereoPanner() : ctx.createGain();
    node.connect(balanceNode); node = balanceNode;
    /* Spatial: dry path + PannerNode wet path, summed at spatialJoin. */
    spatialDry = ctx.createGain(); spatialWet = ctx.createGain();
    spatialJoin = ctx.createGain();
    panner = ctx.createPanner ? ctx.createPanner() : null;
    if (panner) {
      panner.panningModel = state.spatial.mode === 'equalpower' ? 'equalpower' : 'HRTF';
      panner.distanceModel = 'inverse'; panner.refDistance = 1; panner.maxDistance = 20; panner.rolloffFactor = 1;
      node.connect(spatialDry); spatialDry.connect(spatialJoin);
      node.connect(panner); panner.connect(spatialWet); spatialWet.connect(spatialJoin);
    } else {
      node.connect(spatialDry); spatialDry.connect(spatialJoin);
      spatialWet.gain.value = 0;
    }
    node = spatialJoin;
    /* Ambience: dry + convolver. */
    ambDry = ctx.createGain(); ambWet = ctx.createGain(); ambConv = ctx.createConvolver(); ambJoin = ctx.createGain();
    node.connect(ambDry); ambDry.connect(ambJoin);
    node.connect(ambConv); ambConv.connect(ambWet); ambWet.connect(ambJoin);
    node = ambJoin;
    /* Reverb: dry + (pre-delay -> convolver). */
    revDry = ctx.createGain(); revWet = ctx.createGain();
    revDelay = ctx.createDelay(0.5); revConv = ctx.createConvolver(); revJoin = ctx.createGain();
    node.connect(revDry); revDry.connect(revJoin);
    node.connect(revDelay); revDelay.connect(revConv); revConv.connect(revWet); revWet.connect(revJoin);
    node = revJoin;
    limiterNode = ctx.createDynamicsCompressor();
    masterNode = ctx.createGain(); masterNode.gain.value = 1; /* unity: element volume is the master */
    analyserNode = ctx.createAnalyser(); analyserNode.fftSize = 2048; analyserNode.smoothingTimeConstant = 0.75;
    node.connect(limiterNode); limiterNode.connect(masterNode);
    masterNode.connect(analyserNode); analyserNode.connect(ctx.destination);
    outputConnected = true;
    meterSplitter = ctx.createChannelSplitter(2);
    meterL = ctx.createAnalyser(); meterL.fftSize = 512;
    meterR = ctx.createAnalyser(); meterR.fftSize = 512;
    masterNode.connect(meterSplitter);
    meterSplitter.connect(meterL, 0); meterSplitter.connect(meterR, 1);
    ready = true;
    if (ctx.state === 'suspended' && ctx.resume) ctx.resume().catch(function () {});
    applyNodes();
    applyRate();
    scheduleIR('ambience'); scheduleIR('reverb');
    updateSpatialPosition();
  } catch (e) {
    ready = false;
    /* Creating the media-element source disconnects the element's native output.
       If any later DSP node fails to initialize, preserve audible playback
       by routing the source straight to the AudioContext destination. */
    try {
      if (src && ctx && ctx.destination && !outputConnected) {
        src.connect(ctx.destination);
        if (ctx.state === 'suspended' && ctx.resume) ctx.resume().catch(function () {});
      }
    } catch (fallbackError) {
      try { console.error('[SONORA] Audio Studio init and direct-output fallback failed.', e, fallbackError); } catch (logError) {}
    }
    try { console.error('[SONORA] Audio Studio initialization failed; using direct audio output.', e); } catch (logError2) {}
  }
}
function applyNodes() {
  if (!ready) return;
  var on = dspActive(), i;
  for (i = 0; i < filters.length; i++) {
    smooth(filters[i].gain, on ? state.bands[i] : 0, 0.02);
    try { filters[i].frequency.setTargetAtTime(state.freqs[i], ctx.currentTime, 0.03); } catch (e) { filters[i].frequency.value = state.freqs[i]; }
    try { filters[i].Q.setTargetAtTime(state.qs[i], ctx.currentTime, 0.03); } catch (e) { filters[i].Q.value = state.qs[i]; }
  }
  smooth(preNode.gain, state.enabled && !state.abBypass ? db2g(state.preamp) : 1, 0.02);
  try { bassNode.type = state.bass.type; } catch (e) {}
  smooth(bassNode.gain, on ? state.bass.gain : 0, 0.03);
  try { bassNode.frequency.setTargetAtTime(state.bass.freq, ctx.currentTime, 0.03); } catch (e) { bassNode.frequency.value = state.bass.freq; }
  try { bassNode.Q.setTargetAtTime(state.bass.q, ctx.currentTime, 0.03); } catch (e) { bassNode.Q.value = state.bass.q; }
  smooth(trebleNode.gain, on ? state.treble.gain : 0, 0.03);
  try { trebleNode.frequency.setTargetAtTime(state.treble.freq, ctx.currentTime, 0.03); } catch (e) { trebleNode.frequency.value = state.treble.freq; }
  try { trebleNode.Q.setTargetAtTime(state.treble.q, ctx.currentTime, 0.03); } catch (e) { trebleNode.Q.value = state.treble.q; }
  var w = on ? clamp(state.width, 0, 200) / 100 : 1;
  smooth(sideToL.gain, w, 0.03); smooth(sideToR.gain, -w, 0.03);
  if (balanceNode && balanceNode.pan) smooth(balanceNode.pan, on ? clamp(state.balance, -100, 100) / 100 : 0, 0.03);
  /* Spatial dry/wet: enabled -> mostly wet, disabled -> dry only. */
  var spOn = on && state.spatial.enabled && !!panner;
  smooth(spatialDry.gain, spOn ? 0.35 : 1, 0.04);
  smooth(spatialWet.gain, spOn ? 0.65 : 0, 0.04);
  if (panner) { try { panner.panningModel = state.spatial.mode === 'equalpower' ? 'equalpower' : 'HRTF'; } catch (e) {} }
  /* Ambience / reverb dry/wet: no net gain (dry + wet <= 1). */
  var ambOn = on && state.ambience.enabled;
  smooth(ambDry.gain, ambOn ? 1 - state.ambience.wet : 1, 0.04);
  smooth(ambWet.gain, ambOn ? state.ambience.wet : 0, 0.04);
  var revOn = on && state.reverb.enabled;
  smooth(revDry.gain, revOn ? 1 - state.reverb.wet : 1, 0.04);
  smooth(revWet.gain, revOn ? state.reverb.wet : 0, 0.04);
  try { revDelay.delayTime.setTargetAtTime(clamp(state.reverb.predelay, 0, 0.2), ctx.currentTime, 0.03); } catch (e) {}
  /* Limiter: retained during A/B bypass for output safety. Disabled
     means transparent params (ratio 1, threshold 0), no reconnect. */
  if (limiterNode) {
    var lim = state.limiter;
    try {
      if (lim.enabled) {
        limiterNode.threshold.setTargetAtTime(lim.threshold, ctx.currentTime, 0.03);
        limiterNode.knee.setTargetAtTime(lim.knee, ctx.currentTime, 0.03);
        limiterNode.ratio.setTargetAtTime(lim.ratio, ctx.currentTime, 0.03);
        limiterNode.attack.setTargetAtTime(lim.attack, ctx.currentTime, 0.03);
        limiterNode.release.setTargetAtTime(lim.release, ctx.currentTime, 0.03);
      } else {
        limiterNode.threshold.setTargetAtTime(0, ctx.currentTime, 0.03);
        limiterNode.knee.setTargetAtTime(0, ctx.currentTime, 0.03);
        limiterNode.ratio.setTargetAtTime(1, ctx.currentTime, 0.03);
        limiterNode.attack.setTargetAtTime(0, ctx.currentTime, 0.03);
        limiterNode.release.setTargetAtTime(0.25, ctx.currentTime, 0.03);
      }
    } catch (e) {}
  }
  if (state.spatial.autoRotate && state.spatial.enabled && !reducedMotion) startSpatialLoop(); else stopSpatialLoop();
  refreshUI();
}
/* ---------- impulse responses (seeded, cached, debounced) ---------- */
function irParams(kind) {
  if (kind === 'reverb') {
    return { duration: state.reverb.decay, decay: state.reverb.decay, damping: state.reverb.damping, material: 'wood', seed: 987, sampleRate: ctx ? ctx.sampleRate : 48000 };
  }
  return { duration: 0.3 + state.ambience.roomSize * 2.2, decay: 0.4 + state.ambience.roomSize * 2, damping: state.ambience.damping, material: state.ambience.material, seed: 1234, sampleRate: ctx ? ctx.sampleRate : 48000 };
}
function buildIR(kind) {
  if (!ready || !DSP) return;
  var params = irParams(kind);
  var key = DSP.irCacheKey(params);
  var buf = irCache[key];
  if (!buf) {
    var data = DSP.makeImpulseData(params);
    buf = ctx.createBuffer(2, data.length, ctx.sampleRate);
    buf.copyToChannel(data.left, 0); buf.copyToChannel(data.right, 1);
    irCache[key] = buf; irOrder.push(key);
    while (irOrder.length > 6) { var old = irOrder.shift(); delete irCache[old]; }
  }
  if (kind === 'reverb') { try { revConv.buffer = buf; } catch (e) {} }
  else { try { ambConv.buffer = buf; } catch (e) {} }
}
function scheduleIR(kind) {
  if (!ready) return;
  if (irT) clearTimeout(irT);
  irT = setTimeout(function () { irT = null; buildIR('ambience'); buildIR('reverb'); }, 160);
}
/* ---------- spatial position / rotation ---------- */
function spatialPosition() {
  var r = state.spatial.radius;
  return { x: state.spatial.x * r, y: state.spatial.height, z: -state.spatial.z * r };
}
function updateSpatialPosition() {
  if (!ready || !panner) return;
  var p = spatialPosition();
  try {
    if (panner.positionX) {
      panner.positionX.setTargetAtTime(p.x, ctx.currentTime, 0.05);
      panner.positionY.setTargetAtTime(p.y, ctx.currentTime, 0.05);
      panner.positionZ.setTargetAtTime(p.z, ctx.currentTime, 0.05);
    } else if (panner.setPosition) { panner.setPosition(p.x, p.y, p.z); }
  } catch (e) {}
}
function startSpatialLoop() {
  if (spatialRaf || reducedMotion) return;
  spatialLast = 0;
  function frame(ts) {
    spatialRaf = 0;
    if (!state.spatial.enabled || !state.spatial.autoRotate) return;
    if (document.hidden) { spatialRaf = requestAnimationFrame(frame); return; }
    if (!spatialLast) spatialLast = ts;
    var dt = Math.min(0.1, (ts - spatialLast) / 1000); spatialLast = ts;
    spatialAngle += state.spatial.direction * state.spatial.speed * dt;
    state.spatial.x = clamp(Math.cos(spatialAngle), -1, 1);
    state.spatial.z = clamp(Math.sin(spatialAngle), -1, 1);
    updateSpatialPosition();
    refreshSpatialPad();
    spatialRaf = requestAnimationFrame(frame);
  }
  spatialRaf = requestAnimationFrame(frame);
}
function stopSpatialLoop() { if (spatialRaf) cancelAnimationFrame(spatialRaf); spatialRaf = 0; }
function refreshSpatialPad() {
  if (!host) return;
  var dot = host.querySelector('#spatialDot'); if (!dot) return;
  dot.style.left = ((state.spatial.x + 1) / 2 * 100) + '%';
  dot.style.top = ((1 - (state.spatial.z + 1) / 2) * 100) + '%';
}
/* ---------- playback rate / pitch ---------- */
function pitchSupport() {
  if (DSP) return DSP.detectPitchSupport(audioEl || {});
  return { supported: !!(audioEl && ('preservesPitch' in audioEl)), property: 'preservesPitch' };
}
function applyRate() {
  if (!audioEl) return;
  try { audioEl.playbackRate = DSP ? DSP.clampRate(state.rate) : clamp(state.rate, 0.5, 2); } catch (e) {}
  var det = pitchSupport();
  if (det.supported && det.property) { try { audioEl[det.property] = !!state.preservePitch; } catch (e) {} }
}
/* ---------- control API (back-compatible) ---------- */
function arrEq(a) { if (!a || a.length !== 10) return false; for (var i = 0; i < 10; i++) if (Math.abs(a[i] - state.bands[i]) > 0.001) return false; return true; }
function matchPreset() {
  var k;
  for (k in PRESETS) if (arrEq(PRESETS[k])) return k;
  for (k in custom) if (custom[k] && arrEq(custom[k].bands) && (custom[k].preamp || 0) === state.preamp) return k;
  return 'Custom';
}
function setBand(i, gainDb) {
  if (i < 0 || i > 9) return;
  state.bands[i] = clamp(+gainDb || 0, MIN_DB, MAX_DB);
  state.preset = matchPreset();
  applyNodes(); refreshUI(); notify();
}
function setBandFreq(i, freq) { if (i < 0 || i > 9) return; state.freqs[i] = clamp(+freq || FREQS[i], 20, 20000); applyNodes(); refreshUI(); notify(); }
function setBandQ(i, q) { if (i < 0 || i > 9) return; state.qs[i] = clamp(+q || 1, 0.3, 8); applyNodes(); refreshUI(); notify(); }
function setPreamp(db) { state.preamp = clamp(+db || 0, PRE_MIN, PRE_MAX); state.preset = matchPreset(); applyNodes(); refreshUI(); notify(); }
function setPreset(name) {
  var p = PRESETS[name] || custom[name];
  if (!p) return;
  var bands = Object.prototype.toString.call(p) === '[object Array]' ? p : p.bands;
  if (!bands || bands.length !== 10) return;
  for (var i = 0; i < 10; i++) state.bands[i] = clamp(+bands[i] || 0, MIN_DB, MAX_DB);
  state.preamp = clamp(p.bands ? (+p.preamp || 0) : 0, PRE_MIN, PRE_MAX);
  state.preset = name;
  applyNodes(); refreshUI(); notify();
}
function setEnabled(b) { state.enabled = !!b; applyNodes(); refreshUI(); notify(); }
function saveAsPreset() {
  var name = window.prompt('Save preset as:', 'My Curve');
  if (!name) return;
  name = String(name).slice(0, 40);
  custom[name] = { bands: state.bands.slice(), preamp: state.preamp };
  state.preset = name;
  saveCustom(); persistAudio();
  if (open && host) host.innerHTML = panelHTML();
  notify();
}
function restore(o) {
  if (!o) return;
  var incoming = null;
  if (o.settings && typeof o.settings === 'object') incoming = o.settings;
  else if (typeof o.enabled !== 'undefined' || o.bands || typeof o.preamp !== 'undefined') incoming = o;
  if (incoming) {
    var merged = DSP ? DSP.sanitizeSettings(incoming) : incoming;
    /* If this store was already restored from sonora-audio-v1, a stale
       sonora-state-v2 eq snapshot must not clobber newer DSP values:
       only merge EQ fields + custom presets from the legacy snapshot. */
    if (restoredFromV1 && o !== state) {
      if (Array.isArray(incoming.bands)) { /* legacy snapshot: keep v1 DSP, adopt only if v1 was defaults-only */ }
    } else {
      state = merged;
    }
    if (incoming.custom) { for (var k in incoming.custom) if (!custom[k]) custom[k] = incoming.custom[k]; }
  }
  if (o.custom) { for (var k2 in o.custom) if (!custom[k2]) custom[k2] = o.custom[k2]; }
  if (typeof o.enabled === 'boolean' && !restoredFromV1) state.enabled = o.enabled;
  if (o.bands && o.bands.length === 10 && !restoredFromV1) { for (var i = 0; i < 10; i++) state.bands[i] = clamp(+o.bands[i] || 0, MIN_DB, MAX_DB); }
  if (typeof o.preamp === 'number' && !restoredFromV1) state.preamp = clamp(o.preamp, PRE_MIN, PRE_MAX);
  if (o.preset && !restoredFromV1) state.preset = o.preset;
  applyNodes(); applyRate();
  if (open && host) host.innerHTML = panelHTML();
  persistAudio();
}
function setBass(patch) { if (patch && typeof patch === 'object') { if (typeof patch.gain !== 'undefined') state.bass.gain = clamp(+patch.gain || 0, -12, 18); if (typeof patch.freq !== 'undefined') state.bass.freq = clamp(+patch.freq || 80, 30, 250); if (patch.type) state.bass.type = patch.type === 'peaking' ? 'peaking' : 'lowshelf'; if (typeof patch.q !== 'undefined') state.bass.q = clamp(+patch.q || 0.7, 0.3, 4); } applyNodes(); refreshUI(); notify(); }
function setTreble(patch) { if (patch && typeof patch === 'object') { if (typeof patch.gain !== 'undefined') state.treble.gain = clamp(+patch.gain || 0, -12, 18); if (typeof patch.freq !== 'undefined') state.treble.freq = clamp(+patch.freq || 6000, 2000, 12000); if (typeof patch.q !== 'undefined') state.treble.q = clamp(+patch.q || 0.7, 0.3, 4); } applyNodes(); refreshUI(); notify(); }
function setWidth(v) { var n = Number(v); state.width = isFinite(n) ? clamp(n, 0, 200) : 100; applyNodes(); refreshUI(); notify(); }
function setBalance(v) { state.balance = clamp(+v || 0, -100, 100); applyNodes(); refreshUI(); notify(); }
function setRate(v) { state.rate = clamp(+v || 1, 0.5, 2); applyRate(); refreshUI(); notify(); }
function setPreservePitch(b) { state.preservePitch = !!b; applyRate(); refreshUI(); notify(); }
function setLimiter(patch) { if (patch && typeof patch === 'object') { var l = state.limiter; if (typeof patch.enabled !== 'undefined') l.enabled = !!patch.enabled; if (typeof patch.threshold !== 'undefined') l.threshold = clamp(+patch.threshold, -24, 0); if (typeof patch.knee !== 'undefined') l.knee = clamp(+patch.knee, 0, 30); if (typeof patch.ratio !== 'undefined') l.ratio = clamp(+patch.ratio, 1, 20); if (typeof patch.attack !== 'undefined') l.attack = clamp(+patch.attack, 0, 0.1); if (typeof patch.release !== 'undefined') l.release = clamp(+patch.release, 0.02, 1); } applyNodes(); refreshUI(); notify(); }
function setSpatial(patch) { if (patch && typeof patch === 'object') { var s = state.spatial; if (typeof patch.enabled !== 'undefined') s.enabled = !!patch.enabled; if (patch.mode) s.mode = patch.mode === 'equalpower' ? 'equalpower' : 'hrtf'; if (typeof patch.x !== 'undefined') s.x = clamp(+patch.x, -1, 1); if (typeof patch.z !== 'undefined') s.z = clamp(+patch.z, -1, 1); if (typeof patch.height !== 'undefined') s.height = clamp(+patch.height, -3, 3); if (typeof patch.radius !== 'undefined') s.radius = clamp(+patch.radius, 0.5, 10); if (typeof patch.autoRotate !== 'undefined') s.autoRotate = !!patch.autoRotate && !reducedMotion; if (typeof patch.direction !== 'undefined') s.direction = (+patch.direction) < 0 ? -1 : 1; if (typeof patch.speed !== 'undefined') s.speed = clamp(+patch.speed, 0.05, 2); } applyNodes(); updateSpatialPosition(); refreshUI(); notify(); }
function setAmbience(patch) { if (patch && typeof patch === 'object') { var a = state.ambience; if (typeof patch.enabled !== 'undefined') a.enabled = !!patch.enabled; if (patch.preset && AMBIENCE_PRESETS[patch.preset]) { var pr = AMBIENCE_PRESETS[patch.preset]; a.preset = patch.preset; a.roomSize = pr.roomSize; a.damping = pr.damping; a.wet = pr.wet; a.material = pr.material; } if (typeof patch.roomSize !== 'undefined') a.roomSize = clamp(+patch.roomSize, 0, 1); if (typeof patch.damping !== 'undefined') a.damping = clamp(+patch.damping, 0, 1); if (typeof patch.wet !== 'undefined') a.wet = clamp(+patch.wet, 0, 1); if (patch.material) a.material = ['wood', 'glass', 'concrete', 'carpet'].indexOf(patch.material) >= 0 ? patch.material : a.material; } applyNodes(); scheduleIR('ambience'); refreshUI(); notify(); }
function setReverb(patch) { if (patch && typeof patch === 'object') { var r = state.reverb; if (typeof patch.enabled !== 'undefined') r.enabled = !!patch.enabled; if (patch.preset && REVERB_PRESETS[patch.preset]) { var pr2 = REVERB_PRESETS[patch.preset]; r.preset = patch.preset; r.decay = pr2.decay; r.predelay = pr2.predelay; r.damping = pr2.damping; r.wet = pr2.wet; } if (typeof patch.decay !== 'undefined') r.decay = clamp(+patch.decay, 0.2, 8); if (typeof patch.predelay !== 'undefined') r.predelay = clamp(+patch.predelay, 0, 0.2); if (typeof patch.damping !== 'undefined') r.damping = clamp(+patch.damping, 0, 1); if (typeof patch.wet !== 'undefined') r.wet = clamp(+patch.wet, 0, 1); } applyNodes(); scheduleIR('reverb'); refreshUI(); notify(); }
function setAB(b) { state.abBypass = !!b; applyNodes(); refreshUI(); notify(); }
function setVisualizer(patch) { if (patch && typeof patch === 'object') { if (patch.mode) state.visualizer.mode = ['waveform', 'spectrum', 'radial', 'particles'].indexOf(patch.mode) >= 0 ? patch.mode : state.visualizer.mode; if (patch.quality) state.visualizer.quality = ['low', 'medium', 'high'].indexOf(patch.quality) >= 0 ? patch.quality : state.visualizer.quality; } refreshUI(); notify(); }
function restoreDefaults() {
  var keepCustom = custom;
  state = defaults(); custom = keepCustom;
  applyNodes(); applyRate();
  if (open && host) host.innerHTML = panelHTML();
  notify();
}
/* ---------- profiles ---------- */
function listProfiles() { return Object.keys(profiles); }
function saveProfile(name) {
  name = String(name || '').trim().slice(0, 40);
  if (!name) return { ok: false, error: 'profile name required' };
  profiles[name] = JSON.parse(JSON.stringify(state));
  saveProfiles(); notify();
  return { ok: true, name: name };
}
function loadProfile(name) {
  var p = profiles[String(name)];
  if (!p) return { ok: false, error: 'profile not found' };
  state = DSP ? DSP.sanitizeSettings(p) : JSON.parse(JSON.stringify(p));
  applyNodes(); applyRate();
  if (open && host) host.innerHTML = panelHTML();
  notify();
  return { ok: true, name: String(name) };
}
function deleteProfile(name) { name = String(name); if (!profiles[name]) return { ok: false, error: 'profile not found' }; delete profiles[name]; saveProfiles(); notify(); return { ok: true }; }
function exportProfiles() { return JSON.stringify({ version: 1, exportedAt: new Date().toISOString(), profiles: profiles }, null, 2); }
function importProfilesText(text) {
  if (typeof text !== 'string' || text.length > 65536) return { ok: false, error: 'profile file too large (64 KB max)' };
  var doc;
  try { doc = JSON.parse(text); } catch (e) { return { ok: false, error: 'invalid JSON' }; }
  if (!doc || typeof doc !== 'object') return { ok: false, error: 'profile must be a JSON object' };
  var incoming = doc.profiles && typeof doc.profiles === 'object' ? doc.profiles : doc;
  var names = Object.keys(incoming), applied = 0;
  for (var i = 0; i < names.length; i++) {
    var n = String(names[i]).slice(0, 40);
    var res = DSP ? DSP.validateProfile(incoming[names[i]], 0) : { ok: true, settings: incoming[names[i]] };
    if (!res.ok) return { ok: false, error: 'invalid profile "' + n + '": ' + res.error };
    profiles[n] = res.settings; applied++;
  }
  if (!applied) return { ok: false, error: 'no profiles found' };
  saveProfiles(); notify();
  return { ok: true, applied: applied };
}
function getMeters() {
  function level(an, prev) {
    if (!an) return prev;
    try {
      var buf = new Uint8Array(an.fftSize);
      an.getByteTimeDomainData(buf);
      var peak = 0; for (var i = 0; i < buf.length; i++) { var v = Math.abs(buf[i] - 128) / 128; if (v > peak) peak = v; }
      return Math.min(1, prev * 0.7 + peak * 0.3);
    } catch (e) { return prev; }
  }
  meterSmooth.l = level(meterL, meterSmooth.l);
  meterSmooth.r = level(meterR, meterSmooth.r);
  return { l: meterSmooth.l, r: meterSmooth.r };
}
function paintMeters() {
  if (!host) return;
  var m = getMeters();
  var l = host.querySelector('#meterL i'), r = host.querySelector('#meterR i');
  if (l) l.style.width = Math.round(m.l * 100) + '%';
  if (r) r.style.width = Math.round(m.r * 100) + '%';
}
/* ---------- response curve ---------- */
function peakDbAt(gainDb, f0, Q, f, fs) {
  if (DSP) return DSP.peakDbAt(gainDb, f0, Q, f, fs);
  return 0;
}
function curvePoints() {
  var W = 600, H = 120, N = 120, pts = [], i, b;
  var fs = ctx ? ctx.sampleRate : 48000;
  var bands = dspActive() ? state.bands : [0, 0, 0, 0, 0, 0, 0, 0, 0, 0];
  var pre = dspActive() ? state.preamp : 0;
  var useLive = ready && filters.length === 10;
  var freqArr = null, mags = null;
  if (useLive) {
    try {
      freqArr = new Float32Array(N + 1);
      for (i = 0; i <= N; i++) freqArr[i] = 20 * Math.pow(1000, i / N);
      mags = [];
      for (b = 0; b < 10; b++) {
        var mag = new Float32Array(N + 1), ph = new Float32Array(N + 1);
        filters[b].getFrequencyResponse(freqArr, mag, ph);
        mags.push(mag);
      }
    } catch (e) { useLive = false; }
  }
  for (i = 0; i <= N; i++) {
    var f = 20 * Math.pow(1000, i / N);
    var db = pre;
    if (useLive) { for (b = 0; b < 10; b++) { var m = mags[b][i]; if (m > 0) db += 20 * Math.log(m) / Math.LN10; } }
    else { for (b = 0; b < 10; b++) if (bands[b]) db += peakDbAt(bands[b], state.freqs[b], state.qs[b], f, fs); }
    var x = (i / N * W).toFixed(1);
    var y = (H / 2 - clamp(db, -18, 18) / 18 * (H / 2 - 3)).toFixed(1);
    pts.push(x + ',' + y);
  }
  return pts.join(' ');
}
/* ---------- panel UI ---------- */
function esc(s) { return String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/"/g, '&quot;'); }
function fmtDb(v) { v = Math.round(v * 10) / 10; return (v > 0 ? '+' : '') + v; }
function rowSlider(label, key, min, max, step, value, unit, extra) {
  return '<label class="st-row"><span class="st-lab">' + label + '</span>' +
    '<input type="range" class="eq-slider h" min="' + min + '" max="' + max + '" step="' + step + '" value="' + value + '" data-studio="' + key + '" aria-label="' + esc(label) + '"' + (extra || '') + '>' +
    '<span class="eq-val" data-studio-val="' + key + '">' + esc(String(value)) + (unit || '') + '</span></label>';
}
function panelHTML() {
  var h = '', i, k, c, on;
  h += '<div class="eq-head"><span class="eq-title">AUDIO STUDIO<span class="eq-sub">SONORA DSP · ONE GRAPH</span></span>';
  h += '<button type="button" class="eq-power' + (state.enabled ? ' on' : '') + '" data-eq="enabled" aria-pressed="' + (state.enabled ? 'true' : 'false') + '" aria-label="Enable or bypass the equalizer">' + (state.enabled ? 'EQ ON' : 'EQ BYPASS') + '</button>';
  h += '<button type="button" class="eq-power' + (state.abBypass ? ' on' : '') + '" data-eq="ab" aria-pressed="' + (state.abBypass ? 'true' : 'false') + '" title="Compare processed vs unprocessed. Limiter stays on for safety.">A/B: ' + (state.abBypass ? 'UNPROCESSED' : 'PROCESSED') + '</button></div>';
  if (state.abBypass) h += '<p class="eq-note" style="margin:0 0 10px">A/B bypass: EQ, tone, width, balance, spatial, ambience and reverb are neutralised. Master volume and transport keep working. The limiter stays enabled for output safety.</p>';
  h += '<div class="eq-chips" role="group" aria-label="EQ presets">';
  var names = [];
  for (k in PRESETS) names.push(k);
  names.push('Custom');
  for (c in custom) if (names.indexOf(c) < 0) names.push(c);
  for (i = 0; i < names.length; i++) {
    on = state.preset === names[i];
    h += '<button type="button" class="eq-chip' + (on ? ' on' : '') + '" data-eq="preset" data-v="' + esc(names[i]) + '" aria-pressed="' + (on ? 'true' : 'false') + '">' + esc(names[i]) + '</button>';
  }
  h += '</div>';
  h += '<svg class="eq-curve" id="eqCurve" viewBox="0 0 600 120" preserveAspectRatio="none" role="img" aria-label="Frequency response preview. Drag horizontally to pick a band, vertically to change its gain.">';
  h += '<line class="eq-zero" x1="0" y1="60" x2="600" y2="60"/><line class="eq-grid" x1="0" y1="4" x2="600" y2="4"/><line class="eq-grid" x1="0" y1="116" x2="600" y2="116"/>';
  h += '<polyline id="eqCurvePts" class="eq-line" points="' + curvePoints() + '"/></svg>';
  h += '<p class="eq-note" style="margin:0 0 8px">Drag the curve to adjust the nearest band. Response uses the live filter nodes when audio is running.</p>';
  h += '<div class="eq-rack">';
  for (i = 0; i < 10; i++) {
    h += '<div class="eq-band"><span class="eq-db' + (Math.abs(state.bands[i]) >= 2 ? ' hot' : '') + '" data-eq-db="' + i + '">' + fmtDb(state.bands[i]) + '</span>';
    h += '<input type="range" class="eq-slider" min="-15" max="15" step="0.5" value="' + state.bands[i] + '" orient="vertical" aria-label="' + FLBL[i] + ' hertz gain in decibels" data-eq-band="' + i + '">';
    h += '<span class="eq-fq">' + FLBL[i] + '</span></div>';
  }
  h += '</div>';
  h += '<div class="st-bandedit"><label class="eq-pre-lab" for="bandSel">BAND</label><select id="bandSel" data-studio-select="band" aria-label="Band to edit">' + state.freqs.map(function (fq, idx) { return '<option value="' + idx + '"' + (idx === selectedBand ? ' selected' : '') + '>' + (idx + 1) + ' · ' + fq + ' Hz</option>'; }).join('') + '</select>';
  h += '<label class="eq-pre-lab">FREQ</label><input type="range" class="eq-slider h" min="20" max="20000" step="1" value="' + state.freqs[selectedBand] + '" data-studio="bandFreq" aria-label="Selected band frequency"><span class="eq-val" data-studio-val="bandFreq">' + state.freqs[selectedBand] + ' Hz</span>';
  h += '<label class="eq-pre-lab">Q</label><input type="range" class="eq-slider h" min="0.3" max="8" step="0.1" value="' + state.qs[selectedBand] + '" data-studio="bandQ" aria-label="Selected band Q factor"><span class="eq-val" data-studio-val="bandQ">' + state.qs[selectedBand] + '</span></div>';
  h += '<div class="eq-preamp"><label class="eq-pre-lab" for="eqPre">PREAMP</label><input id="eqPre" class="eq-slider h" type="range" min="-12" max="12" step="0.5" value="' + state.preamp + '" data-eq-preamp aria-label="Preamp gain in decibels"><span class="eq-val" id="eqPreVal">' + fmtDb(state.preamp) + '</span></div>';
  h += '<div class="eq-actions"><button type="button" class="eq-btn" data-eq="reset">RESET EQ</button><button type="button" class="eq-btn solid" data-eq="save">SAVE AS PRESET</button><span class="eq-note">Preamp is applied once, before the EQ.</span></div>';
  /* Tone */
  h += '<details class="st-sec" open><summary>Tone — bass &amp; treble</summary>';
  h += rowSlider('Bass gain', 'bassGain', -12, 18, 0.5, state.bass.gain, ' dB');
  h += rowSlider('Bass freq', 'bassFreq', 30, 250, 1, state.bass.freq, ' Hz');
  h += '<label class="st-row"><span class="st-lab">Bass type</span><select data-studio-select="bassType" aria-label="Bass filter type"><option value="lowshelf"' + (state.bass.type === 'lowshelf' ? ' selected' : '') + '>Low shelf</option><option value="peaking"' + (state.bass.type === 'peaking' ? ' selected' : '') + '>Peaking</option></select><span class="eq-val"></span></label>';
  h += rowSlider('Bass Q', 'bassQ', 0.3, 4, 0.1, state.bass.q, '');
  h += rowSlider('Treble gain', 'trebleGain', -12, 18, 0.5, state.treble.gain, ' dB');
  h += rowSlider('Treble freq', 'trebleFreq', 2000, 12000, 50, state.treble.freq, ' Hz');
  h += rowSlider('Treble Q', 'trebleQ', 0.3, 4, 0.1, state.treble.q, '');
  h += '</details>';
  /* Stereo + speed */
  h += '<details class="st-sec" open><summary>Stereo &amp; speed</summary>';
  h += rowSlider('Stereo width', 'width', 0, 200, 1, state.width, '%');
  h += '<p class="eq-note" style="margin:0 0 6px">0% mono · 100% original · 200% widest. Mid/Side, no added gain.</p>';
  h += rowSlider('Balance', 'balance', -100, 100, 1, state.balance, '');
  h += rowSlider('Playback speed', 'rate', 0.5, 2, 0.05, state.rate, '×');
  var ps = pitchSupport();
  h += '<label class="st-row"><span class="st-lab">Preserve pitch</span><input type="checkbox" data-studio-check="preservePitch"' + (state.preservePitch ? ' checked' : '') + ' aria-label="Preserve pitch when changing speed"><span class="eq-val">' + (ps.supported ? 'supported (' + esc(ps.property) + ')' : 'not supported in this browser — speed will change pitch') + '</span></label>';
  h += '</details>';
  /* Limiter */
  h += '<details class="st-sec"><summary>Limiter — output safety</summary>';
  h += '<label class="st-row"><span class="st-lab">Limiter enabled</span><input type="checkbox" data-studio-check="limiterEnabled"' + (state.limiter.enabled ? ' checked' : '') + ' aria-label="Enable limiter"><span class="eq-val">stays on during A/B</span></label>';
  h += rowSlider('Threshold', 'limThreshold', -24, 0, 0.5, state.limiter.threshold, ' dB');
  h += rowSlider('Release', 'limRelease', 0.02, 1, 0.01, state.limiter.release, ' s');
  h += rowSlider('Knee', 'limKnee', 0, 30, 1, state.limiter.knee, ' dB');
  h += rowSlider('Ratio', 'limRatio', 1, 20, 0.5, state.limiter.ratio, ':1');
  h += rowSlider('Attack', 'limAttack', 0, 0.1, 0.001, state.limiter.attack, ' s');
  h += '</details>';
  /* Spatial */
  h += '<details class="st-sec"><summary>Spatial — 3D / 8D-style</summary>';
  h += '<label class="st-row"><span class="st-lab">Spatial enabled</span><input type="checkbox" data-studio-check="spatialEnabled"' + (state.spatial.enabled ? ' checked' : '') + ' aria-label="Enable spatial processing"><span class="eq-val">' + (panner ? 'PannerNode ready' : 'PannerNode unavailable — dry signal only') + '</span></label>';
  h += '<label class="st-row"><span class="st-lab">Mode</span><select data-studio-select="spatialMode" aria-label="Spatial panning model"><option value="hrtf"' + (state.spatial.mode === 'hrtf' ? ' selected' : '') + '>HRTF</option><option value="equalpower"' + (state.spatial.mode === 'equalpower' ? ' selected' : '') + '>Equal-power fallback</option></select><span class="eq-val"></span></label>';
  h += '<div class="st-padwrap"><div id="spatialPad" class="st-pad" role="slider" aria-label="Spatial position pad, X and depth" tabindex="0"><span id="spatialDot" class="st-dot"></span></div><span class="eq-note">Drag: left/right and front/back. Headphones recommended; the effect depends on headphones and the recording — this is software panning, not physical surround sound.</span></div>';
  h += rowSlider('Height', 'spatialHeight', -3, 3, 0.1, state.spatial.height, '');
  h += rowSlider('Radius', 'spatialRadius', 0.5, 10, 0.1, state.spatial.radius, '');
  h += '<label class="st-row"><span class="st-lab">Auto-rotate</span><input type="checkbox" data-studio-check="spatialRotate"' + (state.spatial.autoRotate ? ' checked' : '') + (reducedMotion ? ' disabled' : '') + ' aria-label="Rotate sound automatically"><span class="eq-val">' + (reducedMotion ? 'off — reduced motion' : 'one animation loop, paused when hidden') + '</span></label>';
  h += '<label class="st-row"><span class="st-lab">Direction</span><select data-studio-select="spatialDir" aria-label="Rotation direction"><option value="1"' + (state.spatial.direction === 1 ? ' selected' : '') + '>Clockwise</option><option value="-1"' + (state.spatial.direction === -1 ? ' selected' : '') + '>Counter-clockwise</option></select><span class="eq-val"></span></label>';
  h += rowSlider('Rotation speed', 'spatialSpeed', 0.05, 2, 0.05, state.spatial.speed, '×');
  h += '</details>';
  /* Ambience */
  h += '<details class="st-sec"><summary>Ambience — room simulation</summary>';
  h += '<label class="st-row"><span class="st-lab">Ambience enabled</span><input type="checkbox" data-studio-check="ambEnabled"' + (state.ambience.enabled ? ' checked' : '') + ' aria-label="Enable ambience"><span class="eq-val"></span></label>';
  h += '<label class="st-row"><span class="st-lab">Room preset</span><select data-studio-select="ambPreset" aria-label="Ambience room preset">' + Object.keys(AMBIENCE_PRESETS).map(function (n) { return '<option' + (state.ambience.preset === n ? ' selected' : '') + '>' + n + '</option>'; }).join('') + '</select><span class="eq-val"></span></label>';
  h += rowSlider('Room size', 'ambRoom', 0, 1, 0.05, state.ambience.roomSize, '');
  h += rowSlider('Damping', 'ambDamping', 0, 1, 0.05, state.ambience.damping, '');
  h += rowSlider('Dry/wet', 'ambWet', 0, 1, 0.05, state.ambience.wet, '');
  h += '<label class="st-row"><span class="st-lab">Wall material</span><select data-studio-select="ambMaterial" aria-label="Wall material">' + ['wood', 'glass', 'concrete', 'carpet'].map(function (m) { return '<option' + (state.ambience.material === m ? ' selected' : '') + '>' + m + '</option>'; }).join('') + '</select><span class="eq-val"></span></label>';
  h += '</details>';
  /* Reverb */
  h += '<details class="st-sec"><summary>Reverb</summary>';
  h += '<label class="st-row"><span class="st-lab">Reverb enabled</span><input type="checkbox" data-studio-check="revEnabled"' + (state.reverb.enabled ? ' checked' : '') + ' aria-label="Enable reverb"><span class="eq-val"></span></label>';
  h += '<label class="st-row"><span class="st-lab">Reverb preset</span><select data-studio-select="revPreset" aria-label="Reverb preset">' + Object.keys(REVERB_PRESETS).map(function (n) { return '<option' + (state.reverb.preset === n ? ' selected' : '') + '>' + n + '</option>'; }).join('') + '</select><span class="eq-val"></span></label>';
  h += rowSlider('Decay', 'revDecay', 0.2, 8, 0.1, state.reverb.decay, ' s');
  h += rowSlider('Pre-delay', 'revPredelay', 0, 0.2, 0.005, state.reverb.predelay, ' s');
  h += rowSlider('Damping', 'revDamping', 0, 1, 0.05, state.reverb.damping, '');
  h += rowSlider('Dry/wet', 'revWet', 0, 1, 0.05, state.reverb.wet, '');
  h += '</details>';
  /* Visualizer + meters */
  h += '<details class="st-sec"><summary>Visualizer &amp; meters</summary>';
  h += '<label class="st-row"><span class="st-lab">Mode</span><select data-studio-select="vizMode" aria-label="Visualizer mode">' + ['waveform', 'spectrum', 'radial', 'particles'].map(function (m) { return '<option' + (state.visualizer.mode === m ? ' selected' : '') + '>' + m + '</option>'; }).join('') + '</select><span class="eq-val"></span></label>';
  h += '<label class="st-row"><span class="st-lab">Quality</span><select data-studio-select="vizQuality" aria-label="Visualizer quality">' + ['low', 'medium', 'high'].map(function (q) { return '<option' + (state.visualizer.quality === q ? ' selected' : '') + '>' + q + '</option>'; }).join('') + '</select><span class="eq-val"></span></label>';
  h += '<div class="st-meter" id="meterL"><span>L</span><i></i></div><div class="st-meter" id="meterR"><span>R</span><i></i></div>';
  h += '<p class="eq-note" style="margin:6px 0 0">Meters are measurement taps only — no extra output path.</p></details>';
  /* Profiles */
  h += '<details class="st-sec"><summary>Profiles</summary>';
  h += '<div class="st-prof"><input id="profileName" type="text" placeholder="Profile name" aria-label="Profile name" maxlength="40"><button type="button" class="eq-btn solid" data-eq="profile-save">SAVE PROFILE</button></div>';
  h += '<div class="st-prof"><select id="profileSel" aria-label="Saved profiles">' + listProfiles().map(function (n) { return '<option>' + esc(n) + '</option>'; }).join('') + '</select><button type="button" class="eq-btn" data-eq="profile-load">LOAD</button><button type="button" class="eq-btn" data-eq="profile-del">DELETE</button></div>';
  h += '<div class="st-prof"><button type="button" class="eq-btn" data-eq="profile-export">EXPORT JSON</button><label class="eq-btn" style="cursor:pointer">IMPORT JSON<input id="profileImport" type="file" accept="application/json,.json" hidden></label><button type="button" class="eq-btn" data-eq="defaults">RESTORE DEFAULTS</button></div>';
  h += '<p class="eq-note" style="margin:6px 0 0">Profiles store EQ, tone, limiter, stereo, speed, spatial, ambience, reverb and visualizer settings. Imported files are validated and capped at 64 KB.</p></details>';
  /* Local files (rendered by app.js when available) */
  h += '<details class="st-sec"><summary>Local files</summary><div id="localFilesHost">';
  h += (window.LocalFiles && LocalFiles.panelHTML) ? LocalFiles.panelHTML() : '<p class="eq-note">Local file support loads with the player.</p>';
  h += '</div></details>';
  h += '<p class="eq-note" style="margin-top:10px">Web Audio unavailable? Playback still works through the audio element without DSP. Spatial, ambience and reverb need an AudioContext; if it fails, nothing is silenced.</p>';
  return h;
}
function refreshUI() {
  if (!open || !host) return;
  var i, e;
  for (i = 0; i < 10; i++) {
    e = host.querySelector('[data-eq-band="' + i + '"]');
    if (e && +e.value !== state.bands[i]) e.value = state.bands[i];
    e = host.querySelector('[data-eq-db="' + i + '"]');
    if (e) e.textContent = fmtDb(state.bands[i]);
  }
  e = host.querySelector('[data-eq-preamp]');
  if (e && +e.value !== state.preamp) e.value = state.preamp;
  e = host.querySelector('#eqPreVal');
  if (e) e.textContent = fmtDb(state.preamp);
  e = host.querySelector('#eqCurvePts');
  if (e) e.setAttribute('points', curvePoints());
  var chips = host.querySelectorAll('.eq-chip');
  for (i = 0; i < chips.length; i++) {
    var ion = chips[i].getAttribute('data-v') === state.preset;
    chips[i].classList.toggle('on', ion);
    chips[i].setAttribute('aria-pressed', ion ? 'true' : 'false');
  }
  var pw = host.querySelector('.eq-power');
  if (pw) { pw.classList.toggle('on', state.enabled); pw.textContent = state.enabled ? 'EQ ON' : 'EQ BYPASS'; pw.setAttribute('aria-pressed', state.enabled ? 'true' : 'false'); }
  host.classList.toggle('eq-off', !state.enabled);
  /* Studio control values (only touch the changed control's label). */
  var vals = {
    bandFreq: state.freqs[selectedBand] + ' Hz', bandQ: state.qs[selectedBand],
    bassGain: state.bass.gain + ' dB', bassFreq: state.bass.freq + ' Hz', bassQ: state.bass.q,
    trebleGain: state.treble.gain + ' dB', trebleFreq: state.treble.freq + ' Hz', trebleQ: state.treble.q,
    width: state.width + '%', balance: state.balance, rate: state.rate + '×',
    limThreshold: state.limiter.threshold + ' dB', limRelease: state.limiter.release + ' s',
    limKnee: state.limiter.knee + ' dB', limRatio: state.limiter.ratio + ':1', limAttack: state.limiter.attack + ' s',
    spatialHeight: state.spatial.height, spatialRadius: state.spatial.radius, spatialSpeed: state.spatial.speed + '×',
    ambRoom: state.ambience.roomSize, ambDamping: state.ambience.damping, ambWet: state.ambience.wet,
    revDecay: state.reverb.decay + ' s', revPredelay: state.reverb.predelay + ' s', revDamping: state.reverb.damping, revWet: state.reverb.wet
  };
  for (var k in vals) { var lab = host.querySelector('[data-studio-val="' + k + '"]'); if (lab) lab.textContent = String(vals[k]); }
  refreshSpatialPad();
}
function refreshPanel() { if (open && host) { host.innerHTML = panelHTML(); refreshSpatialPad(); } }
function applyOpen() {
  if (!host) return;
  if (open) { host.hidden = false; host.innerHTML = panelHTML(); host.classList.toggle('eq-off', !state.enabled); refreshSpatialPad(); }
  else { host.hidden = true; }
  var eb = document.getElementById('eqBtn');
  if (eb) { eb.setAttribute('aria-pressed', open ? 'true' : 'false'); eb.style.color = open ? 'var(--acc)' : ''; }
}
function mount(container) { if (!container) return; host = container; applyOpen(); }
function toggle() {
  var player = document.getElementById('player');
  var needOpen = player && !player.classList.contains('open');
  if (needOpen && window.openPlayer) { try { openPlayer(); } catch (e) {} }
  var panel = document.getElementById('eqPanel') || host;
  if (!panel) return;
  host = panel;
  open = !open;
  applyOpen();
}
/* Curve dragging: nearest band by log frequency, vertical = gain. */
var curveDrag = null;
function curveGainFromEvent(e) {
  var svg = document.getElementById('eqCurve'); if (!svg) return null;
  var r = svg.getBoundingClientRect();
  var px = clamp((e.clientX - r.left) / Math.max(1, r.width), 0, 1);
  var py = clamp((e.clientY - r.top) / Math.max(1, r.height), 0, 1);
  var f = 20 * Math.pow(1000, px);
  var best = 0, bestD = 1e9;
  for (var i = 0; i < 10; i++) { var d = Math.abs(Math.log(f / state.freqs[i])); if (d < bestD) { bestD = d; best = i; } }
  var db = clamp((0.5 - py) * 36, -15, 15);
  return { band: best, gain: Math.round(db * 2) / 2 };
}
document.addEventListener('pointerdown', function (e) {
  var t = e.target; if (!t || !t.closest) return;
  var pad = t.closest('#spatialPad');
  if (pad) {
    var move = function (ev) {
      var r = pad.getBoundingClientRect();
      var x = clamp(((ev.clientX - r.left) / r.width) * 2 - 1, -1, 1);
      var z = clamp(1 - ((ev.clientY - r.top) / r.height) * 2, -1, 1);
      setSpatial({ x: x, z: z });
    };
    move(e);
    var up = function () { document.removeEventListener('pointermove', move); document.removeEventListener('pointerup', up); };
    document.addEventListener('pointermove', move); document.addEventListener('pointerup', up);
    return;
  }
  var svg = t.closest('#eqCurve');
  if (svg) {
    var g = curveGainFromEvent(e); if (!g) return;
    curveDrag = g.band; selectedBand = g.band; setBand(g.band, g.gain);
    var mv = function (ev) { var gg = curveGainFromEvent(ev); if (gg) setBand(gg.band, gg.gain); };
    var up2 = function () { curveDrag = null; document.removeEventListener('pointermove', mv); document.removeEventListener('pointerup', up2); if (open && host) host.innerHTML = panelHTML(); };
    document.addEventListener('pointermove', mv); document.addEventListener('pointerup', up2);
  }
}, false);
document.addEventListener('input', function (e) {
  var t = e.target;
  if (!t || !t.getAttribute) return;
  if (t.hasAttribute('data-eq-band')) setBand(+t.getAttribute('data-eq-band'), +t.value);
  else if (t.hasAttribute('data-eq-preamp')) setPreamp(+t.value);
  else if (t.hasAttribute('data-studio')) {
    var k = t.getAttribute('data-studio'), v = +t.value;
    if (k === 'bandFreq') setBandFreq(selectedBand, v);
    else if (k === 'bandQ') setBandQ(selectedBand, v);
    else if (k === 'bassGain') setBass({ gain: v });
    else if (k === 'bassFreq') setBass({ freq: v });
    else if (k === 'bassQ') setBass({ q: v });
    else if (k === 'trebleGain') setTreble({ gain: v });
    else if (k === 'trebleFreq') setTreble({ freq: v });
    else if (k === 'trebleQ') setTreble({ q: v });
    else if (k === 'width') setWidth(v);
    else if (k === 'balance') setBalance(v);
    else if (k === 'rate') setRate(v);
    else if (k === 'limThreshold') setLimiter({ threshold: v });
    else if (k === 'limRelease') setLimiter({ release: v });
    else if (k === 'limKnee') setLimiter({ knee: v });
    else if (k === 'limRatio') setLimiter({ ratio: v });
    else if (k === 'limAttack') setLimiter({ attack: v });
    else if (k === 'spatialHeight') setSpatial({ height: v });
    else if (k === 'spatialRadius') setSpatial({ radius: v });
    else if (k === 'spatialSpeed') setSpatial({ speed: v });
    else if (k === 'ambRoom') setAmbience({ roomSize: v });
    else if (k === 'ambDamping') setAmbience({ damping: v });
    else if (k === 'ambWet') setAmbience({ wet: v });
    else if (k === 'revDecay') setReverb({ decay: v });
    else if (k === 'revPredelay') setReverb({ predelay: v });
    else if (k === 'revDamping') setReverb({ damping: v });
    else if (k === 'revWet') setReverb({ wet: v });
  }
}, false);
document.addEventListener('change', function (e) {
  var t = e.target; if (!t || !t.getAttribute) return;
  if (t.hasAttribute('data-studio-select')) {
    var k = t.getAttribute('data-studio-select');
    if (k === 'band') { selectedBand = clamp(+t.value || 0, 0, 9); if (open && host) host.innerHTML = panelHTML(); }
    else if (k === 'bassType') setBass({ type: t.value });
    else if (k === 'spatialMode') setSpatial({ mode: t.value });
    else if (k === 'spatialDir') setSpatial({ direction: +t.value });
    else if (k === 'ambPreset') setAmbience({ preset: t.value });
    else if (k === 'ambMaterial') setAmbience({ material: t.value });
    else if (k === 'revPreset') setReverb({ preset: t.value });
    else if (k === 'vizMode') setVisualizer({ mode: t.value });
    else if (k === 'vizQuality') setVisualizer({ quality: t.value });
    return;
  }
  if (t.hasAttribute('data-studio-check')) {
    var c = t.getAttribute('data-studio-check');
    if (c === 'preservePitch') setPreservePitch(t.checked);
    else if (c === 'limiterEnabled') setLimiter({ enabled: t.checked });
    else if (c === 'spatialEnabled') setSpatial({ enabled: t.checked });
    else if (c === 'spatialRotate') setSpatial({ autoRotate: t.checked });
    else if (c === 'ambEnabled') setAmbience({ enabled: t.checked });
    else if (c === 'revEnabled') setReverb({ enabled: t.checked });
    return;
  }
  if (t.id === 'profileImport' && t.files && t.files[0]) {
    var f = t.files[0];
    var rd = new FileReader();
    rd.onload = function () {
      var res = importProfilesText(String(rd.result || ''));
      if (window.toast) toast(res.ok ? ('Imported ' + res.applied + ' profile(s)') : ('Import failed: ' + res.error));
      if (open && host) host.innerHTML = panelHTML();
    };
    rd.readAsText(f);
  }
}, false);
document.addEventListener('click', function (e) {
  var t = e.target;
  if (!t || !t.closest) return;
  t = t.closest('[data-eq]');
  if (!t) return;
  var a = t.getAttribute('data-eq');
  if (a === 'preset') setPreset(t.getAttribute('data-v'));
  else if (a === 'enabled') setEnabled(!state.enabled);
  else if (a === 'ab') setAB(!state.abBypass);
  else if (a === 'reset') { setPreset('Flat'); setEnabled(true); }
  else if (a === 'save') saveAsPreset();
  else if (a === 'profile-save') {
    var inp = document.getElementById('profileName');
    var res = saveProfile(inp ? inp.value : '');
    if (window.toast) toast(res.ok ? ('Profile saved: ' + res.name) : ('Profile: ' + res.error));
    if (open && host) host.innerHTML = panelHTML();
  }
  else if (a === 'profile-load') { var sel = document.getElementById('profileSel'); if (sel) { var r2 = loadProfile(sel.value); if (window.toast) toast(r2.ok ? ('Profile loaded: ' + sel.value) : r2.error); } }
  else if (a === 'profile-del') { var sel2 = document.getElementById('profileSel'); if (sel2) { deleteProfile(sel2.value); if (open && host) host.innerHTML = panelHTML(); } }
  else if (a === 'profile-export') {
    try {
      var blob = new Blob([exportProfiles()], { type: 'application/json' });
      var url = URL.createObjectURL(blob);
      var link = document.createElement('a'); link.href = url; link.download = 'sonora-audio-profiles.json';
      document.body.appendChild(link); link.click(); link.remove();
      setTimeout(function () { URL.revokeObjectURL(url); }, 1000);
    } catch (err) {}
  }
  else if (a === 'defaults') { restoreDefaults(); if (window.toast) toast('Audio settings restored to defaults'); }
}, false);
/* ---------- public API ---------- */
window.EQ = {
  init: init,
  setBand: setBand, setBandFreq: setBandFreq, setBandQ: setBandQ,
  setPreamp: setPreamp, setPreset: setPreset, setEnabled: setEnabled,
  getPreset: function () { return { name: state.preset, bands: state.bands.slice(), preamp: state.preamp }; },
  getBands: function () { return state.bands.slice(); },
  apply: function (o) { restore(o); },
  serialize: function () { return { enabled: state.enabled, preset: state.preset, bands: state.bands.slice(), preamp: state.preamp, custom: custom, settings: JSON.parse(JSON.stringify(state)) }; },
  restore: function (o) { restore(o); },
  mount: mount, toggle: toggle, isOpen: function () { return open; },
  get enabled() { return state.enabled; },
  set enabled(v) { setEnabled(!!v); },
  get analyser() { return analyserNode; },
  get ready() { return ready; },
  onChange: null,
  setBass: setBass, setTreble: setTreble, setWidth: setWidth, setBalance: setBalance,
  setRate: setRate, setPreservePitch: setPreservePitch, applyRate: applyRate,
  setLimiter: setLimiter, setSpatial: setSpatial, setAmbience: setAmbience, setReverb: setReverb,
  setAB: setAB, setVisualizer: setVisualizer, restoreDefaults: restoreDefaults,
  getSettings: function () { return JSON.parse(JSON.stringify(state)); },
  getMeters: getMeters, paintMeters: paintMeters,
  getPitchSupport: pitchSupport,
  listProfiles: listProfiles, saveProfile: saveProfile, loadProfile: loadProfile,
  deleteProfile: deleteProfile, exportProfiles: exportProfiles, importProfilesText: importProfilesText,
  refreshPanel: refreshPanel,
  graphOrder: ['source', 'inputGain', 'preamp', 'eq', 'bass', 'treble', 'width', 'balance', 'spatial', 'ambience', 'reverb', 'limiter', 'master', 'analyser', 'destination']
};
Object.defineProperty(window.EQ, 'onChange', {
  get: function () { return onChange; },
  set: function (fn) { onChange = fn; }
});
})();
