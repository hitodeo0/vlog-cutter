// ブラウザの中だけで、場面を探す・サムネを作る・つなぎ直す。
// 映像の読み書きはブラウザの WebCodecs（端末の動画用の回路）を使う。動画はどこにも送らない。
import { SampleReader, buildMp4 } from './mp4.js';

// ---- 場面の区切りの決まりごと（PC 版 src/video.mjs と同じ。直すときは両方そろえる） ----
const SEARCH_FROM = 1.5; // 前の区切りから何秒後から探すか
const SEARCH_TO = 2.5; // 何秒後まで探すか
const FALLBACK = 2.0; // 見つからなければ何秒で区切るか
const MIN_CUT_DIFF = 20; // これ以上変わったら、はっきりした切り替え
const WEAK_CUT_DIFF = 4; // 暗い場面など：これ以上で、
const WEAK_CUT_RATIO = 3; // 2番目に大きい変化のこの倍以上なら切り替えとみなす
const SMALL = 32; // 変化を比べる小さい画像の大きさ

// ---- サムネ ----
const THUMB_EVERY = 15; // 何コマごとにサムネ候補を取っておくか（30fps で 0.5 秒ごと）
const THUMB_WIDTH = 160;

// ---- 読む仕組み（デコーダー）の扱い ----
const MAX_DECODE_QUEUE = 4; // 読む仕組みに渡して、まだ読み終わっていない数の上限
const MAX_HELD_FRAMES = 3; // 読み出し済みで処理待ちのコマの上限（iPhone はここが多いと読む仕組みが止まる）
const MAX_STUCK_RESTARTS = 3; // 1コマも進まないまま読み直した回数がこれを超えたらあきらめる
const MAX_RESTARTS = 20;

// ---- 書き出し ----
const MAX_ENCODE_QUEUE = 6;
const BITS_PER_PIXEL = 0.19; // 1280×820・30fps で約 6Mbps（PC 版の出力と同じくらい）
const ENCODER_CODECS = ['avc1.640028', 'avc1.4d0028', 'avc1.640033', 'avc1.42e028']; // High → Main → High 5.1 → Baseline の順に試す
const BLOB_BATCH_BYTES = 4 * 1024 * 1024;
const AAC_FRAME = 1024; // AAC の1かたまりの音の数

export function supported() {
  return typeof VideoDecoder !== 'undefined' && typeof VideoEncoder !== 'undefined' && typeof VideoFrame !== 'undefined';
}

