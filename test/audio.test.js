import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { fillWhite, fillPink, fillBrown, createNoiseBuffer } from '../js/audio/noise.js';
import { poissonDelay, createScheduler } from '../js/audio/scheduler.js';
import { SOUNDS, getSound, getSoundAssetUrls } from '../js/audio/sounds.js';
import { createWidthStage, MAX_WIDTH } from '../js/audio/width.js';
import { fillReverbIR, createReverbBuffer, createReverbStage } from '../js/audio/reverb.js';
import { createAudioLoader } from '../js/audio/loader.js';
import { makeEqualPowerCurves, pickNextOffset, createCrossfadeLooper } from '../js/audio/looper.js';
import { pickVariantIndex, createOneShotPlayer } from '../js/audio/oneshot.js';
import { AudioEngine } from '../js/audio/engine.js';
import { DEFAULTS } from '../js/settings.js';

/** シード付きの決定論的 rng（テストの再現性のため）。 */
function seededRng(seed) {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 0x100000000;
  };
}

/** 隣接サンプルの差の平均絶対値。低域寄り（ブラウン<ピンク<白）なほど小さくなる。 */
function meanAbsDiff(arr) {
  let sum = 0;
  for (let i = 1; i < arr.length; i++) sum += Math.abs(arr[i] - arr[i - 1]);
  return sum / (arr.length - 1);
}

/** 接続を記録する AudioContext モック（グラフ構造・モノラル定位検査用）。 */
function recordingCtx() {
  const nodes = [];
  const edges = []; // { from, to }

  function param(value = 0) {
    return {
      value,
      setValueAtTime(v) { this.value = v; return this; },
      setTargetAtTime(v) { this.value = v; return this; },
      linearRampToValueAtTime(v) { this.value = v; return this; },
      exponentialRampToValueAtTime(v) { this.value = v; return this; },
      setValueCurveAtTime(curve) { this.value = curve[curve.length - 1]; return this; },
      cancelScheduledValues() { return this; }
    };
  }

  function node(kind, extra = {}) {
    const n = {
      kind,
      channelCount: 2,
      channelCountMode: 'max',
      channelInterpretation: 'speakers',
      connect(dest) {
        if (dest && dest.kind) edges.push({ from: n, to: dest });
        return dest;
      },
      disconnect() { },
      ...extra
    };
    nodes.push(n);
    return n;
  }

  const ctx = {
    sampleRate: 48000,
    currentTime: 0,
    createGain: () => node('gain', { gain: param(1) }),
    createBiquadFilter: () => node('biquad', { type: 'lowpass', frequency: param(1000), Q: param(1) }),
    createStereoPanner: () => node('stereo-panner', { pan: param(0) }),
    createConvolver: () => node('convolver', { normalize: true, buffer: null }),
    createOscillator: () => node('oscillator', {
      type: 'sine', frequency: param(440), start() { }, stop() { }
    }),
    createBufferSource: () => node('buffer-source', {
      buffer: null, loop: false, playbackRate: param(1), start() { }, stop() { }, onended: null
    }),
    createChannelSplitter: () => node('splitter'),
    createChannelMerger: () => node('merger'),
    createBuffer(channels, length, sampleRate) {
      const data = Array.from({ length: channels }, () => new Float32Array(length));
      return {
        length,
        numberOfChannels: channels,
        sampleRate,
        duration: length / sampleRate,
        getChannelData: (i) => data[i]
      };
    }
  };
  return { ctx, nodes, edges };
}

function makeIsMono(edges) {
  const cache = new Map();
  return function isMono(n, seen = new Set()) {
    if (cache.has(n)) return cache.get(n);
    if (seen.has(n)) return true;
    seen.add(n);

    let result;
    if (n.channelCount === 1 && n.channelCountMode === 'explicit') {
      result = true;
    } else if (n.kind === 'oscillator') {
      result = true;
    } else if (n.kind === 'buffer-source') {
      result = (n.buffer?.numberOfChannels ?? 1) === 1;
    } else {
      const inputs = edges.filter((e) => e.to === n).map((e) => e.from);
      result = inputs.length > 0 && inputs.every((src) => isMono(src, seen));
    }

    cache.set(n, result);
    return result;
  };
}

