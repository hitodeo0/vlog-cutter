// 2秒vlog カッター（ブラウザ版）の画面。動画はこの端末の中だけで処理する。
import { openMovie, MovieError } from './lib/mp4.js';
import { supported, analyze, render, describeError } from './lib/engine.js';

const $ = (id) => document.getElementById(id);
const views = ['pick', 'busy', 'list', 'done'];

const state = {
  file: null,
  movie: null,
  segments: null,
  thumbs: [], // 場面ごとの小さい画像（ImageData）
  sourceUrl: null,
  keep: new Set(),
  output: null, // { blob, url, name, duration, kept }
  busy: false,
};

// ================================================================ 小さな道具

function show(name) {
  for (const v of views) $(`view-${v}`).hidden = v !== name;
  window.scrollTo(0, 0);
}
function fmtTime(sec) {
  const s = Math.round(sec);
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}
function fmtLen(sec) {
  return sec >= 60 ? `${Math.floor(sec / 60)}分${Math.round(sec % 60)}秒` : `${sec.toFixed(1)}秒`;
}
function fmtSize(bytes) {
  return bytes >= 1024 ** 3 ? `${(bytes / 1024 ** 3).toFixed(2)}GB` : `${Math.max(1, Math.round(bytes / 1024 ** 2))}MB`;
}
let toastTimer;
function toast(msg) {
  const t = $('toast');
  t.textContent = msg;
  t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (t.hidden = true), 5000);
}
function setBusy(title, ratio, sub = '') {
  $('busy-title').textContent = title;
  $('busy-bar').style.width = `${Math.round((ratio || 0) * 100)}%`;
  $('busy-sub').textContent = sub;
}

// ================================================================ 時間のかかる処理

// 処理中に画面が消えないようにする（使えるブラウザだけ）
let wakeLock = null;
async function keepAwake(on) {
  try {
    if (on && 'wakeLock' in navigator) wakeLock = await navigator.wakeLock.request('screen');
    else if (!on && wakeLock) {
      await wakeLock.release();
      wakeLock = null;
    }
  } catch {}
}
window.addEventListener('beforeunload', (e) => {
  if (state.busy) e.preventDefault();
});

// 処理中に画面が隠れた（他のアプリに切り替えた・画面が消えた）か。iPhone ではこれで読み込みが止まることがある
let hiddenWhileBusy = false;
document.addEventListener('visibilitychange', () => {
  if (document.hidden && state.busy) hiddenWhileBusy = true;
});

function friendly(e) {
  if (e instanceof MovieError) return e.message;
  console.error(e);
  const hint = hiddenWhileBusy ? '処理中に画面が切り替わったようです。画面を開いたままもう一度お試しください。' : '';
  return `うまく処理できませんでした（${describeError(e)}）${hint}`;
}

/**
 * 時間のかかる処理（読み込み・出力）を、処理中の画面で動かす。
 * 二重に動かさない・画面を消さない・かかった時間を記録する・失敗したら onError のあとに知らせる、をまとめて行う。
 */
async function runBusy(name, task, onError) {
  if (state.busy) return;
  state.busy = true;
  hiddenWhileBusy = false;
  show('busy');
  await keepAwake(true);
  const t0 = performance.now();
  try {
    await task();
    console.log(`${name}: ${((performance.now() - t0) / 1000).toFixed(1)}s`);
  } catch (e) {
    onError();
    toast(friendly(e));
  } finally {
    state.busy = false;
    keepAwake(false);
  }
}

// ================================================================ 1. 動画を選ぶ

if (!supported()) {
  $('unsupported').hidden = false;
  $('drop').classList.add('disabled');
}

async function startWith(file) {
  if (!file || state.busy) return;
  if (!supported()) return toast('このブラウザでは使えません。');
  resetAll();
  await runBusy(
    'analyze',
    async () => {
      setBusy('読み込み中', 0, `${file.name}（${fmtSize(file.size)}）`);
      state.file = file;
      state.movie = await openMovie(file);
      const sub = `${state.movie.video.width}×${state.movie.video.height}・${fmtLen(state.movie.duration)}`;
      const r = await analyze(file, state.movie, (p) => setBusy('場面を探しています', p, sub));
      state.segments = r.segments;
      state.thumbs = r.thumbs;
      state.sourceUrl = URL.createObjectURL(file);
      state.keep = new Set(r.segments.map((s) => s.index));
      renderList();
      show('list');
    },
    restart,
  );
}
// 確認用（開発者ツールから動かせるように）
window.startWith = startWith;
window.__state = state;

