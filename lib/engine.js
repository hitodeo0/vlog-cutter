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
const THUMB_EVERY = 8; // 何コマごとにサムネ候補を取っておくか
const THUMB_WIDTH = 200;

export function supported() {
  return typeof VideoDecoder !== 'undefined' && typeof VideoEncoder !== 'undefined' && typeof VideoFrame !== 'undefined';
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitQueue(codec, max) {
  while (codec.state === 'configured' && (codec.decodeQueueSize ?? codec.encodeQueueSize) > max) await sleep(2);
}
function makeCanvas(w, h) {
  if (typeof OffscreenCanvas !== 'undefined') return new OffscreenCanvas(w, h);
  const c = document.createElement('canvas');
  c.width = w;
  c.height = h;
  return c;
}

/** 映像を最初から最後まで読み、表示順に onFrame(frame, frameIndex) を呼ぶ。frame は onFrame の中で close する */
async function decodeAll(file, movie, onFrame, { onProgress, extraWait } = {}) {
  const v = movie.video;
  const byTimestamp = new Map();
  let error = null;
  let pending = Promise.resolve();
  const decoder = new VideoDecoder({
    output: (frame) => {
      const index = byTimestamp.get(frame.timestamp);
      // onFrame が非同期でも順番が崩れないように、つなげて待つ
      pending = pending.then(() => onFrame(frame, index)).catch((e) => {
        error = error || e;
        try {
          frame.close();
        } catch {}
      });
    },
    error: (e) => (error = error || e),
  });
  decoder.configure({ codec: v.codec, codedWidth: v.width, codedHeight: v.height, description: v.description });
  const reader = new SampleReader(file);
  const n = v.samples.length;
  for (let i = 0; i < n; i++) {
    if (error) break;
    const s = v.samples[i];
    const ts = Math.round(s.time * 1e6);
    byTimestamp.set(ts, s.frame);
    const data = await reader.read(s.offset, s.size);
    decoder.decode(new EncodedVideoChunk({ type: s.key ? 'key' : 'delta', timestamp: ts, duration: Math.round(s.duration * 1e6), data }));
    await waitQueue(decoder, 8);
    if (extraWait) await extraWait();
    if (onProgress && i % 30 === 0) onProgress(i / n);
  }
  if (!error) await decoder.flush().catch((e) => (error = error || e));
  await pending;
  decoder.close();
  if (error) throw error;
  if (onProgress) onProgress(1);
}

/**
 * 場面を探す。戻り値：{ segments, thumbs }
 * segments: [{ index, startFrame, endFrame, start, end, guessed }]
 * thumbs: 場面ごとのサムネの Blob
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
  const candidates = new Map(); // frameIndex → ImageBitmap

  await decodeAll(
    file,
    movie,
    async (frame, index) => {
      g.drawImage(frame, 0, 0, SMALL, SMALL);
      const px = g.getImageData(0, 0, SMALL, SMALL).data;
      const cur = new Float32Array(SMALL * SMALL);
      for (let i = 0; i < cur.length; i++) cur[i] = 0.299 * px[i * 4] + 0.587 * px[i * 4 + 1] + 0.114 * px[i * 4 + 2];
      if (prev) {
        let s = 0;
        for (let i = 0; i < cur.length; i++) s += Math.abs(cur[i] - prev[i]);
        diffs[index] = s / cur.length;
      }
      prev = cur;
      if (index % THUMB_EVERY === 0) {
        try {
          candidates.set(index, await createImageBitmap(frame, { resizeWidth: thumbW, resizeHeight: thumbH, resizeQuality: 'medium' }));
        } catch {}
      }
      frame.close();
    },
    { onProgress: (p) => onProgress && onProgress(p * 0.95) },
  );

  const segments = findSegments(diffs, v.fps);
  // 場面の真ん中にいちばん近い候補をサムネにする（画像ファイルにはせず、小さい画像のまま渡す）
  const keys = [...candidates.keys()];
  const used = new Set();
  const thumbs = segments.map((s) => {
    const mid = (s.startFrame + s.endFrame - 1) / 2;
    let best = null;
    for (const k of keys) if (k >= s.startFrame && k < s.endFrame && (best === null || Math.abs(k - mid) < Math.abs(best - mid))) best = k;
    if (best === null) return null;
    used.add(best);
    return candidates.get(best);
  });
  for (const [k, b] of candidates) if (!used.has(k)) b.close();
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
  const out = [];
  let description = null;
  let encError = null;
  const encoder = new VideoEncoder({
    output: (chunk, meta) => {
      if (meta?.decoderConfig?.description && !description) description = new Uint8Array(meta.decoderConfig.description.slice ? meta.decoderConfig.description.slice(0) : meta.decoderConfig.description);
      const data = new Uint8Array(chunk.byteLength);
      chunk.copyTo(data);
      out.push({ data, key: chunk.type === 'key', pts: chunk.timestamp });
    },
    error: (e) => (encError = encError || e),
  });
  encoder.configure(config);

  let outIndex = 0;
  await decodeAll(
    file,
    movie,
    (frame, index) => {
      if (encError) throw encError;
      if (keepFrame[index]) {
        const f = new VideoFrame(frame, { timestamp: Math.round(outIndex * frameUs), duration: Math.round(frameUs) });
        encoder.encode(f, { keyFrame: outIndex % gop === 0 });
        f.close();
        outIndex++;
        if (onProgress) onProgress(Math.min(0.98, outIndex / total));
      }
      frame.close();
    },
    { extraWait: () => waitQueue(encoder, 6) },
  );
  await encoder.flush();
  encoder.close();
  if (encError) throw encError;
  if (!description) throw new Error('動画の設定を受け取れませんでした。');

  // B フレームがあれば表示時刻のずれ（ctts）を入れる
  const videoSamples = out.map((c, i) => ({
    data: c.data,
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
    video: { width: config.width, height: config.height, timescale, sampleDuration, description, samples: videoSamples },
    audio,
  });
  if (onProgress) onProgress(1);
  return { blob, duration: total / v.fps, kept: kept.length };
}
