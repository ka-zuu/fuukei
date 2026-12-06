// 音源レジストリ。各エントリは { id, name, emoji, kind, assets, create(ctx, shared) } の形。
//
// create(ctx, shared) は { output, reverbSend?, start(at), stop(at), dispose() } を返す:
//   output      … 接続済みの AudioNode（呼び出し側がレイヤー用 GainNode に繋ぐ）
//   reverbSend  … 任意の共有リバーブ送り用 AudioNode（エンジンが個別音量と連動して接続）
//   start(at)   … ctx.currentTime 基準の時刻 at にノードを開始する
//   stop(at)    … 時刻 at 以降にノードの停止を予約する（スケジューラ登録は即座に解除）
//   dispose()   … 内部ノードを全て disconnect する（stop の完了後、GC 前に一度だけ）
//
// shared = {
//   buffers: { white, pink, brown }, // フォールバック合成用ノイズバッファ
//   scheduler,                       // scheduler.js の createScheduler
//   samples?: { bed, oneshots }      // loader.js で取得済みの CC0 実録音 AudioBuffer
// }
//
// kind は 'hybrid'（CC0 実録音＋Web Audio 動的加工・空間配置。オフライン未キャッシュ時は
// 内部の合成フォールバックへ自動切替）。

import { createCrossfadeLooper } from './looper.js';
import { createOneShotPlayer } from './oneshot.js';

const DUAL_RATES = [1, 0.7862915]; // 無理数的な比。2本の比率が単純比にならないようにする

function safeStop(node, at) {
  try { node.stop(at); } catch { /* 既に停止済みなど */ }
}

function disconnectSafe(node) {
  try { node.disconnect(); } catch { /* noop */ }
}

/**
 * 無相関ステレオをモノラルに畳むと下がるパワーの補正値（+6dB）。
 * (L+R)/2 で -3dB、さらに 2ch ぶんのパワーが 1ch になるので -3dB。
 */
const MONO_FOLD_MAKEUP = 2;

/**
 * ステレオ信号を 1ch（(L+R)/2）に畳む GainNode。
 *
 * 定位させたい音は必ずこれを通してから StereoPannerNode に入れること。
 * 無相関ステレオのままパンすると左右で別々の波形が鳴るだけになり、定位が滲む。
 */
function toMono(ctx, makeup = MONO_FOLD_MAKEUP) {
  const g = ctx.createGain();
  g.channelCount = 1;
  g.channelCountMode = 'explicit';
  g.channelInterpretation = 'speakers';
  g.gain.value = makeup;
  return g;
}

/** 左右のゲインを逆位相でゆっくり揺らすステージ（フォールバック合成用オートパン）。 */
function createSwayStage(ctx, { rate = 0.05, depth = 0.25 } = {}) {
  const splitter = ctx.createChannelSplitter(2);
  const merger = ctx.createChannelMerger(2);

  const lfo = ctx.createOscillator();
  lfo.type = 'sine';
  lfo.frequency.value = rate;

  const nodes = [splitter, merger, lfo];
  for (const ch of [0, 1]) {
    const g = ctx.createGain();
    g.gain.value = 1;
    const d = ctx.createGain();
    d.gain.value = ch === 0 ? depth : -depth;
    lfo.connect(d).connect(g.gain);
    splitter.connect(g, ch);
    g.connect(merger, 0, ch);
    nodes.push(g, d);
  }

  return { input: splitter, output: merger, lfo, nodes };
}

/** 同じノイズバッファを playbackRate 違いで2本ループ再生し、加算する（フォールバック用）。 */
function dualLoop(ctx, buffer) {
  const output = ctx.createGain();
  output.gain.value = 1;
  const sources = DUAL_RATES.map((rate) => {
    const src = ctx.createBufferSource();
    src.buffer = buffer;
    src.loop = true;
    src.playbackRate.value = rate;
    const g = ctx.createGain();
    g.gain.value = 0.6;
    src.connect(g).connect(output);
    return src;
  });
  return { output, sources };
}

/** gain/frequency など AudioParam を、時刻 at から滑らかに変化させて戻す。 */
function rampSwell(param, base, peak, at, attack, decay) {
  param.cancelScheduledValues(at);
  param.setValueAtTime(Math.max(base, param.value), at);
  param.linearRampToValueAtTime(peak, at + attack);
  param.linearRampToValueAtTime(base, at + attack + decay);
}