$('file').addEventListener('change', (e) => {
  const f = e.target.files[0];
  e.target.value = '';
  startWith(f);
});
const drop = $('drop');
for (const t of ['dragenter', 'dragover']) {
  drop.addEventListener(t, (e) => {
    e.preventDefault();
    drop.classList.add('over');
  });
}
for (const t of ['dragleave', 'drop']) drop.addEventListener(t, () => drop.classList.remove('over'));
drop.addEventListener('drop', (e) => {
  e.preventDefault();
  startWith(e.dataTransfer.files[0]);
});

// ================================================================ 2. 場面の一覧

function renderList() {
  const ol = $('scenes');
  ol.textContent = '';
  const v = state.movie.video;
  ol.style.setProperty('--thumb-ratio', `${v.width} / ${v.height}`);
  for (const s of state.segments) {
    const li = document.createElement('li');
    li.className = 'scene';
    li.dataset.index = s.index;
    li.tabIndex = 0;
    li.innerHTML = `
      <button type="button" class="thumb" aria-label="#${s.index + 1} を再生">
        <canvas aria-hidden="true"></canvas>
        <span class="play" aria-hidden="true"><svg viewBox="0 0 24 24" width="12" height="12"><path d="M8 5v14l11-7z" fill="currentColor"/></svg></span>
      </button>
      <div class="meta">
        <div class="num">#${s.index + 1}</div>
        <div class="time">${fmtTime(s.start)}〜${fmtTime(s.end)}（${(s.end - s.start).toFixed(1)}秒）</div>
        ${s.guessed ? '<div class="guess">区切りが見つからず2秒で区切りました</div>' : ''}
      </div>
      <input type="checkbox" aria-label="#${s.index + 1} を残す">`;
    const img = state.thumbs[s.index];
    if (img) {
      const c = li.querySelector('canvas');
      c.width = img.width;
      c.height = img.height;
      c.getContext('2d').putImageData(img, 0, 0);
    }
    ol.append(li);
  }
  syncChecks();
}

/** state.keep を画面（チェック・薄く表示・合計）に反映する */
function syncChecks() {
  const { segments, keep } = state;
  for (const li of $('scenes').children) {
    const on = keep.has(Number(li.dataset.index));
    li.classList.toggle('off', !on);
    li.querySelector('input').checked = on;
  }
  const kept = segments.filter((s) => keep.has(s.index));
  const sec = kept.reduce((t, s) => t + (s.end - s.start), 0);
  $('summary').innerHTML = `残す <b>${kept.length}</b> / ${segments.length} 場面・${fmtLen(sec)}`;
  $('render').disabled = kept.length === 0;
}
function setKeep(index, on) {
  if (on) state.keep.add(index);
  else state.keep.delete(index);
  syncChecks();
}
function setAll(on) {
  state.keep = new Set(on ? state.segments.map((s) => s.index) : []);
  syncChecks();
}

$('scenes').addEventListener('click', (e) => {
  const li = e.target.closest('.scene');
  if (!li) return;
  const index = Number(li.dataset.index);
  if (e.target.closest('.thumb')) return openPreview(index);
  if (e.target.matches('input')) return setKeep(index, e.target.checked);
  setKeep(index, !state.keep.has(index));
});
$('scenes').addEventListener('keydown', (e) => {
  const li = e.target.closest('.scene');
  if (li && e.target === li && (e.key === ' ' || e.key === 'Enter')) {
    e.preventDefault();
    const index = Number(li.dataset.index);
    setKeep(index, !state.keep.has(index));
  }
});
$('all-on').onclick = () => setAll(true);
$('all-off').onclick = () => setAll(false);

