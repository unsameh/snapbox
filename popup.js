// SnapBox — popup.

const SMALL_BYTES = 100 * 1024;
const MIME_EXT = {
  'audio/mpeg': 'mp3', 'audio/mp3': 'mp3', 'audio/mp4': 'm4a', 'audio/x-m4a': 'm4a',
  'audio/aac': 'aac', 'audio/wav': 'wav', 'audio/x-wav': 'wav', 'audio/wave': 'wav',
  'audio/ogg': 'ogg', 'audio/opus': 'opus', 'audio/flac': 'flac', 'audio/x-flac': 'flac',
  'audio/webm': 'weba', 'application/ogg': 'ogg',
  'video/mp4': 'mp4', 'video/webm': 'webm', 'video/quicktime': 'mov',
  'video/x-matroska': 'mkv', 'video/ogg': 'ogv', 'video/x-msvideo': 'avi',
  'image/jpeg': 'jpg', 'image/png': 'png', 'image/gif': 'gif', 'image/webp': 'webp',
  'image/avif': 'avif', 'image/svg+xml': 'svg',
};
const BLANK_PIXEL = 'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7';
const DEFAULT_EXT = { audio: 'mp3', video: 'mp4', image: 'jpg' };
const EMPTY = {
  all: ['Nothing found yet.', 'Press play on the page or scroll it, then come back or press Rescan.'],
  audio: ['No sounds found yet.', 'Press play on the page, then come back — files are picked up as the browser loads them.'],
  video: ['No videos found yet.', 'Start the video on the page, then come back.'],
  image: ['No images found.', 'Scroll the page so its images load, then press Rescan.'],
  font: ['No web fonts found.', 'This page may use only fonts installed on your computer. If it was open before SnapBox was installed or updated, reload it.'],
};

const $ = (sel) => document.querySelector(sel);
const listEl = $('#list');
const emptyEl = $('#empty');
const rowTpl = $('#row');

let tabId = null;
let tabUrl = '';
let tabIndex = 0;
let items = [];
let filter = 'all'; // which tab: all | audio | video | image | font
let allFonts = false; // Fonts tab: also list files the page hasn't loaded

// Fonts have their own tab only: "Download all" on All is for media.
const inTab = (it) => (filter === 'all' ? it.kind !== 'font' : it.kind === filter) && (it.kind !== 'font' || allFonts || it.loaded);
let hideSmall = false;
let query = '';
const selectedTags = new Set(); // file-type chips that are on (none on = all types)
let streamInfo = { streamed: 0, host: '' }; // from the page: players fed in pieces
const selected = new Set(); // URLs ticked for "Download selected"
const uploads = new Map(); // url -> latest Google Drive upload for it
let driveDest = { mainName: 'SnapBox', target: { mode: 'main' }, folders: [] }; // where uploads go
const driveButtons = new Map(); // url -> its row (current render), for its Drive status
let helper = { online: false }; // SnapBox Helper (yt-dlp on this computer): its status
let helperJobList = []; // the helper's downloads, newest first
const helperJobs = new Map(); // source url -> its latest helper download
const qualityChoice = new Map(); // url -> chosen height, or 'mp3' / 'm4a' for the sound only (none: the best)

/** What to ask for: { height, audio }. The sound only works through SnapBox Helper. */
function choiceFor(item) {
  const c = qualityChoice.get(item.url);
  if (typeof c === 'string') return canSound(item) ? { height: 0, audio: c } : { height: 0 };
  return { height: c || 0 };
}
let pageItem = null; // the page itself, when yt-dlp knows its site (YouTube…): see lookUpPage()
let clipOpen = null; // url of the row whose "save only a part" bar is open
const clipValues = new Map(); // url -> { from, to } as typed

// ---------- helpers ----------

function formatSize(bytes) {
  if (!bytes) return '';
  const units = ['B', 'KB', 'MB', 'GB'];
  let i = 0;
  let n = bytes;
  while (n >= 1024 && i < units.length - 1) { n /= 1024; i++; }
  return `${n.toFixed(n < 10 && i > 0 ? 1 : 0)} ${units[i]}`;
}

