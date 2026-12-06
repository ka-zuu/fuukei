// 実録音ワンショット（パチパチ・鳥・雷鳴・寄せ波・突風など）を
// ステレオ空間・距離感つきでランダム再生するモジュール。
//
// StereoPannerNode には必ずモノラルに畳んだ信号を入れる不変条件を守るため、
// 2ch 以上のバッファをパンするときは必ず toMono() を経由させる。

function disconnectSafe(node) {
  try { node.disconnect(); } catch { /* noop */ }
}

/** 無相関ステレオをモノラルに畳む際の +6dB 補正（sounds.js の toMono と同仕様）。 */
function toMono(ctx, makeup = 2) {
  const g = ctx.createGain();
  g.channelCount = 1;
  g.channelCountMode = 'explicit';
  g.channelInterpretation = 'speakers';
  g.gain.value = makeup;
  return g;
}

/**
 * 同じバリエーションを連続再生しないランダム選択（純関数）。
 * count <= 1 のときは常に 0 を返す。
 */
export function pickVariantIndex(count, lastIndex = -1, rng = Math.random) {
  if (count <= 1) return 0;
  let idx = Math.floor(rng() * count);
  if (idx >= count) idx = count - 1;
  if (idx === lastIndex) idx = (idx + 1 + Math.floor(rng() * (count - 1))) % count;
  return idx;
}

/**
 * ワンショット実録音群を、ランダムな定位・距離感・ピッチで発火するプレイヤーを作る。
 *
 * @param {AudioContext} ctx
 * @param {AudioBuffer[]} buffers     バリエーション AudioBuffer 配列
 * @param {object} destinations       { dry: AudioNode, reverb?: AudioNode | null }
 * @param {object} [opts]
 * @param {number} [opts.gainMin=0.5]
 * @param {number} [opts.gainMax=1.0]
 * @param {number} [opts.panRange=0.85]       0 ならパンせず元のステレオ幅を保つ
 * @param {number} [opts.panDrift=0]          再生中にパンをゆっくり動かす幅（波・突風用）
 * @param {number} [opts.rateJitter=0.06]     再生速度（ピッチ）のゆらぎ（±比）
 * @param {number} [opts.reverbMin=0.12]      近景時のリバーブ送り量
 * @param {number} [opts.reverbMax=0.45]      遠景時のリバーブ送り量
 * @param {number} [opts.lpfNear=14000]       近景時のローパス周波数
 * @param {number} [opts.lpfFar=2800]         遠景時のローパス周波数（距離による空気減衰）
 * @param {number} [opts.edgeMargin=0.05]     コーデックパディング回避用の前後トリム（秒）
 * @param {number} [opts.fadeEdge=0.02]       端クリック防止のフェード（秒）
 * @param {() => number} [opts.rng=Math.random]
 */
export function createOneShotPlayer(ctx, buffers, { dry, reverb = null }, {
  gainMin = 0.5,
  gainMax = 1.0,
  panRange = 0.85,
  panDrift = 0,
  rateJitter = 0.06,
  reverbMin = 0.12,
  reverbMax = 0.45,
  lpfNear = 14000,
  lpfFar = 2800,
  edgeMargin = 0.05,
  fadeEdge = 0.02,
  rng = Math.random
} = {}) {
  let lastIndex = -1;

  function trigger(at) {
    if (!buffers.length) return;
    const idx = pickVariantIndex(buffers.length, lastIndex, rng);
    lastIndex = idx;
    const buffer = buffers[idx];

    const total = Math.max(0.05, buffer.duration || (buffer.length / (buffer.sampleRate || 48000)));
    const margin = Math.min(edgeMargin, total * 0.1);
    const playBufDur = Math.max(0.03, total - margin * 2);
    const rate = rateJitter > 0 ? 1 + (rng() * 2 - 1) * rateJitter : 1;
    const playDur = playBufDur / rate;

    const src = ctx.createBufferSource();
    src.buffer = buffer;
    src.playbackRate.value = rate;

    // 距離感（0=近い, 1=遠い）: 遠いほど高域を落とし、音量を下げ、リバーブを深くする
    const dist = rng();
    const lp = ctx.createBiquadFilter();
    lp.type = 'lowpass';
    lp.frequency.value = lpfNear * Math.pow(lpfFar / lpfNear, dist);

    const g = ctx.createGain();
    const baseGain = gainMin + rng() * (gainMax - gainMin);
    const peak = baseGain * (1 - dist * 0.45);
    const edge = Math.min(fadeEdge, playDur * 0.25);
    g.gain.setValueAtTime(0, at);
    g.gain.linearRampToValueAtTime(peak, at + edge);
    g.gain.setValueAtTime(peak, Math.max(at + edge, at + playDur - edge));
    g.gain.linearRampToValueAtTime(0, at + playDur);

    const nodes = [src, lp, g];
    let tail = g;

    if (panRange > 0) {
      if ((buffer.numberOfChannels ?? 1) > 1) {
        const mono = toMono(ctx);
        tail.connect(mono);
        tail = mono;
        nodes.push(mono);
      }
      const pan = ctx.createStereoPanner();
      const startPan = (rng() * 2 - 1) * panRange;
      pan.pan.setValueAtTime(startPan, at);
      if (panDrift > 0) {
        const endPan = Math.max(-1, Math.min(1, startPan + (rng() * 2 - 1) * panDrift));
        pan.pan.linearRampToValueAtTime(endPan, at + playDur);
      }
      tail.connect(pan);
      tail = pan;
      nodes.push(pan);
    }

    src.connect(lp).connect(g);
    tail.connect(dry);

    if (reverb && reverbMax > 0) {
      const send = ctx.createGain();
      send.gain.value = reverbMin + dist * (reverbMax - reverbMin);
      tail.connect(send).connect(reverb);
      nodes.push(send);
    }

    src.onended = () => {
      nodes.forEach(disconnectSafe);
    };
    src.start(at, margin, playBufDur + 0.02);
  }

  return { trigger };
}
