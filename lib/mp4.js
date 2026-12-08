// MOV / MP4 の中身を読む（demux）・MP4 を書き出す（mux）小さな部品。外部ライブラリは使わない。
// 対応：映像 H.264（avc1）+ 音声 AAC（mp4a）。2秒vlog の1日動画がこの形式。

// ---------------------------------------------------------------- 読む

const CONTAINERS = new Set(['moov', 'trak', 'mdia', 'minf', 'stbl', 'edts', 'dinf']);

function parseBoxes(view, start, end, out = []) {
  let p = start;
  while (p + 8 <= end) {
    let size = view.getUint32(p);
    const type = fourcc(view, p + 4);
    let hdr = 8;
    if (size === 1) {
      size = Number(view.getBigUint64(p + 8));
      hdr = 16;
    } else if (size === 0) size = end - p;
    if (size < 8 || p + size > end) break;
    const box = { type, start: p, body: p + hdr, end: p + size, children: [] };
    if (CONTAINERS.has(type)) parseBoxes(view, box.body, box.end, box.children);
    out.push(box);
    p += size;
  }
  return out;
}
const fourcc = (view, p) => String.fromCharCode(view.getUint8(p), view.getUint8(p + 1), view.getUint8(p + 2), view.getUint8(p + 3));
const child = (box, type) => box && box.children.find((c) => c.type === type);
const path = (box, ...types) => types.reduce((b, t) => child(b, t), box);

/** ファイルの一番上の箱を並べる（中身は読まない） */
async function topLevelBoxes(file) {
  const boxes = [];
  let p = 0;
  while (p + 8 <= file.size) {
    const head = new DataView(await file.slice(p, p + 16).arrayBuffer());
    let size = head.getUint32(0);
    const type = fourcc(head, 4);
    if (size === 1) size = Number(head.getBigUint64(8));
    else if (size === 0) size = file.size - p;
    if (size < 8) break;
    boxes.push({ type, start: p, size });
    p += size;
  }
  return boxes;
}

