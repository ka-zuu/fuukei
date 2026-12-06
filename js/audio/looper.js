// 実録音ベース音源の「ループ感」を消すランダム区間クロスフェード再生機。
//
// 単純な BufferSource.loop = true では、
//   1. AAC/MP3 の先頭・末尾パディングによる継ぎ目クリック
//   2. 録音長（20〜35秒）ごとの分かりやすい反復感
// が起きる。ここでは前後マージンを除いた範囲から毎回異なる区間を切り出し、
// 等パワー（sin/cos）の長いクロスフェードで重ね続けることで継ぎ目と周期性を消す。

function safeStop(node, at) {
  try { node.stop(at); } catch { /* noop */ }
}

function disconnectSafe(node) {
  try { node.disconnect(); } catch { /* noop */ }
}

/**
 * 等パワー（fadeIn^2 + fadeOut^2 = 1）のクロスフェード曲線を生成する純関数。
 * 直線クロスフェードだと中央で音量が -3dB 落ち込むが、sin/cos なら一定に保たれる。
 */
export function makeEqualPowerCurves(steps = 64) {
  const n = Math.max(2, steps);
  const fadeIn = new Float32Array(n);
  const fadeOut = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const x = i / (n - 1);
    fadeIn[i] = Math.sin(x * Math.PI * 0.5);
    fadeOut[i] = Math.cos(x * Math.PI * 0.5);
  }
  return { fadeIn, fadeOut };
}

/**
 * 次の切り出し開始位置（秒）を、前回位置から十分離れた範囲からランダムに選ぶ。
 * 同じ箇所を連続再生してしまう不自然さを防ぐための純関数。
 */
export function pickNextOffset(usableDuration, segDuration, prevOffset = null, rng = Math.random) {
  const maxStart = Math.max(0, usableDuration - segDuration);
  if (maxStart <= 0.01) return 0;

  // 前回位置から usableDuration の 20% 以上離した位置を優先（最大 6 回試行）
  const minGap = Math.min(maxStart * 0.45, Math.max(1.5, usableDuration * 0.2));
  let best = rng() * maxStart;
  if (prevOffset === null) return best;

  let bestDist = Math.abs(best - prevOffset);
  for (let i = 0; i < 6; i++) {
    if (bestDist >= minGap) return best;
    const cand = rng() * maxStart;
    const dist = Math.abs(cand - prevOffset);
    if (dist > bestDist) {
      best = cand;
      bestDist = dist;
    }
  }
  return best;
}

const DEFAULT_CURVES = makeEqualPowerCurves(64);

/**
 * 実録音 AudioBuffer を継ぎ目なく・反復感なく鳴らし続けるルーパーを作る。
 *
 * @param {AudioContext} ctx
 * @param {AudioBuffer} buffer
 * @param {object} [opts]
 * @param {number} [opts.segMin=9]       1セグメントの最小長（秒）
 * @param {number} [opts.segMax=15]      1セグメントの最大長（秒）
 * @param {number} [opts.fade=3.2]       クロスフェード長（秒）
 * @param {number} [opts.edgeMargin=0.15] コーデックパディング回避の前後除外幅（秒）
 * @param {number} [opts.rateJitter=0.015] playbackRate の微小ゆらぎ（±比）
 * @param {boolean} [opts.swapStereo=false] 交互に左右チャンネルを入れ替えて反復感をさらに消す
 * @param {() => number} [opts.rng=Math.random]
 */
