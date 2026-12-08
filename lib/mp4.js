// MOV / MP4 の中身を読む（demux）・MP4 を書き出す（mux）小さな部品。外部ライブラリは使わない。
// 対応：映像 H.264（avc1）+ 音声 AAC（mp4a）。2秒vlog の1日動画がこの形式。

export class MovieError extends Error {}

// ================================================================ 読む

const CONTAINERS = new Set(['moov', 'trak', 'mdia', 'minf', 'stbl', 'edts', 'dinf']);
const AAC_RATES = [96000, 88200, 64000, 48000, 44100, 32000, 24000, 22050, 16000, 12000, 11025, 8000, 7350];

const fourcc = (view, p) => String.fromCharCode(view.getUint8(p), view.getUint8(p + 1), view.getUint8(p + 2), view.getUint8(p + 3));
const child = (box, type) => box && box.children.find((c) => c.type === type);
const path = (box, ...types) => types.reduce((b, t) => child(b, t), box);
const hex = (b) => b.toString(16).padStart(2, '0');

/** 箱の頭（大きさ・種類）を読む。remaining はそこからファイル（親の箱）の終わりまでの長さ */
function readBoxHeader(view, p, remaining) {
  let size = view.getUint32(p);
  const type = fourcc(view, p + 4);
  let header = 8;
  if (size === 1) {
    size = Number(view.getBigUint64(p + 8));
    header = 16;
  } else if (size === 0) size = remaining;
  return { type, size, header };
}

/** start〜end の箱を並べる。入れ物の箱（moov など）は中も読む */
function parseBoxes(view, start, end, out = []) {
  let p = start;
  while (p + 8 <= end) {
    const { type, size, header } = readBoxHeader(view, p, end - p);
    if (size < 8 || p + size > end) break;
    const box = { type, start: p, body: p + header, end: p + size, children: [] };
    if (CONTAINERS.has(type)) parseBoxes(view, box.body, box.end, box.children);
    out.push(box);
    p += size;
  }
  return out;
}

/** ファイルの一番上の箱を並べる（中身は読まない） */
async function topLevelBoxes(file) {
  const boxes = [];
  let p = 0;
  while (p + 8 <= file.size) {
    const head = new DataView(await file.slice(p, p + 16).arrayBuffer());
    const { type, size } = readBoxHeader(head, 0, file.size - p);
    if (size < 8) break;
    boxes.push({ type, start: p, size });
    p += size;
  }
  return boxes;
}

/** 「件数 + 同じ形の行」の表を読む（stts・ctts・stsc・stco・co64・stss などの共通の形） */
function readTable(view, box, rowSize, readRow) {
  if (!box) return [];
  const rows = [];
  for (let i = 0, n = view.getUint32(box.body + 4); i < n; i++) rows.push(readRow(box.body + 8 + i * rowSize));
  return rows;
}

/** (件数, 値) の並びを1件ずつに広げる。stts（長さ）・ctts（表示のずれ）で使う */
function expandRuns(runs, count) {
  const out = [];
  for (const [n, value] of runs) for (let k = 0; k < n && out.length < count; k++) out.push(value);
  return out;
}

/** 編集リスト（elst）の、最初に使われる位置（先頭のずらし） */
function readEditStart(view, trak) {
  const elst = path(trak, 'edts', 'elst');
  if (!elst) return 0;
  const v1 = view.getUint8(elst.body) === 1;
  const rows = readTable(view, elst, v1 ? 20 : 12, (q) => (v1 ? Number(view.getBigInt64(q + 8)) : view.getInt32(q + 4)));
  return rows.find((t) => t >= 0) ?? 0;
}