describe('fillWhite / fillPink / fillBrown', () => {
  for (const [name, fill] of [['fillWhite', fillWhite], ['fillPink', fillPink], ['fillBrown', fillBrown]]) {
    test(`${name}: 長さを変えず、全要素が有限で、定数列にならない`, () => {
      const out = new Float32Array(2048);
      fill(out, seededRng(1));
      assert.equal(out.length, 2048);
      assert.ok(Array.from(out).every(Number.isFinite));
      assert.ok(new Set(out).size > 1);
    });

    test(`${name}: 同じ rng を注入すれば決定的`, () => {
      const a = new Float32Array(512);
      const b = new Float32Array(512);
      fill(a, seededRng(42));
      fill(b, seededRng(42));
      assert.deepEqual(Array.from(a), Array.from(b));
    });
  }

  test('スペクトルの色: 隣接差の平均絶対値が brown < pink < white になる', () => {
    const n = 32768;
    const white = new Float32Array(n);
    const pink = new Float32Array(n);
    const brown = new Float32Array(n);
    fillWhite(white, seededRng(7));
    fillPink(pink, seededRng(7));
    fillBrown(brown, seededRng(7));

    const dWhite = meanAbsDiff(white);
    const dPink = meanAbsDiff(pink);
    const dBrown = meanAbsDiff(brown);

    assert.ok(dBrown < dPink, `brown(${dBrown}) < pink(${dPink}) となるはず`);
    assert.ok(dPink < dWhite, `pink(${dPink}) < white(${dWhite}) となるはず`);
  });
});

describe('createNoiseBuffer', () => {
  function fakeCtx(sampleRate = 8000) {
    return {
      sampleRate,
      createBuffer(channels, length) {
        const data = Array.from({ length: channels }, () => new Float32Array(length));
        return { length, numberOfChannels: channels, getChannelData: (i) => data[i] };
      }
    };
  }

  test('sampleRate * seconds の長さで AudioBuffer を作る', () => {
    const ctx = fakeCtx(8000);
    const buffer = createNoiseBuffer(ctx, 'pink', 2, seededRng(1));
    assert.equal(buffer.length, 16000);
  });

  test('未知のノイズ種別は例外を投げる', () => {
    const ctx = fakeCtx();
    assert.throws(() => createNoiseBuffer(ctx, 'green'));
  });

  test('2ch で生成される（ステレオの広がりの土台）', () => {
    const ctx = fakeCtx();
    for (const kind of ['white', 'pink', 'brown']) {
      const buffer = createNoiseBuffer(ctx, kind, 1, seededRng(1));
      assert.equal(buffer.numberOfChannels, 2);
    }
  });

  test('左右チャンネルが無相関になる（同一内容ではない）', () => {
    const ctx = fakeCtx();
    for (const kind of ['white', 'pink', 'brown']) {
      const buffer = createNoiseBuffer(ctx, kind, 1, seededRng(9));
      const l = buffer.getChannelData(0);
      const r = buffer.getChannelData(1);
      assert.notDeepEqual(Array.from(l), Array.from(r), `${kind}: 左右が同一になってはいけない`);
    }
  });
});

describe('reverb.js（合成ステレオ IR リバーブ）', () => {
  test('fillReverbIR: プリディレイ区間は無音、左右は無相関、時間経過で減衰する', () => {
    const sr = 8000;
    const left = new Float32Array(sr);
    const right = new Float32Array(sr);
    fillReverbIR(left, right, sr, { preDelay: 0.02, decay: 3.0 }, seededRng(11));

    const pre = Math.round(0.02 * sr);
    for (let i = 0; i < pre; i++) {
      assert.equal(left[i], 0);
      assert.equal(right[i], 0);
    }
    assert.notDeepEqual(Array.from(left), Array.from(right));

    // 前半（プリディレイ直後）より後半の方がエネルギーが小さい
    const rms = (arr, a, b) => Math.sqrt(arr.slice(a, b).reduce((s, x) => s + x * x, 0) / (b - a));
    assert.ok(rms(left, pre, pre + 1000) > rms(left, sr - 1000, sr));
  });

  test('createReverbStage: 2ch IR バッファを Convolver に設定して出力を返す', () => {
    const { ctx } = recordingCtx();
    const stage = createReverbStage(ctx, { duration: 0.5 }, seededRng(5));
    assert.ok(stage.input);
    assert.ok(stage.output);
    stage.dispose();
  });

  test('createReverbBuffer: 2ch・有限値で生成される', () => {
    const { ctx } = recordingCtx();
    const buf = createReverbBuffer(ctx, { duration: 0.25 }, seededRng(3));
    assert.equal(buf.numberOfChannels, 2);
    assert.ok(Array.from(buf.getChannelData(0)).every(Number.isFinite));
  });
});