function createSwellLoop(ctx, apply, { periodMin, periodMax }, rng = Math.random) {
  let timerId = null;
  let stopped = true;

  function tick() {
    if (stopped) return;
    const at = ctx.currentTime + 0.05;
    apply(at, rng);
    const period = periodMin + rng() * (periodMax - periodMin);
    timerId = setTimeout(tick, period * 1000);
  }

  return {
    start() { stopped = false; tick(); },
    stop() { stopped = true; clearTimeout(timerId); }
  };
}

/* ============================================================================
 * ハイブリッドボイス共通ビルダー（CC0 実録音ベッド ＋ 動的フィルタ ＋ ワンショット）
 * ============================================================================ */

function createHybridVoice(ctx, shared, {
  id,
  bedGain = 1.0,
  bedLooper = {},
  bedTone = null,    // { type, frequency, Q?, modRate?, modDepth? }
  oneshot = null     // { gain, rate, minGap?, initialDelay?, cluster?, playerOpts }
}) {
  const output = ctx.createGain();
  output.gain.value = 1;

  const nodes = [output];
  const lfos = [];
  let looper = null;
  let reverbSend = null;
  let jobId = null;

  // 1. 実録音ベース層（ランダム区間・等パワークロスフェードでループ感を消す）
  if (shared.samples?.bed) {
    looper = createCrossfadeLooper(ctx, shared.samples.bed, bedLooper);
    const g = ctx.createGain();
    g.gain.value = bedGain;
    nodes.push(g);

    if (bedTone) {
      const filt = ctx.createBiquadFilter();
      filt.type = bedTone.type || 'lowpass';
      filt.frequency.value = bedTone.frequency;
      if (bedTone.Q) filt.Q.value = bedTone.Q;
      nodes.push(filt);

      if (bedTone.modRate && bedTone.modDepth) {
        const lfo = ctx.createOscillator();
        lfo.type = 'sine';
        lfo.frequency.value = bedTone.modRate;
        const depth = ctx.createGain();
        depth.gain.value = bedTone.modDepth;
        lfo.connect(depth).connect(filt.frequency);
        lfos.push(lfo);
        nodes.push(lfo, depth);
      }

      looper.output.connect(filt).connect(g).connect(output);
    } else {
      looper.output.connect(g).connect(output);
    }
  }

  // 2. 実録音ワンショット層（ステレオ定位＋距離感フィルタ＋共有リバーブ送り）
  const shotBuffers = shared.samples?.oneshots || [];
  let player = null;
  if (oneshot && shotBuffers.length) {
    const shotGain = ctx.createGain();
    shotGain.gain.value = oneshot.gain ?? 0.8;
    shotGain.connect(output);
    nodes.push(shotGain);

    reverbSend = ctx.createGain();
    reverbSend.gain.value = oneshot.reverbLevel ?? 0.7;
    nodes.push(reverbSend);

    player = createOneShotPlayer(
      ctx,
      shotBuffers,
      { dry: shotGain, reverb: reverbSend },
      oneshot.playerOpts || {}
    );
    jobId = `hybrid:${id}:${Math.random().toString(36).slice(2, 8)}`;
  }

  return {
    output,
    reverbSend,
    start(at) {
      if (looper) looper.start(at);
      lfos.forEach((l) => l.start(at));
      if (player && jobId) {
        shared.scheduler.addJob(jobId, {
          rate: oneshot.rate,
          minGap: oneshot.minGap ?? 0,
          initialDelay: oneshot.initialDelay ?? null,
          cluster: oneshot.cluster ?? null,
          onEvent: (t) => player.trigger(t)
        });
      }
    },
    stop(at) {
      if (looper) looper.stop(at);
      lfos.forEach((l) => safeStop(l, at));
      if (jobId) shared.scheduler.removeJob(jobId);
    },
    dispose() {
      if (looper) looper.dispose();
      if (jobId) shared.scheduler.removeJob(jobId);
      nodes.forEach(disconnectSafe);
    }
  };
}

/** 実録音サンプルが揃っていればハイブリッド、未取得（オフライン等）なら合成フォールバックを返す。 */
function withHybridFallback(hybridCfg, fallbackFn) {
  return (ctx, shared) => {
    const hasSamples = Boolean(shared?.samples?.bed || shared?.samples?.oneshots?.length);
    if (hasSamples) return createHybridVoice(ctx, shared, hybridCfg);
    return fallbackFn(ctx, shared);
  };
}

/* ============================================================================
 * フォールバック合成音源（オフライン未キャッシュ時・テスト用）
 * ============================================================================ */