export function createCrossfadeLooper(ctx, buffer, {
  segMin = 9,
  segMax = 15,
  fade = 3.2,
  edgeMargin = 0.15,
  rateJitter = 0.015,
  swapStereo = false,
  rng = Math.random
} = {}) {
  const output = ctx.createGain();
  output.gain.value = 1;

  // 短いバッファ（テスト用など）でも破綻しないよう安全にクランプする
  const total = Math.max(0.2, buffer.duration || (buffer.length / (buffer.sampleRate || 48000)));
  const margin = Math.min(edgeMargin, total * 0.1);
  const usable = Math.max(0.15, total - margin * 2);
  const effFade = Math.min(fade, usable * 0.35);
  const minSeg = Math.min(Math.max(segMin, effFade * 2 + 0.1), usable);
  const maxSeg = Math.min(Math.max(segMax, minSeg), usable);

  const active = new Set(); // { src, gain, extras }
  let stopped = true;
  let timerId = null;
  let nextAt = 0;
  let prevOffset = null;
  let segIndex = 0;

  function scheduleCurve(param, curve, startTime, duration) {
    if (typeof param.setValueCurveAtTime === 'function') {
      param.setValueCurveAtTime(curve, startTime, duration);
    } else {
      param.setValueAtTime(curve[0], startTime);
      param.linearRampToValueAtTime(curve[curve.length - 1], startTime + duration);
    }
  }

  function spawnSegment(startAt, isFirst) {
    const segDur = minSeg + rng() * Math.max(0, maxSeg - minSeg);
    const rate = rateJitter > 0 ? 1 + (rng() * 2 - 1) * rateJitter : 1;
    // 再生速度で消費するバッファ長が usable を超えないよう調整
    const bufferSpan = Math.min(usable, segDur * rate);
    const playDur = bufferSpan / rate;
    const relOffset = pickNextOffset(usable, bufferSpan, prevOffset, rng);
    prevOffset = relOffset;
    const offset = margin + relOffset;

    const src = ctx.createBufferSource();
    src.buffer = buffer;
    src.playbackRate.value = rate;

    const g = ctx.createGain();
    const fadeInDur = isFirst ? Math.min(0.4, effFade) : effFade;
    const fadeOutDur = Math.min(effFade, Math.max(0.05, playDur - fadeInDur - 0.02));
    const fadeOutAt = startAt + playDur - fadeOutDur;

    g.gain.setValueAtTime(0, startAt);
    scheduleCurve(g.gain, DEFAULT_CURVES.fadeIn, startAt, fadeInDur);
    scheduleCurve(g.gain, DEFAULT_CURVES.fadeOut, fadeOutAt, fadeOutDur);

    const extras = [];
    const shouldSwap = swapStereo && buffer.numberOfChannels >= 2 && (segIndex % 2 === 1);
    segIndex++;

    if (shouldSwap) {
      const splitter = ctx.createChannelSplitter(2);
      const merger = ctx.createChannelMerger(2);
      src.connect(splitter);
      splitter.connect(merger, 0, 1);
      splitter.connect(merger, 1, 0);
      merger.connect(g).connect(output);
      extras.push(splitter, merger);
    } else {
      src.connect(g).connect(output);
    }

    const entry = { src, gain: g, extras };
    active.add(entry);
    src.onended = () => {
      active.delete(entry);
      [src, g, ...extras].forEach(disconnectSafe);
    };

    src.start(startAt, offset, bufferSpan + 0.05);
    return fadeOutAt;
  }

  function scheduleAhead() {
    if (stopped) return;
    const now = ctx.currentTime;
    // 次のクロスフェード開始の 1.5 秒前まで先読みして予約しておく
    const horizon = now + 1.5;
    let guard = 0;
    while (nextAt <= horizon && guard++ < 8) {
      const startAt = Math.max(now + 0.02, nextAt);
      nextAt = spawnSegment(startAt, false);
    }
    const waitMs = Math.max(150, Math.min(1000, (nextAt - ctx.currentTime - 1.0) * 1000));
    timerId = setTimeout(scheduleAhead, waitMs);
  }

  return {
    output,
    start(at) {
      stopped = false;
      nextAt = spawnSegment(at, true);
      const waitMs = Math.max(150, Math.min(1000, (nextAt - ctx.currentTime - 1.0) * 1000));
      timerId = setTimeout(scheduleAhead, waitMs);
    },
    stop(at) {
      stopped = true;
      clearTimeout(timerId);
      timerId = null;
      for (const entry of active) safeStop(entry.src, at);
    },
    dispose() {
      stopped = true;
      clearTimeout(timerId);
      timerId = null;
      for (const entry of active) {
        [entry.src, entry.gain, ...entry.extras].forEach(disconnectSafe);
      }
      active.clear();
      disconnectSafe(output);
    }
  };
}