describe('loader.js（オンデマンド音声ローダー）', () => {
  test('初回ロードをキャッシュし、2回目以降は fetch せず同期 getCached できる', async () => {
    let fetches = 0;
    const decoded = { id: 'decoded-buf', duration: 10 };
    const ctx = { decodeAudioData: async () => decoded };
    const fetchFn = async () => {
      fetches++;
      return { ok: true, status: 200, arrayBuffer: async () => new ArrayBuffer(8) };
    };
    const loader = createAudioLoader(ctx, { fetchFn });

    assert.equal(loader.has('./a.m4a'), false);
    const [b1, b2] = await Promise.all([loader.load('./a.m4a'), loader.load('./a.m4a')]);
    assert.equal(b1, decoded);
    assert.equal(b2, decoded);
    assert.equal(fetches, 1, '同時リクエストは 1 回に重複排除されるはず');
    assert.equal(loader.has('./a.m4a'), true);
    assert.equal(loader.getCached('./a.m4a'), decoded);

    const b3 = await loader.load('./a.m4a');
    assert.equal(b3, decoded);
    assert.equal(fetches, 1, 'キャッシュヒット時は再取得しないはず');
  });

  test('AbortSignal で呼び出し側だけ中断できる（共有中の別呼び出しは完走する）', async () => {
    let release;
    const gate = new Promise((r) => { release = r; });
    const decoded = { duration: 5 };
    const ctx = { decodeAudioData: async () => decoded };
    const fetchFn = async () => {
      await gate;
      return { ok: true, status: 200, arrayBuffer: async () => new ArrayBuffer(4) };
    };
    const loader = createAudioLoader(ctx, { fetchFn });
    const ac = new AbortController();

    const pAborted = loader.load('./slow.m4a', { signal: ac.signal });
    const pKept = loader.load('./slow.m4a');
    ac.abort();

    await assert.rejects(pAborted, { name: 'AbortError' });
    release();
    assert.equal(await pKept, decoded);
  });

  test('HTTP エラー時は例外を投げる', async () => {
    const ctx = { decodeAudioData: async () => ({}) };
    const fetchFn = async () => ({ ok: false, status: 404 });
    const loader = createAudioLoader(ctx, { fetchFn });
    await assert.rejects(loader.load('./missing.m4a'), /404/);
  });
});

describe('looper.js（ランダム区間・等パワークロスフェード再生）', () => {
  test('makeEqualPowerCurves: 全ステップで fadeIn^2 + fadeOut^2 === 1', () => {
    const { fadeIn, fadeOut } = makeEqualPowerCurves(64);
    assert.equal(fadeIn.length, 64);
    assert.ok(Math.abs(fadeIn[0]) < 1e-6);
    assert.ok(Math.abs(fadeOut[0] - 1) < 1e-6);
    assert.ok(Math.abs(fadeIn[63] - 1) < 1e-6);
    assert.ok(Math.abs(fadeOut[63]) < 1e-6);
    for (let i = 0; i < 64; i++) {
      const power = fadeIn[i] * fadeIn[i] + fadeOut[i] * fadeOut[i];
      assert.ok(Math.abs(power - 1) < 1e-5, `step ${i}: power=${power}`);
    }
  });

  test('pickNextOffset: 範囲内に収まり、前回位置と離した位置を選ぶ', () => {
    const rng = seededRng(21);
    let prev = null;
    for (let i = 0; i < 20; i++) {
      const off = pickNextOffset(30, 10, prev, rng);
      assert.ok(off >= 0 && off <= 20, `offset ${off} out of range`);
      prev = off;
    }
  });

  test('createCrossfadeLooper: 開始・停止・破棄が安全に完了する', () => {
    const { ctx } = recordingCtx();
    const buf = ctx.createBuffer(2, 48000 * 20, 48000);
    const looper = createCrossfadeLooper(ctx, buf, { rng: seededRng(1) });
    looper.start(0);
    looper.stop(0.5);
    looper.dispose();
  });
});

