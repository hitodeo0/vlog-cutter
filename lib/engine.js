// ブラウザの中だけで、場面を探す・サムネを作る・つなぎ直す。
// 映像の読み書きはブラウザの WebCodecs（端末の動画用の回路）を使う。動画はどこにも送らない。
import { SampleReader, buildMp4 } from './mp4.js';

// ---- 場面の区切りの決まりごと（PC 版 setlog_cutter/src/video.mjs と同じ） ----
const SEARCH_FROM = 1.5;
const SEARCH_TO = 2.5;
const FALLBACK = 2.0;
const MIN_CUT_DIFF = 20;
const WEAK_CUT_DIFF = 4;
const WEAK_CUT_RATIO = 3;
const SMALL = 32;
const THUMB_EVERY = 15; // 何コマごとにサムネ候補を取っておくか（30fps で 0.5 秒ごと）
const THUMB_WIDTH = 160;

export function supported() {
  return typeof VideoDecoder !== 'undefined' && typeof VideoEncoder !== 'undefined' && typeof VideoFrame !== 'undefined';
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// 「待つ」仕組み。細かい時間で何度も確かめるのではなく、コマが出た・処理し終えた・列が減ったときに確かめ直す。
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
function waitQueue(codec, max) {
  return until(() => codec.state !== 'configured' || (codec.decodeQueueSize ?? codec.encodeQueueSize) <= max, [codec]);
}
function makeCanvas(w, h) {
  if (typeof OffscreenCanvas !== 'undefined') return new OffscreenCanvas(w, h);
  const c = document.createElement('canvas');
  c.width = w;
  c.height = h;
  return c;
}

const MAX_HELD_FRAMES = 3; // 読み出し済みで処理待ちのコマをいくつまで抱えるか（iPhone はここが多いと読む仕組みが止まる）
const MAX_STUCK_RESTARTS = 3; // 1コマも進まないまま読み直した回数がこれを超えたらあきらめる
const MAX_RESTARTS = 20;

/**
 * 映像を最初から最後まで読み、表示順に onFrame(frame, frameIndex) を呼ぶ。frame は呼び終わったらこちらで閉じる。
 * 途中で読む仕組み（デコーダー）が止まったら、直前のキーフレームから作り直して続きを読む。
 * 止まった仕組みが出したコマは使えなくなっていることがある（iPhone）ので、そのコマも読み直しに回す。
 */
async function decodeAll(file, movie, onFrame, { onProgress, extraWait, label = '' } = {}) {
  const v = movie.video;
  const samples = v.samples;
  const n = samples.length;
  const config = { codec: v.codec, codedWidth: v.width, codedHeight: v.height, description: v.description };
  let check = null;
  try {
    check = await VideoDecoder.isConfigSupported(config);
  } catch {}
  if (check && !check.supported) throw new Error(`この端末ではこの動画（${v.codec}、${v.width}×${v.height}）を読めませんでした。`);
  const byTimestamp = new Map();
  for (const s of samples) byTimestamp.set(Math.round(s.time * 1e6), s.frame);
  const keySamples = [];
  for (let i = 0; i < n; i++) if (samples[i].key) keySamples.push(i);
  const reader = new SampleReader(file);

  let delivered = 0; // 表示順で、このコマ番号より前は onFrame に渡し終えた
  let held = 0;
  let frameError = null; // onFrame 側の、読み直しても直らない失敗
  let pending = Promise.resolve();
  let start = 0;
  let restarts = 0;
  let stuck = 0;
  let deliveredAtRestart = 0;
  let lastProblem = null;

  // 失敗したとき、どこで止まったかを添えて投げる（原因を調べるため）
  const fail = (e, where) => {
    const name = e && e.name && e.name !== 'Error' ? `${e.name}: ` : '';
    const err = new Error(`${name}${e && e.message ? e.message : e}／${label}${where}・${delivered}/${n}コマ・読み直し${restarts}回・${v.codec} ${v.width}×${v.height}`);
    err.cause = e;
    return err;
  };

  for (;;) {
    let decError = null; // 読む仕組みが止まった
    let broken = null; // 出てきたコマが使えなかった
    const decoder = new VideoDecoder({
      output: (frame) => {
        const index = byTimestamp.get(frame.timestamp);
        if (index === undefined || index < delivered || frameError || broken) {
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
            try {
              frame.close();
            } catch {}
          }
        });
      },
      error: (e) => {
        decError = decError || e;
        poke();
      },
    });
    let i = start;
    try {
      decoder.configure(config);
      for (; i < n; i++) {
        if (decError || broken || frameError || decoder.state !== 'configured') break;
        const s = samples[i];
        const data = await reader.read(s.offset, s.size);
        if (decError || broken || decoder.state !== 'configured') break;
        decoder.decode(new EncodedVideoChunk({ type: s.key ? 'key' : 'delta', timestamp: Math.round(s.time * 1e6), duration: Math.round(s.duration * 1e6), data }));
        await until(() => decoder.state !== 'configured' || frameError || broken || (decoder.decodeQueueSize <= 4 && held <= MAX_HELD_FRAMES), [decoder]);
        if (extraWait) await extraWait();
        if (onProgress && i % 30 === 0) onProgress(delivered / n);
      }
      if (i >= n && !decError && !broken && !frameError && decoder.state === 'configured') await decoder.flush();
    } catch (e) {
      decError = decError || e;
    }
    await pending;
    if (decoder.state !== 'closed') {
      try {
        decoder.close();
      } catch {}
    }
    if (frameError) throw fail(frameError, 'コマの処理');
    if (i >= n && !decError && !broken) break; // 最後まで読めた

    // 途中で止まった：まだ渡していないコマの手前のキーフレームから読み直す
    lastProblem = decError ? [decError, '読み込み'] : broken ? [broken, 'コマの処理'] : [new Error('読み込みが途中で止まりました'), '読み込み'];
    restarts++;
    stuck = delivered > deliveredAtRestart ? 0 : stuck + 1;
    deliveredAtRestart = delivered;
    if (stuck > MAX_STUCK_RESTARTS || restarts > MAX_RESTARTS) throw fail(...lastProblem);
    let k = 0;
    for (const ks of keySamples) if (samples[ks].frame <= delivered) k = ks;
    start = k;
    await sleep(300); // 止まった仕組みが片付くのを少し待つ
  }
  if (onProgress) onProgress(1);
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
  const n = v.frameCount;
  const diffs = new Float32Array(n);
  const small = makeCanvas(SMALL, SMALL);
  const g = small.getContext('2d', { willReadFrequently: true });
  let prev = null;
  const thumbW = THUMB_WIDTH;
  const thumbH = Math.round((thumbW * v.height) / v.width / 2) * 2;
  const thumbCanvas = makeCanvas(thumbW, thumbH);
  const tg = thumbCanvas.getContext('2d', { willReadFrequently: true });
  const candidates = new Map(); // frameIndex → ImageData

  await decodeAll(
    file,
    movie,
    (frame, index) => {
      g.drawImage(frame, 0, 0, SMALL, SMALL);
      const px = g.getImageData(0, 0, SMALL, SMALL).data;
      const cur = new Float32Array(SMALL * SMALL);
      for (let i = 0; i < cur.length; i++) cur[i] = 0.299 * px[i * 4] + 0.587 * px[i * 4 + 1] + 0.114 * px[i * 4 + 2];
      if (index % THUMB_EVERY === 0) {
        tg.drawImage(frame, 0, 0, thumbW, thumbH);
        candidates.set(index, tg.getImageData(0, 0, thumbW, thumbH));
      }
      if (prev) {
        let s = 0;
        for (let i = 0; i < cur.length; i++) s += Math.abs(cur[i] - prev[i]);
        diffs[index] = s / cur.length;
      }
      prev = cur;
    },
    { onProgress: (p) => onProgress && onProgress(p * 0.95), label: '場面探し・' },
  );

  const segments = findSegments(diffs, v.fps);
  // 場面の真ん中にいちばん近い候補をサムネにする
  const keys = [...candidates.keys()];
  const thumbs = segments.map((s) => {
    const mid = (s.startFrame + s.endFrame - 1) / 2;
    let best = null;
    for (const k of keys) if (k >= s.startFrame && k < s.endFrame && (best === null || Math.abs(k - mid) < Math.abs(best - mid))) best = k;
    return best === null ? null : candidates.get(best);
  });
  candidates.clear();
  if (onProgress) onProgress(1);
  return { segments, thumbs };
}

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
  const prevSeg = segments[segments.length - 1];
  if (prevSeg && n - start < 0.3 * fps) prevSeg.endFrame = n;
  else segments.push({ startFrame: start, endFrame: n, guessed: guessedStart });
  return segments.map((s, i) => ({ index: i, ...s, start: s.startFrame / fps, end: s.endFrame / fps }));
}