function scheduleCrackle(ctx, buffer, destination, at, rng = Math.random) {
  const src = ctx.createBufferSource();
  src.buffer = buffer;
  const dur = 0.008 + rng() * 0.028; // 8〜36ms の鋭いパチパチ
  const offset = rng() * Math.max(buffer.duration - dur - 0.05, 0.1);

  const bp = ctx.createBiquadFilter();
  bp.type = 'bandpass';
  bp.frequency.value = 1100 + rng() * 3400;
  bp.Q.value = 2.5 + rng() * 4;

  const g = ctx.createGain();
  const peak = 0.45 + rng() * 0.55;
  g.gain.setValueAtTime(0, at);
  g.gain.linearRampToValueAtTime(peak, at + 0.002);
  g.gain.exponentialRampToValueAtTime(0.0001, at + dur);

  const mono = toMono(ctx);
  const pan = ctx.createStereoPanner();
  pan.pan.value = (rng() * 2 - 1) * 0.9;

  src.connect(bp).connect(g).connect(mono).connect(pan).connect(destination);
  src.start(at, offset, dur + 0.02);
  src.onended = () => { [src, bp, g, mono, pan].forEach(disconnectSafe); };
}

function scheduleBubble(ctx, destination, at, rng = Math.random) {
  const osc = ctx.createOscillator();
  osc.type = 'sine';
  const startFreq = 450 + rng() * 550;
  // 自然な気泡の微小ピッチ上昇（+15〜30%）に抑える
  const endFreq = startFreq * (1.15 + rng() * 0.15);
  const dur = 0.008 + rng() * 0.018;
  osc.frequency.setValueAtTime(startFreq, at);
  osc.frequency.exponentialRampToValueAtTime(endFreq, at + dur);

  const g = ctx.createGain();
  const peak = 0.07 + rng() * 0.08;
  g.gain.setValueAtTime(0.0001, at);
  g.gain.exponentialRampToValueAtTime(peak, at + dur * 0.25);
  g.gain.exponentialRampToValueAtTime(0.0001, at + dur);

  const pan = ctx.createStereoPanner();
  pan.pan.value = (rng() * 2 - 1) * 0.7;

  osc.connect(g).connect(pan).connect(destination);
  osc.start(at);
  osc.stop(at + dur + 0.02);
  osc.onended = () => { disconnectSafe(osc); disconnectSafe(g); disconnectSafe(pan); };
}

function createRainSynth(ctx, shared) {
  const output = ctx.createGain();
  output.gain.value = 1;

  const body = dualLoop(ctx, shared.buffers.pink);
  const hp = ctx.createBiquadFilter();
  hp.type = 'highpass';
  hp.frequency.value = 450;
  const bodyGain = ctx.createGain();
  bodyGain.gain.value = 0.9;

  const sway = createSwayStage(ctx, { rate: 0.03 + Math.random() * 0.02, depth: 0.22 });
  body.output.connect(hp).connect(bodyGain).connect(sway.input);
  sway.output.connect(output);

  const lfo = ctx.createOscillator();
  lfo.type = 'sine';
  lfo.frequency.value = 0.06 + Math.random() * 0.08;
  const lfoDepth = ctx.createGain();
  lfoDepth.gain.value = 160;
  lfo.connect(lfoDepth).connect(hp.frequency);

  const sparkle = dualLoop(ctx, shared.buffers.white);
  const sparkleHp = ctx.createBiquadFilter();
  sparkleHp.type = 'highpass';
  sparkleHp.frequency.value = 2800;
  const sparkleGain = ctx.createGain();
  sparkleGain.gain.value = 0.14;
  sparkle.output.connect(sparkleHp).connect(sparkleGain).connect(output);

  const sources = [...body.sources, ...sparkle.sources];

  return {
    output,
    start(at) {
      sources.forEach((s) => s.start(at));
      lfo.start(at);
      sway.lfo.start(at);
    },
    stop(at) {
      sources.forEach((s) => safeStop(s, at));
      safeStop(lfo, at);
      safeStop(sway.lfo, at);
    },
    dispose() {
      [body.output, sparkle.output, hp, sparkleHp, bodyGain, sparkleGain, lfo, lfoDepth, output,
        ...sway.nodes].forEach(disconnectSafe);
    }
  };
}

