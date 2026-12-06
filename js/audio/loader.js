// 音声アセット（.m4a 等）のオンデマンド取得・デコード・メモリキャッシュ。
// Service Worker（AUDIO_CACHE）と組み合わせ、ユーザーがオンにした音源だけ
// 初回に取得し、2回目以降やオフライン時は即座に再生できるようにする。

function makeAbortError() {
  const err = new Error('音声の読み込みを中断しました');
  err.name = 'AbortError';
  return err;
}

/** 呼び出し側の AbortSignal だけを待つラッパー（共有中の本体処理は止めない）。 */
function withAbort(promise, signal) {
  if (!signal) return promise;
  if (signal.aborted) return Promise.reject(makeAbortError());
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(makeAbortError());
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (val) => { signal.removeEventListener('abort', onAbort); resolve(val); },
      (err) => { signal.removeEventListener('abort', onAbort); reject(err); }
    );
  });
}

/**
 * @param {AudioContext} ctx
 * @param {{ fetchFn?: typeof fetch }} [opts]
 */
export function createAudioLoader(ctx, { fetchFn = (...args) => fetch(...args) } = {}) {
  const cache = new Map();     // url -> AudioBuffer
  const inflight = new Map();  // url -> Promise<AudioBuffer>

  async function fetchAndDecode(url) {
    const res = await fetchFn(url);
    if (!res.ok) throw new Error(`音声の取得に失敗 (${res.status}): ${url}`);
    const arrayBuffer = await res.arrayBuffer();
    // decodeAudioData は入力バッファを detach するため、そのまま渡して問題ない
    const audioBuffer = await ctx.decodeAudioData(arrayBuffer);
    cache.set(url, audioBuffer);
    return audioBuffer;
  }

  /** URL の音声を取得・デコードして AudioBuffer を返す（キャッシュ＆重複排除つき）。 */
  function load(url, { signal } = {}) {
    if (signal?.aborted) return Promise.reject(makeAbortError());
    if (cache.has(url)) return Promise.resolve(cache.get(url));

    let pending = inflight.get(url);
    if (!pending) {
      pending = fetchAndDecode(url).finally(() => inflight.delete(url));
      inflight.set(url, pending);
    }
    return withAbort(pending, signal);
  }

  /** 複数 URL を並列ロードする。 */
  function loadMany(urls, { signal } = {}) {
    return Promise.all(urls.map((url) => load(url, { signal })));
  }

  function has(url) {
    return cache.has(url);
  }

  function getCached(url) {
    return cache.get(url) || null;
  }

  function clear() {
    cache.clear();
  }

  return { load, loadMany, has, getCached, clear };
}