function readTrack(view, trak) {
  const mdia = child(trak, 'mdia');
  const hdlr = child(mdia, 'hdlr');
  const handler = fourcc(view, hdlr.body + 8);
  const mdhd = child(mdia, 'mdhd');
  const v1 = view.getUint8(mdhd.body) === 1;
  const timescale = view.getUint32(mdhd.body + (v1 ? 20 : 12));
  const stbl = path(mdia, 'minf', 'stbl');
  if (!stbl) return null;

  // 編集リスト（先頭のずらし）
  let mediaStart = 0;
  const elst = path(trak, 'edts', 'elst');
  if (elst) {
    const ev = view.getUint8(elst.body);
    const count = view.getUint32(elst.body + 4);
    let q = elst.body + 8;
    for (let i = 0; i < count; i++) {
      const mediaTime = ev === 1 ? Number(view.getBigInt64(q + 8)) : view.getInt32(q + 4);
      if (mediaTime >= 0) {
        mediaStart = mediaTime;
        break;
      }
      q += ev === 1 ? 20 : 12;
    }
  }

  // サンプルの大きさ
  const stsz = child(stbl, 'stsz');
  const fixedSize = view.getUint32(stsz.body + 4);
  const count = view.getUint32(stsz.body + 8);
  const sizes = new Array(count);
  for (let i = 0; i < count; i++) sizes[i] = fixedSize || view.getUint32(stsz.body + 12 + i * 4);

  // チャンクの位置
  const stco = child(stbl, 'stco');
  const co64 = child(stbl, 'co64');
  const chunkOffsets = [];
  if (stco) for (let i = 0, n = view.getUint32(stco.body + 4); i < n; i++) chunkOffsets.push(view.getUint32(stco.body + 8 + i * 4));
  else for (let i = 0, n = view.getUint32(co64.body + 4); i < n; i++) chunkOffsets.push(Number(view.getBigUint64(co64.body + 8 + i * 8)));

  // サンプル → チャンク
  const stsc = child(stbl, 'stsc');
  const stscEntries = [];
  for (let i = 0, n = view.getUint32(stsc.body + 4); i < n; i++) {
    const q = stsc.body + 8 + i * 12;
    stscEntries.push({ first: view.getUint32(q), per: view.getUint32(q + 4) });
  }
  const offsets = new Array(count);
  let s = 0;
  for (let e = 0; e < stscEntries.length && s < count; e++) {
    const firstChunk = stscEntries[e].first - 1;
    const lastChunk = e + 1 < stscEntries.length ? stscEntries[e + 1].first - 1 : chunkOffsets.length;
    for (let c = firstChunk; c < lastChunk && s < count; c++) {
      let off = chunkOffsets[c];
      for (let k = 0; k < stscEntries[e].per && s < count; k++) {
        offsets[s] = off;
        off += sizes[s];
        s++;
      }
    }
  }

  // 時刻
  const stts = child(stbl, 'stts');
  const dts = new Array(count);
  const durs = new Array(count);
  let t = 0;
  s = 0;
  for (let i = 0, n = view.getUint32(stts.body + 4); i < n; i++) {
    const c = view.getUint32(stts.body + 8 + i * 8);
    const d = view.getUint32(stts.body + 12 + i * 8);
    for (let k = 0; k < c && s < count; k++, s++) {
      dts[s] = t;
      durs[s] = d;
      t += d;
    }
  }
  const cts = dts.slice();
  const ctts = child(stbl, 'ctts');
  if (ctts) {
    s = 0;
    for (let i = 0, n = view.getUint32(ctts.body + 4); i < n; i++) {
      const c = view.getUint32(ctts.body + 8 + i * 8);
      const o = view.getInt32(ctts.body + 12 + i * 8);
      for (let k = 0; k < c && s < count; k++, s++) cts[s] += o;
    }
  }
  const stss = child(stbl, 'stss');
  let keys = null;
  if (stss) {
    keys = new Set();
    for (let i = 0, n = view.getUint32(stss.body + 4); i < n; i++) keys.add(view.getUint32(stss.body + 8 + i * 4) - 1);
  }

  const samples = new Array(count);
  for (let i = 0; i < count; i++) {
    samples[i] = {
      offset: offsets[i],
      size: sizes[i],
      dts: dts[i],
      // 表示する時刻（秒）。編集リストのずらしを引く
      time: (cts[i] - mediaStart) / timescale,
      duration: durs[i] / timescale,
      key: keys ? keys.has(i) : true,
    };
  }

  const stsd = child(stbl, 'stsd');
  const entryStart = stsd.body + 8;
  const entrySize = view.getUint32(entryStart);
  const format = fourcc(view, entryStart + 4);
  const entry = { start: entryStart, end: entryStart + entrySize, format };
  return { handler, timescale, samples, entry };
}

function findInside(view, start, end, type) {
  for (let p = start; p + 8 <= end; p++) {
    if (fourcc(view, p + 4) === type) {
      const size = view.getUint32(p);
      if (size >= 8 && p + size <= end) return { start: p, body: p + 8, end: p + size };
    }
  }
  return null;
}

// esds の中から AudioSpecificConfig を取り出す
function readEsds(view, esds) {
  let p = esds.body + 4; // version/flags
  const end = esds.end;
  const readLen = () => {
    let len = 0;
    for (let i = 0; i < 4; i++) {
      const b = view.getUint8(p++);
      len = (len << 7) | (b & 0x7f);
      if (!(b & 0x80)) break;
    }
    return len;
  };
  while (p < end) {
    const tag = view.getUint8(p++);
    const len = readLen();
    if (tag === 0x03) {
      p += 2; // ES_ID
      const flags = view.getUint8(p++);
      if (flags & 0x80) p += 2;
      if (flags & 0x40) p += view.getUint8(p) + 1;
      if (flags & 0x20) p += 2;
    } else if (tag === 0x04) {
      p += 13;
    } else if (tag === 0x05) {
      return new Uint8Array(view.buffer, view.byteOffset + p, len).slice();
    } else p += len;
  }
  return null;
}

