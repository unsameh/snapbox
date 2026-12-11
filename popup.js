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
};

const $ = (sel) => document.querySelector(sel);
const listEl = $('#list');
const emptyEl = $('#empty');
const rowTpl = $('#row');

let tabId = null;
let tabUrl = '';
let tabIndex = 0;
let items = [];
let filter = 'all'; // which tab: all | audio | video | image

const inTab = (it) => filter === 'all' || it.kind === filter;
let hideSmall = false;
let query = '';
const selectedTags = new Set(); // file-type chips that are on (none on = all types)
let streamInfo = { streamed: 0, host: '' }; // from the page: players fed in pieces
const selected = new Set(); // URLs ticked for "Download selected"
const uploads = new Map(); // url -> latest Google Drive upload for it
let driveDest = { mainName: 'SnapBox', target: { mode: 'main' }, folders: [] }; // where uploads go
const driveButtons = new Map(); // url -> its row's Drive button (current render)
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
  const haystack = [fileNameFor(it, 0), it.label, hostOf(it.url), it.ext].join(' ').toLowerCase();
  return query.split(/\s+/).every((word) => haystack.includes(word));
}

/** File type used for the tag chips: "png", "mp4", … or "other" when unknown. */
function typeTag(item) {
  const raw = (item.ext || MIME_EXT[(item.mime || '').toLowerCase()] || '').toLowerCase();
  return { jpeg: 'jpg', tif: 'tiff' }[raw] || raw || 'other';
}

function visibleItems() {
  return pool().filter((it) =>
    matchesSearch(it) &&
    (!selectedTags.size || selectedTags.has(typeTag(it))) &&
    inTab(it) &&
    !(hideSmall && it.size && it.size < SMALL_BYTES)
  );
}

async function download(item, index) {
  return downloadMany([[item, index]]);
}

// The background worker does the downloading: it adds the page as Referer
// (sites with hotlink protection refuse the file without it), and it keeps
// running after this popup closes.
async function downloadMany(all) {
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
    pageUrl: item.pageUrl || tabUrl,
    kind: item.kind,
    ...choiceFor(item),
  }));
  const res = await chrome.runtime.sendMessage({ type: 'download', items });
  if (res?.helper) pollHelperSoon();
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
function showDownload(btn, item) {
  if (!btn) return;
  const job = helperJobs.get(item.url);
  btn.classList.remove('stopping', 'saved');
  btn.style.removeProperty('--p');
  btn.disabled = false;
  if (helperActive(job)) {
    btn.classList.add('stopping');
    btn.textContent = job.state === 'queued' ? 'Waiting · Stop' : job.state === 'processing' ? `${job.audio ? 'Sound' : 'MP4'}… · Stop`
      : job.clip && !job.percent ? 'Cutting… · Stop' : `${jobPercent(job)}% · Stop`;
    btn.title = `SnapBox Helper: ${jobLine(job)}. Click to stop.`;
    return;
  }
  if (job?.state === 'done') {
    btn.classList.add('saved');
    btn.textContent = 'Show';
    btn.title = `Saved as ${job.filename}. Click to show it${helper.platform === 'darwin' ? ' in Finder' : helper.platform?.startsWith('win') ? ' in File Explorer' : ''}.`;
    return;
  }
  if (item.stream === 'page' && (item.pending || item.error || !helper.online)) {
    btn.textContent = item.pending ? 'Looking…' : 'Download';
    btn.disabled = true;
    btn.title = item.pending ? 'yt-dlp is reading this page…' : item.error || HELPER_NEEDED;
    return;
  }
  if (item.stream === 'hls' && streams.has(item.url) && !viaHelper(item)) {
    showStream(btn, streams.get(item.url));
    return;
  }
  btn.textContent = 'Download';
  if (item.stream === 'dash' && !helper.online) {
    btn.disabled = true;
    btn.title = `DASH streams are saved by SnapBox Helper (yt-dlp and FFmpeg on your computer). ${helper.error || 'See Settings → SnapBox Helper.'}`;
  } else if (job?.state === 'failed') {
    btn.title = `SnapBox Helper couldn't save it: ${job.error || 'unknown error'}. Click to try again.`;
  } else if (item.stream === 'page') {
    btn.title = `Save this ${item.page?.site || ''} video with SnapBox Helper (yt-dlp), at the quality you picked`;
  } else if (viaHelper(item)) {
    btn.title = 'Save with SnapBox Helper (yt-dlp): one MP4 file when the codecs allow';
  } else {
    btn.title = item.stream === 'hls' ? 'Join the stream\'s pieces into one file, in the browser' : '';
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
      btn.textContent = now === 'done' ? 'Saved' : now === 'stopped' ? 'Stopped' : 'Failed';
      setTimeout(() => { if (btn.isConnected) showDownload(btn, item); }, 2000);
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
    ext: String(r.site || 'page').toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 12) || 'page',
    label: r.title || 'This page',
    poster: r.thumbnail || '',
    page: r,
    error: r.ok === false ? r.error || 'This video can\'t be saved.' : '',
  } : null;
  autoPickTab();
  render();
}