function createFireSynth(ctx, shared) {
  const output = ctx.createGain();
  output.gain.value = 1;

  const body = dualLoop(ctx, shared.buffers.brown);
  const lp = ctx.createBiquadFilter();
  lp.type = 'lowpass';
  lp.frequency.value = 240;
  const bodyGain = ctx.createGain();
  bodyGain.gain.value = 1.05;
  body.output.connect(lp).connect(bodyGain).connect(output);

  const crackleGain = ctx.createGain();
  crackleGain.gain.value = 0.8;
  crackleGain.connect(output);
  const jobId = 'fire:crackle';

  return {
    output,
    start(at) {
      body.sources.forEach((s) => s.start(at));
      shared.scheduler.addJob(jobId, {
        rate: 3 + Math.random() * 4,
        cluster: { prob: 0.45, countMin: 1, countMax: 3, gapMin: 0.03, gapMax: 0.12 },
        onEvent: (t) => scheduleCrackle(ctx, shared.buffers.white, crackleGain, t)
      });
    },
    stop(at) {
      body.sources.forEach((s) => safeStop(s, at));
      shared.scheduler.removeJob(jobId);
    },
    dispose() {
      [body.output, lp, bodyGain, crackleGain, output].forEach(disconnectSafe);
    }
  };
}

function createRiverSynth(ctx, shared) {
  const output = ctx.createGain();
  output.gain.value = 1;

  const bedBrown = dualLoop(ctx, shared.buffers.brown);
  const bedPink = dualLoop(ctx, shared.buffers.pink);
  const bedGain = ctx.createGain();
  bedGain.gain.value = 0.5;
  bedBrown.output.connect(bedGain);
  bedPink.output.connect(bedGain);

  const bedMono = toMono(ctx);
  bedGain.connect(bedMono);

  const bandCenters = [650, 1150, 2000];
  const bandPans = [-0.85, 0, 0.85];
  const bands = bandCenters.map((freq, i) => {
    const bp = ctx.createBiquadFilter();
    bp.type = 'bandpass';
    bp.frequency.value = freq;
    bp.Q.value = 1.2;
    const g = ctx.createGain();
    g.gain.value = 0.35;

    let pan = null;
    if (bandPans[i] === 0) {
      bedGain.connect(bp).connect(g).connect(output);
    } else {
      pan = ctx.createStereoPanner();
      pan.pan.value = bandPans[i];
      bedMono.connect(bp).connect(g).connect(pan).connect(output);
    }

    const lfo = ctx.createOscillator();
    lfo.type = 'sine';
    lfo.frequency.value = 0.03 + Math.random() * 0.05;
    const depth = ctx.createGain();
    depth.gain.value = freq * 0.35;
    lfo.connect(depth).connect(bp.frequency);
    return { bp, g, pan, lfo, depth };
  });

  const bubbleGain = ctx.createGain();
  bubbleGain.gain.value = 0.4;
  bubbleGain.connect(output);
  const jobId = 'river:bubble';

  const sources = [...bedBrown.sources, ...bedPink.sources];
  const lfos = bands.map((b) => b.lfo);

  return {
    output,
    start(at) {
      sources.forEach((s) => s.start(at));
      lfos.forEach((l) => l.start(at));
      shared.scheduler.addJob(jobId, {
        rate: 5 + Math.random() * 5,
        onEvent: (t) => scheduleBubble(ctx, bubbleGain, t)
      });
    },
    stop(at) {
      sources.forEach((s) => safeStop(s, at));
      lfos.forEach((l) => safeStop(l, at));
      shared.scheduler.removeJob(jobId);
    },
    dispose() {
      [bedBrown.output, bedPink.output, bedGain, bedMono, bubbleGain, output,
        ...bands.flatMap((b) => [b.bp, b.g, b.pan, b.lfo, b.depth])]
        .filter(Boolean)
        .forEach(disconnectSafe);
    }
  };
}

function createWavesSynth(ctx, shared) {
  const output = ctx.createGain();
  // 波間に完全無音にならないよう遠景の潮騒ベースを常に残す
  output.gain.value = 0.22;

  const body = dualLoop(ctx, shared.buffers.pink);
  const lp = ctx.createBiquadFilter();
  lp.type = 'lowpass';
  lp.frequency.value = 650;

  const mono = toMono(ctx);
  const pan = ctx.createStereoPanner();
  pan.pan.value = 0;
  const panGain = ctx.createGain();
  panGain.gain.value = 0.6;
  const diffuse = ctx.createGain();
  diffuse.gain.value = 0.48;
  body.output.connect(lp);
  lp.connect(mono).connect(pan).connect(panGain).connect(output);
  lp.connect(diffuse).connect(output);

  const swell = createSwellLoop(ctx, (at, rng) => {
    const peakGain = 0.6 + rng() * 0.35;
    const peakFreq = 1300 + rng() * 900;
    const attack = 1.4 + rng() * 0.8;
    const decay = 2.8 + rng() * 1.8;
    rampSwell(output.gain, 0.22, peakGain, at, attack, decay);
    rampSwell(lp.frequency, 650, peakFreq, at, attack, decay);
    pan.pan.cancelScheduledValues(at);
    pan.pan.setValueAtTime(pan.pan.value, at);
    pan.pan.linearRampToValueAtTime((rng() * 2 - 1) * 0.75, at + attack);
  }, { periodMin: 7, periodMax: 12 });

  return {
    output,
    start(at) {
      body.sources.forEach((s) => s.start(at));
      swell.start();
    },
    stop(at) {
      body.sources.forEach((s) => safeStop(s, at));
      swell.stop();
    },
    dispose() {
      [body.output, lp, mono, pan, panGain, diffuse, output].forEach(disconnectSafe);
    }
  };
}

