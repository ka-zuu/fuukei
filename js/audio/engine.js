// AudioContext・マスターゲイン・レイヤー管理。ctx に触れるのはこのファイルだけ。
// playlist.configure(settings) と同じ「設定を渡すと差分を反映する」形にそろえてある。
//
// ハイブリッド音源（実録音アセット＋Web Audio 加工）は初回オン時のみオンデマンド取得し、
// 読み込み中は loading 状態を通知する。取得完了前にオフにされた場合は中断し、
// オフライン未キャッシュ等で取得できない場合は合成フォールバックへ切り替える。

import { createAudioLoader } from './loader.js';
import { createNoiseBuffer } from './noise.js';
import { createReverbStage } from './reverb.js';
import { createScheduler } from './scheduler.js';
import { getSound, getSoundAssetUrls } from './sounds.js';
import { createWidthStage, MAX_WIDTH } from './width.js';

const FADE_SECONDS = 1.2; // レイヤーの開始/停止フェード
const VOLUME_SMOOTH = 0.05; // スライダー操作時のランプ時定数

function clamp01(v) {
  const n = Number(v);
  if (!Number.isFinite(n)) return 0;
  return Math.min(1, Math.max(0, n));
}

function clampWidth(v) {
  const n = Number(v);
  if (!Number.isFinite(n)) return 1;
  return Math.min(MAX_WIDTH, Math.max(0, n));
}

function voiceStopSafe(voice, at) {
  try { voice.stop(at); } catch { /* noop */ }
}

export class AudioEngine {
  /** @param {(state: {running: boolean, blocked: boolean, loading: string[]}) => void} [onStateChange] */
  constructor({ onStateChange } = {}) {
    this.onStateChange = onStateChange || (() => {});
    this.ctx = null;
    this.master = null;
    this.reverb = null;
    this.width = null;
    this.compressor = null;
    this.buffers = null;
    this.loader = null;
    this.scheduler = null;
    this.layers = new Map();  // id -> { gain, voice, disposeTimer }
    this.pending = new Map(); // id -> { controller, volume }
    // ここでは AudioContext を作らない。自動再生ポリシーのため、
    // 生成とレジューム(resume)は必ずユーザー操作の中で ensureContext() を呼んで行う。
  }

  get supported() {
    return typeof window !== 'undefined' && Boolean(window.AudioContext || window.webkitAudioContext);
  }

  /** ctx が実際に鳴っているか（AudioContext.state === 'running'）。 */
  get running() {
    return Boolean(this.ctx) && this.ctx.state === 'running';
  }

  /** 生成済みだが自動再生ポリシー等でまだ鳴らせていない状態。 */
  get blocked() {
    return Boolean(this.ctx) && this.ctx.state !== 'running';
  }

  /** 現在オンデマンド読み込み中の音源 ID 一覧。 */
  get loading() {
    return [...this.pending.keys()];
  }

  _emitState() {
    this.onStateChange({
      running: this.running,
      blocked: this.blocked,
      loading: this.loading
    });
  }

  /**
   * AudioContext を（未生成なら）生成し、resume() を試みる。
   * 必ずユーザー操作イベントハンドラの同期的な流れの中から呼ぶこと
   * （await の前に resume() の呼び出し自体が済んでいれば iOS Safari でも解錠される）。
   */
  async ensureContext() {
    if (!this.supported) return false;

    if (!this.ctx) {
      const Ctor = window.AudioContext || window.webkitAudioContext;
      const ctx = new Ctor({ latencyHint: 'playback' });
      this.ctx = ctx;

      this.master = ctx.createGain();
      this.master.gain.value = 0;

      // 共有リバーブ（合成 IR）。出力はマスターへ合流させるので
      // 全体音量・ステレオ幅・リミッターがドライ音と一括で効く。
      this.reverb = createReverbStage(ctx);
      this.reverb.output.connect(this.master);

      // ステレオ幅（Mid/Side）。コンプレッサーより前に置く
      // （コンプレッサーは全ch単一のゲインリダクションなので音像には影響しない）。
      this.width = createWidthStage(ctx);

      // 複数レイヤーを重ねた際のクリッピング防止用リミッター。常時オン。
      this.compressor = ctx.createDynamicsCompressor();
      this.compressor.threshold.value = -6;
      this.compressor.knee.value = 6;
      this.compressor.ratio.value = 12;
      this.compressor.attack.value = 0.003;
      this.compressor.release.value = 0.25;

      this.master.connect(this.width.input);
      this.width.output.connect(this.compressor).connect(ctx.destination);

      this.buffers = {
        white: createNoiseBuffer(ctx, 'white'),
        pink: createNoiseBuffer(ctx, 'pink'),
        brown: createNoiseBuffer(ctx, 'brown')
      };

      this.loader = createAudioLoader(ctx);
      this.scheduler = createScheduler(() => ctx.currentTime);
      this.scheduler.start();

      ctx.addEventListener('statechange', () => this._emitState());
    }

    if (this.ctx.state === 'suspended') {
      await this.ctx.resume().catch(() => { /* 自動再生ブロック。blocked ゲッターで判定できる */ });
    }
    return this.running;
  }