async function pickEncoderConfig(width, height, fps) {
  const bitrate = Math.round(width * height * fps * 0.19); // 1280×820・30fps で約 6Mbps（PC 版の出力と同じくらい）
  for (const codec of ['avc1.640028', 'avc1.4d0028', 'avc1.640033', 'avc1.42e028']) {
    const config = { codec, width, height, bitrate, framerate: fps, avc: { format: 'avc' }, latencyMode: 'quality' };
    try {
      const r = await VideoEncoder.isConfigSupported(config);
      if (r.supported) return r.config;
    } catch {}
  }
  throw new Error('この端末では動画を作れませんでした（H.264 の書き出しに対応していません）。');
}

/**
 * 残す場面をつないで MP4 を作る。戻り値：{ blob, duration }
 */
export async function render(file, movie, segments, keepIndexes, onProgress) {
  const v = movie.video;
  const keep = new Set(keepIndexes);
  const kept = segments.filter((s) => keep.has(s.index));
  if (!kept.length) throw new Error('残す場面がありません。');
  const keepFrame = new Uint8Array(v.frameCount);
  for (const s of kept) keepFrame.fill(1, s.startFrame, s.endFrame);
  const total = kept.reduce((t, s) => t + s.endFrame - s.startFrame, 0);

  const config = await pickEncoderConfig(v.width, v.height, v.fps);
  const timescale = Math.round(v.fps * 1000);
  const sampleDuration = 1000;
  const frameUs = 1e6 / v.fps;
  const gop = Math.max(1, Math.round(v.fps * 2));
  // できた映像のかたまりは、数 MB ごとに Blob にまとめて手放す（全部を配列で抱えるとメモリを食う）
  const out = [];
  const videoBlobs = [];
  let batch = [];
  let batchBytes = 0;
  const flushBatch = () => {
    if (!batch.length) return;
    videoBlobs.push(new Blob(batch));
    batch = [];
    batchBytes = 0;
  };
  let description = null;
  let encError = null;
  const encoder = new VideoEncoder({
    output: (chunk, meta) => {
      if (meta?.decoderConfig?.description && !description) description = new Uint8Array(meta.decoderConfig.description.slice ? meta.decoderConfig.description.slice(0) : meta.decoderConfig.description);
      const data = new Uint8Array(chunk.byteLength);
      chunk.copyTo(data);
      out.push({ size: data.length, key: chunk.type === 'key', pts: chunk.timestamp });
      batch.push(data);
      batchBytes += data.length;
      if (batchBytes >= 4 * 1024 * 1024) flushBatch();
      poke();
    },
    error: (e) => {
      encError = encError || e;
      poke();
    },
  });
  encoder.configure(config);

  let outIndex = 0;
  await decodeAll(
    file,
    movie,
    (frame, index) => {
      // 書き出し側が止まったときは読み直しても直らないので、読み直し扱い（InvalidStateError）にしない
      const encoderDown = () => new Error(`書き出しが止まりました（${encError ? `${encError.name}: ${encError.message}` : encoder.state}）`);
      if (encError || encoder.state !== 'configured') throw encoderDown();
      if (keepFrame[index]) {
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
      }
      frame.close();
    },
    { extraWait: () => waitQueue(encoder, 6), label: '出力・' },
  );
  await encoder.flush();
  flushBatch();
  encoder.close();
  if (encError) throw encError;
  if (!description) throw new Error('動画の設定を受け取れませんでした。');

  // B フレームがあれば表示時刻のずれ（ctts）を入れる
  const videoSamples = out.map((c, i) => ({
    size: c.size,
    key: c.key,
    ctsOffset: Math.round((c.pts / 1e6) * timescale) - i * sampleDuration,
  }));

  // 音：作り直さず、残す場面の時間に入る AAC のかたまりをそのまま使う。
  // 映像と長さがずれていかないように、出力の音の長さが映像の長さを追いかけるように選ぶ
  let audio = null;
  if (movie.audio) {
    const a = movie.audio;
    const packetSec = 1024 / a.sampleRate;
    const reader = new SampleReader(file);
    const picked = [];
    let videoSec = 0;
    for (const s of kept) {
      const t0 = s.startFrame / v.fps;
      const t1 = s.endFrame / v.fps;
      videoSec += t1 - t0;
      for (const p of a.samples) {
        if (p.time + packetSec / 2 < t0 || p.time + packetSec / 2 >= t1) continue;
        if ((picked.length + 1) * packetSec > videoSec + packetSec / 2) break;
        picked.push(p);
      }
    }
    const samples = [];
    for (const p of picked) samples.push({ data: (await reader.read(p.offset, p.size)).slice() });
    audio = { sampleRate: a.sampleRate, channels: a.channels, asc: a.asc, samples };
  }

  const blob = buildMp4({
    video: { width: config.width, height: config.height, timescale, sampleDuration, description, samples: videoSamples, blobs: videoBlobs },
    audio,
  });
  if (onProgress) onProgress(1);
  return { blob, duration: total / v.fps, kept: kept.length };
}