function createWindSynth(ctx, shared) {
  const output = ctx.createGain();
  output.gain.value = 0.18;

  const body = dualLoop(ctx, shared.buffers.pink);
  const bp = ctx.createBiquadFilter();
  bp.type = 'bandpass';
  bp.frequency.value = 500;
  bp.Q.value = 1.3;

  const mono = toMono(ctx);
  const pan = ctx.createStereoPanner();
  pan.pan.value = 0;
  const panGain = ctx.createGain();
  panGain.gain.value = 0.55;
  const diffuse = ctx.createGain();
  diffuse.gain.value = 0.53;
  body.output.connect(bp);
  bp.connect(mono).connect(pan).connect(panGain).connect(output);
  bp.connect(diffuse).connect(output);

  const wander = createSwellLoop(ctx, (at, rng) => {
    const target = 240 + rng() * 820;
    const dur = 2.8 + rng() * 2.2;
    bp.frequency.cancelScheduledValues(at);
    bp.frequency.setValueAtTime(bp.frequency.value, at);
    bp.frequency.linearRampToValueAtTime(target, at + dur);
    pan.pan.cancelScheduledValues(at);
    pan.pan.setValueAtTime(pan.pan.value, at);
    pan.pan.linearRampToValueAtTime((rng() * 2 - 1) * 0.85, at + dur);
  }, { periodMin: 3, periodMax: 5.5 });

  const gust = createSwellLoop(ctx, (at, rng) => {
    const peak = 0.35 + rng() * 0.45;
    rampSwell(output.gain, 0.18, peak, at, 1.0 + rng() * 0.8, 2.0 + rng() * 1.4);
  }, { periodMin: 5, periodMax: 10 });

  return {
    output,
    start(at) {
      body.sources.forEach((s) => s.start(at));
      wander.start();
      gust.start();
    },
    stop(at) {
      body.sources.forEach((s) => safeStop(s, at));
      wander.stop();
      gust.stop();
    },
    dispose() {
      [body.output, bp, mono, pan, panGain, diffuse, output].forEach(disconnectSafe);
    }
  };
}

/** 森の鳥・夜の虫・遠い雷鳴・街の気配の軽量オフラインフォールバック。 */
function createBirdsSynth(ctx, shared) {
  const output = ctx.createGain();
  output.gain.value = 1;
  const jobId = 'birds:chirp';

  function scheduleChirp(at, rng = Math.random) {
    const osc = ctx.createOscillator();
    osc.type = 'sine';
    const f0 = 2400 + rng() * 1600;
    const dur = 0.08 + rng() * 0.12;
    osc.frequency.setValueAtTime(f0, at);
    osc.frequency.exponentialRampToValueAtTime(f0 * (0.82 + rng() * 0.38), at + dur);

    const g = ctx.createGain();
    g.gain.setValueAtTime(0.0001, at);
    g.gain.exponentialRampToValueAtTime(0.08 + rng() * 0.06, at + dur * 0.3);
    g.gain.exponentialRampToValueAtTime(0.0001, at + dur);

    const pan = ctx.createStereoPanner();
    pan.pan.value = (rng() * 2 - 1) * 0.85;

    osc.connect(g).connect(pan).connect(output);
    osc.start(at);
    osc.stop(at + dur + 0.02);
    osc.onended = () => { [osc, g, pan].forEach(disconnectSafe); };
  }

  return {
    output,
    start() {
      shared.scheduler.addJob(jobId, {
        rate: 0.35,
        minGap: 1.5,
        initialDelay: 0.8,
        cluster: { prob: 0.65, countMin: 1, countMax: 3, gapMin: 0.12, gapMax: 0.28 },
        onEvent: (t) => scheduleChirp(t)
      });
    },
    stop() { shared.scheduler.removeJob(jobId); },
    dispose() { shared.scheduler.removeJob(jobId); disconnectSafe(output); }
  };
}