describe('oneshot.js（ステレオ空間配置ワンショット）', () => {
  test('pickVariantIndex: 2種以上あれば同じインデックスを連続選択しない', () => {
    const rng = seededRng(99);
    let last = -1;
    for (let i = 0; i < 50; i++) {
      const idx = pickVariantIndex(4, last, rng);
      assert.ok(idx >= 0 && idx < 4);
      assert.notEqual(idx, last, '同じバリエーションを連続で選んではいけない');
      last = idx;
    }
  });

  test('createOneShotPlayer: 2ch バッファをパンする前に必ずモノラルへ畳む', () => {
    const { ctx, nodes, edges } = recordingCtx();
    const dry = ctx.createGain();
    const reverb = ctx.createGain();
    const stereoBuf = ctx.createBuffer(2, 48000, 48000);
    const player = createOneShotPlayer(ctx, [stereoBuf], { dry, reverb }, {
      panRange: 0.85,
      rng: seededRng(4)
    });
    player.trigger(0);

    const isMono = makeIsMono(edges);
    const panners = nodes.filter((n) => n.kind === 'stereo-panner');
    assert.equal(panners.length, 1);
    const inputs = edges.filter((e) => e.to === panners[0]).map((e) => e.from);
    assert.ok(inputs.every((src) => isMono(src)), 'StereoPanner の入力がモノラルに畳まれていない');
  });
});

describe('createWidthStage', () => {
  function fakeCtx() {
    const created = [];
    const ctx = {
      createChannelSplitter: () => ({ connect() { return this; } }),
      createChannelMerger: () => ({ connect() { return this; } }),
      createGain: () => {
        const g = { gain: { value: 0, setTargetAtTime(v) { this.value = v; } }, connect() { return this; } };
        created.push(g);
        return g;
      }
    };
    return { ctx, created };
  }

  function sideGains(created) {
    const [, , , , sideW, sideWInv] = created;
    return { sideW, sideWInv };
  }

  test('w=0 でモノラル（side成分が完全に消える）', () => {
    const { ctx, created } = fakeCtx();
    createWidthStage(ctx).setWidth(0);
    const { sideW, sideWInv } = sideGains(created);
    assert.equal(sideW.gain.value, 0);
    assert.equal(sideWInv.gain.value, -0);
  });

  test('w=0.7 で side ゲインが +0.7 / -0.7 になる', () => {
    const { ctx, created } = fakeCtx();
    createWidthStage(ctx).setWidth(0.7);
    const { sideW, sideWInv } = sideGains(created);
    assert.equal(sideW.gain.value, 0.7);
    assert.equal(sideWInv.gain.value, -0.7);
  });

  test('w=1 を超えると side を持ち上げて元より広げる', () => {
    const { ctx, created } = fakeCtx();
    createWidthStage(ctx).setWidth(1.5);
    const { sideW, sideWInv } = sideGains(created);
    assert.equal(sideW.gain.value, 1.5);
    assert.equal(sideWInv.gain.value, -1.5);
  });

  test('範囲外の値は 0〜MAX_WIDTH にクランプされる', () => {
    const over = fakeCtx();
    createWidthStage(over.ctx).setWidth(99);
    assert.equal(sideGains(over.created).sideW.gain.value, MAX_WIDTH);

    const under = fakeCtx();
    createWidthStage(under.ctx).setWidth(-1);
    assert.equal(sideGains(under.created).sideW.gain.value, 0);
  });

  test('at/smooth を渡すと setTargetAtTime 経由でランプされる', () => {
    const { ctx, created } = fakeCtx();
    createWidthStage(ctx).setWidth(0.5, 1.0, 0.05);
    const { sideW, sideWInv } = sideGains(created);
    assert.equal(sideW.gain.value, 0.5);
    assert.equal(sideWInv.gain.value, -0.5);
  });
});