function readTrack(view, trak) {
  const mdia = child(trak, 'mdia');
  const handler = fourcc(view, child(mdia, 'hdlr').body + 8);
  const mdhd = child(mdia, 'mdhd');
  const timescale = view.getUint32(mdhd.body + (view.getUint8(mdhd.body) === 1 ? 20 : 12));
  const stbl = path(mdia, 'minf', 'stbl');
  if (!stbl) return null;
  const table = (type, rowSize, readRow) => readTable(view, child(stbl, type), rowSize, readRow);

  // サンプルの大きさ
  const stsz = child(stbl, 'stsz');
  const fixedSize = view.getUint32(stsz.body + 4);
  const count = view.getUint32(stsz.body + 8);
  const sizes = Array.from({ length: count }, (_, i) => fixedSize || view.getUint32(stsz.body + 12 + i * 4));

  // サンプルの位置：チャンクの位置（stco / co64）と、チャンクごとのサンプル数（stsc）から出す
  const chunkOffsets = child(stbl, 'stco') ? table('stco', 4, (q) => view.getUint32(q)) : table('co64', 8, (q) => Number(view.getBigUint64(q)));
  const stsc = table('stsc', 12, (q) => ({ first: view.getUint32(q) - 1, per: view.getUint32(q + 4) }));
  const offsets = [];
  stsc.forEach((e, i) => {
    const lastChunk = i + 1 < stsc.length ? stsc[i + 1].first : chunkOffsets.length;
    for (let c = e.first; c < lastChunk && offsets.length < count; c++) {
      let off = chunkOffsets[c];
      for (let k = 0; k < e.per && offsets.length < count; k++) {
        offsets.push(off);
        off += sizes[offsets.length - 1];
      }
    }
  });

  // 時刻：並べる順の時刻（stts の長さを足していく）＋ 表示のずれ（ctts）− 先頭のずらし（elst）
  const durations = expandRuns(table('stts', 8, (q) => [view.getUint32(q), view.getUint32(q + 4)]), count);
  const ctsOffsets = expandRuns(table('ctts', 8, (q) => [view.getUint32(q), view.getInt32(q + 4)]), count);
  const mediaStart = readEditStart(view, trak);
  const stss = child(stbl, 'stss');
  const keys = stss ? new Set(table('stss', 4, (q) => view.getUint32(q) - 1)) : null;

  const samples = new Array(count);
  let dts = 0;
  for (let i = 0; i < count; i++) {
    samples[i] = {
      offset: offsets[i],
      size: sizes[i],
      dts,
      time: (dts + (ctsOffsets[i] || 0) - mediaStart) / timescale, // 表示する時刻（秒）
      duration: durations[i] / timescale,
      key: keys ? keys.has(i) : true,
    };
    dts += durations[i];
  }

  const stsd = child(stbl, 'stsd');
  const entryStart = stsd.body + 8;
  const entry = { start: entryStart, end: entryStart + view.getUint32(entryStart), format: fourcc(view, entryStart + 4) };
  return { handler, timescale, samples, entry };
}

/** 決まった形でない場所（サンプルエントリーの後ろ）から、名前で箱を探す */
function findInside(view, start, end, type) {
  for (let p = start; p + 8 <= end; p++) {
    if (fourcc(view, p + 4) !== type) continue;
    const size = view.getUint32(p);
    if (size >= 8 && p + size <= end) return { start: p, body: p + 8, end: p + size };
  }
  return null;
}

/** esds の中から AAC の設定（AudioSpecificConfig）を取り出す */
function readEsds(view, esds) {
  let p = esds.body + 4; // version/flags
  const readLen = () => {
    let len = 0;
    for (let i = 0; i < 4; i++) {
      const b = view.getUint8(p++);
      len = (len << 7) | (b & 0x7f);
      if (!(b & 0x80)) break;
    }
    return len;
  };
  while (p < esds.end) {
    const tag = view.getUint8(p++);
    const len = readLen();
    if (tag === 0x03) {
      p += 2; // ES_ID
      const flags = view.getUint8(p++);
      if (flags & 0x80) p += 2;
      if (flags & 0x40) p += view.getUint8(p) + 1;
      if (flags & 0x20) p += 2;
    } else if (tag === 0x04) p += 13;
    else if (tag === 0x05) return new Uint8Array(view.buffer, view.byteOffset + p, len).slice();
    else p += len;
  }
  return null;
}