function createInsectsSynth(ctx, shared) {
  const output = ctx.createGain();
  output.gain.value = 1;

  const body = dualLoop(ctx, shared.buffers.white);
  const bp = ctx.createBiquadFilter();
  bp.type = 'bandpass';
  bp.frequency.value = 4200;
  bp.Q.value = 10;

  const amp = ctx.createGain();
  amp.gain.value = 0.12;
  const trem = ctx.createOscillator();
  trem.type = 'sine';
  trem.frequency.value = 18;
  const tremDepth = ctx.createGain();
  tremDepth.gain.value = 0.09;
  trem.connect(tremDepth).connect(amp.gain);

  const sway = createSwayStage(ctx, { rate: 0.04, depth: 0.3 });
  body.output.connect(bp).connect(amp).connect(sway.input);
  sway.output.connect(output);

  return {
    output,
    start(at) {
      body.sources.forEach((s) => s.start(at));
      trem.start(at);
      sway.lfo.start(at);
    },
    stop(at) {
      body.sources.forEach((s) => safeStop(s, at));
      safeStop(trem, at);
      safeStop(sway.lfo, at);
    },
    dispose() {
      [body.output, bp, amp, trem, tremDepth, output, ...sway.nodes].forEach(disconnectSafe);
    }
  };
}

function createThunderSynth(ctx, shared) {
  const output = ctx.createGain();
  output.gain.value = 1;
  const reverbSend = ctx.createGain();
  reverbSend.gain.value = 0.85;
  const jobId = 'thunder:roll';

  function scheduleRumble(at, rng = Math.random) {
    const src = ctx.createBufferSource();
    src.buffer = shared.buffers.brown;
    src.loop = true;
    const dur = 3.5 + rng() * 3.0;

    const lp = ctx.createBiquadFilter();
    lp.type = 'lowpass';
    lp.frequency.setValueAtTime(160 + rng() * 90, at);
    lp.frequency.exponentialRampToValueAtTime(55, at + dur);

    const g = ctx.createGain();
    g.gain.setValueAtTime(0.0001, at);
    g.gain.linearRampToValueAtTime(0.75 + rng() * 0.25, at + 0.35);
    g.gain.exponentialRampToValueAtTime(0.0001, at + dur);

    const mono = toMono(ctx);
    const pan = ctx.createStereoPanner();
    pan.pan.value = (rng() * 2 - 1) * 0.7;

    src.connect(lp).connect(g).connect(mono).connect(pan);
    pan.connect(output);
    pan.connect(reverbSend);
    src.start(at);
    src.stop(at + dur + 0.05);
    src.onended = () => { [src, lp, g, mono, pan].forEach(disconnectSafe); };
  }

  return {
    output,
    reverbSend,
    start() {
      shared.scheduler.addJob(jobId, {
        rate: 1 / 26,
        minGap: 14,
        initialDelay: 2.0,
        onEvent: (t) => scheduleRumble(t)
      });
    },
    stop() { shared.scheduler.removeJob(jobId); },
    dispose() { shared.scheduler.removeJob(jobId); disconnectSafe(output); disconnectSafe(reverbSend); }
  };
}

function createCitySynth(ctx, shared) {
  const output = ctx.createGain();
  output.gain.value = 1;

  const body = dualLoop(ctx, shared.buffers.brown);
  const lp = ctx.createBiquadFilter();
  lp.type = 'lowpass';
  lp.frequency.value = 340;
  const g = ctx.createGain();
  g.gain.value = 0.7;

  const sway = createSwayStage(ctx, { rate: 0.025, depth: 0.25 });
  body.output.connect(lp).connect(g).connect(sway.input);
  sway.output.connect(output);

  return {
    output,
    start(at) {
      body.sources.forEach((s) => s.start(at));
      sway.lfo.start(at);
    },
    stop(at) {
      body.sources.forEach((s) => safeStop(s, at));
      safeStop(sway.lfo, at);
    },
    dispose() {
      [body.output, lp, g, output, ...sway.nodes].forEach(disconnectSafe);
    }
  };
}

/* ============================================================================
 * 音源レジストリ（既存 5 種＋風景カテゴリ向け追加 4 種）
 * ============================================================================ */