describe('音源の定位（StereoPanner にはモノラルを入れる: 合成＆ハイブリッド両方）', () => {
  function eagerScheduler() {
    return {
      addJob(id, { onEvent }) { onEvent(0); },
      removeJob() { },
      updateRate() { },
      tickOnce() { },
      start() { },
      stop() { }
    };
  }

  function buildVoice(sound, withSamples) {
    const { ctx, nodes, edges } = recordingCtx();
    const buffers = {
      white: createNoiseBuffer(ctx, 'white', 1, seededRng(1)),
      pink: createNoiseBuffer(ctx, 'pink', 1, seededRng(2)),
      brown: createNoiseBuffer(ctx, 'brown', 1, seededRng(3))
    };
    const samples = withSamples ? {
      bed: sound.assets?.bed ? ctx.createBuffer(2, 48000 * 12, 48000) : null,
      oneshots: (sound.assets?.oneshots || []).map(() => ctx.createBuffer(2, 48000 * 2, 48000))
    } : null;
    const voice = sound.create(ctx, { buffers, scheduler: eagerScheduler(), samples });
    voice.start(0);
    voice.stop(0);
    voice.dispose();
    return { ctx, nodes, edges, voice };
  }

  for (const mode of [
    { label: 'ハイブリッド', withSamples: true },
    { label: 'フォールバック合成', withSamples: false }
  ]) {
    for (const sound of SOUNDS) {
      test(`${sound.id} (${mode.label}): StereoPanner の入力はすべてモノラルに畳まれている`, () => {
        const { nodes, edges } = buildVoice(sound, mode.withSamples);
        const isMono = makeIsMono(edges);
        const panners = nodes.filter((n) => n.kind === 'stereo-panner');

        for (const panner of panners) {
          const inputs = edges.filter((e) => e.to === panner).map((e) => e.from);
          assert.ok(inputs.length > 0, `${sound.id}: StereoPanner に入力が無い`);
          for (const src of inputs) {
            assert.ok(
              isMono(src),
              `${sound.id} (${mode.label}): StereoPanner に ${src.kind} が直接入っている。toMono() で畳んでから入れること`
            );
          }
        }
      });

      test(`${sound.id} (${mode.label}): ステレオの広がりまたは定位を持つ`, () => {
        const { nodes } = buildVoice(sound, mode.withSamples);
        const panned = nodes.some((n) => n.kind === 'stereo-panner');
        const swayed = nodes.some((n) => n.kind === 'splitter') && nodes.some((n) => n.kind === 'merger');
        const hasStereoSample = mode.withSamples && nodes.some(
          (n) => n.kind === 'buffer-source' && (n.buffer?.numberOfChannels ?? 0) >= 2
        );
        assert.ok(panned || swayed || hasStereoSample, `${sound.id} (${mode.label}): ステレオ要素が無い`);
      });
    }
  }
});

describe('poissonDelay', () => {
  test('常に正の値を返す', () => {
    for (let i = 1; i <= 20; i++) {
      assert.ok(poissonDelay(3, () => i / 21) > 0);
    }
  });

  test('rng() が 0 を返しても Infinity にならない', () => {
    const d = poissonDelay(5, () => 0);
    assert.ok(Number.isFinite(d));
    assert.ok(d > 0);
  });

  test('注入した rng で期待どおりの値になる', () => {
    const d = poissonDelay(2, () => 0.5);
    assert.ok(Math.abs(d - (-Math.log(0.5) / 2)) < 1e-9);
  });
});