// ---- 場面の再生（端末の中のファイルを直接再生するので、通信はしない） ----
const pv = $('preview-video');
let pvEnd = 0;
const frameSec = () => 1 / (state.movie?.video.fps || 30);
function openPreview(index) {
  const s = state.segments[index];
  $('preview-label').textContent = `#${index + 1}  ${fmtTime(s.start)}〜${fmtTime(s.end)}`;
  if (pv.src !== state.sourceUrl) pv.src = state.sourceUrl;
  pvEnd = s.end;
  const go = () => {
    pv.currentTime = s.start + 0.001;
    pv.play().then(watchEnd).catch(() => {});
  };
  if (pv.readyState >= 1) go();
  else pv.addEventListener('loadedmetadata', go, { once: true });
  $('preview').showModal();
}
// 場面の終わりで止める。コマごとに知らせてくれるブラウザではそれで、ほかは timeupdate で見張る
function stopAtEnd() {
  pv.pause();
  pv.currentTime = pvEnd - frameSec() / 2;
}
function watchEnd() {
  if (!('requestVideoFrameCallback' in pv)) return;
  const tick = (_now, meta) => {
    if (pv.paused) return;
    if (meta.mediaTime >= pvEnd - frameSec() * 1.5) return stopAtEnd();
    pv.requestVideoFrameCallback(tick);
  };
  pv.requestVideoFrameCallback(tick);
}
pv.addEventListener('timeupdate', () => {
  if (!pv.paused && pv.currentTime >= pvEnd - 0.03) stopAtEnd();
});
function closePreview() {
  pv.pause();
  $('preview').close();
}
$('preview-close').onclick = closePreview;
$('preview').addEventListener('click', (e) => {
  if (e.target === $('preview')) closePreview();
});
$('preview').addEventListener('close', () => {
  if (!$('preview').open) pv.pause();
});

// ================================================================ 3. 出力

$('render').onclick = () => {
  if (state.busy) return;
  clearOutput();
  const sub = `${state.keep.size} 場面をつないでいます`;
  const progress = (p) => setBusy('動画を作っています', p, sub);
  runBusy(
    'render',
    async () => {
      progress(0);
      const r = await render(state.file, state.movie, state.segments, [...state.keep], progress);
      const base = state.file.name.replace(/\.[^.]+$/, '');
      state.output = { ...r, url: URL.createObjectURL(r.blob), name: `${base}_cut.mp4` };
      showDone();
    },
    () => show('list'),
  );
};

function canShareFile(file) {
  try {
    return Boolean(navigator.canShare && navigator.canShare({ files: [file] }));
  } catch {
    return false;
  }
}

function showDone() {
  const o = state.output;
  $('done-sub').textContent = `${o.kept} / ${state.segments.length} 場面・${fmtLen(o.duration)}・${fmtSize(o.blob.size)}`;
  $('done-video').src = o.url;
  $('download').href = o.url;
  $('download').setAttribute('download', o.name);
  // 「写真に保存」は共有シートから。共有できない（PC など）ときはダウンロードを主ボタンにする
  const shareFile = new File([o.blob], o.name, { type: 'video/mp4' });
  const canShare = canShareFile(shareFile);
  $('share').hidden = !canShare;
  $('download').classList.toggle('primary', !canShare);
  $('share').onclick = async () => {
    try {
      await navigator.share({ files: [shareFile] });
    } catch (e) {
      if (e && e.name !== 'AbortError') toast('共有できませんでした。「ダウンロード」をお使いください。');
    }
  };
  show('done');
}

$('back-to-list').onclick = () => {
  $('done-video').pause();
  show('list');
};

// ================================================================ 片付け

function clearOutput() {
  if (state.output) URL.revokeObjectURL(state.output.url);
  state.output = null;
  $('done-video').pause();
  $('done-video').removeAttribute('src');
}
function resetAll() {
  clearOutput();
  if (state.sourceUrl) URL.revokeObjectURL(state.sourceUrl);
  pv.pause();
  pv.removeAttribute('src');
  Object.assign(state, { file: null, movie: null, segments: null, thumbs: [], sourceUrl: null, keep: new Set() });
  $('scenes').textContent = '';
}
function restart() {
  resetAll();
  show('pick');
}
for (const id of ['restart', 'restart2']) $(id).onclick = restart;