const AAC_RATES = [96000, 88200, 64000, 48000, 44100, 32000, 24000, 22050, 16000, 12000, 11025, 8000, 7350];

/**
 * 動画ファイルを開いて、映像・音声のサンプルの一覧を作る。
 * 中身（映像のデータ）はまだ読まない。
 */
export async function openMovie(file) {
  const tops = await topLevelBoxes(file);
  const moovTop = tops.find((b) => b.type === 'moov');
  if (!moovTop || !tops.some((b) => b.type === 'mdat')) throw new MovieError('動画（MOV / MP4）として読めませんでした。');
  const buf = await file.slice(moovTop.start, moovTop.start + moovTop.size).arrayBuffer();
  const view = new DataView(buf);
  const [moov] = parseBoxes(view, 0, buf.byteLength);
  const tracks = moov.children.filter((c) => c.type === 'trak').map((t) => readTrack(view, t)).filter(Boolean);

  const vt = tracks.find((t) => t.handler === 'vide');
  if (!vt) throw new MovieError('映像が見つかりませんでした。');
  if (vt.entry.format !== 'avc1' && vt.entry.format !== 'avc3') {
    throw new MovieError(`この映像の形式（${vt.entry.format}）には対応していません。1日のまとめ動画（H.264）を選んでください。`);
  }
  // 映像の大きさ（サンプルエントリーの決まった位置）
  const width = view.getUint16(vt.entry.start + 32);
  const height = view.getUint16(vt.entry.start + 34);
  const avcC = findInside(view, vt.entry.start + 86, vt.entry.end, 'avcC');
  if (!avcC) throw new MovieError('映像の設定（avcC）が見つかりませんでした。');
  const description = new Uint8Array(buf, avcC.body, avcC.end - avcC.body).slice();
  const hex = (b) => b.toString(16).padStart(2, '0');
  const codec = `avc1.${hex(description[1])}${hex(description[2])}${hex(description[3])}`;

  // 表示順の番号をつける（B フレームがあっても大丈夫なように）
  const order = vt.samples.map((s, i) => i).sort((a, b) => vt.samples[a].time - vt.samples[b].time);
  order.forEach((sampleIndex, frameIndex) => (vt.samples[sampleIndex].frame = frameIndex));
  const t0 = vt.samples[order[0]].time;
  const frameDur = vt.samples[order[1]] ? vt.samples[order[1]].time - t0 : vt.samples[0].duration;
  const fps = Math.round((1 / frameDur) * 1000) / 1000;

  let audio = null;
  const at = tracks.find((t) => t.handler === 'soun');
  if (at && at.entry.format === 'mp4a') {
    const esds = findInside(view, at.entry.start + 28, at.entry.end, 'esds');
    const asc = esds && readEsds(view, esds);
    if (asc && asc.length >= 2) {
      const freqIndex = ((asc[0] & 0x07) << 1) | (asc[1] >> 7);
      const channels = (asc[1] >> 3) & 0x0f;
      audio = { asc, sampleRate: AAC_RATES[freqIndex] || at.timescale, channels: channels || 2, timescale: at.timescale, samples: at.samples };
    }
  }

  const lastFrame = vt.samples[order[order.length - 1]];
  return {
    video: { codec, description, width, height, fps, frameCount: vt.samples.length, samples: vt.samples },
    audio,
    duration: lastFrame.time + lastFrame.duration - t0,
  };
}

export class MovieError extends Error {}

/** サンプルのデータをまとめて読む道具（小さな読み込みを何千回もしないように、8MB ずつ読む） */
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

// ---------------------------------------------------------------- 書く