function readVideo(view, vt) {
  if (vt.entry.format !== 'avc1' && vt.entry.format !== 'avc3') {
    throw new MovieError(`この映像の形式（${vt.entry.format}）には対応していません。1日のまとめ動画（H.264）を選んでください。`);
  }
  // 映像の大きさはサンプルエントリーの決まった位置、設定（avcC）はその後ろ
  const width = view.getUint16(vt.entry.start + 32);
  const height = view.getUint16(vt.entry.start + 34);
  const avcC = findInside(view, vt.entry.start + 86, vt.entry.end, 'avcC');
  if (!avcC) throw new MovieError('映像の設定（avcC）が見つかりませんでした。');
  const description = new Uint8Array(view.buffer, avcC.body, avcC.end - avcC.body).slice();
  const codec = `avc1.${hex(description[1])}${hex(description[2])}${hex(description[3])}`;

  // 表示順の番号（frame）をつける（B フレームで並べる順と表示順が違っても大丈夫なように）
  const samples = vt.samples;
  const order = samples.map((_, i) => i).sort((a, b) => samples[a].time - samples[b].time);
  order.forEach((sampleIndex, frameIndex) => (samples[sampleIndex].frame = frameIndex));
  const first = samples[order[0]];
  const last = samples[order[order.length - 1]];
  const frameDur = samples[order[1]] ? samples[order[1]].time - first.time : samples[0].duration;
  const fps = Math.round((1 / frameDur) * 1000) / 1000;
  return {
    video: { codec, description, width, height, fps, frameCount: samples.length, samples },
    duration: last.time + last.duration - first.time,
  };
}

function readAudio(view, at) {
  if (!at || at.entry.format !== 'mp4a') return null;
  const esds = findInside(view, at.entry.start + 28, at.entry.end, 'esds');
  const asc = esds && readEsds(view, esds);
  if (!asc || asc.length < 2) return null;
  const freqIndex = ((asc[0] & 0x07) << 1) | (asc[1] >> 7);
  const channels = (asc[1] >> 3) & 0x0f;
  return { asc, sampleRate: AAC_RATES[freqIndex] || at.timescale, channels: channels || 2, timescale: at.timescale, samples: at.samples };
}

/**
 * 動画ファイルを開いて、映像・音声のサンプルの一覧を作る。中身（映像のデータ）はまだ読まない。
 * 戻り値：{ video: { codec, description, width, height, fps, frameCount, samples }, audio, duration }
 */
export async function openMovie(file) {
  const tops = await topLevelBoxes(file);
  const moovTop = tops.find((b) => b.type === 'moov');
  if (!moovTop || !tops.some((b) => b.type === 'mdat')) throw new MovieError('動画（MOV / MP4）として読めませんでした。');
  const view = new DataView(await file.slice(moovTop.start, moovTop.start + moovTop.size).arrayBuffer());
  const [moov] = parseBoxes(view, 0, view.byteLength);
  const tracks = moov.children.filter((c) => c.type === 'trak').map((t) => readTrack(view, t)).filter(Boolean);

  const vt = tracks.find((t) => t.handler === 'vide');
  if (!vt) throw new MovieError('映像が見つかりませんでした。');
  const { video, duration } = readVideo(view, vt);
  const audio = readAudio(view, tracks.find((t) => t.handler === 'soun'));
  return { video, audio, duration };
}

/** サンプルのデータを読む道具（小さな読み込みを何千回もしないように、8MB ずつまとめて読む） */
export class SampleReader {
  constructor(file, blockSize = 8 * 1024 * 1024) {
    this.file = file;
    this.blockSize = blockSize;
    this.blockStart = -1;
    this.block = null;
  }
  async read(offset, size) {
    if (!this.block || offset < this.blockStart || offset + size > this.blockStart + this.block.byteLength) {
      this.blockStart = offset;
      const end = Math.min(this.file.size, offset + Math.max(this.blockSize, size));
      this.block = new Uint8Array(await this.file.slice(offset, end).arrayBuffer());
    }
    return this.block.subarray(offset - this.blockStart, offset - this.blockStart + size);
  }
}

// ================================================================ 書く

/** バイト列をつなぐ */
function concat(parts) {
  const out = new Uint8Array(parts.reduce((t, p) => t + p.length, 0));
  let p = 0;
  for (const part of parts) {
    out.set(part, p);
    p += part.length;
  }
  return out;
}

/** 数や文字を順に書いてバイト列にする道具 */
class Writer {
  constructor() {
    this.parts = [];
  }
  bytes(arr) {
    this.parts.push(arr);
    return this;
  }
  #num(size, set, v) {
    const a = new Uint8Array(size);
    set(new DataView(a.buffer), v);
    return this.bytes(a);
  }
  u8(v) {
    return this.#num(1, (d, x) => d.setUint8(0, x & 0xff), v);
  }
  u16(v) {
    return this.#num(2, (d, x) => d.setUint16(0, x & 0xffff), v);
  }
  u24(v) {
    return this.u8(v >> 16).u16(v);
  }
  u32(v) {
    return this.#num(4, (d, x) => d.setUint32(0, x >>> 0), v);
  }
  i32(v) {
    return this.#num(4, (d, x) => d.setInt32(0, x), v);
  }
  str(s) {
    return this.bytes(new TextEncoder().encode(s));
  }
  zeros(n) {
    return this.bytes(new Uint8Array(n));
  }
  done() {
    return concat(this.parts);
  }
}