// Your choice applies to Download (in the browser or with the helper).

function qualityLabel(q) {
  return q.height ? `${q.height}p` : `${Math.round(q.bandwidth / 1000)} kb/s`;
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
    const o = new Option(qualityLabel(q), String(q.height));
    o.title = `${qualityDetail(q)}${i === 0 ? ' (best)' : ''}`;
    return o;
  });
  if (!heights.length) heights.push(Object.assign(new Option('Video', ''), { title: 'The video with picture and sound' }));
  const options = [...heights];
  if (sound) {
    const group = document.createElement('optgroup');
    group.label = 'Sound only';
    for (const [fmt, title] of Object.entries(SOUND)) group.append(Object.assign(new Option(`♪ ${fmt.toUpperCase()}`, fmt), { title }));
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

// ---------- Google Drive ----------
// The background worker signs in and the offscreen page uploads, so uploads go
// on after this popup closes (Google's sign-in window closes it, for one).

async function driveMany(pairs) {
  const items = pairs.map(([item, index]) => ({
    url: item.url,
    filename: fileNameFor(item, index),
    pageUrl: item.pageUrl || tabUrl,
    kind: item.kind, // for "Sort by type"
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

function showUpload(btn, u) {
  btn.classList.remove('busy', 'done', 'failed');
  btn.style.removeProperty('--p');
  const text = btn.querySelector('.drive-text');
  if (isActive(u)) {
    btn.classList.add('busy');
    const pct = u.total ? Math.min(99, Math.floor((u.sent / u.total) * 100)) : null;
    text.textContent = u.state === 'waiting' ? '…' : pct != null ? `${pct}%` : formatSize(u.sent) || '…';
    if (pct != null) btn.style.setProperty('--p', `${pct}%`);
    btn.title = u.state === 'waiting'
      ? 'Waiting to upload… Click to stop.'
      : `Uploading to Drive${u.total ? ` ${formatSize(u.sent)} of ${formatSize(u.total)}` : ''}. Click to stop.`;
  } else if (u?.state === 'done') {
    btn.classList.add('done');
    btn.title = `Saved to Google Drive${u.folder ? ` in ${u.folder}` : ''} as ${u.name}. Click to open it in Drive.`;
  } else if (u?.state === 'failed') {
    btn.classList.add('failed');
    btn.title = `Couldn't save to Drive: ${u.error || 'unknown error'}. Click to try again.`;
  } else {
    btn.title = 'Save to Google Drive';
  }
}

function noteUpload(u) {
  const prev = uploads.get(u.url);
  if (prev && prev.id !== u.id && prev.startedAt > u.startedAt) return; // an older attempt
  uploads.set(u.url, u);
  const btn = driveButtons.get(u.url);
  if (btn) showUpload(btn, u);
  updateDriveAll();
}

/** While anything uploads, the footer's Drive button becomes Stop (n). */
function updateDriveAll() {
  const btn = $('#driveAll');
  if (btn.dataset.flash) return;
  const active = [...uploads.values()].filter(isActive).length;
  btn.classList.toggle('stopping', active > 0);
  btn.querySelector('span').textContent = active ? `Stop (${active})` : driveLabel();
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
    btn.textContent = `${pct}% · Stop`;
    btn.title = `Joining the stream: ${job.got || 0} of ${job.pieces || '?'} pieces. Click to stop.`;
  } else {
    btn.textContent = 'Download';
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
    flash(btn, job.state === 'done' ? (job.separateSound ? 'Saved (2 files)' : 'Saved') : job.state === 'stopped' ? 'Stopped' : 'Failed', 2400);
  }
}

function flash(button, text, ms = 1400) {
  const original = button.dataset.label || button.textContent;
  button.dataset.label = original;
  button.textContent = text;
  setTimeout(() => { button.textContent = original; }, ms);
}

// ---------- render ----------

let clipFocus = null; // the clip box being typed in, kept across re-renders

function render() {
  const shown = visibleItems();
  const fe = document.activeElement;
  clipFocus = fe?.matches?.('.clip-bar input')
    ? { cls: fe.classList.contains('clip-from') ? '.clip-from' : '.clip-to', start: fe.selectionStart, end: fe.selectionEnd }
    : null;

  document.querySelector('[data-count="all"]').textContent = pool().length;
  for (const k of ['audio', 'video', 'image']) {
    document.querySelector(`[data-count="${k}"]`).textContent = pool().filter((i) => i.kind === k).length;
  }
  $('#count').textContent = `${pool().length} found`;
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
  $('#emptyHint').hidden = !!searching;

  shown.forEach((item, index) => {
    const row = rowTpl.content.firstElementChild.cloneNode(true);
    const name = fileNameFor(item, index);

    const badge = row.querySelector('.badge');
    const tag = typeTag(item);
    badge.textContent = tag === 'other' ? { audio: 'aud', video: 'vid', image: 'img' }[item.kind] : tag;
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
    if (item.stream === 'page') {
      const h = item.page || {};
      const picker = setupQuality(row.querySelector('.quality'), item);
      row.querySelector('.meta').textContent = [
        item.pending ? 'asking yt-dlp…' : item.error ? 'can\'t be saved' : '',
        !picker && h.qualities?.[0] ? `${h.qualities[0].height}p` : '',
        h.audioOnly ? 'sound only' : '',
        h.duration ? formatDuration(h.duration) : '',
        hostOf(item.url),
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
        btn.textContent = 'Sending…';
        try {
          await sendToHelper([[item, index]]);
        } catch (err) {
          btn.disabled = false;
          btn.textContent = 'Download';
          btn.title = err.message;
          flash(btn, 'Failed', 2400);
        }
        return; // progress comes from the helper
      }
      if (item.stream) {
        try { await download(item, index); } catch (err) { btn.title = err.message; flash(btn, 'Failed', 2400); }
        return; // progress comes from the background
      }
      btn.disabled = true;
      try {
        await download(item, index);
        flash(btn, 'Started');
      } catch (err) {
        console.error(err);
        btn.title = err.message; // why it failed, on hover
        flash(btn, 'Failed', 2400);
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
      updateFooter();
    });

    const play = row.querySelector('.play');
    play.hidden = item.kind !== 'audio';
    if (preview.url === item.url) { preview.btn = play; setPlayState(preview.state); }
    play.addEventListener('click', () => togglePreview(item, play));

    row.querySelector('.copy').addEventListener('click', async (e) => {
      await navigator.clipboard.writeText(item.url);
      iconDone(e.currentTarget, 'Copied!');
    });

    const driveBtn = row.querySelector('.drive');
    driveBtn.hidden = item.stream === 'dash' || item.stream === 'page'; // only SnapBox Helper can save these
    driveButtons.set(item.url, driveBtn);
    showUpload(driveBtn, uploads.get(item.url));
    driveBtn.addEventListener('click', async () => {
      const u = uploads.get(item.url);
      if (isActive(u)) { chrome.runtime.sendMessage({ type: 'drive-cancel', id: u.id }); return; }
      if (u?.state === 'done' && u.link) {
        chrome.tabs.create({ url: u.link, index: tabIndex + 1, openerTabId: tabId ?? undefined });
        return;
      }
      try {
        await driveMany([[item, index]]);
      } catch (err) {
        noteUpload({ id: 'local', url: item.url, state: 'failed', error: err.message, startedAt: Date.now() });
      }
    });

    setupClip(row, item, index);

    // Opens the file itself in a new tab, where Chrome shows its own player or viewer.
    row.querySelector('.open').hidden = item.stream === 'page'; // it's the page you're on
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
  btn.textContent = picked.length
    ? `Download selected (${picked.length})`
    : shown.length > 1 ? `Download all (${shown.length})` : 'Download all';
  const drive = $('#driveAll');
  drive.disabled = shown.length === 0;
  drive.title = picked.length
    ? `Save the ${picked.length} selected to Google Drive`
    : `Save ${shown.length > 1 ? `all ${shown.length}` : 'it'} to Google Drive`;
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
  if (item.kind === 'audio') return null;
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
  $('#memFiles').textContent = formatSize(s.heldBytes) || '0 B';
  $('#memLists').textContent = formatSize(s.listsBytes) || '0 B';
  $('#memScripts').textContent = formatSize(scripts) || '0 B';

  const bar = $('#memBar');
  bar.classList.toggle('warn', total / scale > 0.5);
  bar.classList.toggle('high', total / scale > 0.8);
  bar.title =
    `Held files: ${s.heldCount} file(s) fetched and waiting to be saved, or playing as a preview\n` +
    `Lists: found files for ${s.listsTabs} tab(s), ${s.listsItems} entries\n` +
    `Scripts: JavaScript memory of the popup, background${s.offscreenOpen ? ' and helper page' : ''} (Chrome rounds this)\n` +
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
  if (userPickedTab || !pool().length) return;
  const has = (k) => (k === 'all' ? pool().length > 0 : pool().some((i) => i.kind === k));
  if (has(filter)) return;
  const kinds = ['audio', 'video', 'image'].filter(has);
  setFilter(kinds.length === 1 ? kinds[0] : 'all', { remember: false }); // your saved choice stays
}

// ---------- wiring ----------

function setFilter(next, { remember = true } = {}) {
  const before = filter;
  filter = ['all', 'audio', 'video', 'image'].includes(next) ? next : 'all';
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

$('#rescan').addEventListener('click', async (e) => {
  try {
    await chrome.tabs.sendMessage(tabId, { type: 'rescan' });
  } catch {
    // No content script here (chrome:// pages, the Web Store, or a tab opened
    // before the extension was installed — reload that tab).
  }
  flash(e.currentTarget, 'Scanned', 900);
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
  btn.disabled = true;
  btn.textContent = `Downloading ${targets.length}…`;
  let ok = 0;
  try {
    ({ started: ok } = await downloadMany(targets.map((item) => [item, shown.indexOf(item)])));
  } catch (err) { console.error(err); btn.title = err.message; }
  btn.textContent = `Started ${ok} of ${targets.length}`;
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
  const label = btn.querySelector('span');
  btn.dataset.flash = '1';
  btn.disabled = true;
  try {
    const res = await driveMany(targets.map((item) => [item, shown.indexOf(item)]));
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

function flashTitle(_btn, text) {
  const note = $('#pickNote');
  note.textContent = text;
  note.hidden = false;
  setTimeout(() => { note.hidden = true; }, 3000);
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
  if (t.mode === 'byType') return 'Sounds / Videos / Images';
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
    if (target.mode === 'byType') b.title = 'Sounds go to Sounds, videos to Videos, images to Images (inside the main folder)';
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