class Writer {
  constructor() {
    this.parts = [];
    this.length = 0;
  }
  bytes(arr) {
    this.parts.push(arr);
    this.length += arr.length;
    return this;
  }
  u8(v) {
    return this.bytes(Uint8Array.of(v & 0xff));
  }
  u16(v) {
    return this.bytes(Uint8Array.of((v >> 8) & 0xff, v & 0xff));
  }
  u24(v) {
    return this.bytes(Uint8Array.of((v >> 16) & 0xff, (v >> 8) & 0xff, v & 0xff));
  }
  u32(v) {
    const a = new Uint8Array(4);
    new DataView(a.buffer).setUint32(0, v >>> 0);
    return this.bytes(a);
  }
  i32(v) {
    const a = new Uint8Array(4);
    new DataView(a.buffer).setInt32(0, v);
    return this.bytes(a);
  }
  str(s) {
    return this.bytes(new TextEncoder().encode(s));
  }
  zeros(n) {
    return this.bytes(new Uint8Array(n));
  }
  done() {
    const out = new Uint8Array(this.length);
    let p = 0;
    for (const part of this.parts) {
      out.set(part, p);
      p += part.length;
    }
    return out;
  }
}

function box(type, ...contents) {
  const body = new Writer();
  for (const c of contents) body.bytes(c);
  const w = new Writer().u32(8 + body.length).str(type);
  return w.bytes(body.done()).done();
}
function fullBox(type, version, flags, build) {
  const w = new Writer().u8(version).u24(flags);
  build(w);
  return box(type, w.done());
}
const MATRIX = [0x00010000, 0, 0, 0, 0x00010000, 0, 0, 0, 0x40000000];

function sttsBox(durations) {
  const runs = [];
  for (const d of durations) {
    const last = runs[runs.length - 1];
    if (last && last[1] === d) last[0]++;
    else runs.push([1, d]);
  }
  return fullBox('stts', 0, 0, (w) => {
    w.u32(runs.length);
    for (const [c, d] of runs) w.u32(c).u32(d);
  });
}
function sampleTables(samples, durations, offsets, extra = []) {
  return box(
    'stbl',
    ...extra.slice(0, 1), // stsd
    sttsBox(durations),
    ...extra.slice(1),
    fullBox('stsz', 0, 0, (w) => {
      w.u32(0).u32(samples.length);
      for (const s of samples) w.u32(s.size ?? s.data.length);
    }),
    fullBox('stsc', 0, 0, (w) => w.u32(1).u32(1).u32(1).u32(1)),
    fullBox('stco', 0, 0, (w) => {
      w.u32(offsets.length);
      for (const o of offsets) w.u32(o);
    }),
  );
}
function dinf() {
  return box('dinf', fullBox('dref', 0, 0, (w) => w.u32(1).bytes(fullBox('url ', 0, 1, () => {}))));
}
function tkhd(trackId, duration, { width = 0, height = 0, volume = 0 }) {
  return fullBox('tkhd', 0, 3, (w) => {
    w.u32(0).u32(0).u32(trackId).u32(0).u32(duration).zeros(8).u16(0).u16(0).u16(volume).u16(0);
    for (const m of MATRIX) w.u32(m);
    w.u32(width << 16).u32(height << 16);
  });
}
function mdhd(timescale, duration) {
  return fullBox('mdhd', 0, 0, (w) => w.u32(0).u32(0).u32(timescale).u32(duration).u16(0x55c4).u16(0));
}
function hdlr(type, name) {
  return fullBox('hdlr', 0, 0, (w) => w.u32(0).str(type).zeros(12).str(name).u8(0));
}
function descriptor(tag, ...contents) {
  const body = new Writer();
  for (const c of contents) body.bytes(c);
  return new Writer().u8(tag).u8(body.length).bytes(body.done()).done();
}

/**
 * MP4 を組み立てて Blob にする。
 * video: { width, height, timescale, sampleDuration, description, samples: [{ data | size, key, ctsOffset }], blobs? }
 *   blobs があれば、映像の中身は samples の data ではなく blobs（順につないだもの）を使う
 * audio: { sampleRate, channels, asc, samples: [{ data }] } または null
 */
