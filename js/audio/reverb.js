// 合成インパルス応答による軽量共有リバーブ（ConvolverNode）。
// 実録音ワンショット（鳥・雷鳴・焚き火のパチパチ・雨粒など）を
// 屋外の自然な空間に馴染ませるために使う。音声アセットは不要（0バイト）。

function disconnectSafe(node) {
  try { node.disconnect(); } catch { /* noop */ }
}

/**
 * 屋外向けの自然なステレオ・インパルス応答（IR）を Float32Array に充填する純関数。
 *
 * - 先頭に短いプリディレイ（既定 12ms）を置き、直接音の定位と明瞭さを保つ
 * - 左右無相関のノイズを指数減衰させつつ、1次ローパスで時間経過とともに高域を落とす
 *   （空気吸収の再現。金属的な響きを抑え、遠景の雷や鳥の距離感が自然になる）
 * - RMS 正規化して、サンプルレートが変わってもウェット音量が揃うようにする
 */
export function fillReverbIR(left, right, sampleRate, {
  decay = 2.8,
  preDelay = 0.012,
  lowpassHz = 4200
} = {}, rng = Math.random) {
  const length = left.length;
  const preSamples = Math.min(length, Math.max(0, Math.round(preDelay * sampleRate)));
  // 1次ローパス係数（高域が時間とともに自然に丸くなる）
  const baseAlpha = Math.min(1, (2 * Math.PI * lowpassHz) / (2 * Math.PI * lowpassHz + sampleRate));

  for (const out of [left, right]) {
    out.fill(0, 0, preSamples);
    let lp = 0;
    let energy = 0;
    for (let i = preSamples; i < length; i++) {
      const t = (i - preSamples) / sampleRate;
      const env = Math.exp(-t * decay);
      // 時間が進むほどカットオフを少し下げて空気の減衰を模す
      const alpha = baseAlpha / (1 + t * 1.8);
      const w = rng() * 2 - 1;
      lp += alpha * (w - lp);
      const v = lp * env;
      out[i] = v;
      energy += v * v;
    }
    // 全体のエネルギーを揃える（畳み込み後の音量が暴れないように）
    const norm = energy > 0 ? 0.35 / Math.sqrt(energy) : 1;
    for (let i = preSamples; i < length; i++) out[i] *= norm;
  }
}

/** ctx 上にステレオ IR の AudioBuffer を生成する。 */
export function createReverbBuffer(ctx, {
  duration = 1.4,
  decay = 2.8,
  preDelay = 0.012,
  lowpassHz = 4200
} = {}, rng = Math.random) {
  const length = Math.max(1, Math.round(ctx.sampleRate * duration));
  const buffer = ctx.createBuffer(2, length, ctx.sampleRate);
  fillReverbIR(
    buffer.getChannelData(0),
    buffer.getChannelData(1),
    ctx.sampleRate,
    { decay, preDelay, lowpassHz },
    rng
  );
  return buffer;
}

/**
 * 共有リバーブステージを作成する。
 * 各音源は reverb.input にセンドゲイン経由で送るだけで空間を共有できる。
 */
export function createReverbStage(ctx, opts = {}, rng = Math.random) {
  const input = ctx.createGain();
  input.gain.value = 1;

  const convolver = ctx.createConvolver();
  convolver.normalize = false; // fillReverbIR 側で正規化済み
  convolver.buffer = createReverbBuffer(ctx, opts, rng);

  const output = ctx.createGain();
  output.gain.value = 1;

  input.connect(convolver).connect(output);

  return {
    input,
    output,
    dispose() {
      [input, convolver, output].forEach(disconnectSafe);
    }
  };
}