/** エラーを「種類: 内容」の一行にする */
export function describeError(e) {
  if (!e) return String(e);
  const name = e.name && e.name !== 'Error' ? `${e.name}: ` : '';
  return `${name}${e.message || e}`;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** isConfigSupported を聞く。答えられなかったら null（その場合は試してみる） */
async function checkConfig(api, config) {
  try {
    return await api.isConfigSupported(config);
  } catch {
    return null;
  }
}

// ---- 「待つ」仕組み ----
// 細かい時間で何度も確かめるのではなく、コマが出た・処理し終えた・列が減ったときに確かめ直す。
// （画面が裏に回るとタイマーが 1 秒単位まで遅くなるため。念のため 50ms ごとにも確かめる）
const waiters = new Set();
function poke() {
  for (const w of [...waiters]) w();
}
function until(test, codecs = []) {
  if (test()) return Promise.resolve();
  return new Promise((resolve) => {
    const check = () => {
      if (!test()) return;
      waiters.delete(check);
      clearInterval(timer);
      for (const c of codecs) c.removeEventListener?.('dequeue', check);
      resolve();
    };
    const timer = setInterval(check, 50);
    waiters.add(check);
    for (const c of codecs) c.addEventListener?.('dequeue', check);
  });
}

function makeContext(w, h) {
  let canvas;
  if (typeof OffscreenCanvas !== 'undefined') canvas = new OffscreenCanvas(w, h);
  else {
    canvas = document.createElement('canvas');
    canvas.width = w;
    canvas.height = h;
  }
  return canvas.getContext('2d', { willReadFrequently: true });
}

/** BufferSource（ArrayBuffer か その一部）を、自分のものの Uint8Array にする */
function copyBytes(src) {
  return ArrayBuffer.isView(src) ? new Uint8Array(src.buffer, src.byteOffset, src.byteLength).slice() : new Uint8Array(src).slice();
}

// ================================================================ 映像を全部読む

/**
 * 映像を最初から最後まで読み、表示順に onFrame(frame, frameIndex) を呼ぶ。frame は呼び終わったらこちらで閉じる。
 * 途中で読む仕組み（デコーダー）が止まったら、直前のキーフレームから作り直して続きを読む。
 * 止まった仕組みが出したコマは使えなくなっていることがある（iPhone）ので、そのコマも読み直しに回す。
 * onFrame が InvalidStateError を投げたら「コマが使えなかった」とみなして読み直す。それ以外の失敗はそのまま投げる。
 */
async function decodeAll(file, movie, onFrame, { onProgress, extraWait, label = '' } = {}) {
  const v = movie.video;
  const samples = v.samples;
  const n = samples.length;
  const config = { codec: v.codec, codedWidth: v.width, codedHeight: v.height, description: v.description };
  const check = await checkConfig(VideoDecoder, config);
  if (check && !check.supported) throw new Error(`この端末ではこの動画（${v.codec}、${v.width}×${v.height}）を読めませんでした。`);

  const frameOf = new Map(samples.map((s) => [Math.round(s.time * 1e6), s.frame])); // 時刻 → 表示順の番号
  const keySamples = samples.map((s, i) => (s.key ? i : -1)).filter((i) => i >= 0);
  /** 表示順の番号 frame のコマを読み直すとき、どのサンプル（キーフレーム）から読めばよいか */
  const restartPoint = (frame) => keySamples.reduce((k, ks) => (samples[ks].frame <= frame ? ks : k), 0);
  const reader = new SampleReader(file);

  let delivered = 0; // 表示順で、このコマ番号より前は onFrame に渡し終えた
  let held = 0;
  let frameError = null; // onFrame 側の、読み直しても直らない失敗
  let pending = Promise.resolve();
  let start = 0;
  let restarts = 0;
  let stuck = 0;
  let deliveredAtRestart = 0;

  // 失敗したとき、どこで止まったかを添えて投げる（原因を調べるため）
  const fail = (e, where) => {
    const err = new Error(`${describeError(e)}／${label}${where}・${delivered}/${n}コマ・読み直し${restarts}回・${v.codec} ${v.width}×${v.height}`);
    err.cause = e;
    return err;
  };

  for (;;) {
    let decError = null; // 読む仕組みが止まった
    let broken = null; // 出てきたコマが使えなかった
    const stopped = () => decError || broken || frameError;
    const decoder = new VideoDecoder({
      output: (frame) => {
        const index = frameOf.get(frame.timestamp);
        if (index === undefined || index < delivered || stopped()) {
          frame.close();
          return;
        }
        held++;
        poke();
        // onFrame が非同期でも順番が崩れないように、つなげて待つ
        pending = pending.then(async () => {
          try {
            if (!frameError && !broken && index >= delivered) {
              await onFrame(frame, index);
              delivered = index + 1;
            }
          } catch (e) {
            if (e && e.name === 'InvalidStateError') broken = broken || e;
            else frameError = frameError || e;
          } finally {
            held--;
            poke();
            frame.close();
          }
        });
      },
      error: (e) => {
        decError = decError || e;
        poke();
      },
    });
    const alive = () => !stopped() && decoder.state === 'configured';

    let i = start;
    try {
      decoder.configure(config);
      for (; i < n && alive(); i++) {
        const s = samples[i];
        const data = await reader.read(s.offset, s.size);
        if (!alive()) break;
        decoder.decode(new EncodedVideoChunk({ type: s.key ? 'key' : 'delta', timestamp: Math.round(s.time * 1e6), duration: Math.round(s.duration * 1e6), data }));
        await until(() => !alive() || (decoder.decodeQueueSize <= MAX_DECODE_QUEUE && held <= MAX_HELD_FRAMES), [decoder]);
        if (extraWait) await extraWait();
        if (onProgress && i % 30 === 0) onProgress(delivered / n);
      }
      if (i >= n && alive()) await decoder.flush();
    } catch (e) {
      decError = decError || e;
    }
    await pending;
    if (decoder.state !== 'closed') decoder.close();
    if (frameError) throw fail(frameError, 'コマの処理');
    if (i >= n && !decError && !broken) break; // 最後まで読めた

    // 途中で止まった：まだ渡していないコマの手前のキーフレームから読み直す
    restarts++;
    stuck = delivered > deliveredAtRestart ? 0 : stuck + 1;
    deliveredAtRestart = delivered;
    if (stuck > MAX_STUCK_RESTARTS || restarts > MAX_RESTARTS) {
      if (broken && !decError) throw fail(broken, 'コマの処理');
      throw fail(decError || new Error('読み込みが途中で止まりました'), '読み込み');
    }
    start = restartPoint(delivered);
    await sleep(300); // 止まった仕組みが片付くのを少し待つ
  }
  if (onProgress) onProgress(1);
}

// ================================================================ 場面を探す

/** コマを SMALL×SMALL に縮めて、明るさ（輝度）の並びにする */
function lumaOf(g, frame) {
  g.drawImage(frame, 0, 0, SMALL, SMALL);
  const px = g.getImageData(0, 0, SMALL, SMALL).data;
  const luma = new Float32Array(SMALL * SMALL);
  for (let i = 0; i < luma.length; i++) luma[i] = 0.299 * px[i * 4] + 0.587 * px[i * 4 + 1] + 0.114 * px[i * 4 + 2];
  return luma;
}
/** 2つの明るさの並びの、1画素あたりの差の平均 */
function meanAbsDiff(a, b) {
  let s = 0;
  for (let i = 0; i < a.length; i++) s += Math.abs(a[i] - b[i]);
  return s / a.length;
}
/** 場面ごとに、真ん中にいちばん近いサムネ候補を選ぶ */
function pickThumbs(segments, candidates) {
  const keys = [...candidates.keys()];
  return segments.map((s) => {
    const mid = (s.startFrame + s.endFrame - 1) / 2;
    let best = null;
    for (const k of keys) if (k >= s.startFrame && k < s.endFrame && (best === null || Math.abs(k - mid) < Math.abs(best - mid))) best = k;
    return best === null ? null : candidates.get(best);
  });
}

/**
 * 場面を探す。戻り値：{ segments, thumbs }
 * segments: [{ index, startFrame, endFrame, start, end, guessed }]
 * thumbs: 場面ごとのサムネ（ImageData。小さい画素の配列）
 *
 * iPhone ではコマから作った画像（ImageBitmap）が元の大きなコマを抱えたままになるらしく、
 * 何百枚も取っておくとメモリが尽きて読む仕組みやページごと落ちる。なので、サムネ候補は
 * 小さいキャンバスに描いて画素だけ取り出し、コマはすぐ手放す。
 */
export async function analyze(file, movie, onProgress) {
  const v = movie.video;
  const diffs = new Float32Array(v.frameCount);
  const g = makeContext(SMALL, SMALL);
  const thumbW = THUMB_WIDTH;
  const thumbH = Math.round((thumbW * v.height) / v.width / 2) * 2;
  const tg = makeContext(thumbW, thumbH);
  const candidates = new Map(); // frameIndex → ImageData
  let prev = null;

  await decodeAll(
    file,
    movie,
    (frame, index) => {
      const cur = lumaOf(g, frame);
      if (index % THUMB_EVERY === 0) {
        tg.drawImage(frame, 0, 0, thumbW, thumbH);
        candidates.set(index, tg.getImageData(0, 0, thumbW, thumbH));
      }
      if (prev) diffs[index] = meanAbsDiff(cur, prev);
      prev = cur;
    },
    { onProgress: (p) => onProgress && onProgress(p * 0.95), label: '場面探し・' },
  );

  const segments = findSegments(diffs, v.fps);
  const thumbs = pickThumbs(segments, candidates);
  if (onProgress) onProgress(1);
  return { segments, thumbs };
}

/** diffs（コマごとの前のコマからの変化）から場面の区切りを決める */
export function findSegments(diffs, fps) {
  const n = diffs.length;
  const from = Math.round(SEARCH_FROM * fps);
  const to = Math.round(SEARCH_TO * fps);
  const fallback = Math.round(FALLBACK * fps);
  const segments = [];
  let start = 0;
  let guessedStart = false;
  while (start + from < n) {
    const last = Math.min(start + to, n - 1);
    let best = -1;
    let bestAt = -1;
    for (let f = start + from; f <= last; f++) {
      if (diffs[f] > best) {
        best = diffs[f];
        bestAt = f;
      }
    }
    let second = 0;
    for (let f = start + from; f <= last; f++) if (Math.abs(f - bestAt) > 1) second = Math.max(second, diffs[f]);
    const standsOut = best >= WEAK_CUT_DIFF && best >= WEAK_CUT_RATIO * second;
    let cut;
    let guessed = false;
    if (best >= MIN_CUT_DIFF || standsOut) cut = bestAt;
    else if (start + fallback < n - Math.round(0.5 * fps)) {
      cut = start + fallback;
      guessed = true;
    } else break;
    segments.push({ startFrame: start, endFrame: cut, guessed: guessedStart || guessed });
    start = cut;
    guessedStart = guessed;
  }
  // 最後の残り：0.3 秒より短ければ前の場面にくっつける
  const prevSeg = segments[segments.length - 1];
  if (prevSeg && n - start < 0.3 * fps) prevSeg.endFrame = n;
  else segments.push({ startFrame: start, endFrame: n, guessed: guessedStart });
  return segments.map((s, i) => ({ index: i, ...s, start: s.startFrame / fps, end: s.endFrame / fps }));
}

// ================================================================ つなぎ直す

async function pickEncoderConfig(width, height, fps) {
  const bitrate = Math.round(width * height * fps * BITS_PER_PIXEL);
  for (const codec of ENCODER_CODECS) {
    const config = { codec, width, height, bitrate, framerate: fps, avc: { format: 'avc' }, latencyMode: 'quality' };
    const r = await checkConfig(VideoEncoder, config);
    if (r && r.supported) return r.config;
  }
  throw new Error('この端末では動画を作れませんでした（H.264 の書き出しに対応していません）。');
}

/**
 * 残すコマだけを H.264 で作り直す。
 * 戻り値：{ config, description, samples: [{ size, key, pts }], blobs }
 * できたかたまりは数 MB ごとに Blob にまとめて手放す（全部を配列で抱えるとメモリを食う）
 */
async function encodeKeptFrames(file, movie, keepFrame, total, onProgress) {
  const v = movie.video;
  const config = await pickEncoderConfig(v.width, v.height, v.fps);
  const frameUs = 1e6 / v.fps;
  const gop = Math.max(1, Math.round(v.fps * 2)); // 2 秒ごとにキーフレーム
  const samples = [];
  const blobs = [];
  let batch = [];
  let batchBytes = 0;
  const flushBatch = () => {
    if (!batch.length) return;
    blobs.push(new Blob(batch));
    batch = [];
    batchBytes = 0;
  };
  let description = null;
  let encError = null;
  const encoder = new VideoEncoder({
    output: (chunk, meta) => {
      if (meta?.decoderConfig?.description && !description) description = copyBytes(meta.decoderConfig.description);
      const data = new Uint8Array(chunk.byteLength);
      chunk.copyTo(data);
      samples.push({ size: data.length, key: chunk.type === 'key', pts: chunk.timestamp });
      batch.push(data);
      batchBytes += data.length;
      if (batchBytes >= BLOB_BATCH_BYTES) flushBatch();
      poke();
    },
    error: (e) => {
      encError = encError || e;
      poke();
    },
  });
  encoder.configure(config);

  // 書き出し側が止まったときは読み直しても直らないので、読み直し扱い（InvalidStateError）にしない
  const encoderDown = () => new Error(`書き出しが止まりました（${encError ? describeError(encError) : encoder.state}）`);
  let outIndex = 0;
  await decodeAll(
    file,
    movie,
    (frame, index) => {
      if (encError || encoder.state !== 'configured') throw encoderDown();
      if (!keepFrame[index]) return;
      const f = new VideoFrame(frame, { timestamp: Math.round(outIndex * frameUs), duration: Math.round(frameUs) });
      try {
        encoder.encode(f, { keyFrame: outIndex % gop === 0 });
      } catch (e) {
        throw encoder.state !== 'configured' ? encoderDown() : e;
      } finally {
        f.close();
      }
      outIndex++;
      if (onProgress) onProgress(Math.min(0.98, outIndex / total));
    },
    {
      extraWait: () => until(() => encoder.state !== 'configured' || encoder.encodeQueueSize <= MAX_ENCODE_QUEUE, [encoder]),
      label: '出力・',
    },
  );
  await encoder.flush();
  flushBatch();
  encoder.close();
  if (encError) throw encError;
  if (!description) throw new Error('動画の設定を受け取れませんでした。');
  return { config, description, samples, blobs };
}

/**
 * 音：作り直さず、残す場面の時間に入る AAC のかたまりをそのまま使う。
 * かたまりの真ん中の時刻で場面に入るかを決め、出力の音の長さが映像の長さを追いかけるように選ぶ（ずれがたまらないように）
 */
async function pickAudio(file, movie, kept) {
  const a = movie.audio;
  if (!a) return null;
  const fps = movie.video.fps;
  const packetSec = AAC_FRAME / a.sampleRate;
  const picked = [];
  let videoSec = 0;
  for (const s of kept) {
    const t0 = s.startFrame / fps;
    const t1 = s.endFrame / fps;
    videoSec += t1 - t0;
    for (const p of a.samples) {
      const mid = p.time + packetSec / 2;
      if (mid < t0 || mid >= t1) continue;
      if ((picked.length + 1) * packetSec > videoSec + packetSec / 2) break;
      picked.push(p);
    }
  }
  const reader = new SampleReader(file);
  const samples = [];
  for (const p of picked) samples.push({ data: (await reader.read(p.offset, p.size)).slice() });
  return { sampleRate: a.sampleRate, channels: a.channels, asc: a.asc, samples };
}

/**
 * 残す場面をつないで MP4 を作る。戻り値：{ blob, duration, kept }
 */
export async function render(file, movie, segments, keepIndexes, onProgress) {
  const v = movie.video;
  const keep = new Set(keepIndexes);
  const kept = segments.filter((s) => keep.has(s.index));
  if (!kept.length) throw new Error('残す場面がありません。');
  const keepFrame = new Uint8Array(v.frameCount);
  for (const s of kept) keepFrame.fill(1, s.startFrame, s.endFrame);
  const total = kept.reduce((t, s) => t + s.endFrame - s.startFrame, 0);

  const enc = await encodeKeptFrames(file, movie, keepFrame, total, onProgress);
  // 時刻は 1 コマ = 1000 の単位で書く。B フレームがあれば表示のずれ（ctts）を入れる
  const timescale = Math.round(v.fps * 1000);
  const sampleDuration = 1000;
  const videoSamples = enc.samples.map((c, i) => ({
    size: c.size,
    key: c.key,
    ctsOffset: Math.round((c.pts / 1e6) * timescale) - i * sampleDuration,
  }));
  const audio = await pickAudio(file, movie, kept);

  const blob = buildMp4({
    video: { width: enc.config.width, height: enc.config.height, timescale, sampleDuration, description: enc.description, samples: videoSamples, blobs: enc.blobs },
    audio,
  });
  if (onProgress) onProgress(1);
  return { blob, duration: total / v.fps, kept: kept.length };
}