/** 箱：大きさ(4) + 種類(4) + 中身 */
function box(type, ...contents) {
  const body = concat(contents);
  return new Writer().u32(8 + body.length).str(type).bytes(body).done();
}
/** 版・フラグつきの箱。build(w) で中身を書く */
function fullBox(type, version, flags, build) {
  const w = new Writer().u8(version).u24(flags);
  build(w);
  return box(type, w.done());
}
/** esds の中の記述子：タグ(1) + 長さ(1) + 中身 */
function descriptor(tag, ...contents) {
  const body = concat(contents);
  return new Writer().u8(tag).u8(body.length).bytes(body).done();
}
/** 件数 + 行 の表の箱 */
function tableBox(type, version, rows, writeRow) {
  return fullBox(type, version, 0, (w) => {
    w.u32(rows.length);
    for (const r of rows) writeRow(w, r);
  });
}

const MATRIX = [0x00010000, 0, 0, 0, 0x00010000, 0, 0, 0, 0x40000000];
const sampleSize = (s) => s.size ?? s.data.length;

function sttsBox(durations) {
  const runs = [];
  for (const d of durations) {
    const last = runs[runs.length - 1];
    if (last && last[1] === d) last[0]++;
    else runs.push([1, d]);
  }
  return tableBox('stts', 0, runs, (w, [c, d]) => w.u32(c).u32(d));
}
/** サンプルの表（stbl）。1チャンク = 1サンプルで書く */
function sampleTables({ stsd, samples, sampleDuration, offsets, extra = [] }) {
  return box(
    'stbl',
    stsd,
    sttsBox(samples.map(() => sampleDuration)),
    ...extra,
    fullBox('stsz', 0, 0, (w) => {
      w.u32(0).u32(samples.length);
      for (const s of samples) w.u32(sampleSize(s));
    }),
    fullBox('stsc', 0, 0, (w) => w.u32(1).u32(1).u32(1).u32(1)),
    tableBox('stco', 0, offsets, (w, o) => w.u32(o)),
  );
}
function tkhd(trackId, duration, { width = 0, height = 0, volume = 0 }) {
  return fullBox('tkhd', 0, 3, (w) => {
    w.u32(0).u32(0).u32(trackId).u32(0).u32(duration).zeros(8).u16(0).u16(0).u16(volume).u16(0);
    for (const m of MATRIX) w.u32(m);
    w.u32(width << 16).u32(height << 16);
  });
}
/** トラック（trak）。映像・音声で共通の形 */
function trak({ id, movieDuration, size, timescale, duration, handler, handlerName, mediaHeader, stbl }) {
  return box(
    'trak',
    tkhd(id, movieDuration, size),
    box(
      'mdia',
      fullBox('mdhd', 0, 0, (w) => w.u32(0).u32(0).u32(timescale).u32(duration).u16(0x55c4).u16(0)),
      fullBox('hdlr', 0, 0, (w) => w.u32(0).str(handler).zeros(12).str(handlerName).u8(0)),
      box('minf', mediaHeader, box('dinf', fullBox('dref', 0, 0, (w) => w.u32(1).bytes(fullBox('url ', 0, 1, () => {})))), stbl),
    ),
  );
}

/** samples を pos から順に置いたときの位置の一覧。戻り値：[位置の一覧, 次の位置] */
function layout(samples, pos) {
  const offsets = samples.map((s) => {
    const o = pos;
    pos += sampleSize(s);
    return o;
  });
  return [offsets, pos];
}

/**
 * MP4 を組み立てて Blob にする。
 * video: { width, height, timescale, sampleDuration, description, samples: [{ data | size, key, ctsOffset }], blobs? }
 *   blobs があれば、映像の中身は samples の data ではなく blobs（順につないだもの）を使う
 * audio: { sampleRate, channels, asc, samples: [{ data }] } または null
 */