export const SOUNDS = [
  {
    id: 'rain',
    name: '雨',
    emoji: '🌧',
    kind: 'hybrid',
    assets: {
      bed: './assets/audio/rain-bed.m4a',
      oneshots: [
        './assets/audio/rain-drop-1.m4a',
        './assets/audio/rain-drop-2.m4a',
        './assets/audio/rain-drop-3.m4a',
        './assets/audio/rain-drop-4.m4a'
      ]
    },
    create: withHybridFallback({
      id: 'rain',
      bedGain: 0.95,
      bedLooper: { segMin: 10, segMax: 16, fade: 3.5, rateJitter: 0.012, swapStereo: true },
      bedTone: { type: 'lowpass', frequency: 9500, modRate: 0.045, modDepth: 1600 },
      oneshot: {
        gain: 0.45,
        reverbLevel: 0.35,
        rate: 0.65,
        minGap: 0.5,
        initialDelay: 1.2,
        cluster: { prob: 0.3, countMin: 1, countMax: 2, gapMin: 0.18, gapMax: 0.55 },
        playerOpts: { gainMin: 0.35, gainMax: 0.75, panRange: 0.9, rateJitter: 0.09, reverbMin: 0.1, reverbMax: 0.38 }
      }
    }, createRainSynth)
  },
  {
    id: 'fire',
    name: '焚き火',
    emoji: '🔥',
    kind: 'hybrid',
    assets: {
      bed: './assets/audio/fire-bed.m4a',
      oneshots: [
        './assets/audio/fire-crackle-1.m4a',
        './assets/audio/fire-crackle-2.m4a',
        './assets/audio/fire-crackle-3.m4a',
        './assets/audio/fire-crackle-4.m4a',
        './assets/audio/fire-crackle-5.m4a'
      ]
    },
    create: withHybridFallback({
      id: 'fire',
      bedGain: 0.95,
      bedLooper: { segMin: 8, segMax: 13, fade: 3.0, rateJitter: 0.018, swapStereo: true },
      oneshot: {
        gain: 0.72,
        reverbLevel: 0.22,
        rate: 0.9,
        minGap: 0.25,
        initialDelay: 0.7,
        cluster: { prob: 0.45, countMin: 1, countMax: 3, gapMin: 0.07, gapMax: 0.26 },
        playerOpts: {
          gainMin: 0.4, gainMax: 0.95, panRange: 0.85, rateJitter: 0.1,
          reverbMin: 0.06, reverbMax: 0.25, lpfNear: 15000, lpfFar: 5000
        }
      }
    }, createFireSynth)
  },
  {
    id: 'river',
    name: '川',
    emoji: '🏞',
    kind: 'hybrid',
    assets: {
      bed: './assets/audio/river-bed.m4a',
      oneshots: [
        './assets/audio/river-splash-1.m4a',
        './assets/audio/river-splash-2.m4a',
        './assets/audio/river-splash-3.m4a'
      ]
    },
    create: withHybridFallback({
      id: 'river',
      bedGain: 0.92,
      bedLooper: { segMin: 10, segMax: 16, fade: 4.0, rateJitter: 0.012, swapStereo: true },
      oneshot: {
        gain: 0.42,
        reverbLevel: 0.3,
        rate: 0.45,
        minGap: 1.0,
        initialDelay: 1.6,
        playerOpts: { gainMin: 0.35, gainMax: 0.7, panRange: 0.85, rateJitter: 0.07, reverbMin: 0.1, reverbMax: 0.35 }
      }
    }, createRiverSynth)
  },
  {
    id: 'waves',
    name: '波',
    emoji: '🌊',
    kind: 'hybrid',
    assets: {
      bed: './assets/audio/waves-bed.m4a',
      oneshots: [
        './assets/audio/waves-crash-1.m4a',
        './assets/audio/waves-crash-2.m4a',
        './assets/audio/waves-crash-3.m4a'
      ]
    },
    create: withHybridFallback({
      id: 'waves',
      bedGain: 0.65,
      bedLooper: { segMin: 9, segMax: 15, fade: 3.8, rateJitter: 0.015, swapStereo: false },
      oneshot: {
        gain: 0.85,
        reverbLevel: 0.3,
        rate: 1 / 10,
        minGap: 6.5,
        initialDelay: 1.2,
        playerOpts: {
          gainMin: 0.65, gainMax: 1.0, panRange: 0.65, panDrift: 0.35,
          rateJitter: 0.04, reverbMin: 0.12, reverbMax: 0.38, fadeEdge: 0.45
        }
      }
    }, createWavesSynth)
  },
  {
    id: 'wind',
    name: '風',
    emoji: '🍃',
    kind: 'hybrid',
    assets: {
      bed: './assets/audio/wind-bed.m4a',
      oneshots: [
        './assets/audio/wind-gust-1.m4a',
        './assets/audio/wind-gust-2.m4a',
        './assets/audio/wind-gust-3.m4a'
      ]
    },
    create: withHybridFallback({
      id: 'wind',
      bedGain: 0.72,
      bedLooper: { segMin: 10, segMax: 16, fade: 3.8, rateJitter: 0.015, swapStereo: true },
      oneshot: {
        gain: 0.72,
        reverbLevel: 0.35,
        rate: 1 / 9,
        minGap: 5.5,
        initialDelay: 1.8,
        playerOpts: {
          gainMin: 0.55, gainMax: 0.95, panRange: 0.75, panDrift: 0.55,
          rateJitter: 0.05, reverbMin: 0.15, reverbMax: 0.42, fadeEdge: 0.6
        }
      }
    }, createWindSynth)
  },
  {
    id: 'birds',
    name: '森の鳥',
    emoji: '🐦',
    kind: 'hybrid',
    assets: {
      bed: './assets/audio/birds-bed.m4a',
      oneshots: [
        './assets/audio/birds-chirp-1.m4a',
        './assets/audio/birds-chirp-2.m4a',
        './assets/audio/birds-chirp-3.m4a',
        './assets/audio/birds-chirp-4.m4a',
        './assets/audio/birds-chirp-5.m4a'
      ]
    },
    create: withHybridFallback({
      id: 'birds',
      bedGain: 0.45,
      bedLooper: { segMin: 9, segMax: 14, fade: 3.2, rateJitter: 0, swapStereo: false },
      oneshot: {
        gain: 0.78,
        reverbLevel: 0.52,
        rate: 0.24,
        minGap: 2.2,
        initialDelay: 1.0,
        cluster: { prob: 0.35, countMin: 1, countMax: 2, gapMin: 0.9, gapMax: 2.2 },
        playerOpts: {
          gainMin: 0.45, gainMax: 0.95, panRange: 0.9, rateJitter: 0.03,
          reverbMin: 0.18, reverbMax: 0.58, lpfNear: 14000, lpfFar: 3200, fadeEdge: 0.08
        }
      }
    }, createBirdsSynth)
  },
  {
    id: 'insects',
    name: '夜の虫',
    emoji: '🦗',
    kind: 'hybrid',
    assets: {
      bed: './assets/audio/insects-bed.m4a',
      oneshots: [
        './assets/audio/insects-solo-1.m4a',
        './assets/audio/insects-solo-2.m4a',
        './assets/audio/insects-solo-3.m4a'
      ]
    },
    create: withHybridFallback({
      id: 'insects',
      bedGain: 0.8,
      bedLooper: { segMin: 9, segMax: 15, fade: 3.5, rateJitter: 0, swapStereo: true },
      oneshot: {
        gain: 0.5,
        reverbLevel: 0.35,
        rate: 0.25,
        minGap: 2.5,
        initialDelay: 1.8,
        playerOpts: {
          gainMin: 0.4, gainMax: 0.85, panRange: 0.9, rateJitter: 0.025,
          reverbMin: 0.12, reverbMax: 0.42, fadeEdge: 0.1
        }
      }
    }, createInsectsSynth)
  },
  {
    id: 'thunder',
    name: '遠い雷鳴',
    emoji: '⛈',
    kind: 'hybrid',
    assets: {
      oneshots: [
        './assets/audio/thunder-1.m4a',
        './assets/audio/thunder-2.m4a',
        './assets/audio/thunder-3.m4a',
        './assets/audio/thunder-4.m4a'
      ]
    },
    create: withHybridFallback({
      id: 'thunder',
      oneshot: {
        gain: 0.95,
        reverbLevel: 0.85,
        rate: 1 / 28,
        minGap: 14,
        initialDelay: 2.2,
        playerOpts: {
          gainMin: 0.65, gainMax: 1.0, panRange: 0.8, panDrift: 0.25,
          rateJitter: 0.05, reverbMin: 0.35, reverbMax: 0.8,
          lpfNear: 8000, lpfFar: 1400, fadeEdge: 0.25
        }
      }
    }, createThunderSynth)
  },
  {
    id: 'city',
    name: '街の気配',
    emoji: '🏙',
    kind: 'hybrid',
    assets: {
      bed: './assets/audio/city-bed.m4a'
    },
    create: withHybridFallback({
      id: 'city',
      bedGain: 0.88,
      bedLooper: { segMin: 10, segMax: 16, fade: 3.8, rateJitter: 0.01, swapStereo: true },
      bedTone: { type: 'lowpass', frequency: 6500 }
    }, createCitySynth)
  }
];

export function getSound(id) {
  return SOUNDS.find((s) => s.id === id) || null;
}

/** 音源エントリが参照するすべてのアセット URL（bed + oneshots）を返す。 */
export function getSoundAssetUrls(sound) {
  if (!sound?.assets) return [];
  const urls = [];
  if (sound.assets.bed) urls.push(sound.assets.bed);
  if (Array.isArray(sound.assets.oneshots)) urls.push(...sound.assets.oneshots);
  return urls;
}