describe('createScheduler', () => {
  test('先読み窓に入ったイベントだけが発火する', () => {
    let now = 0;
    const fired = [];
    const s = createScheduler(() => now, { lookahead: 0.25, tick: 80 });
    s.addJob('a', { rate: 4, onEvent: (t) => fired.push(t), rng: () => 0.99 });
    s.tickOnce();
    assert.ok(fired.length > 0, '少なくとも1件は先読み窓の中で発火するはず');
    assert.ok(fired.every((t) => t >= 0 && t < 0.25));
  });

  test('時刻を進めながら呼んでも、過去や重複した時刻では発火しない', () => {
    let now = 0;
    const fired = [];
    const s = createScheduler(() => now, { lookahead: 0.25, tick: 80 });
    s.addJob('a', { rate: 4, onEvent: (t) => fired.push(t), rng: () => 0.9 });
    for (let i = 0; i < 10; i++) {
      s.tickOnce();
      now += 0.08;
    }
    assert.ok(fired.length > 5, `十分な回数発火するはず: ${fired.length}`);
    for (let i = 1; i < fired.length; i++) {
      assert.ok(fired[i] > fired[i - 1], `発火時刻は単調増加のはず: ${fired}`);
    }
  });

  test('minGap と initialDelay が守られる', () => {
    let now = 0;
    const fired = [];
    const s = createScheduler(() => now, { lookahead: 0.25, tick: 80 });
    s.addJob('thunder', { rate: 10, minGap: 2.0, initialDelay: 0.1, onEvent: (t) => fired.push(t), rng: () => 0.99 });
    for (let i = 0; i < 60; i++) {
      s.tickOnce();
      now += 0.1;
    }
    assert.ok(fired.length >= 2);
    assert.ok(Math.abs(fired[0] - 0.1) < 1e-9);
    for (let i = 1; i < fired.length; i++) {
      assert.ok(fired[i] - fired[i - 1] >= 2.0 - 1e-9, `minGap 違反: ${fired[i] - fired[i - 1]}`);
    }
  });

  test('cluster 指定時に連続バーストが発火する', () => {
    let now = 0;
    const fired = [];
    const s = createScheduler(() => now, { lookahead: 0.25, tick: 80 });
    s.addJob('fire', {
      rate: 0.5,
      initialDelay: 0.05,
      cluster: { prob: 1, countMin: 2, countMax: 2, gapMin: 0.05, gapMax: 0.05 },
      onEvent: (t) => fired.push(t),
      rng: () => 0.5
    });
    s.tickOnce();
    assert.equal(fired.length, 3, '初回1回 + クラスタ2回 = 3回発火するはず');
  });

  test('removeJob 後は発火しない', () => {
    let now = 0;
    const fired = [];
    const s = createScheduler(() => now, { lookahead: 0.25, tick: 80 });
    s.addJob('a', { rate: 4, onEvent: (t) => fired.push(t), rng: seededRng(3) });
    s.removeJob('a');
    s.tickOnce();
    assert.equal(fired.length, 0);
  });

  test('long-idle 後に呼んでも暴走しない（1000回のガードで打ち切られる）', () => {
    let now = 0;
    let count = 0;
    const s = createScheduler(() => now, { lookahead: 0.25, tick: 80 });
    s.addJob('a', { rate: 1000, onEvent: () => count++, rng: seededRng(4) });
    now = 100;
    s.tickOnce();
    assert.ok(count <= 1000);
  });
});

describe('SOUNDS レジストリ', () => {
  test('id が一意で、既存 5 種＋新規 4 種を含む', () => {
    const ids = SOUNDS.map((s) => s.id);
    assert.equal(new Set(ids).size, ids.length);
    for (const expected of ['rain', 'fire', 'river', 'waves', 'wind', 'birds', 'insects', 'thunder', 'city']) {
      assert.ok(ids.includes(expected), `${expected} が SOUNDS に無い`);
    }
  });

  test('各エントリが name / emoji / create / assets を持つ', () => {
    for (const s of SOUNDS) {
      assert.ok(s.id, 'id が空');
      assert.ok(s.name, `${s.id} に name が無い`);
      assert.ok(s.emoji, `${s.id} に emoji が無い`);
      assert.equal(typeof s.create, 'function', `${s.id} の create が関数でない`);
      assert.ok(getSoundAssetUrls(s).length > 0, `${s.id} に実録音アセット参照が無い`);
    }
  });

  test('全ての音源 id が DEFAULTS.audio.volumes に存在する', () => {
    for (const s of SOUNDS) {
      assert.ok(s.id in DEFAULTS.audio.volumes, `${s.id} が DEFAULTS.audio.volumes に無い`);
    }
  });

  test('getSound: 存在する id を返す', () => {
    assert.equal(getSound(SOUNDS[0].id), SOUNDS[0]);
  });

  test('getSound: 存在しない id は null', () => {
    assert.equal(getSound('存在しないID'), null);
  });
});