  /**
   * settings.audio（{ master, muted, width, enabled, volumes }）を反映する。
   * enabled との差分でレイヤーを開始/停止し、音量はランプで滑らかに変える。
   * ctx がまだ無ければ ensureContext() を試みる（呼び出し元はユーザー操作の中で呼ぶこと）。
   */
  async apply(settings) {
    const ok = await this.ensureContext();
    if (!ok || !this.ctx) return false;

    const wanted = new Set((settings.enabled || []).filter((id) => getSound(id)));

    // 読み込み途中でオフにされた音源はキャンセルする
    let loadingChanged = false;
    for (const [id, job] of this.pending) {
      if (!wanted.has(id)) {
        job.controller.abort();
        this.pending.delete(id);
        loadingChanged = true;
      } else {
        job.volume = settings.volumes?.[id];
      }
    }
    if (loadingChanged) this._emitState();

    for (const [id, layer] of this.layers) {
      if (!wanted.has(id)) this._stopLayer(id, layer);
    }
    for (const id of wanted) {
      if (!this.layers.has(id) && !this.pending.has(id)) {
        this._requestLayer(id, settings.volumes?.[id]);
      }
    }

    this._applyMaster(settings);
    for (const id of wanted) {
      const layer = this.layers.get(id);
      if (layer) this._setLayerVolume(layer, settings.volumes?.[id]);
    }
    return true;
  }

  _applyMaster(settings) {
    const target = settings.muted ? 0 : clamp01(settings.master);
    const now = this.ctx.currentTime;
    this.master.gain.setTargetAtTime(target, now, VOLUME_SMOOTH);
    this.width.setWidth(clampWidth(settings.width ?? 1), now, VOLUME_SMOOTH);
  }

  /** 音源アセットがメモリにあれば即時開始、無ければ非同期ロード後に開始する。 */
  _requestLayer(id, volume) {
    const sound = getSound(id);
    if (!sound) return;

    const urls = getSoundAssetUrls(sound);
    if (!urls.length) {
      this._mountLayer(id, sound, null, volume);
      return;
    }

    // すでに全アセットがデコード済みなら同期で即開始する
    if (urls.every((u) => this.loader.has(u))) {
      const bufs = urls.map((u) => this.loader.getCached(u));
      this._mountLayer(id, sound, this._packSamples(sound, bufs), volume);
      return;
    }

    const controller = new AbortController();
    const job = { controller, volume };
    this.pending.set(id, job);
    this._emitState();

    this.loader.loadMany(urls, { signal: controller.signal }).then(
      (bufs) => {
        if (this.pending.get(id) !== job) return;
        this.pending.delete(id);
        this._mountLayer(id, sound, this._packSamples(sound, bufs), job.volume);
        this._emitState();
      },
      (err) => {
        if (this.pending.get(id) !== job) return;
        this.pending.delete(id);
        // ユーザー操作による中断でなければ、オフライン未キャッシュ等として合成フォールバックで鳴らす
        if (err?.name !== 'AbortError') {
          this._mountLayer(id, sound, null, job.volume);
        }
        this._emitState();
      }
    );
  }

  _packSamples(sound, buffers) {
    const samples = { bed: null, oneshots: [] };
    let cursor = 0;
    if (sound.assets?.bed) samples.bed = buffers[cursor++] || null;
    if (sound.assets?.oneshots?.length) {
      samples.oneshots = buffers.slice(cursor, cursor + sound.assets.oneshots.length).filter(Boolean);
    }
    return samples;
  }

  _mountLayer(id, sound, samples, volume) {
    const ctx = this.ctx;
    if (!ctx) return;

    const gain = ctx.createGain();
    gain.gain.value = 0;
    gain.connect(this.master);

    const voice = sound.create(ctx, {
      buffers: this.buffers,
      scheduler: this.scheduler,
      samples
    });
    if (!voice) {
      try { gain.disconnect(); } catch { /* noop */ }
      return;
    }
    voice.output.connect(gain);

    // ポストフェーダー Aux センド: 個別音量スライダーやフェードと連動して共有リバーブへ送る
    let wetGain = null;
    if (voice.reverbSend && this.reverb) {
      wetGain = ctx.createGain();
      wetGain.gain.value = 0;
      voice.reverbSend.connect(wetGain).connect(this.reverb.input);
    }

    const at = ctx.currentTime;
    const target = clamp01(volume ?? 0.5);
    voice.start(at);
    gain.gain.setValueAtTime(0, at);
    gain.gain.linearRampToValueAtTime(target, at + FADE_SECONDS);
    if (wetGain) {
      wetGain.gain.setValueAtTime(0, at);
      wetGain.gain.linearRampToValueAtTime(target, at + FADE_SECONDS);
    }

    this.layers.set(id, { gain, wetGain, voice, disposeTimer: null });
  }

  _setLayerVolume(layer, volume) {
    const now = this.ctx.currentTime;
    const target = clamp01(volume ?? 0.5);
    layer.gain.gain.setTargetAtTime(target, now, VOLUME_SMOOTH);
    if (layer.wetGain) layer.wetGain.gain.setTargetAtTime(target, now, VOLUME_SMOOTH);
  }

  _stopLayer(id, layer) {
    const ctx = this.ctx;
    const at = ctx.currentTime;

    layer.gain.gain.cancelScheduledValues(at);
    layer.gain.gain.setValueAtTime(layer.gain.gain.value, at);
    layer.gain.gain.linearRampToValueAtTime(0, at + FADE_SECONDS);
    if (layer.wetGain) {
      layer.wetGain.gain.cancelScheduledValues(at);
      layer.wetGain.gain.setValueAtTime(layer.wetGain.gain.value, at);
      layer.wetGain.gain.linearRampToValueAtTime(0, at + FADE_SECONDS);
    }

    voiceStopSafe(layer.voice, at + FADE_SECONDS);

    clearTimeout(layer.disposeTimer);
    layer.disposeTimer = setTimeout(() => {
      layer.voice.dispose();
      try { layer.gain.disconnect(); } catch { /* noop */ }
      if (layer.wetGain) {
        try { layer.wetGain.disconnect(); } catch { /* noop */ }
      }
    }, (FADE_SECONDS + 0.2) * 1000);

    this.layers.delete(id);
  }
}