export function buildMp4({ video, audio }) {
  const vDur = video.samples.length * video.sampleDuration;
  const movieTimescale = 1000;
  const vDurMovie = Math.round((vDur / video.timescale) * movieTimescale);
  const aDur = audio ? audio.samples.length * 1024 : 0;
  const aDurMovie = audio ? Math.round((aDur / audio.sampleRate) * movieTimescale) : 0;

  const ftyp = box('ftyp', new Writer().str('isom').u32(512).str('isomiso2avc1mp41').done());

  const build = (vOffsets, aOffsets) => {
    const avc1 = box(
      'avc1',
      new Writer().zeros(6).u16(1).zeros(16).u16(video.width).u16(video.height).u32(0x00480000).u32(0x00480000).u32(0).u16(1).zeros(32).u16(0x18).u16(0xffff).done(),
      box('avcC', video.description),
    );
    const hasCtts = video.samples.some((s) => s.ctsOffset);
    const vExtra = [
      fullBox('stsd', 0, 0, (w) => w.u32(1).bytes(avc1)),
      ...(hasCtts
        ? [
            fullBox('ctts', 1, 0, (w) => {
              w.u32(video.samples.length);
              for (const s of video.samples) w.u32(1).i32(s.ctsOffset || 0);
            }),
          ]
        : []),
      fullBox('stss', 0, 0, (w) => {
        const keys = video.samples.map((s, i) => (s.key ? i + 1 : 0)).filter(Boolean);
        w.u32(keys.length);
        for (const k of keys) w.u32(k);
      }),
    ];
    const vTrak = box(
      'trak',
      tkhd(1, vDurMovie, { width: video.width, height: video.height }),
      box(
        'mdia',
        mdhd(video.timescale, vDur),
        hdlr('vide', 'VideoHandler'),
        box(
          'minf',
          fullBox('vmhd', 0, 1, (w) => w.u16(0).zeros(6)),
          dinf(),
          sampleTables(video.samples, video.samples.map(() => video.sampleDuration), vOffsets, vExtra),
        ),
      ),
    );
    const tracks = [vTrak];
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
        box(
          'trak',
          tkhd(2, aDurMovie, { volume: 0x0100 }),
          box(
            'mdia',
            mdhd(audio.sampleRate, aDur),
            hdlr('soun', 'SoundHandler'),
            box(
              'minf',
              fullBox('smhd', 0, 0, (w) => w.u16(0).u16(0)),
              dinf(),
              sampleTables(audio.samples, audio.samples.map(() => 1024), aOffsets, [fullBox('stsd', 0, 0, (w) => w.u32(1).bytes(mp4a))]),
            ),
          ),
        ),
      );
    }
    const mvhd = fullBox('mvhd', 0, 0, (w) => {
      w.u32(0).u32(0).u32(movieTimescale).u32(Math.max(vDurMovie, aDurMovie)).u32(0x00010000).u16(0x0100).zeros(10);
      for (const m of MATRIX) w.u32(m);
      w.zeros(24).u32(tracks.length + 1);
    });
    return box('moov', mvhd, ...tracks);
  };

  // 1回目：位置を 0 で仮に作って moov の大きさを知る → 2回目：本当の位置で作る
  const vZero = video.samples.map(() => 0);
  const aZero = audio ? audio.samples.map(() => 0) : [];
  const moovSize = build(vZero, aZero).length;
  let pos = ftyp.length + moovSize + 8;
  const vOffsets = video.samples.map((s) => {
    const o = pos;
    pos += s.size ?? s.data.length;
    return o;
  });
  const aOffsets = audio
    ? audio.samples.map((s) => {
        const o = pos;
        pos += s.data.length;
        return o;
      })
    : [];
  const moov = build(vOffsets, aOffsets);
  const mdatSize = pos - ftyp.length - moov.length;
  const mdatHead = new Writer().u32(mdatSize).str('mdat').done();
  const parts = [ftyp, moov, mdatHead, ...(video.blobs || video.samples.map((s) => s.data)), ...(audio ? audio.samples.map((s) => s.data) : [])];
  return new Blob(parts, { type: 'video/mp4' });
}