export function buildMp4({ video, audio }) {
  const MOVIE_TIMESCALE = 1000;
  const vDur = video.samples.length * video.sampleDuration;
  const vDurMovie = Math.round((vDur / video.timescale) * MOVIE_TIMESCALE);
  const aDur = audio ? audio.samples.length * 1024 : 0;
  const aDurMovie = audio ? Math.round((aDur / audio.sampleRate) * MOVIE_TIMESCALE) : 0;

  const ftyp = box('ftyp', new Writer().str('isom').u32(512).str('isomiso2avc1mp41').done());

  const buildMoov = (vOffsets, aOffsets) => {
    const avc1 = box(
      'avc1',
      new Writer().zeros(6).u16(1).zeros(16).u16(video.width).u16(video.height).u32(0x00480000).u32(0x00480000).u32(0).u16(1).zeros(32).u16(0x18).u16(0xffff).done(),
      box('avcC', video.description),
    );
    const keyNumbers = video.samples.map((s, i) => (s.key ? i + 1 : 0)).filter(Boolean);
    const tracks = [
      trak({
        id: 1,
        movieDuration: vDurMovie,
        size: { width: video.width, height: video.height },
        timescale: video.timescale,
        duration: vDur,
        handler: 'vide',
        handlerName: 'VideoHandler',
        mediaHeader: fullBox('vmhd', 0, 1, (w) => w.u16(0).zeros(6)),
        stbl: sampleTables({
          stsd: fullBox('stsd', 0, 0, (w) => w.u32(1).bytes(avc1)),
          samples: video.samples,
          sampleDuration: video.sampleDuration,
          offsets: vOffsets,
          extra: [
            // B フレームがあるときだけ表示のずれ（ctts）を書く
            ...(video.samples.some((s) => s.ctsOffset) ? [tableBox('ctts', 1, video.samples, (w, s) => w.u32(1).i32(s.ctsOffset || 0))] : []),
            tableBox('stss', 0, keyNumbers, (w, k) => w.u32(k)),
          ],
        }),
      }),
    ];
    if (audio) {
      const esds = fullBox('esds', 0, 0, (w) =>
        w.bytes(
          descriptor(
            0x03,
            new Writer().u16(0).u8(0).done(),
            descriptor(0x04, new Writer().u8(0x40).u8(0x15).u24(0).u32(0).u32(0).done(), descriptor(0x05, audio.asc)),
            descriptor(0x06, Uint8Array.of(0x02)),
          ),
        ),
      );
      const mp4a = box('mp4a', new Writer().zeros(6).u16(1).zeros(8).u16(audio.channels).u16(16).u16(0).u16(0).u32(audio.sampleRate << 16).done(), esds);
      tracks.push(
        trak({
          id: 2,
          movieDuration: aDurMovie,
          size: { volume: 0x0100 },
          timescale: audio.sampleRate,
          duration: aDur,
          handler: 'soun',
          handlerName: 'SoundHandler',
          mediaHeader: fullBox('smhd', 0, 0, (w) => w.u16(0).u16(0)),
          stbl: sampleTables({ stsd: fullBox('stsd', 0, 0, (w) => w.u32(1).bytes(mp4a)), samples: audio.samples, sampleDuration: 1024, offsets: aOffsets }),
        }),
      );
    }
    const mvhd = fullBox('mvhd', 0, 0, (w) => {
      w.u32(0).u32(0).u32(MOVIE_TIMESCALE).u32(Math.max(vDurMovie, aDurMovie)).u32(0x00010000).u16(0x0100).zeros(10);
      for (const m of MATRIX) w.u32(m);
      w.zeros(24).u32(tracks.length + 1);
    });
    return box('moov', mvhd, ...tracks);
  };

  // moov の中に中身の位置を書くので、1回目は位置 0 で仮に作って moov の大きさを知り、2回目に本当の位置で作る
  const aSamples = audio ? audio.samples : [];
  const moovSize = buildMoov(video.samples.map(() => 0), aSamples.map(() => 0)).length;
  const [vOffsets, afterVideo] = layout(video.samples, ftyp.length + moovSize + 8);
  const [aOffsets, end] = layout(aSamples, afterVideo);
  const moov = buildMoov(vOffsets, aOffsets);
  const mdatHead = new Writer().u32(end - ftyp.length - moov.length).str('mdat').done();
  const videoData = video.blobs || video.samples.map((s) => s.data);
  return new Blob([ftyp, moov, mdatHead, ...videoData, ...aSamples.map((s) => s.data)], { type: 'video/mp4' });
}