describe('AudioEngine（非同期ロード・中断・オフラインフォールバック）', () => {
  function installMockAudioContext() {
    const origCtx = window.AudioContext;
    const origFetch = globalThis.fetch;

    class MockAudioContext {
      constructor() {
        const { ctx } = recordingCtx();
        Object.assign(this, ctx);
        this.state = 'running';
        this.destination = { kind: 'destination' };
      }
      createDynamicsCompressor() {
        return {
          kind: 'compressor',
          threshold: { value: 0 }, knee: { value: 0 }, ratio: { value: 1 },
          attack: { value: 0 }, release: { value: 0 },
          connect(dest) { return dest; }, disconnect() { }
        };
      }
      addEventListener() { }
      async resume() { this.state = 'running'; }
      async decodeAudioData() {
        return this.createBuffer(2, 48000 * 10, 48000);
      }
    }

    window.AudioContext = MockAudioContext;
    return () => {
      window.AudioContext = origCtx;
      globalThis.fetch = origFetch;
    };
  }

  test('初回オンで非同期ロード→マウントされ、2回目はキャッシュから即時開始される', async () => {
    const restore = installMockAudioContext();
    let fetchCount = 0;
    globalThis.fetch = async () => {
      fetchCount++;
      return { ok: true, status: 200, arrayBuffer: async () => new ArrayBuffer(8) };
    };
    const states = [];
    const engine = new AudioEngine({ onStateChange: (s) => states.push(s) });

    try {
      await engine.apply({ master: 0.6, muted: false, width: 1, enabled: ['city'], volumes: { city: 0.5 } });
      assert.deepEqual(engine.loading, ['city']);
      // ロード完了を待つ
      await new Promise((r) => setTimeout(r, 20));
      assert.deepEqual(engine.loading, []);
      assert.ok(engine.layers.has('city'), 'ロード完了後にレイヤーがマウントされているはず');
      assert.equal(fetchCount, 1);

      // 一旦オフにして再オンしても再フェッチせず同期で即マウントされる
      await engine.apply({ master: 0.6, muted: false, width: 1, enabled: [], volumes: { city: 0.5 } });
      assert.equal(engine.layers.has('city'), false);
      await engine.apply({ master: 0.6, muted: false, width: 1, enabled: ['city'], volumes: { city: 0.5 } });
      assert.deepEqual(engine.loading, []);
      assert.ok(engine.layers.has('city'), 'キャッシュ済みなら同期で即マウントされるはず');
      assert.equal(fetchCount, 1);
    } finally {
      for (const [, layer] of engine.layers) {
        clearTimeout(layer.disposeTimer);
        layer.voice.stop(0);
        layer.voice.dispose();
      }
      engine.scheduler?.stop();
      restore();
    }
  });

  test('ロード完了前にオフにした場合は中断され、レイヤーがリークしない', async () => {
    const restore = installMockAudioContext();
    let release;
    const gate = new Promise((r) => { release = r; });
    globalThis.fetch = async () => {
      await gate;
      return { ok: true, status: 200, arrayBuffer: async () => new ArrayBuffer(8) };
    };
    const engine = new AudioEngine();

    try {
      await engine.apply({ master: 0.6, muted: false, width: 1, enabled: ['city'], volumes: { city: 0.5 } });
      assert.deepEqual(engine.loading, ['city']);
      // 完了前にオフにする
      await engine.apply({ master: 0.6, muted: false, width: 1, enabled: [], volumes: { city: 0.5 } });
      assert.deepEqual(engine.loading, []);
      release();
      await new Promise((r) => setTimeout(r, 20));
      assert.equal(engine.layers.has('city'), false, '中断済みの音源が後からマウントされてはいけない');
    } finally {
      engine.scheduler?.stop();
      restore();
    }
  });

  test('オフライン等で取得失敗した場合は合成フォールバックで鳴り続ける', async () => {
    const restore = installMockAudioContext();
    globalThis.fetch = async () => { throw new Error('offline'); };
    const engine = new AudioEngine();

    try {
      await engine.apply({ master: 0.6, muted: false, width: 1, enabled: ['rain'], volumes: { rain: 0.5 } });
      await new Promise((r) => setTimeout(r, 20));
      assert.deepEqual(engine.loading, []);
      assert.ok(engine.layers.has('rain'), '取得失敗時は合成フォールバックがマウントされるはず');
    } finally {
      for (const [, layer] of engine.layers) {
        clearTimeout(layer.disposeTimer);
        layer.voice.stop(0);
        layer.voice.dispose();
      }
      engine.scheduler?.stop();
      restore();
    }
  });
});