function sanitize(name) {
  return name
    .replace(/[\\/:*?"<>|\x00-\x1f]/g, '_')
    .replace(/^[.\s]+|[.\s]+$/g, '')
    .slice(0, 150);
}

function extFor(item) {
  return item.ext || MIME_EXT[(item.mime || '').toLowerCase()] || DEFAULT_EXT[item.kind] || 'bin';
}

function fileNameFor(item, index) {
  if (item.kind === 'font') return fontFileName(item);
  // A stream's playlist is called "master.m3u8" or similar: name it after the page.
  // SnapBox Helper saves streams as MP4; the browser joins HLS as .ts or .mp4.
  if (item.stream) return `${sanitize(item.label || '').slice(0, 80) || `video-${index + 1}`}.${viaHelper(item) ? 'mp4' : item.hls?.format?.ext || 'mp4'}`;
  let name = '';
  try {
    name = decodeURIComponent(new URL(item.url).pathname.split('/').pop() || '');
  } catch {}
  name = sanitize(name);
  if (!name || name.length < 3) name = sanitize(item.label || '') || `${item.kind || 'media'}-${index + 1}`;
  if (!/\.[a-z0-9]{2,5}$/i.test(name)) name += '.' + extFor(item);
  return name;
}

function hostOf(url) {
  try { return new URL(url).hostname.replace(/^www\./, ''); } catch { return ''; }
}

// The pieces a stream player loads (bbb_720p_12.m4v, segment-5.ts…) are listed
// on their own by the network watcher. Once SnapBox has the stream itself, they
// only clutter the list: hide the ones that sit next to its playlist or manifest.
const PIECE_EXT = /^(m4v|m4s|m4a|ts|aac|cmfv|cmfa|mp4|webm)$/i;

function streamPieceOf(it, folders) {
  if (it.stream || it.kind === 'image' || !PIECE_EXT.test(it.ext || '')) return false;
  try {
    const u = new URL(it.url);
    return folders.some(([host, dir]) => u.host === host && u.pathname.startsWith(dir));
  } catch {
    return false;
  }
}

function pool() {
  const folders = [];
  for (const it of items) {
    if (!it.stream) continue;
    try {
      const u = new URL(it.url);
      const dir = u.pathname.slice(0, u.pathname.lastIndexOf('/') + 1);
      if (dir.length > 1) folders.push([u.host, dir]); // never a whole site
    } catch {}
  }
  const list = folders.length ? items.filter((it) => !streamPieceOf(it, folders)) : items;
  return pageItem ? [pageItem, ...list] : list;
}

function matchesSearch(it) {
  if (!query) return true;
  const haystack = [fileNameFor(it, 0), it.kind === 'font' ? it.faces.map((f) => f.family).join(' ') : it.label, hostOf(it.url), it.ext].join(' ').toLowerCase();
  return query.split(/\s+/).every((word) => haystack.includes(word));
}

/** File type used for the tag chips: "png", "mp4", … or "other" when unknown. */
function typeTag(item) {
  const raw = (item.ext || MIME_EXT[(item.mime || '').toLowerCase()] || '').toLowerCase();
  return { jpeg: 'jpg', tif: 'tiff' }[raw] || raw || 'other';
}

function visibleItems() {
  const shown = pool().filter((it) =>
    matchesSearch(it) &&
    (!selectedTags.size || selectedTags.has(typeTag(it))) &&
    inTab(it) &&
    !(hideSmall && it.kind !== 'font' && it.size && it.size < SMALL_BYTES)
  );
  return filter === 'font' ? shown.sort(byFamily) : shown;
}

// ---------- fonts ----------

const WEIGHTS = { 100: 'Thin', 200: 'Extra Light', 300: 'Light', 400: 'Regular', 500: 'Medium', 600: 'Semi Bold', 700: 'Bold', 800: 'Extra Bold', 900: 'Black' };
const NO_FAMILY = 'Unnamed fonts';
const familyOf = (item) => item.faces?.[0]?.family || NO_FAMILY;

/** A font file's lightest and heaviest weight, style and alphabet. Variable fonts cover several weights. */
function fontInfo(item) {
  const faces = item.faces || [];
  const weights = faces.flatMap((f) => f.weight.split(' ').map(Number));
  const subsets = [...new Set(faces.map((f) => f.subset).filter(Boolean))];
  return {
    known: faces.length > 0,
    min: weights.length ? Math.min(...weights) : 400,
    max: weights.length ? Math.max(...weights) : 400,
    style: faces[0]?.style || 'normal',
    subset: subsets.length === 1 ? subsets[0] : '',
  };
}

function urlFileName(url) {
  let name = '';
  try { name = decodeURIComponent(new URL(url).pathname.split('/').pop() || ''); } catch {}
  return sanitize(name).replace(/\.(woff2?|ttf|otf|ttc)$/i, '');
}

/** "Bold Italic 700", "Variable 100–900"; the file's own name when no stylesheet describes it. */
function fontStyleName(item) {
  const f = fontInfo(item);
  if (!f.known) return urlFileName(item.url) || 'Font';
  const slant = f.style === 'normal' ? '' : f.style === 'italic' ? 'Italic' : 'Oblique';
  if (f.min !== f.max) return ['Variable', slant, `${f.min}–${f.max}`].filter(Boolean).join(' ');
  return [WEIGHTS[f.min] || 'Weight', slant, f.min].filter(Boolean).join(' ');
}

/** "SnapBox Fonts/Inter/Inter-700-italic-latin.woff2": Chrome makes the folders in Downloads. */
function fontFileName(item) {
  const f = fontInfo(item);
  const family = sanitize(familyOf(item)).slice(0, 80) || NO_FAMILY;
  const parts = f.known
    ? [family, f.min === f.max ? f.min : `variable-${f.min}-${f.max}`, f.style === 'normal' ? '' : f.style, f.subset.replace(/ /g, '-')]
    : [urlFileName(item.url) || 'font'];
  return `SnapBox Fonts/${family}/${parts.filter(Boolean).join('-')}.${item.ext || 'font'}`;
}

function byFamily(a, b) {
  const fa = familyOf(a), fb = familyOf(b);
  const x = fontInfo(a), y = fontInfo(b);
  return (fa === NO_FAMILY) - (fb === NO_FAMILY) || fa.localeCompare(fb, undefined, { sensitivity: 'base', numeric: true }) || fa.localeCompare(fb) ||
    x.min - y.min || x.max - y.max || (x.style !== 'normal') - (y.style !== 'normal') ||
    (y.subset === 'latin') - (x.subset === 'latin') || x.subset.localeCompare(y.subset) ||
    typeTag(a).localeCompare(typeTag(b)) || a.url.localeCompare(b.url);
}

/** The page is sent as Referer only for the site's own fonts, never to get past another host's check. */
function fontReferer(item) {
  try {
    const page = item.pageUrl || tabUrl;
    return new URL(page).origin === new URL(item.url).origin ? page : '';
  } catch { return ''; }
}

const convertFor = (item, format) => (item.kind === 'font' && ['ttf', 'otf'].includes(format) ? { convert: format } : {});

// ---------- which font type? ----------
// Every font download asks first: TTF, OTF, or the site's own file.

let closeFontMenu = null;

/** Opens the menu at a button. Resolves to 'ttf', 'otf', 'original', or null when it's closed. */
async function askFontType(btn, files) {
  if (closeFontMenu?.(btn)) return null; // a second click on the same button closes it
  const r = btn.getBoundingClientRect(); // now: the list may redraw while a font loads
  const exts = [...new Set(files.map((f) => f.ext || ''))];
  // Letters drawn the OTF way (CFF) can't go in a TTF: don't offer it. The sample already loaded the file.
  const known = files.length === 1 ? await Promise.race([loadFontPreview(files[0]), new Promise((ok) => setTimeout(ok, 100))]) : null;
  const cff = files.length === 1 && (files[0].ext === 'otf' || !!known?.cff);
  closeFontMenu?.(null); // one that opened meanwhile
  const choices = [];
  if (!cff) choices.push(['ttf', 'TTF']);
  choices.push(['otf', 'OTF']);
  if (exts.length !== 1 || !['ttf', 'otf'].includes(exts[0])) {
    choices.push(['original', exts.length === 1 && exts[0] ? exts[0].toUpperCase() : 'Original', files.length > 1 ? 'Original web files' : 'Original web file']);
  }
  if (choices.length === 1) return choices[0][0]; // already an OTF: nothing to choose

  return new Promise((resolve) => {
    const menu = document.createElement('div');
    menu.className = 'font-menu';
    menu.setAttribute('role', 'menu');
    const head = document.createElement('p');
    head.textContent = files.length > 1 ? `Save ${files.length} fonts as` : 'Save as';
    menu.append(head);
    const finish = (value) => {
      closeFontMenu = null;
      menu.remove();
      document.removeEventListener('pointerdown', outside, true);
      document.removeEventListener('keydown', onKey, true);
      $('main').removeEventListener('scroll', dismiss);
      resolve(value);
    };
    const dismiss = () => finish(null);
    const outside = (e) => { if (!menu.contains(e.target) && !btn.contains(e.target)) dismiss(); };
    const onKey = (e) => {
      const all = [...menu.querySelectorAll('button')];
      const step = { ArrowDown: 1, ArrowUp: -1 }[e.key];
      if (e.key === 'Escape') { dismiss(); btn.focus(); } else if (step) {
        all[(all.indexOf(document.activeElement) + step + all.length) % all.length].focus();
      } else return;
      e.preventDefault();
      e.stopPropagation();
    };
    for (const [value, label, note = 'Mac and Windows'] of choices) {
      const b = document.createElement('button');
      b.type = 'button';
      b.setAttribute('role', 'menuitem');
      b.dataset.type = value;
      const small = document.createElement('span');
      small.textContent = note;
      b.append(label, small);
      b.addEventListener('click', () => finish(value));
      menu.append(b);
    }
    document.body.append(menu);
    // Below the button, or above it when there's no room.
    const h = menu.offsetHeight;
    const top = r.bottom + 5 + h <= innerHeight - 4 ? r.bottom + 5 : Math.max(4, r.top - h - 5);
    const left = Math.max(8, Math.min(r.right - menu.offsetWidth, innerWidth - menu.offsetWidth - 8));
    Object.assign(menu.style, { top: `${top}px`, left: `${left}px` });
    closeFontMenu = (other) => { dismiss(); return other === btn; };
    document.addEventListener('pointerdown', outside, true);
    document.addEventListener('keydown', onKey, true);
    $('main').addEventListener('scroll', dismiss);
    menu.querySelector('button').focus({ preventScroll: true });
  });
}

const refererPage = (item) => (item.kind === 'font' ? fontReferer(item) : item.pageUrl || tabUrl);

const SAMPLES = {
  cyrillic: 'Съешь ещё этих мягких булок', 'cyrillic-ext': 'Ѣ Ѳ Ѵ Ҕ Ҟ Ӂ', greek: 'Ξεσκεπάζω την ψυχοφθόρα', 'greek-ext': 'ἀ ἐ ἠ ἰ ὀ ὐ ὠ',
  vietnamese: 'Ạ Ả Ấ Ầ Ẩ Ẫ Ậ Ắ Ặ', 'latin-ext': 'Ā Ă Ą Ć Č Ď Ę Ğ Ł Ő Ş Ž', arabic: 'نص حكيم له سر قاطع', hebrew: 'דג סקרן שט בים',
  devanagari: 'ऋषियों को सताने वाले', thai: 'เป็นมนุษย์สุดประเสริฐ', korean: '다람쥐 헌 쳇바퀴에', japanese: 'いろはにほへと ちりぬるを',
};
const sampleFor = (item) => SAMPLES[fontInfo(item).subset] || 'The quick brown fox jumps 0123';

// Each file is loaded under its own private name, once, when its row scrolls into view.
const fontPreviews = new Map(); // url -> Promise<{ name, size, cff } | null>

function loadFontPreview(item) {
  if (!fontPreviews.has(item.url)) {
    const name = `snapbox-preview-${fontPreviews.size}`;
    fontPreviews.set(item.url, (async () => {
      const res = await fetch(item.url, { credentials: 'omit' });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const bytes = await res.arrayBuffer();
      const magic = (at) => String.fromCharCode(...new Uint8Array(bytes.slice(at, at + 4)));
      const cff = (magic(0).startsWith('wOF') ? magic(4) : magic(0)) === 'OTTO'; // how its letters are drawn
      const { min, max } = fontInfo(item);
      try {
        const face = new FontFace(name, bytes, { weight: min === max ? String(min) : `${min} ${max}` });
        await face.load();
        document.fonts.add(face);
      } catch { return { name: '', size: bytes.byteLength, cff }; } // can't be shown, but can be saved
      return { name, size: bytes.byteLength, cff };
    })().catch((e) => { console.warn('SnapBox: no preview for', item.url, e); return null; }));
  }
  return fontPreviews.get(item.url);
}

const lazyFonts = new IntersectionObserver((entries) => {
  for (const { isIntersecting, target } of entries) {
    if (!isIntersecting) continue;
    lazyFonts.unobserve(target);
    target.showFont();
  }
}, { root: $('main'), rootMargin: '120px' });

function setupFontRow(row, item) {
  row.classList.add('font-row');
  row.querySelector('.name').textContent = fontStyleName(item);
  const sample = document.createElement('div');
  sample.className = 'font-sample';
  sample.textContent = sampleFor(item);
  row.querySelector('.name-row').after(sample);
  const { min, max, subset } = fontInfo(item);
  const meta = () => {
    row.querySelector('.meta').textContent = [subset, formatSize(item.size), hostOf(item.url), item.loaded ? '' : 'not loaded by the page'].filter(Boolean).join(' · ');
  };
  meta();
  row.showFont = async () => {
    const got = await loadFontPreview(item);
    if (got && !item.size) { item.size = got.size; meta(); }
    if (!got?.name) { sample.classList.add('none'); sample.textContent = 'No preview'; return; }
    sample.style.fontFamily = `"${got.name}", system-ui`;
    sample.style.fontWeight = min <= 400 && max >= 400 ? 400 : min;
    sample.classList.add('ready');
  };
  if (fontPreviews.has(item.url)) row.showFont(); else lazyFonts.observe(row);
}

function familyHeader(family, files) {
  const head = $('#familyRow').content.firstElementChild.cloneNode(true);
  head.querySelector('.family-name').textContent = family;
  const pick = head.querySelector('.family-pick');
  const on = files.filter((f) => selected.has(f.url)).length;
  pick.checked = on === files.length;
  pick.indeterminate = on > 0 && on < files.length;
  pick.setAttribute('aria-label', `Select all of ${family}`);
  pick.addEventListener('change', () => {
    for (const f of files) if (pick.checked) selected.add(f.url); else selected.delete(f.url);
    render();
  });
  const btn = head.querySelector('.family-dl');
  head.querySelector('.family-count').textContent = `${files.length} ${files.length === 1 ? 'file' : 'files'}`;
  btn.title = `Download ${files.length === 1 ? 'the 1 file' : `all ${files.length} files`} listed under ${family}`;
  btn.addEventListener('click', async () => {
    const label = btn.querySelector('.lbl');
    const format = await askFontType(btn, files);
    if (!format) return;
    btn.disabled = true;
    label.textContent = 'Saving…';
    try {
      const { started } = await downloadMany(files.map((f, i) => [f, i]), format);
      label.textContent = started === files.length ? 'Started' : `${started} of ${files.length}`;
    } catch (err) {
      label.textContent = 'Failed';
      btn.title = err.message;
    }
    setTimeout(() => { btn.disabled = false; label.textContent = 'Family'; }, 1800);
  });
  return head;
}

async function download(item, index, format) {
  return downloadMany([[item, index]], format);
}

// The background worker does the downloading: it adds the page as Referer
// (sites with hotlink protection refuse the file without it), and it keeps
// running after this popup closes.
async function downloadMany(all, format = 'original') {
  // The page itself (YouTube…) can only be saved by SnapBox Helper.
  const pages = all.filter(([item]) => item.stream === 'page' && !item.pending && !item.error);
  const pairs = all.filter(([item]) => item.stream !== 'page');
  let sent = 0;
  let pageError = '';
  if (pages.length) {
    try { await sendToHelper(pages); sent = pages.length; } catch (e) { pageError = e.message; }
  }
  if (!pairs.length) {
    if (!sent) throw new Error(pageError || 'Nothing to download');
    return { started: sent };
  }
  const items = pairs.map(([item, index]) => ({
    url: item.url,
    filename: fileNameFor(item, index),
    pageUrl: refererPage(item),
    kind: item.kind,
    ...convertFor(item, format),
    ...choiceFor(item),
  }));
  const res = await chrome.runtime.sendMessage({ type: 'download', items });
  if (res?.helper) pollHelperSoon();
  // Say it when a font wasn't saved, or not as asked: a tooltip is easy to miss.
  const failed = items.some((i) => i.kind === 'font') ? res?.errors || [] : [];
  const n = res?.otfInstead || 0;
  const notes = [
    failed.length > 1 ? `${failed.length} fonts weren't saved. ${failed[0]}` : failed[0],
    n && `${n === 1 ? '1 font was' : `${n} fonts were`} saved as OTF: ${n === 1 ? 'its' : 'their'} letters can't be stored in a TTF.`,
  ].filter(Boolean);
  if (notes.length) flashTitle(null, notes.join(' '), 8000);
  if ((!res || res.started === 0) && !sent) throw new Error(pageError || res?.errors?.[0] || 'Download could not start');
  return { ...res, started: (res?.started || 0) + sent };
}

// ---------- SnapBox Helper ----------
// A small program on this computer (helper/snapbox_helper.py) that saves
// videos and streams with yt-dlp and FFmpeg, as one MP4 when the codecs allow.
// When it runs, Download sends videos and streams to it (DASH streams can
// only be saved that way); its progress shows on the button and in the
// "Helper downloads" panel.

const helperActive = (j) => j && ['queued', 'downloading', 'processing'].includes(j.state);
const streamPlan = (item) => item.hls || item.dash || item.page || null;

/** Whether this file's Download goes to SnapBox Helper. */
function viaHelper(item) {
  if (!helper.online) return false;
  if (item.stream === 'page') return true;
  return item.stream === 'dash' || (helper.forVideos && (item.kind === 'video' || !!item.stream));
}

async function sendToHelper(pairs, clip = null) {
  const items = pairs.map(([item, index]) => ({
    url: item.url,
    ...(clip && { start: clip.start, end: clip.end }),
    stream: item.stream === 'page' ? 'page' : undefined,
    filename: fileNameFor(item, index),
    pageUrl: item.pageUrl || tabUrl,
    ...choiceFor(item),
  }));
  const res = await chrome.runtime.sendMessage({ type: 'helper-send', items });
  if (res?.error) throw new Error(res.error);
  for (const j of res?.jobs || []) helperJobList.unshift(j);
  setHelperJobs(helperJobList);
  pollHelperSoon();
  return res;
}

function jobPercent(j) {
  if (j.state === 'done') return 100;
  return Math.max(0, Math.min(99, Math.floor(j.percent || 0)));
}

const POSTPROCESS = {
  Merger: 'Joining picture and sound…',
  FFmpegMerger: 'Joining picture and sound…',
  FixupM3u8: 'Tidying the stream…',
  FFmpegFixupM3u8: 'Tidying the stream…',
  Remux: 'Saving as MP4…',
  ExtractAudio: 'Making the sound file…',
};

function jobLine(j) {
  const where = helper.platform === 'darwin' ? 'Finder' : helper.platform?.startsWith('win') ? 'File Explorer' : 'its folder';
  switch (j.state) {
    case 'queued': return 'Waiting for its turn…';
    case 'downloading': {
      if (j.clip && !j.percent) return `Cutting ${formatDuration(j.clip[0])}–${formatDuration(j.clip[1])}…`;
      const parts = [`${jobPercent(j)}%`];
      if (j.downloaded && j.total) parts.push(`${formatSize(j.downloaded)} of ${j.totalEstimated ? '≈' : ''}${formatSize(j.total)}`);
      else if (j.downloaded) parts.push(formatSize(j.downloaded));
      if (j.speed) parts.push(`${formatSize(j.speed)}/s`);
      if (j.eta != null && j.eta > 0) parts.push(`${formatDuration(j.eta)} left`);
      if (j.part > 1 || j.parts > 1) parts.push(`part ${j.part || 1} of ${j.parts || '?'}`);
      return parts.join(' · ');
    }
    case 'processing': return POSTPROCESS[j.postprocessor] || 'Finishing…';
    case 'done': return [
      'Saved',
      j.ext ? j.ext.toUpperCase() : '',
      j.height ? `${j.height}p` : '',
      formatSize(j.size),
      j.note || '',
    ].filter(Boolean).join(' · ') + `. Click the folder to show it in ${where}.`;
    case 'failed': return `Failed: ${j.error || 'unknown error'}`;
    case 'stopped': return 'Stopped';
    default: return j.state || '';
  }
}

/** A Download button, from the file's helper download or stream join (if any). */
/** The row's Download button is an icon: a download arrow, a percentage while busy
 *  (hover: stop), a spinner while waiting, a folder once SnapBox Helper saved it. */
function dlFace(btn, icon = 'download', text = '') {
  btn.querySelector('.dl-ico use').setAttribute('href', `#i-${icon}`);
  btn.querySelector('.dl-text').textContent = text;
  btn.classList.toggle('has-text', !!text);
  btn.classList.toggle('spin', icon === 'spin');
}

/** A brief result on a Download button: a tick (ok) or an alert (bad). */
function dlFlash(btn, ok, title, ms = 1400) {
  if (title) btn.title = title;
  dlFace(btn, ok ? 'check' : 'alert');
  btn.classList.add(ok ? 'ok' : 'bad');
  clearTimeout(btn._flash);
  btn._flash = setTimeout(() => {
    btn.classList.remove('ok', 'bad');
    const row = [...dlButtons.values()].find((r) => r.btn === btn);
    if (row && btn.isConnected) showDownload(btn, row.item); else dlFace(btn);
  }, ms);
}

function showDownload(btn, item) {
  const job = helperJobs.get(item.url);
  btn.classList.remove('stopping', 'saved', 'ok', 'bad');
  btn.style.removeProperty('--p');
  btn.disabled = false;
  if (helperActive(job)) {
    btn.classList.add('stopping');
    const counting = job.state === 'downloading' && !(job.clip && !job.percent);
    if (counting) {
      dlFace(btn, 'download', `${jobPercent(job)}%`);
      btn.style.setProperty('--p', `${jobPercent(job)}%`);
    } else dlFace(btn, 'spin');
    btn.title = `SnapBox Helper: ${jobLine(job)}. Click to stop.`;
    return;
  }
  if (job?.state === 'done') {
    btn.classList.add('saved');
    dlFace(btn, 'folder');
    btn.title = `Saved as ${job.filename}. Click to show it${helper.platform === 'darwin' ? ' in Finder' : helper.platform?.startsWith('win') ? ' in File Explorer' : ''}.`;
    return;
  }
  if (item.stream === 'page' && (item.pending || item.error || !helper.online)) {
    dlFace(btn, item.pending ? 'spin' : 'download');
    btn.disabled = true;
    btn.title = item.pending ? 'yt-dlp is reading this page…' : item.error || HELPER_NEEDED;
    return;
  }
  if (item.stream === 'hls' && streams.has(item.url) && !viaHelper(item)) {
    showStream(btn, streams.get(item.url));
    return;
  }
  dlFace(btn);
  if (item.stream === 'dash' && !helper.online) {
    btn.disabled = true;
    btn.title = `DASH streams are saved by SnapBox Helper (yt-dlp and FFmpeg on your computer). ${helper.error || 'See Settings → SnapBox Helper.'}`;
  } else if (job?.state === 'failed') {
    btn.title = `SnapBox Helper couldn't save it: ${job.error || 'unknown error'}. Click to try again.`;
  } else if (item.stream === 'page') {
    const sound = choiceFor(item).audio;
    btn.title = sound ? `Download the sound only, as ${sound.toUpperCase()} (SnapBox Helper)`
      : `Download this ${item.page?.site || ''} video with SnapBox Helper (yt-dlp), at the quality you picked`;
  } else if (viaHelper(item)) {
    btn.title = 'Download with SnapBox Helper (yt-dlp): one MP4 file when the codecs allow';
  } else {
    btn.title = item.stream === 'hls' ? 'Download: join the stream\'s pieces into one file, in the browser' : 'Download';
  }
}

function setHelperJobs(list) {
  const before = new Map([...helperJobs].map(([u, j]) => [u, j.state]));
  // Newest first, at most one per id.
  const byId = new Map();
  for (const j of list) if (j?.id && !byId.has(j.id)) byId.set(j.id, j);
  helperJobList = [...byId.values()].sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
  helperJobs.clear();
  for (const j of [...helperJobList].reverse()) if (j.sourceUrl) helperJobs.set(j.sourceUrl, j);
  for (const [url, { btn, item }] of dlButtons) {
    if (!btn.isConnected) continue;
    showDownload(btn, item);
    const was = before.get(url);
    const now = helperJobs.get(url)?.state;
    if (['queued', 'downloading', 'processing'].includes(was) && now !== was && !helperActive(helperJobs.get(url))) {
      dlFlash(btn, now === 'done', now === 'done' ? 'Saved' : now === 'stopped' ? 'Stopped' : 'Failed', 2000);
    }
  }
  renderJobs();
}

function renderJobs() {
  const box = $('#jobs');
  box.hidden = !helperJobList.length;
  if (box.hidden) return;
  $('#jobsWhere').textContent = helper.dir ? `→ ${helper.dir.replace(/^\/Users\/[^/]+/, '~')}` : '';
  $('#jobsWhere').title = helper.dir || '';
  $('#jobsClear').hidden = !helperJobList.some((j) => !helperActive(j));
  const list = $('#jobsList');
  list.replaceChildren();
  for (const j of helperJobList.slice(0, 8)) {
    const li = $('#jobRow').content.firstElementChild.cloneNode(true);
    li.classList.add(j.state);
    const name = li.querySelector('.job-name');
    name.textContent = j.filename || j.title || j.sourceUrl;
    name.title = j.filepath || j.sourceUrl;
    li.querySelector('.job-bar span').style.width = `${j.state === 'failed' || j.state === 'stopped' ? 100 : jobPercent(j)}%`;
    li.querySelector('.job-meta').textContent = jobLine(j);
    li.querySelector('.job-meta').title = jobLine(j);
    const stop = li.querySelector('.job-stop');
    stop.hidden = !helperActive(j);
    stop.addEventListener('click', async () => {
      stop.disabled = true;
      await chrome.runtime.sendMessage({ type: 'helper-cancel', id: j.id });
      pollHelperSoon();
    });
    const show = li.querySelector('.job-show');
    show.hidden = j.state !== 'done';
    show.title = helper.platform === 'darwin' ? 'Show in Finder' : helper.platform?.startsWith('win') ? 'Show in File Explorer' : 'Open its folder';
    show.addEventListener('click', () => chrome.runtime.sendMessage({ type: 'helper-reveal', id: j.id }));
    list.append(li);
  }
}

$('#jobsClear').addEventListener('click', async () => {
  const res = await chrome.runtime.sendMessage({ type: 'helper-clear' }).catch(() => null);
  if (res && !res.error) setHelperJobs(res.jobs || []);
});

function showHelperState() {
  const el = $('#helperState');
  el.hidden = !helper.online;
  el.classList.toggle('dash-only', helper.online && !helper.forVideos);
  el.querySelector('span').textContent = helper.online && !helper.forVideos ? 'SnapBox Helper (DASH only)' : 'SnapBox Helper';
  el.title = helper.online
    ? `SnapBox Helper is running (yt-dlp ${helper.ytdlp || '?'}${helper.ffmpeg ? `, FFmpeg ${helper.ffmpeg}` : ', no FFmpeg'}). ` +
      (helper.forVideos ? 'Download sends videos and streams to it' : 'Only DASH streams go to it (see Settings)') +
      `; files are saved in ${helper.dir || 'its folder'}. Click for settings.`
    : '';
}

$('#helperState').addEventListener('click', () => chrome.runtime.openOptionsPage());

let helperTimer = null;

async function pollHelper() {
  clearTimeout(helperTimer);
  const wasOnline = helper.online;
  const wasForVideos = helper.forVideos;
  const status = await chrome.runtime.sendMessage({ type: 'helper-status' }).catch(() => null);
  helper = status?.online ? status : { online: false, forVideos: status?.forVideos, error: status?.error || '', installed: status?.installed };
  if (helper.online) {
    const res = await chrome.runtime.sendMessage({ type: 'helper-jobs' }).catch(() => null);
    if (res && !res.error) setHelperJobs(res.jobs || []);
  } else if (helperJobList.length) {
    setHelperJobs([]);
  }
  showHelperState();
  if (wasOnline !== helper.online || wasForVideos !== helper.forVideos) render();
  helperTimer = setTimeout(pollHelper, helperJobList.some(helperActive) ? 1000 : 4000);
}

function pollHelperSoon() {
  clearTimeout(helperTimer);
  helperTimer = setTimeout(pollHelper, 300);
}

// ---------- qualities ----------
// Streams offer several qualities; the best is used unless you pick another.
// ---------- saving only a part (SnapBox Helper) ----------
// "✂ Part" under a video's name opens a from–to bar: the helper asks yt-dlp
// for just that part, cut exactly where asked (FFmpeg re-encodes only around
// the cuts). Times: 2:05, 1:02:05 or plain seconds.

function parseTime(text) {
  const t = String(text || '').trim().replace(/[.,]/g, ':');
  if (!t) return null;
  if (!/^\d+(:\d{1,2}){0,2}$/.test(t)) return NaN;
  return t.split(':').reduce((sum, n) => sum * 60 + Number(n), 0);
}

/** A whole video SnapBox Helper can save (YouTube & co., HLS, DASH, a video file), with FFmpeg. */
function helperVideo(item) {
  if (item.kind !== 'video' || !viaHelper(item) || !helper.ffmpeg || item.pending || item.error) return false;
  if (item.stream) return true; // YouTube & co., HLS, DASH
  // A whole video file, not a piece of a stream (those are small .m4v/.m4s/.ts files).
  return !/^(m4v|m4s|ts|m2ts|cmfv)$/i.test(item.ext || '') && !(item.size && item.size < 1024 * 1024);
}
const canClip = (item) => helper.clips && helperVideo(item);
const canSound = (item) => helper.audio && helperVideo(item);

function setupClip(row, item, index) {
  const toggle = row.querySelector('.clip-toggle');
  const bar = row.querySelector('.clip-bar');
  toggle.hidden = !canClip(item);
  if (toggle.hidden) return;
  const open = clipOpen === item.url;
  toggle.classList.toggle('on', open);
  bar.hidden = !open;
  toggle.addEventListener('click', () => {
    clipOpen = clipOpen === item.url ? null : item.url;
    render();
    if (clipOpen) listEl.querySelector(`[data-url="${CSS.escape(item.url)}"] .clip-from`)?.focus();
  });
  if (!open) return;

  const from = bar.querySelector('.clip-from');
  const to = bar.querySelector('.clip-to');
  const hint = bar.querySelector('.clip-hint');
  const duration = Math.round(streamPlan(item)?.duration || 0);
  const saved = clipValues.get(item.url) || {};
  from.value = saved.from || '';
  to.value = saved.to || '';
  if (duration) to.placeholder = formatDuration(duration);
  const say = (text, bad = false) => { hint.textContent = text; hint.classList.toggle('bad', bad); };
  say(duration ? `The video is ${formatDuration(duration)} long. Type minutes:seconds, like 2:00 to 3:00.`
    : 'Type minutes:seconds, like 2:00 to 3:00.');

  const check = () => {
    clipValues.set(item.url, { from: from.value, to: to.value });
    const a = from.value.trim() ? parseTime(from.value) : 0;
    const b = to.value.trim() ? parseTime(to.value) : duration || null;
    from.classList.toggle('bad', Number.isNaN(a));
    to.classList.toggle('bad', Number.isNaN(b) || b == null);
    if (Number.isNaN(a) || Number.isNaN(b)) return say('Use minutes:seconds (2:05), hours:minutes:seconds (1:02:05) or seconds.', true), null;
    if (b == null) return say('Type where the part ends.', true), null;
    if (duration && b > duration) return say(`The video ends at ${formatDuration(duration)}.`, true), null;
    if (b - a < 1) return say('The end must be at least 1 second after the start.', true), null;
    const sound = choiceFor(item).audio;
    say(`Saves ${formatDuration(a)} to ${formatDuration(b)} (${formatDuration(b - a)} long) ${sound ? `as sound only (${sound.toUpperCase()})` : 'at the quality picked above, as one MP4'}.`);
    return { start: a, end: b };
  };
  from.addEventListener('input', check);
  to.addEventListener('input', check);
  for (const input of [from, to]) {
    input.addEventListener('keydown', (e) => { if (e.key === 'Enter') bar.querySelector('.clip-save').click(); });
  }
  if (from.value || to.value) check();
  if (clipFocus) {
    const input = bar.querySelector(clipFocus.cls);
    queueMicrotask(() => { input.focus(); input.setSelectionRange(clipFocus?.start ?? null, clipFocus?.end ?? null); });
  }

  bar.querySelector('.clip-close').addEventListener('click', () => { clipOpen = null; render(); });
  bar.querySelector('.clip-save').addEventListener('click', async (e) => {
    const clip = check();
    if (!clip) return;
    const btn = e.currentTarget;
    btn.disabled = true;
    btn.textContent = 'Sending…';
    try {
      await sendToHelper([[item, index]], clip);
      clipOpen = null;
      render();
    } catch (err) {
      btn.disabled = false;
      btn.textContent = 'Save part';
      say(err.message, true);
    }
  });
}

// ---------- the page itself (YouTube and other sites yt-dlp knows) ----------
// Some sites never load a stream file SnapBox could see (YouTube fetches its
// video in small pieces of one big file). yt-dlp knows those sites, so the
// helper asks it about the page's address: a row for the page appears, with
// the real qualities, and Download saves the page's video.

const HELPER_NEEDED = 'Saving videos from this site needs SnapBox Helper: see Settings → SnapBox Helper.';
// Sites worth a "Looking…" row while yt-dlp reads the page (it can take a few seconds).
// ---------- video card colors ----------
// The page's own video wears its site's color; every other video is amber.
// [name, addresses, color, text on that color]
const BRANDS = [
  ['YouTube', /(^|\.)(youtube(-nocookie)?\.com|youtu\.be)$/, '#ff2d2d', '#fff'],
  ['Twitch', /(^|\.)twitch\.tv$/, '#9146ff', '#fff'],
  ['Kick', /(^|\.)kick\.com$/, '#53fc18', '#062400'],
  ['TikTok', /(^|\.)tiktok\.com$/, '#25f4ee', '#002b2a'],
  ['Vimeo', /(^|\.)vimeo\.com$/, '#1ab7ea', '#00222e'],
  ['Facebook', /(^|\.)(facebook\.com|fb\.watch)$/, '#0866ff', '#fff'],
  ['Instagram', /(^|\.)instagram\.com$/, '#e1306c', '#fff'],
  ['Dailymotion', /(^|\.)(dailymotion\.com|dai\.ly)$/, '#3d7bff', '#fff'],
  ['Bilibili', /(^|\.)(bilibili\.com|b23\.tv)$/, '#00aeec', '#00202c'],
  ['Reddit', /(^|\.)(reddit\.com|redd\.it)$/, '#ff4500', '#fff'],
  ['SoundCloud', /(^|\.)soundcloud\.com$/, '#ff5500', '#fff'],
  ['TED', /(^|\.)ted\.com$/, '#eb0028', '#fff'],
  ['X', /(^|\.)(x|twitter)\.com$/, '#d6d9db', '#111'],
];
const OTHER_VIDEO = ['', null, '#ff9f1c', '#2b1700'];

function brandOf(item) {
  if (item.stream !== 'page') return OTHER_VIDEO;
  const host = hostOf(item.url);
  return BRANDS.find(([, re]) => re.test(host)) || OTHER_VIDEO;
}

const LIKELY_VIDEO_PAGE = [
  /(^|\.)youtube\.com$/, /(^|\.)youtu\.be$/, /(^|\.)vimeo\.com$/, /(^|\.)dailymotion\.com$/, /(^|\.)twitch\.tv$/,
  /(^|\.)tiktok\.com$/, /(^|\.)x\.com$/, /(^|\.)twitter\.com$/, /(^|\.)instagram\.com$/, /(^|\.)facebook\.com$/,
  /(^|\.)soundcloud\.com$/, /(^|\.)bilibili\.com$/, /(^|\.)reddit\.com$/, /(^|\.)ted\.com$/,
];

function looksLikeVideoPage(url) {
  try {
    const u = new URL(url);
    const host = u.hostname.replace(/^www\.|^m\./, '');
    if (/(^|\.)youtube\.com$/.test(host)) return /^\/(watch|shorts\/|live\/)/.test(u.pathname);
    return LIKELY_VIDEO_PAGE.some((re) => re.test(host)) && u.pathname.length > 1;
  } catch {
    return false;
  }
}

async function lookUpPage() {
  const url = tabUrl;
  if (!helper.online || !/^https?:\/\//i.test(url)) return;
  const base = { url, kind: 'video', stream: 'page', pageUrl: url, source: 'page' };
  if (looksLikeVideoPage(url)) {
    pageItem = { ...base, ext: hostOf(url).split('.').slice(-2, -1)[0] || 'page', label: 'This page', pending: true };
    render();
  }
  const r = await chrome.runtime.sendMessage({ type: 'helper-page', url }).catch(() => null);
  if (url !== tabUrl) return;
  pageItem = r?.supported ? {
    ...base,
    ext: String(brandOf(base)[0] || r.site || 'page').toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 12) || 'page',
    label: r.title || 'This page',
    poster: r.thumbnail || '',
    page: r,
    error: r.ok === false ? r.error || 'This video can\'t be saved.' : '',
  } : null;
  autoPickTab();
  render();
}

// Your choice applies to Download (in the browser or with the helper).

/** Estimated file size of a quality: SnapBox Helper's figure (YouTube & co.), else bitrate × length. */
function qualitySize(q, item) {
  if (q.size) return q.size;
  const duration = streamPlan(item)?.duration || 0;
  return q.bandwidth && duration ? (q.bandwidth / 8) * duration : 0;
}

function qualityLabel(q, item) {
  const name = q.height ? `${q.height}p` : `${Math.round(q.bandwidth / 1000)} kb/s`;
  const size = item ? qualitySize(q, item) : 0;
  return size ? `${name} · ~${formatSize(size)}` : name;
}

function qualityDetail(q) {
  return [
    q.width && q.height ? `${q.width}×${q.height}` : '',
    q.bandwidth ? `${(q.bandwidth / 1e6).toFixed(q.bandwidth < 1e6 ? 2 : 1)} Mb/s` : '',
  ].filter(Boolean).join(', ');
}

const SOUND = { mp3: 'MP3: plays everywhere', m4a: 'M4A (AAC): smaller, usually the original sound without re-encoding' };

/** The quality menu: the video's heights, then "Sound only" (MP3 / M4A) when SnapBox Helper can do it.
 *  Returns whether it shows heights (so the details line needn't repeat the height). */
function setupQuality(select, item) {
  const qs = (streamPlan(item)?.qualities || []).filter((q) => q.height);
  const sound = canSound(item);
  if (qs.length < 2 && !sound) return false;
  select.hidden = false;
  const heights = qs.map((q, i) => {
    const o = new Option(qualityLabel(q, item), String(q.height));
    o.title = `${qualityDetail(q)}${i === 0 ? ' (best)' : ''}`;
    return o;
  });
  if (!heights.length) heights.push(Object.assign(new Option('Video', ''), { title: 'The video with picture and sound' }));
  const options = [...heights];
  if (sound) {
    const group = document.createElement('optgroup');
    group.label = 'Sound only';
    const soundSizes = streamPlan(item)?.soundSizes || {};
    for (const [fmt, title] of Object.entries(SOUND)) {
      const size = soundSizes[fmt];
      group.append(Object.assign(new Option(`♪ ${fmt.toUpperCase()}${size ? ` · ~${formatSize(size)}` : ''}`, fmt), { title }));
    }
    options.push(group);
  }
  select.replaceChildren(...options);
  const chosen = qualityChoice.get(item.url);
  select.value = typeof chosen === 'string' && sound ? chosen
    : String(qs.some((q) => q.height === chosen) ? chosen : qs[0]?.height ?? '');
  const describe = () => {
    if (SOUND[select.value]) {
      select.title = `Saves the sound only, as ${select.value.toUpperCase()} (no picture).`;
      return;
    }
    const q = qs.find((x) => String(x.height) === select.value) || qs[0];
    select.title = q ? `Quality to save: ${qualityDetail(q)}${q === qs[0] ? ' (best)' : ''}. ${qs.length} available${sound ? ', or the sound only' : ''}.`
      : 'Save the video, or pick Sound only for an MP3 or M4A.';
  };
  describe();
  select.addEventListener('change', () => {
    const v = select.value;
    if (SOUND[v]) qualityChoice.set(item.url, v);
    else if (!v || Number(v) === qs[0]?.height) qualityChoice.delete(item.url);
    else qualityChoice.set(item.url, Number(v));
    chrome.storage.session.set({ qualities: Object.fromEntries(qualityChoice) }).catch(() => {});
    describe();
    if (clipOpen === item.url) render(); // the part bar says what it saves
  });
  return qs.length >= 1;
}

/** The MP3 chip next to the quality menu: one click for the sound only (M4A stays in the menu). */
function setupSound(row, item) {
  const btn = row.querySelector('.mp3-toggle');
  btn.hidden = !canSound(item);
  if (btn.hidden) return;
  const select = row.querySelector('.quality');
  const sync = () => {
    const a = choiceFor(item).audio;
    btn.classList.toggle('on', !!a);
    btn.lastChild.textContent = a ? a.toUpperCase() : 'MP3';
    btn.title = a ? `Saving the sound only, as ${a.toUpperCase()}. Click to save the video instead.` : 'Save the sound only, as an MP3';
    select.classList.toggle('dim', !!a);
  };
  sync();
  select.addEventListener('change', sync);
  btn.addEventListener('click', () => {
    if (choiceFor(item).audio) qualityChoice.delete(item.url); else qualityChoice.set(item.url, 'mp3');
    chrome.storage.session.set({ qualities: Object.fromEntries(qualityChoice) }).catch(() => {});
    render();
  });
}

// ---------- copy ----------
// Images go on the clipboard as pictures (PNG, the one image type the clipboard
// takes), so they paste straight into chats, docs and design tools. Anything
// else, or an image the site won't hand over, copies its link.

const copyable = (item) => item.kind === 'image' && !item.stream && !/^blob:/i.test(item.url);

async function imageAsPng(url) {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  let blob = await res.blob();
  if (blob.type === 'image/png') return blob;
  if (/svg/i.test(blob.type) || /\.svg(\?|#|$)/i.test(url)) blob = new Blob([blob], { type: 'image/svg+xml' });
  const src = URL.createObjectURL(blob);
  try {
    const img = new Image();
    img.src = src;
    await img.decode();
    const canvas = document.createElement('canvas');
    canvas.width = img.naturalWidth || 512;
    canvas.height = img.naturalHeight || 512;
    canvas.getContext('2d').drawImage(img, 0, 0, canvas.width, canvas.height);
    return await new Promise((ok, fail) => canvas.toBlob((b) => (b ? ok(b) : fail(new Error('Could not convert the image'))), 'image/png'));
  } finally {
    URL.revokeObjectURL(src);
  }
}

async function copyItem(item, btn) {
  if (copyable(item)) {
    try {
      // The PNG is made after the click; the clipboard accepts it as a promise.
      await navigator.clipboard.write([new ClipboardItem({ 'image/png': imageAsPng(item.url) })]);
      iconDone(btn, 'Image copied: paste it anywhere');
      return;
    } catch (err) {
      console.warn('SnapBox: copying the image failed, copying its link', err);
    }
  }
  try {
    await navigator.clipboard.writeText(item.url);
    iconDone(btn, copyable(item) ? "This site won't share the picture, so its link was copied" : 'Link copied');
  } catch (err) {
    btn.title = `Couldn't copy: ${err.message}`;
  }
}

// ---------- Google Drive ----------
// The background worker signs in and the offscreen page uploads, so uploads go
// on after this popup closes (Google's sign-in window closes it, for one).

async function driveMany(pairs, format = 'original') {
  const items = pairs.map(([item, index]) => ({
    url: item.url,
    filename: fileNameFor(item, index).split('/').pop(), // Drive has its own folders
    pageUrl: refererPage(item),
    kind: item.kind, // for "Sort by type"
    ...convertFor(item, format),
  }));
  const res = await chrome.runtime.sendMessage({ type: 'drive-upload', items });
  if (res?.code === 'not-set-up') {
    chrome.runtime.openOptionsPage(); // first time: set up Drive
    return res;
  }
  if (res?.error) throw new Error(res.error);
  return res;
}

const isActive = (u) => u && (u.state === 'waiting' || u.state === 'uploading');

/** A row's Google Drive status: a chip under the name (and a thin bar while uploading).
 *  Uploads start from the footer's Drive button, for the ticked rows. */
function showUpload(row, u) {
  const chip = row.querySelector('.up-chip');
  const bar = row.querySelector('.up-bar');
  chip.classList.remove('busy', 'done', 'failed');
  bar.classList.remove('waiting');
  bar.hidden = !isActive(u);
  chip.hidden = !u || u.state === 'stopped';
  if (!u) return;
  const drive = '<img src="icons/google-drive.png" width="11" height="11" alt="">';
  if (isActive(u)) {
    chip.classList.add('busy');
    const pct = u.total ? Math.min(99, Math.floor((u.sent / u.total) * 100)) : null;
    chip.innerHTML = `${drive}<span>${u.state === 'waiting' ? 'Waiting' : pct != null ? `${pct}%` : formatSize(u.sent) || '…'}</span>`;
    bar.classList.toggle('waiting', u.state === 'waiting' || pct == null);
    bar.style.setProperty('--p', `${pct ?? 0}%`);
    chip.title = u.state === 'waiting'
      ? 'Waiting to upload to Google Drive… Click to stop.'
      : `Uploading to Drive${u.total ? ` ${formatSize(u.sent)} of ${formatSize(u.total)}` : ''}. Click to stop.`;
  } else if (u.state === 'done') {
    chip.classList.add('done');
    chip.innerHTML = `${drive}<span>In Drive</span>`;
    chip.title = `Saved to Google Drive${u.folder ? ` in ${u.folder}` : ''} as ${u.name}. Click to open it in Drive.`;
  } else if (u.state === 'failed') {
    chip.classList.add('failed');
    chip.innerHTML = `${drive}<span>Failed · retry</span>`;
    chip.title = `Couldn't save to Drive: ${u.error || 'unknown error'}. Click to try again.`;
  } else {
    chip.hidden = true;
  }
}

function noteUpload(u) {
  const prev = uploads.get(u.url);
  if (prev && prev.id !== u.id && prev.startedAt > u.startedAt) return; // an older attempt
  uploads.set(u.url, u);
  if (u.convert === 'ttf' && u.state === 'done' && prev?.state !== 'done' && /\.otf$/i.test(u.name || '')) {
    flashTitle(null, `${u.name} was saved as OTF: its letters can't be stored in a TTF.`, 8000);
  }
  const row = driveButtons.get(u.url);
  if (row?.isConnected) showUpload(row, u);
  updateDriveAll();
}

/** While anything uploads, the footer's Drive button becomes Stop (n). */
function updateDriveAll() {
  const btn = $('#driveAll');
  if (btn.dataset.flash) return;
  const active = [...uploads.values()].filter(isActive).length;
  btn.classList.toggle('stopping', active > 0);
  btn.querySelector('.lbl').textContent = active ? `Stop (${active})` : driveLabel();
  const n = btn.querySelector('.n');
  const picked = active ? 0 : downloadTargets().picked.length;
  n.hidden = !picked;
  n.textContent = picked;
  if (active) { btn.disabled = false; btn.title = `Stop ${active > 1 ? `all ${active} uploads` : 'the upload'} to Google Drive`; }
}

/** Brief confirmation on an icon button (its icon stays). */
function iconDone(button, title) {
  const original = button.dataset.title || button.title;
  button.dataset.title = original;
  button.title = title;
  button.classList.add('ok');
  setTimeout(() => { button.classList.remove('ok'); button.title = original; }, 1200);
}

function formatDuration(s) {
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = String(Math.floor(s % 60)).padStart(2, '0');
  return h ? `${h}:${String(m).padStart(2, '0')}:${sec}` : `${m}:${sec}`;
}

// Streams being joined: url -> { state, got, pieces, error, separateSound }
const streams = new Map();
const dlButtons = new Map(); // url -> { btn: its Download button, item } (current render)

function showStream(btn, job) {
  if (!btn) return;
  btn.classList.toggle('stopping', job.state === 'joining');
  if (job.state === 'joining') {
    const pct = job.pieces ? Math.min(99, Math.floor((job.got / job.pieces) * 100)) : 0;
    dlFace(btn, 'download', `${pct}%`);
    btn.style.setProperty('--p', `${pct}%`);
    btn.title = `Joining the stream: ${job.got || 0} of ${job.pieces || '?'} pieces. Click to stop.`;
  } else {
    btn.style.removeProperty('--p');
    dlFace(btn);
    btn.title = job.state === 'done'
      ? job.separateSound ? 'Saved as two files: the video and its sound (this stream keeps them apart).' : 'Saved.'
      : job.state === 'failed' ? job.error || 'The stream could not be saved' : '';
  }
}

function noteStream(job) {
  const before = streams.get(job.url)?.state;
  streams.set(job.url, job);
  const row = dlButtons.get(job.url);
  const btn = row?.btn;
  if (!btn?.isConnected) return;
  showDownload(btn, row.item);
  if (before === 'joining' && job.state !== 'joining') {
    dlFlash(btn, job.state === 'done', job.state === 'done' ? (job.separateSound ? 'Saved (2 files)' : 'Saved') : job.state === 'stopped' ? 'Stopped' : 'Failed', 2400);
  }
}

function flash(button, text, ms = 1400) {
  if (button.classList.contains('icon')) return iconDone(button, text);
  const original = button.dataset.label || button.textContent;
  button.dataset.label = original;
  button.textContent = text;
  setTimeout(() => { button.textContent = original; }, ms);
}

// ---------- render ----------

let noteTimer = null; // hides the orange note under the header
let clipFocus = null; // the clip box being typed in, kept across re-renders

function render() {
  const shown = visibleItems();
  const fe = document.activeElement;
  clipFocus = fe?.matches?.('.clip-bar input')
    ? { cls: fe.classList.contains('clip-from') ? '.clip-from' : '.clip-to', start: fe.selectionStart, end: fe.selectionEnd }
    : null;

  const listable = pool().filter((i) => i.kind !== 'font' || allFonts || i.loaded);
  document.querySelector('[data-count="all"]').textContent = listable.filter((i) => i.kind !== 'font').length;
  for (const k of ['audio', 'video', 'image', 'font']) {
    document.querySelector(`[data-count="${k}"]`).textContent = listable.filter((i) => i.kind === k).length;
  }
  $('#count').textContent = `${listable.length} found`;
  const onFonts = filter === 'font';
  $('#hideSmall').parentElement.hidden = onFonts;
  $('#allFontsBox').hidden = !onFonts;
  $('#fontNote').hidden = !onFonts || !shown.length;
  // Forget ticks on files that are no longer listed.
  const listed = new Set(pool().map((i) => i.url));
  for (const url of selected) if (!listed.has(url)) selected.delete(url);

  // Videos tab on a streaming site (YouTube and the like): say why it's empty.
  // (Not when SnapBox already has a video for it: a whole file or a stream it can join.)
  // A video site (YouTube…) without SnapBox Helper: say what it would take. The helper is optional.
  const showHelperNote = (filter === 'video' || filter === 'all') && !helper.online && looksLikeVideoPage(tabUrl);
  $('#helperNote').hidden = !showHelperNote;
  if (showHelperNote) {
    $('#helperNoteText').textContent = helper.installed === false || helper.installed == null
      ? 'YouTube and similar sites need SnapBox Helper, a small free program you install once on your computer (Mac or Windows). Everything else in SnapBox works without it.'
      : `SnapBox Helper is installed but didn't start. ${helper.error || ''}`.trim();
    $('#helperNoteHow').textContent = helper.installed === false || helper.installed == null ? 'How to install it' : 'Open its settings';
  }
  const showStreamNote = (filter === 'video' || filter === 'all') && streamInfo.streamed > 0 &&
    !pool().some((i) => i.kind === 'video') && !showHelperNote;
  $('#streamNote').hidden = !showStreamNote;
  if (showStreamNote) {
    const site = streamInfo.host.replace(/^www\./, '') || 'This site';
    $('#streamNoteText').textContent =
      `${site} plays video in small pieces. SnapBox lists HLS (.m3u8) and DASH (.mpd) streams once the video has started playing; ` +
      (helper.online
        ? 'if nothing shows up, the stream is DRM-protected or encrypted, live, or yt-dlp doesn\'t know this site.'
        : 'on YouTube and similar sites, install SnapBox Helper (Settings) to save the page\'s video.');
  }

  renderTags();
  pruneThumbs();

  listEl.replaceChildren();
  driveButtons.clear();
  dlButtons.clear();
  emptyEl.hidden = shown.length > 0 || showStreamNote || showHelperNote;
  const searching = query && pool().some(inTab);
  $('#emptyTitle').textContent = searching ? `Nothing matches "${query}".` : EMPTY[filter][0];
  $('#emptyHint').textContent = EMPTY[filter][1];
  const unloaded = onFonts && !allFonts ? pool().filter((i) => i.kind === 'font').length : 0;
  if (unloaded && !searching) $('#emptyHint').textContent = `The page names ${unloaded} font ${unloaded === 1 ? 'file' : 'files'} but hasn't loaded any. Turn on "Show all files" to list them.`;
  $('#emptyHint').hidden = !!searching;

  lazyFonts.disconnect();
  let family = null;
  shown.forEach((item, index) => {
    if (onFonts && familyOf(item) !== family) {
      family = familyOf(item);
      listEl.append(familyHeader(family, shown.filter((i) => familyOf(i) === family)));
    }
    const row = rowTpl.content.firstElementChild.cloneNode(true);
    const name = fileNameFor(item, index);

    const badge = row.querySelector('.badge');
    const tag = typeTag(item);
    badge.textContent = tag === 'other' ? { audio: 'aud', video: 'vid', image: 'img', font: 'font' }[item.kind] : tag;
    badge.classList.add(item.kind);
    if (item.stream === 'page') badge.classList.add('page');

    const thumb = thumbFor(item, row);
    if (thumb) {
      row.querySelector('.thumb-slot').append(thumb);
      row.querySelector('.media').classList.add('has-thumb');
    }

    row.querySelector('.name').textContent = name;
    row.querySelector('.name').title = item.url;
    row.dataset.url = item.url;
    const [brandName, , brand, onBrand] = brandOf(item);
    if (item.kind === 'video') {
      row.classList.add('video-card');
      row.style.setProperty('--brand', brand);
      row.style.setProperty('--on-brand', onBrand);
    }
    if (item.stream === 'page') {
      const h = item.page || {};
      row.classList.add('page-video');
      const site = row.querySelector('.site');
      site.hidden = false;
      site.querySelector('span').textContent = brandName || h.site || hostOf(item.url).replace(/^(www|m)\./, '').split('.')[0] || 'Video';
      const picker = setupQuality(row.querySelector('.quality'), item);
      row.querySelector('.meta').textContent = [
        item.pending ? 'asking yt-dlp…' : item.error ? 'can\'t be saved' : '',
        !picker && h.qualities?.[0] ? `${h.qualities[0].height}p` : '',
        h.audioOnly ? 'sound only' : '',
        h.duration ? formatDuration(h.duration) : '',
        h.site ? '' : hostOf(item.url),
      ].filter(Boolean).join(' · ');
      row.querySelector('.meta').title = item.error || '';
    } else if (item.stream) {
      const h = streamPlan(item) || {};
      const picker = setupQuality(row.querySelector('.quality'), item);
      row.querySelector('.meta').textContent = [
        item.stream === 'dash' ? 'DASH stream' : 'HLS stream',
        !picker && h.height ? `${h.height}p` : '',
        h.duration ? formatDuration(h.duration) : '',
        h.audioUrl || h.separateSound ? 'sound separate' : '',
        item.stream === 'dash' && !helper.online ? 'needs SnapBox Helper' : '',
        hostOf(item.url),
      ].filter(Boolean).join(' · ');
    } else {
      if (item.kind === 'video') setupQuality(row.querySelector('.quality'), item); // Video / Sound only
      row.querySelector('.meta').textContent = [
      item.width && item.height ? `${item.width}×${item.height}` : item.width ? `${item.width} px wide` : '',
      item.original ? 'linked original' : '',
      formatSize(item.size),
      hostOf(item.url),
      item.kind === 'image' ? '' : item.source === 'page' ? 'on page' : 'loaded',
    ].filter(Boolean).join(' · ');
    }

    if (item.kind === 'font') setupFontRow(row, item);

    dlButtons.set(item.url, { btn: row.querySelector('.dl'), item });
    showDownload(row.querySelector('.dl'), item);
    row.querySelector('.dl').addEventListener('click', async (e) => {
      const btn = e.currentTarget;
      const job = helperJobs.get(item.url);
      if (helperActive(job)) {
        btn.disabled = true;
        await chrome.runtime.sendMessage({ type: 'helper-cancel', id: job.id });
        pollHelperSoon();
        return;
      }
      if (job?.state === 'done') {
        chrome.runtime.sendMessage({ type: 'helper-reveal', id: job.id });
        return;
      }
      if (item.stream && streams.get(item.url)?.state === 'joining') {
        chrome.runtime.sendMessage({ type: 'stream-cancel', url: item.url });
        return;
      }
      if (viaHelper(item)) {
        btn.disabled = true;
        dlFace(btn, 'spin');
        try {
          await sendToHelper([[item, index]]);
        } catch (err) {
          btn.disabled = false;
          dlFlash(btn, false, err.message, 2400);
        }
        return; // progress comes from the helper
      }
      if (item.stream) {
        try { await download(item, index); } catch (err) { dlFlash(btn, false, err.message, 2400); }
        return; // progress comes from the background
      }
      const format = item.kind === 'font' ? await askFontType(btn, [item]) : 'original';
      if (!format) return;
      btn.disabled = true;
      try {
        await download(item, index, format);
        dlFlash(btn, true, 'Download started');
      } catch (err) {
        console.error(err);
        dlFlash(btn, false, err.message, 2400); // why it failed, on hover
      } finally {
        setTimeout(() => { btn.disabled = false; }, 1400);
      }
    });

    const pick = row.querySelector('.pick');
    pick.checked = selected.has(item.url);
    row.classList.toggle('selected', pick.checked);
    pick.addEventListener('change', () => {
      if (pick.checked) selected.add(item.url); else selected.delete(item.url);
      row.classList.toggle('selected', pick.checked);
      if (item.kind === 'font') render(); // the family's own tick follows
      else updateFooter();
    });

    const play = row.querySelector('.play');
    play.hidden = item.kind !== 'audio';
    if (preview.url === item.url) { preview.btn = play; setPlayState(preview.state); }
    play.addEventListener('click', () => togglePreview(item, play));

    const copyBtn = row.querySelector('.copy');
    copyBtn.title = copyable(item) ? 'Copy the image (paste it anywhere)' : 'Copy link';
    copyBtn.querySelector('use').setAttribute('href', copyable(item) ? '#i-copy-image' : '#i-copy');
    copyBtn.setAttribute('aria-label', copyable(item) ? 'Copy image' : 'Copy link');
    copyBtn.addEventListener('click', (e) => copyItem(item, e.currentTarget));

    const upChip = row.querySelector('.up-chip');
    driveButtons.set(item.url, row);
    showUpload(row, uploads.get(item.url));
    upChip.addEventListener('click', async () => {
      const u = uploads.get(item.url);
      if (isActive(u)) { chrome.runtime.sendMessage({ type: 'drive-cancel', id: u.id }); return; }
      if (u?.state === 'done' && u.link) {
        chrome.tabs.create({ url: u.link, index: tabIndex + 1, openerTabId: tabId ?? undefined });
        return;
      }
      const format = item.kind === 'font' ? await askFontType(upChip, [item]) : 'original';
      if (!format) return;
      try { // failed: try again
        await driveMany([[item, index]], format);
      } catch (err) {
        noteUpload({ id: 'local', url: item.url, state: 'failed', error: err.message, startedAt: Date.now() });
      }
    });

    setupSound(row, item);
    setupClip(row, item, index);

    // Opens the file itself in a new tab, where Chrome shows its own player or viewer.
    row.querySelector('.open').hidden = item.stream === 'page' || item.kind === 'font'; // it's the page you're on, or has no viewer
    row.querySelector('.open').addEventListener('click', () => {
      chrome.tabs.create({ url: item.url, index: tabIndex + 1, openerTabId: tabId ?? undefined });
    });

    row.classList.toggle('expanded', expanded.url === item.url);

    listEl.append(row);
  });
  if (expanded.url && !items.some((i) => i.url === expanded.url)) closeExpanded();
  updateFooter();
}

/** Ticked files that are in view, or every file in view when none are ticked. */
function downloadTargets() {
  const shown = visibleItems();
  const picked = shown.filter((i) => selected.has(i.url));
  return { shown, picked, targets: picked.length ? picked : shown };
}

function updateFooter() {
  const { shown, picked } = downloadTargets();
  const btn = $('#downloadAll');
  btn.disabled = shown.length === 0;
  btn.querySelector('.lbl').textContent = picked.length
    ? `Download ${picked.length} selected`
    : shown.length > 1 ? `Download all · ${shown.length}` : 'Download';
  btn.title = picked.length ? `Download the ${picked.length} selected` : `Download ${shown.length > 1 ? `all ${shown.length}` : 'it'}`;
  const drive = $('#driveAll');
  drive.disabled = shown.length === 0;
  drive.title = picked.length
    ? `Save the ${picked.length} selected to Google Drive`
    : `Save ${shown.length > 1 ? `all ${shown.length}` : 'it'} to Google Drive (tick rows to save only those)`;
  updateDriveAll();
  const all = $('#selectAll');
  all.disabled = shown.length === 0;
  all.checked = shown.length > 0 && picked.length === shown.length;
  all.indeterminate = picked.length > 0 && picked.length < shown.length;
}

// ---------- thumbnails ----------
// Kept across re-renders (the list redraws whenever the page finds something),
// so a video's frame isn't fetched again every time.

const thumbCache = new Map(); // url -> <img> | <video>

// Load video frames only when their row scrolls into view.
const lazyVideos = new IntersectionObserver((entries) => {
  for (const { isIntersecting, target } of entries) {
    if (!isIntersecting) continue;
    lazyVideos.unobserve(target);
    if (!target.getAttribute('src')) {
      target.src = target.dataset.src;
      target.load();
    }
  }
}, { root: $('main'), rootMargin: '120px' });

function thumbFor(item, row) {
  if (item.kind === 'audio' || item.kind === 'font') return null;
  if (item.stream === 'page') {
    if (!item.poster) return null;
    let img = thumbCache.get(item.url);
    if (!img || img.dataset.src !== item.poster) {
      img = document.createElement('img');
      img.className = 'thumb';
      img.alt = '';
      img.dataset.src = item.poster;
      img.addEventListener('error', () => { img.src = BLANK_PIXEL; }, { once: true });
      img.src = item.poster;
      thumbCache.set(item.url, img);
    }
    img.title = item.label || '';
    img.onclick = null; // the video plays on the page itself
    return img;
  }
  if (item.stream === 'dash' && !item.poster) return null; // browsers can't preview an .mpd by itself
  let el = thumbCache.get(item.url);
  if (!el && item.kind === 'image') {
    el = document.createElement('img');
    el.className = 'thumb';
    el.alt = '';
    el.loading = 'lazy';
    // Sites that refuse hotlinking refuse the thumbnail too: keep an empty box.
    el.addEventListener('error', () => { el.src = BLANK_PIXEL; }, { once: true });
    el.src = item.url;
  } else if (!el) {
    // A video: its poster if the page gave one, else its first frame.
    // (Clicking it opens a player below the row; Brave won't autoplay on hover.)
    el = document.createElement('video');
    el.className = 'thumb';
    el.muted = true;
    el.loop = true;
    el.playsInline = true;
    el.preload = item.poster ? 'none' : 'metadata';
    if (item.poster) el.poster = item.poster;
    el.dataset.src = `${item.url}#t=0.1`;
    lazyVideos.observe(el);
  }
  thumbCache.set(item.url, el);
  el.title = item.kind === 'video' ? 'Click to play' : 'Click to view larger';
  el.onclick = () => toggleExpanded(item); // re-bound each render: rows are rebuilt

  // Fill in an image's real size once it's here, if the page didn't say.
  if (item.kind === 'image' && !item.height) {
    const fill = () => {
      if (item.height || !el.naturalWidth || el.src === BLANK_PIXEL) return;
      item.width = el.naturalWidth;
      item.height = el.naturalHeight;
      const meta = row.querySelector('.meta');
      meta.textContent = `${item.width}×${item.height} · ` + meta.textContent.replace(/^\d+ px wide · /, '');
    };
    if (el.complete) queueMicrotask(fill); else el.addEventListener('load', fill, { once: true });
  }
  return el;
}

// ---------- larger preview ----------
// Opens in a panel above the list, which re-renders never touch (moving a
// playing <video> around the page would restart it). One at a time. A click is
// a user gesture, so the video may play with sound.

const expanded = { url: null };

function closeExpanded() {
  const v = $('#viewerBody video');
  if (v) { v.pause(); v.removeAttribute('src'); v.load(); }
  $('#viewerBody').replaceChildren();
  $('#viewer').hidden = true;
  $('#viewer').classList.remove('failed');
  expanded.url = null;
}

function toggleExpanded(item) {
  const same = expanded.url === item.url;
  closeExpanded();
  if (!same) {
    let el;
    if (item.kind === 'video') {
      stopPreview(); // don't play two things at once
      el = document.createElement('video');
      el.controls = true;
      el.playsInline = true;
      el.loop = true;
      el.src = item.url;
      el.play().catch(() => {}); // allowed: we're inside the click
    } else {
      el = document.createElement('img');
      el.alt = item.label || '';
      el.src = item.url;
      el.title = 'Click to close';
      el.addEventListener('click', () => { closeExpanded(); render(); });
    }
    el.addEventListener('error', () => $('#viewer').classList.add('failed'), { once: true });
    $('#viewerBody').append(el);
    $('#viewerName').textContent = fileNameFor(item, 0);
    $('#viewerName').title = item.url;
    $('#viewer').hidden = false;
    expanded.url = item.url;
  }
  render(); // to mark the row
}

$('#viewerClose').addEventListener('click', () => { closeExpanded(); render(); });

function pruneThumbs() {
  const listed = new Set(items.map((i) => i.url));
  for (const [url, el] of thumbCache) {
    if (listed.has(url)) continue;
    if (el.tagName === 'VIDEO') { lazyVideos.unobserve(el); el.removeAttribute('src'); el.load(); }
    thumbCache.delete(url);
  }
}

// ---------- type tags ----------
// One chip per file type in the current tab (PNG, SVG, JPG…). Turn on one or
// more to show only those types; none on shows everything.

function renderTags() {
  const counts = new Map();
  for (const it of pool()) {
    if (!inTab(it) || !matchesSearch(it)) continue;
    const t = typeTag(it);
    counts.set(t, (counts.get(t) || 0) + 1);
  }
  for (const t of selectedTags) if (!counts.has(t)) selectedTags.delete(t);

  const box = $('#tags');
  box.replaceChildren();
  box.hidden = counts.size < 2 && !selectedTags.size;
  if (box.hidden) return;

  const sorted = [...counts].sort((a, b) => (a[0] === 'other') - (b[0] === 'other') || b[1] - a[1] || a[0].localeCompare(b[0]));
  for (const [t, n] of sorted) {
    const chip = document.createElement('button');
    chip.className = 'tag' + (selectedTags.has(t) ? ' on' : '');
    chip.dataset.tag = t;
    chip.setAttribute('aria-pressed', String(selectedTags.has(t)));
    chip.append(t === 'other' ? 'Other' : t.toUpperCase());
    const count = document.createElement('span');
    count.textContent = n;
    chip.append(count);
    chip.addEventListener('click', () => {
      if (selectedTags.has(t)) selectedTags.delete(t); else selectedTags.add(t);
      render();
    });
    box.append(chip);
  }
  if (selectedTags.size) {
    const clear = document.createElement('button');
    clear.className = 'tag clear';
    clear.textContent = 'Show all';
    clear.addEventListener('click', () => { selectedTags.clear(); render(); });
    box.append(clear);
  }
}

// ---------- preview ----------
// One shared player. It tries the file directly (streams, starts fast); if the
// site refuses that, the background fetches it with the page as Referer and
// the popup plays that copy instead.

const player = new Audio();
const preview = { url: null, btn: null, state: 'idle' };

function setPlayState(state, error) {
  preview.state = state;
  const btn = preview.btn;
  if (!btn) return;
  btn.classList.toggle('loading', state === 'loading');
  btn.classList.toggle('playing', state === 'playing');
  btn.classList.toggle('failed', state === 'failed');
  btn.title = state === 'playing' ? 'Stop' : state === 'failed' ? `Can't play: ${error}` : 'Preview';
}

function stopPreview() {
  player.pause();
  player.removeAttribute('src');
  player.load();
  if (preview.state !== 'failed') setPlayState('idle');
  preview.url = null;
  preview.btn = null;
}

async function togglePreview(item, btn) {
  if (preview.url === item.url && preview.state !== 'failed') { stopPreview(); return; }
  stopPreview();
  preview.url = item.url;
  preview.btn = btn;
  setPlayState('loading');
  const stillWanted = () => preview.url === item.url;

  try {
    player.src = item.url;
    await player.play();
  } catch {
    if (!stillWanted()) return;
    const res = await chrome.runtime.sendMessage({ type: 'preview', url: item.url, pageUrl: item.pageUrl || tabUrl });
    if (!stillWanted()) return;
    if (!res?.ok) { setPlayState('failed', res?.error || 'unknown error'); preview.url = null; return; }
    try {
      player.src = res.blobUrl;
      await player.play();
    } catch (e) {
      if (stillWanted()) { setPlayState('failed', e.message); preview.url = null; }
      return;
    }
  }
  if (stillWanted()) setPlayState('playing');
}

player.addEventListener('ended', stopPreview);

// ---------- memory ----------
// The bar is full at 64 MB (or at the total, if more). Held files are the part
// that can grow large; they turn amber past 50% and red past 80%.

const MEM_SCALE = 64 * 1024 * 1024;

async function updateMemory() {
  const s = await chrome.runtime.sendMessage({ type: 'memory-stats' }).catch(() => null);
  if (!s || s.error) { $('#memTotal').textContent = 'unavailable'; return; }
  const scripts = s.scriptsBytes + (performance.memory?.usedJSHeapSize || 0); // + this popup
  const total = s.heldBytes + s.listsBytes + scripts;
  const scale = Math.max(MEM_SCALE, total);
  const pct = (b) => `${(b / scale) * 100}%`;

  $('#memTotal').textContent = `≈ ${formatSize(total) || '0 B'}`;
  $('.seg.files').style.width = pct(s.heldBytes);
  $('.seg.lists').style.width = pct(s.listsBytes);
  $('.seg.scripts').style.width = pct(scripts);

  const bar = $('#memBar');
  bar.classList.toggle('warn', total / scale > 0.5);
  bar.classList.toggle('high', total / scale > 0.8);
  bar.title = $('#memTotal').title =
    `Held files (blue): ${formatSize(s.heldBytes) || '0 B'}, ${s.heldCount} file(s) fetched and waiting to be saved, or playing as a preview\n` +
    `Lists (green): ${formatSize(s.listsBytes) || '0 B'}, found files for ${s.listsTabs} tab(s), ${s.listsItems} entries\n` +
    `Scripts (grey): ${formatSize(scripts) || '0 B'}, JavaScript memory of the popup, background${s.offscreenOpen ? ' and helper page' : ''} (Chrome rounds this)\n` +
    `Full bar = ${formatSize(scale)}`;
}

$('#cleanup').addEventListener('click', async (e) => {
  const btn = e.currentTarget;
  btn.disabled = true;
  stopPreview(); // its file is about to be freed
  const r = await chrome.runtime.sendMessage({ type: 'cleanup' }).catch(() => null);
  const freed = [];
  if (r?.freedBytes) freed.push(formatSize(r.freedBytes));
  if (r?.tabsPruned) freed.push(`${r.tabsPruned} old list${r.tabsPruned > 1 ? 's' : ''}`);
  btn.title = r?.keptDownloads ? `Kept ${r.keptDownloads} file(s) still downloading` : btn.title;
  flash(btn, r?.error ? 'Failed' : freed.length ? `Freed ${freed.join(' + ')}` : 'All clean', 2000);
  setTimeout(() => { btn.disabled = false; }, 2000);
  await updateMemory();
});

// ---------- data ----------

async function refresh() {
  if (tabId == null) return;
  const [list, info] = await Promise.all([
    chrome.runtime.sendMessage({ type: 'get-media', tabId }),
    chrome.tabs.sendMessage(tabId, { type: 'stream-info' }).catch(() => null), // none on chrome:// pages
  ]);
  items = list || [];
  streamInfo = info || { streamed: 0, host: '' };
  autoPickTab();
  render();
}

// Until you pick a tab yourself, don't sit on an empty one: if the remembered
// tab has nothing on this page, show the tab that does (or All, if several do).
// Files that turn up later while the popup is open get the same treatment.
let userPickedTab = false;

function autoPickTab() {
  const media = pool().filter((i) => i.kind !== 'font'); // never jumps to Fonts by itself
  if (userPickedTab || !media.length) return;
  const has = (k) => (k === 'all' ? true : pool().some((i) => i.kind === k));
  if (has(filter)) return;
  const kinds = ['audio', 'video', 'image'].filter(has);
  setFilter(kinds.length === 1 ? kinds[0] : 'all', { remember: false }); // your saved choice stays
}

// ---------- wiring ----------

function setFilter(next, { remember = true } = {}) {
  const before = filter;
  filter = ['all', 'audio', 'video', 'image', 'font'].includes(next) ? next : 'all';
  if (filter !== before) {
    selectedTags.clear(); // each tab has its own types
    if (expanded.url) closeExpanded();
  }
  document.querySelectorAll('.filter').forEach((b) => b.classList.toggle('active', b.dataset.filter === filter));
  if (remember) chrome.storage.local.set({ lastTab: filter });
}

document.querySelectorAll('.filter').forEach((btn) => {
  btn.addEventListener('click', () => {
    userPickedTab = true;
    setFilter(btn.dataset.filter);
    render();
  });
});

$('#selectAll').addEventListener('change', (e) => {
  for (const item of visibleItems()) {
    if (e.target.checked) selected.add(item.url); else selected.delete(item.url);
  }
  render();
});

$('#search').addEventListener('input', (e) => {
  query = e.target.value.trim().toLowerCase();
  render();
});

$('#hideSmall').addEventListener('change', (e) => {
  hideSmall = e.target.checked;
  chrome.storage.local.set({ hideSmall });
  render();
});

$('#allFonts').addEventListener('change', (e) => {
  allFonts = e.target.checked;
  render();
});

$('#rescan').addEventListener('click', async (e) => {
  const btn = e.currentTarget; // gone from the event after the await
  try {
    await chrome.tabs.sendMessage(tabId, { type: 'rescan' });
  } catch {
    // No content script here (chrome:// pages, the Web Store, or a tab opened
    // before the extension was installed — reload that tab).
  }
  flash(btn, 'Scanned', 900);
  setTimeout(refresh, 500);
});

$('#clear').addEventListener('click', async () => {
  await chrome.runtime.sendMessage({ type: 'clear-media', tabId });
  refresh();
});

$('#helperNoteHow').addEventListener('click', () => {
  chrome.tabs.create({ url: chrome.runtime.getURL('options.html#helperCard') });
});

$('#downloadAll').addEventListener('click', async (e) => {
  const btn = e.currentTarget;
  const { shown, targets } = downloadTargets();
  const label = btn.querySelector('.lbl');
  const format = filter === 'font' ? await askFontType(btn, targets) : 'original';
  if (!format) return;
  btn.disabled = true;
  label.textContent = `Downloading ${targets.length}…`;
  let ok = 0;
  try {
    ({ started: ok } = await downloadMany(targets.map((item) => [item, shown.indexOf(item)]), format));
  } catch (err) { console.error(err); btn.title = err.message; }
  label.textContent = `Started ${ok} of ${targets.length}`;
  for (const item of targets) selected.delete(item.url);
  setTimeout(render, 1600);
});

$('#driveAll').addEventListener('click', async (e) => {
  const btn = e.currentTarget;
  if ([...uploads.values()].some(isActive)) { // it's the Stop button right now
    btn.disabled = true;
    await chrome.runtime.sendMessage({ type: 'drive-cancel-all' });
    btn.disabled = false;
    return;
  }
  const { shown, targets } = downloadTargets();
  const label = btn.querySelector('.lbl');
  const format = filter === 'font' ? await askFontType(btn, targets) : 'original';
  if (!format) return;
  btn.dataset.flash = '1';
  btn.disabled = true;
  try {
    const res = await driveMany(targets.map((item) => [item, shown.indexOf(item)]), format);
    label.textContent = res?.queued ? `${res.queued.length} queued` : 'Drive';
  } catch (err) {
    console.error(err);
    btn.title = err.message;
    label.textContent = 'Failed';
  }
  for (const item of targets) selected.delete(item.url);
  setTimeout(() => { delete btn.dataset.flash; label.textContent = driveLabel(); render(); }, 1200);
});

$('#settings').addEventListener('click', () => chrome.runtime.openOptionsPage());

// ---------- pick from the page ----------
// The wand closes the popup so you can click on the page; what you click is
// ticked here when the popup opens again (SnapBox opens it for you if it can).

$('#pick').addEventListener('click', async () => {
  if (tabId == null) return;
  const ok = await chrome.tabs.sendMessage(tabId, { type: 'pick-start' }).catch(() => false);
  if (!ok) {
    flashTitle($('#pick'), /^https?:/i.test(tabUrl) ? 'Reload the page first, then try again' : "Can't pick on this page");
    return;
  }
  window.close();
});

function flashTitle(_btn, text, ms = 3000) {
  const note = $('#pickNote');
  note.textContent = text;
  note.hidden = false;
  clearTimeout(noteTimer);
  noteTimer = setTimeout(() => { note.hidden = true; }, ms);
}

/** Ticks what the picker picked, shows it and scrolls to it. */
async function applyPicks() {
  const urls = await chrome.runtime.sendMessage({ type: 'take-picks', tabId }).catch(() => []);
  if (!urls?.length) return;
  const known = new Set(items.map((i) => i.url));
  const found = urls.filter((u) => known.has(u));
  if (!found.length) return;
  for (const u of found) selected.add(u);
  // Make sure they're visible: All tab, no type chips, small files shown, no search.
  setFilter('all', { remember: false });
  userPickedTab = true;
  selectedTags.clear();
  if (hideSmall && items.some((i) => found.includes(i.url) && i.size && i.size < SMALL_BYTES)) {
    hideSmall = false;
    $('#hideSmall').checked = false;
  }
  if (query) { query = ''; $('#search').value = ''; }
  render();
  requestAnimationFrame(() => {
    const rows = [...document.querySelectorAll('#list .item')].filter((r) => found.includes(r.dataset.url));
    rows[0]?.scrollIntoView({ block: 'center' });
    for (const r of rows) { r.classList.add('just-picked'); setTimeout(() => r.classList.remove('just-picked'), 1600); }
  });
}

// ---------- Drive folder menu ----------

function destName(t = driveDest.target) {
  if (t.mode === 'byType') return 'Sounds / Videos / Images / Fonts';
  if (t.mode === 'folder') return t.name || 'folder';
  return driveDest.mainName;
}

/** The footer button: "Drive", or "Drive · Client A" when a folder is chosen. */
function driveLabel() {
  const t = driveDest.target;
  return t.mode === 'main' ? 'Drive' : `Drive · ${t.mode === 'byType' ? 'By type' : t.name}`;
}

function showDest() {
  const where = driveDest.target.mode === 'main' ? driveDest.mainName : `${driveDest.mainName}/${destName()}`;
  $('#driveFolder').title = `Google Drive folder: ${where}. Click to change or create one.`;
  updateDriveAll();
}

function fmMessage(text, { bad = false, connect = false } = {}) {
  const el = $('#fmMsg');
  el.hidden = !text;
  el.className = `fm-msg${bad ? ' bad' : ''}`;
  el.textContent = text || '';
  if (connect) {
    const b = document.createElement('button');
    b.className = 'ghost';
    b.textContent = 'Open settings';
    b.addEventListener('click', () => chrome.runtime.openOptionsPage());
    el.append(document.createElement('br'), b);
  }
}

function renderFolderMenu() {
  const body = $('#fmBody');
  body.replaceChildren();
  const t = driveDest.target;
  const item = (label, target, { sub = false, hint = '' } = {}) => {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = `fm-item${sub ? ' sub' : ''}`;
    b.setAttribute('role', 'menuitemradio');
    const on = target.mode === t.mode && (target.mode !== 'folder' || target.id === t.id);
    b.setAttribute('aria-checked', String(on));
    const check = document.createElement('span');
    check.className = 'check';
    check.textContent = on ? '✓' : '';
    const name = document.createElement('span');
    name.className = 'fm-name';
    name.textContent = label;
    b.append(check, name);
    if (hint) { const s = document.createElement('small'); s.textContent = hint; b.append(s); }
    if (target.mode === 'byType') b.title = 'Sounds go to Sounds, videos to Videos, images to Images, fonts to Fonts (inside the main folder)';
    b.addEventListener('click', () => chooseDest(target));
    body.append(b);
  };
  item(driveDest.mainName, { mode: 'main' }, { hint: 'main folder' });
  for (const f of driveDest.folders) item(f.name, { mode: 'folder', id: f.id, name: f.name }, { sub: true });
  const sep = document.createElement('div');
  sep.className = 'fm-sep';
  body.append(sep);
  item('Sort by type', { mode: 'byType' }, { hint: '3 folders' });
}

async function chooseDest(target) {
  const res = await chrome.runtime.sendMessage({ type: 'drive-set-target', target });
  if (res?.target) driveDest.target = res.target;
  renderFolderMenu();
  showDest();
  closeFolderMenu();
}

function folderMenuOpen() { return !$('#folderMenu').hidden; }

function closeFolderMenu() {
  $('#folderMenu').hidden = true;
  $('#driveFolder').setAttribute('aria-expanded', 'false');
}

async function openFolderMenu() {
  $('#folderMenu').hidden = false;
  $('#driveFolder').setAttribute('aria-expanded', 'true');
  fmMessage('');
  renderFolderMenu(); // what we knew last time, at once
  const res = await chrome.runtime.sendMessage({ type: 'drive-folders' });
  if (res?.code === 'not-set-up' || res?.code === 'needs-sign-in') {
    fmMessage('Connect Google Drive in Settings to choose or create folders.', { connect: true });
    $('#fmNew').hidden = true;
    return;
  }
  $('#fmNew').hidden = false;
  if (res?.error) { fmMessage(res.error, { bad: true }); return; }
  driveDest = { ...driveDest, ...res };
  renderFolderMenu();
  showDest();
}

$('#driveFolder').addEventListener('click', (e) => {
  e.stopPropagation();
  if (folderMenuOpen()) closeFolderMenu(); else openFolderMenu();
});

$('#fmNew').addEventListener('submit', async (e) => {
  e.preventDefault();
  const name = $('#fmName').value.trim();
  if (!name) { $('#fmName').focus(); return; }
  const btn = e.submitter || $('#fmNew button');
  btn.disabled = true;
  const res = await chrome.runtime.sendMessage({ type: 'drive-create-folder', name });
  btn.disabled = false;
  if (res?.error) { fmMessage(res.error, { bad: true }); return; }
  $('#fmName').value = '';
  driveDest = { ...driveDest, ...res };
  renderFolderMenu();
  showDest();
  fmMessage(`Uploads now go to ${driveDest.mainName}/${res.target.name}.`);
});

document.addEventListener('click', (e) => {
  if (folderMenuOpen() && !$('#folderMenu').contains(e.target)) closeFolderMenu();
});
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && folderMenuOpen()) { e.preventDefault(); closeFolderMenu(); }
});

// Live updates while the popup is open.
chrome.runtime.onMessage.addListener((msg) => {
  if (msg?.type === 'media-updated' && msg.tabId === tabId) refresh();
  if (msg?.type === 'drive-updated' && msg.upload?.url) noteUpload(msg.upload);
  if (msg?.type === 'stream-updated' && msg.job?.url) noteStream(msg.job);
});

// ---------- init ----------

const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
tabId = tab?.id ?? null;
tabUrl = tab?.url || '';
tabIndex = tab?.index ?? 0;
const saved = await chrome.storage.local.get(['hideSmall', 'lastTab']);
({ hideSmall = false } = saved);
$('#hideSmall').checked = hideSmall;
setFilter(saved.lastTab || 'all');
for (const u of (await chrome.runtime.sendMessage({ type: 'drive-uploads' }).catch(() => [])) || []) noteUpload(u);
for (const j of (await chrome.runtime.sendMessage({ type: 'stream-jobs' }).catch(() => [])) || []) streams.set(j.url, j);
{
  const { qualities = {} } = await chrome.storage.session.get('qualities').catch(() => ({}));
  for (const [url, h] of Object.entries(qualities)) {
    if (Number(h)) qualityChoice.set(url, Number(h));
    else if (h === 'mp3' || h === 'm4a') qualityChoice.set(url, h);
  }
}
await pollHelper(); // before the first render: decides where Download goes
{
  const cached = await chrome.runtime.sendMessage({ type: 'drive-folders', cachedOnly: true }).catch(() => null);
  if (cached && !cached.error) driveDest = { ...driveDest, ...cached };
  showDest();
}
await refresh();
lookUpPage();
await applyPicks();
updateMemory();
setInterval(updateMemory, 2000);
