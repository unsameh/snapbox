// SnapBox — background service worker.
// Collects media URLs per tab from two sources:
//   1. network responses (webRequest) whose type or extension is audio/video,
//      and stream manifests (HLS .m3u8, DASH .mpd)
//   2. <audio>/<video>/<a> elements and manifest addresses reported by content.js
// Web fonts come from both too: see "fonts" below.
// The list lives in memory and is mirrored to chrome.storage.session so it
// survives the service worker being suspended.

importScripts('config.js', 'shared.js', 'fonts.js', 'hls.js', 'dash.js', 'helper.js', 'drive.js');

const AUDIO_EXT = ['mp3', 'm4a', 'aac', 'wav', 'ogg', 'oga', 'opus', 'flac', 'weba'];
const VIDEO_EXT = ['mp4', 'm4v', 'webm', 'mov', 'mkv', 'ogv', 'avi'];
const AUDIO_SET = new Set(AUDIO_EXT);
const VIDEO_SET = new Set(VIDEO_EXT);

// Pieces of adaptive streams (HLS/DASH): useless on their own, so ignored.
// (HLS playlists are handled on their own: see "streams" below.)
const SEGMENT_EXT = new Set(['ts', 'm4s', 'm3u8', 'mpd', 'm4f', 'cmfv', 'cmfa', 'aac_seg']);
const SEGMENT_MIME = new Set(['video/mp2t', 'video/iso.segment', 'audio/iso.segment']);

const MAX_PER_TAB = 300;
const MAX_FONTS_PER_TAB = 600; // counted apart, so fonts never push out media

/** @type {Record<string, Record<string, object>>} tabId -> url -> item */
let state = {};

const ready = chrome.storage.session
  .get('media')
  .then((r) => { state = r.media || {}; })
  .catch(() => { state = {}; });

// Serialize all mutations so concurrent events can't clobber each other.
let queue = ready;
function mutate(fn) {
  queue = queue.then(fn).catch((e) => console.error('[SnapBox]', e));
  return queue;
}

let saveTimer = null;
function persist() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    chrome.storage.session.set({ media: state }).catch(() => {});
  }, 250);
}

// ---------- helpers ----------

function extFromUrl(url) {
  try {
    const last = new URL(url).pathname.split('/').pop() || '';
    const m = last.match(/\.([a-z0-9_]{2,7})$/i);
    return m ? m[1].toLowerCase() : '';
  } catch {
    return '';
  }
}

function header(headers, name) {
  const h = headers?.find((x) => x.name.toLowerCase() === name);
  return h ? h.value : '';
}

function sizeFromHeaders(headers) {
  // Range responses: "Content-Range: bytes 0-1023/4567890" -> total size
  const range = header(headers, 'content-range');
  const total = range.match(/\/(\d+)\s*$/);
  if (total) return Number(total[1]);
  const len = Number(header(headers, 'content-length'));
  return Number.isFinite(len) && len > 0 ? len : null;
}

/** A byte-range piece of a stream (e.g. "?range=0-65535"): only a slice of the file. */
function isRangeFragment(url) {
  return /[?&]range=\d+-\d*/.test(url);
}

/** Returns 'audio' | 'video' | null */
function classify(url, mime) {
  const ext = extFromUrl(url);
  mime = (mime || '').split(';')[0].trim().toLowerCase();

  if (SEGMENT_EXT.has(ext) || SEGMENT_MIME.has(mime) || isRangeFragment(url)) return null;
  if (mime.startsWith('audio/') || mime === 'application/ogg') return 'audio';
  if (mime.startsWith('video/')) return 'video';
  if (AUDIO_SET.has(ext)) return 'audio';
  if (VIDEO_SET.has(ext)) return 'video';
  return null;
}

function updateBadge(tabId) {
  // Sounds only: videos and images have their own tabs in the popup.
  const n = Object.values(state[tabId] || {})
    .filter((i) => i.kind === 'audio').length;
  chrome.action.setBadgeBackgroundColor({ tabId, color: '#4f46e5' }).catch(() => {});
  chrome.action.setBadgeText({ tabId, text: n ? String(n > 99 ? '99+' : n) : '' }).catch(() => {});
}

function notifyPopup(tabId) {
  chrome.runtime.sendMessage({ type: 'media-updated', tabId }).catch(() => {});
}

function addItem(tabId, item) {
  const tab = (state[tabId] ||= {});
  const existing = tab[item.url];
  if (existing) {
    // Fill in anything we learned since (size from network, label from page…)
    let changed = false;
    for (const k of ['size', 'mime', 'label', 'kind', 'pageUrl', 'width', 'height', 'original', 'poster']) {
      if (!existing[k] && item[k]) { existing[k] = item[k]; changed = true; }
    }
    return changed;
  }
  if (Object.values(tab).filter((i) => i.kind !== 'font').length >= MAX_PER_TAB) return false;
  tab[item.url] = { ...item, ext: item.ext || extFromUrl(item.url), firstSeen: Date.now() };
  return true;
}

function commit(tabId, changed) {
  if (!changed) return;
  persist();
  updateBadge(tabId);
  notifyPopup(tabId);
}

// ---------- network detection ----------

// A new top-level navigation starts a fresh list for that tab.
chrome.webRequest.onBeforeRequest.addListener(
  (d) => {
    if (d.tabId < 0) return;
    delete streamKids[d.tabId];
    delete streamTried[d.tabId];
    forgetFonts(d.tabId);
    mutate(() => {
      if (state[d.tabId]) {
        delete state[d.tabId];
        commit(d.tabId, true);
      }
    });
  },
  { urls: ['<all_urls>'], types: ['main_frame'] }
);

chrome.webRequest.onHeadersReceived.addListener(
  (d) => {
    if (d.tabId < 0) return;
    if (d.statusCode !== 200 && d.statusCode !== 206) return;
    if (!/^https?:/i.test(d.url)) return;

    const mime = header(d.responseHeaders, 'content-type');
    if (isHls(d.url, mime)) { noteStream(d.tabId, d.url, d.documentUrl || d.initiator || ''); return; }
    if (isDash(d.url, mime)) { noteDash(d.tabId, d.url, d.documentUrl || d.initiator || ''); return; }
    if (isFontResponse(d.type, d.url, mime)) {
      noteFontLoaded(d.tabId, d.url, mime, header(d.responseHeaders, 'content-encoding') ? null : sizeFromHeaders(d.responseHeaders), d.documentUrl || d.initiator || '');
      return;
    }
    const kind = classify(d.url, mime);
    if (!kind) return;

    const item = {
      url: d.url,
      kind,
      mime: mime.split(';')[0].trim(),
      size: sizeFromHeaders(d.responseHeaders),
      source: 'network',
    };
    mutate(() => commit(d.tabId, addItem(d.tabId, item)));
  },
  {
    urls: ['<all_urls>'],
    types: ['media', 'font', 'xmlhttprequest', 'object', 'other', 'main_frame', 'sub_frame'],
  },
  ['responseHeaders']
);

// ---------- fonts ----------
// The page's stylesheets say which family, weight and style each font file is;
// the network says which files the browser really loaded. Stylesheets from
// another site (Google Fonts) can't be read by the page's scripts, so they're
// fetched here, without cookies.

const fontSheets = {}; // tabId -> Set of stylesheet URLs read already
const fontLoads = {}; // tabId -> Set of font URLs the page loaded
const fontPage = {}; // tabId -> counter, so a slow stylesheet can't land on the next page
const MAX_SHEETS_PER_TAB = 60;
const MAX_SHEET_CHARS = 5_000_000;

function forgetFonts(tabId) {
  delete fontSheets[tabId];
  delete fontLoads[tabId];
  fontPage[tabId] = (fontPage[tabId] || 0) + 1;
}

function isFontResponse(type, url, mime) {
  if (type === 'main_frame' || type === 'sub_frame') return false;
  return type === 'font' || FONT_EXT_SET.has(extFromUrl(url)) || !!FONT_MIMES[(mime || '').split(';')[0].trim().toLowerCase()];
}

/** Adds a font file, or what was just learned about one already listed. */
function addFont(tabId, { url, ext, face, loaded, size, pageUrl }) {
  const tab = (state[tabId] ||= {});
  let item = tab[url];
  let changed = false;
  if (!item) {
    const fonts = Object.values(tab).filter((i) => i.kind === 'font').length;
    if (fonts >= MAX_FONTS_PER_TAB * (loaded ? 2 : 1)) return false; // loaded ones still fit
    item = tab[url] = { url, kind: 'font', ext: ext || '', faces: [], loaded: false, size: null, pageUrl: pageUrl || '', firstSeen: Date.now() };
    changed = true;
  }
  if (item.kind !== 'font') return false;
  if (loaded && !item.loaded) { item.loaded = true; changed = true; }
  if (size && !item.size) { item.size = size; changed = true; }
  if (ext && !item.ext) { item.ext = ext; changed = true; }
  // One file can serve several weights (variable fonts).
  if (face?.family && item.faces.length < 40 &&
      !item.faces.some((f) => f.family === face.family && f.weight === face.weight && f.style === face.style && f.subset === face.subset)) {
    item.faces.push(face);
    changed = true;
  }
  return changed;
}

function noteFontLoaded(tabId, rawUrl, mime, size, pageUrl) {
  const url = rawUrl.split('#')[0];
  if (protectedFont(url)) return;
  const urlExt = extFromUrl(url);
  if (urlExt === 'eot' || urlExt === 'svg') return;
  const ext = FONT_EXT_SET.has(urlExt) ? urlExt : FONT_MIMES[(mime || '').split(';')[0].trim().toLowerCase()] || '';
  (fontLoads[tabId] ||= new Set()).add(url);
  mutate(() => commit(tabId, addFont(tabId, { url, ext, loaded: true, size, pageUrl })));
}

function addFaces(tabId, rawFaces, base, pageUrl) {
  let changed = false;
  for (const raw of rawFaces) {
    const face = fontFace(raw);
    for (const { url, ext } of fontSources(raw.src, raw.base || base)) {
      changed = addFont(tabId, { url, ext, face, loaded: !!fontLoads[tabId]?.has(url), pageUrl }) || changed;
    }
  }
  return changed;
}

/** What a content script found: font faces, stylesheets it couldn't read, loaded files. */
async function addPageFonts(tabId, msg, pageUrl) {
  if (msg.fresh) delete fontSheets[tabId]; // Rescan: read them again
  const strings = (list, max) => (Array.isArray(list) ? list : []).filter((u) => typeof u === 'string' && /^https?:/i.test(u)).slice(0, max);
  const faces = (Array.isArray(msg.faces) ? msg.faces : []).filter((f) => typeof f?.src === 'string' && typeof f.family === 'string').slice(0, 2000);
  const loads = (fontLoads[tabId] ||= new Set());
  const loaded = strings(msg.loaded, 500).map((u) => u.split('#')[0]);
  for (const u of loaded) if (loads.size < 2000) loads.add(u);
  await mutate(() => {
    let changed = addFaces(tabId, faces, pageUrl, pageUrl);
    for (const url of loaded) {
      const ext = extFromUrl(url);
      if (protectedFont(url) || (!FONT_EXT_SET.has(ext) && state[tabId]?.[url]?.kind !== 'font')) continue;
      changed = addFont(tabId, { url, ext: FONT_EXT_SET.has(ext) ? ext : '', loaded: true, pageUrl }) || changed;
    }
    commit(tabId, changed);
  });
  for (const url of strings(msg.sheets, MAX_SHEETS_PER_TAB)) readFontSheet(tabId, url, pageUrl, 0);
}

async function readFontSheet(tabId, rawUrl, pageUrl, depth) {
  const url = rawUrl.split('#')[0];
  const read = (fontSheets[tabId] ||= new Set());
  if (depth > 3 || read.has(url) || read.size >= MAX_SHEETS_PER_TAB || protectedFont(url)) return;
  read.add(url);
  const page = fontPage[tabId] || 0;
  try {
    const res = await fetch(url, { credentials: 'omit', signal: AbortSignal.timeout(15_000) });
    if (!res.ok) return;
    const css = await res.text();
    if (css.length > MAX_SHEET_CHARS || (fontPage[tabId] || 0) !== page) return;
    const { faces, imports } = readStylesheet(css);
    await mutate(() => {
      if ((fontPage[tabId] || 0) === page) commit(tabId, addFaces(tabId, faces, res.url || url, pageUrl));
    });
    for (const next of imports) {
      let href;
      try { href = new URL(next, res.url || url).href; } catch { continue; }
      if (/^https?:/i.test(href)) readFontSheet(tabId, href, pageUrl, depth + 1);
    }
  } catch (e) {
    console.warn('[SnapBox] stylesheet', url, e);
  }
}

// ---------- streams (HLS and DASH) ----------
// A player that loads a video in pieces first loads its playlist (.m3u8) or
// manifest (.mpd). SnapBox reads it once to see what it is: one entry per
// video, with its quality levels and its length. The quality-level playlists
// of a video it already listed are skipped, and DRM-protected, encrypted or
// live streams aren't listed.

const streamKids = {}; // tabId -> Set of playlist URLs that belong to a listed stream
const streamChecking = new Set(); // `${tabId} ${url}`
const streamTried = {}; // tabId -> Set of manifest URLs read already (listed or not)
const MAX_TRIED_PER_TAB = 60; // a page can't make SnapBox read manifests forever

/** Whether to read this manifest now; marks it as read for this tab. */
function shouldCheckStream(tabId, url) {
  const key = `${tabId} ${url}`;
  if (hlsBlocked(url) || streamChecking.has(key) || streamKids[tabId]?.has(url)) return false;
  const tried = (streamTried[tabId] ||= new Set());
  if (tried.has(url) || tried.size >= MAX_TRIED_PER_TAB) return false;
  tried.add(url);
  return true;
}

async function noteStream(tabId, url, pageUrl) {
  url = url.split('#')[0];
  const key = `${tabId} ${url}`;
  await ready;
  if (state[tabId]?.[url] || !shouldCheckStream(tabId, url)) return;
  streamChecking.add(key);
  try {
    const plan = await withHostReferer([new URL(url).hostname], pageUrl, () => hlsPlan(url, swFetchText));
    if (!plan.ok) return;
    const kids = (streamKids[tabId] ||= new Set());
    for (const k of plan.kids || []) kids.add(k);
    let title = '';
    try { title = (await chrome.tabs.get(tabId)).title || ''; } catch {}
    await mutate(() => {
      // A quality level listed before its master playlist arrived: drop it.
      for (const k of plan.kids || []) if (state[tabId]?.[k]?.stream) delete state[tabId][k];
      if (kids.has(url)) return; // a quality level of a stream already listed
      const { kids: _k, ok: _o, ...hls } = plan;
      commit(tabId, addItem(tabId, {
        url,
        kind: hls.format.mime.startsWith('audio/') ? 'audio' : 'video',
        ext: 'hls',
        stream: 'hls',
        hls,
        label: title.slice(0, 160),
        source: 'network',
        pageUrl,
      }) || true);
    });
  } catch (e) {
    console.warn('[SnapBox] stream', url, e);
  } finally {
    streamChecking.delete(key);
  }
}

async function noteDash(tabId, url, pageUrl) {
  url = url.split('#')[0];
  const key = `${tabId} ${url}`;
  await ready;
  if (state[tabId]?.[url] || !shouldCheckStream(tabId, url)) return;
  streamChecking.add(key);
  try {
    const plan = await withHostReferer([new URL(url).hostname], pageUrl, () => dashPlan(url, swFetchText));
    if (!plan.ok) return;
    let title = '';
    try { title = (await chrome.tabs.get(tabId)).title || ''; } catch {}
    const { ok: _o, ...dash } = plan;
    await mutate(() => commit(tabId, addItem(tabId, {
      url,
      kind: dash.audioOnly ? 'audio' : 'video',
      ext: 'dash',
      stream: 'dash',
      dash,
      label: title.slice(0, 160),
      source: 'network',
      pageUrl,
    }) || true));
  } catch (e) {
    console.warn('[SnapBox] DASH stream', url, e);
  } finally {
    streamChecking.delete(key);
  }
}

async function swFetchText(u) {
  const res = await fetch(u, { credentials: 'include', cache: 'no-store' });
  if (!res.ok) throw new Error(`The site refused the stream (HTTP ${res.status})`);
  return res.text();
}

/** Runs fn with the page as Referer on SnapBox's own requests to these hosts. */
async function withHostReferer(hosts, pageUrl, fn) {
  const referer = pageUrl ? refererFor(`https://${hosts[0]}/`, pageUrl) || refererFor(`http://${hosts[0]}/`, pageUrl) : null;
  const ruleId = referer && hosts.length ? await addHostRule(hosts, referer) : null;
  try { return await fn(); } finally { if (ruleId) removeRule(ruleId); }
}

function addHostRule(hosts, referer) {
  return withRules(async () => {
    const rules = await chrome.declarativeNetRequest.getSessionRules();
    const id = rules.reduce((max, r) => Math.max(max, r.id), 0) + 1;
    await chrome.declarativeNetRequest.updateSessionRules({
      addRules: [{
        id,
        priority: 1,
        action: { type: 'modifyHeaders', requestHeaders: [{ header: 'Referer', operation: 'set', value: referer }] },
        condition: { requestDomains: hosts.slice(0, 50), tabIds: [chrome.tabs.TAB_ID_NONE] },
      }],
    });
    return id;
  });
}

/** The listed item for a URL on any tab (streams keep their plan there). */
function findItem(url) {
  for (const tab of Object.values(state)) if (tab[url]) return tab[url];
  return null;
}

chrome.tabs.onRemoved.addListener((tabId) => {
  delete streamKids[tabId];
  delete streamTried[tabId];
  forgetFonts(tabId);
  mutate(() => {
    if (state[tabId]) { delete state[tabId]; persist(); }
  });
});

// ---------- messages ----------

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  // Content scripts may only report what they found on their page. Everything
  // else (downloads, previews, clean up) is for the extension's own pages.
  if (msg?.type === 'page-media' && sender.tab?.id >= 0 && sender.id === chrome.runtime.id) {
    addPageItems(sender.tab.id, msg.items, sender.url);
    return false;
  }

  if (msg?.type === 'page-fonts' && sender.tab?.id >= 0 && sender.id === chrome.runtime.id) {
    addPageFonts(sender.tab.id, msg, sender.url || '');
    return false;
  }

  // The page picker: what was clicked goes in the list, gets ticked when the
  // popup opens, and the popup is opened for it.
  if (msg?.type === 'picked' && sender.tab?.id >= 0 && sender.id === chrome.runtime.id) {
    const tabId = sender.tab.id;
    const items = (Array.isArray(msg.items) ? msg.items : []).slice(0, 50);
    addPageItems(tabId, items, sender.url).then(async () => {
      const urls = items.map((i) => i?.url).filter((u) => typeof u === 'string' && /^https?:/i.test(u));
      picks[tabId] = { urls, at: Date.now() };
      chrome.storage.session.set({ picks }).catch(() => {});
      chrome.tabs.sendMessage(tabId, { type: 'pick-stop' }).catch(() => {}); // other frames
      let opened = false;
      try {
        await chrome.action.openPopup({ windowId: sender.tab.windowId });
        opened = true;
      } catch { /* some browsers only open it from a click on the icon */ }
      sendResponse({ opened });
    });
    return true;
  }

  // The picker, for a streamed <video>: which video files were found on this tab?
  if (msg?.type === 'pick-videos' && sender.tab?.id >= 0 && sender.id === chrome.runtime.id) {
    mutate(() => {
      sendResponse(Object.values(state[sender.tab.id] || {})
        .filter((i) => i.kind === 'video')
        .map(({ url, poster, label, firstSeen }) => ({ url, poster: poster || '', label: label || '', firstSeen })));
    });
    return true;
  }

  if (msg?.type === 'pick-cancel' && sender.tab?.id >= 0 && sender.id === chrome.runtime.id) {
    chrome.tabs.sendMessage(sender.tab.id, { type: 'pick-stop' }).catch(() => {});
    return false;
  }

  if (!fromExtensionPage(sender)) return false;

  // The popup asks once: what did the picker just pick on this tab?
  if (msg?.type === 'take-picks') {
    const p = picks[msg.tabId];
    delete picks[msg.tabId];
    chrome.storage.session.set({ picks }).catch(() => {});
    sendResponse(p && Date.now() - p.at < 10 * 60_000 ? p.urls : []);
    return false;
  }

  return handleExtensionMessage(msg, sender, sendResponse);
});

/** What the picker picked, per tab, until the popup takes it. */
let picks = {};
chrome.storage.session.get('picks').then((r) => { picks = { ...(r.picks || {}), ...picks }; }).catch(() => {});

/** Media reported by a content script, added to the tab's list. */
function addPageItems(tabId, rawItems, frameUrl) {
  return mutate(() => {
    let changed = false;
    for (const raw of rawItems || []) {
      if (!raw?.url || !/^https?:/i.test(raw.url)) continue;
      // A stream's manifest written in the page (a <video src="….m3u8">, or in
      // its script data): read it like one the network loaded.
      if (raw.kind === 'stream' || /\.(m3u8|mpd)$/i.test(pathOf(raw.url))) {
        const path = pathOf(raw.url);
        if (/\.m3u8$/i.test(path)) noteStream(tabId, raw.url, frameUrl || '');
        else if (/\.mpd$/i.test(path)) noteDash(tabId, raw.url, frameUrl || '');
        continue;
      }
      const kind = raw.kind || classify(raw.url, '');
      if (!kind || SEGMENT_EXT.has(extFromUrl(raw.url)) || isRangeFragment(raw.url)) continue;
      changed = addItem(tabId, {
        url: raw.url,
        kind,
        label: raw.label || '',
        source: 'page',
        pageUrl: frameUrl || '', // the frame it was found in: the right Referer
        ...(kind === 'video' && /^https?:/i.test(raw.poster || '') && { poster: raw.poster }),
        ...(kind === 'image' && {
          width: Number(raw.width) || null,
          height: Number(raw.height) || null,
          original: !!raw.original,
        }),
      }) || changed;
    }
    commit(tabId, changed);
  });
}

function pathOf(url) {
  try { return new URL(url).pathname; } catch { return ''; }
}

function handleExtensionMessage(msg, sender, sendResponse) {
  const helperAnswer = handleHelperMessage(msg, sendResponse);
  if (helperAnswer !== null) return helperAnswer;

  if (msg?.type === 'get-media') {
    mutate(() => {
      const items = Object.values(state[msg.tabId] || {}).sort((a, b) => a.firstSeen - b.firstSeen);
      sendResponse(items);
    });
    return true; // async response
  }

  if (msg?.type === 'download') {
    (async () => {
      let started = 0;
      let helper = 0;
      let otfInstead = 0; // asked for as TTF, but only possible as OTF
      const errors = [];
      for (const item of msg.items || []) {
        try {
          const saved = await downloadWithReferer(item);
          if (saved === 'helper') helper++;
          if (item.convert === 'ttf' && saved?.fontExt === 'otf') otfInstead++;
          started++;
        } catch (e) {
          console.warn('[SnapBox]', item.url, e);
          const name = item.kind === 'font' ? `${String(item.filename || '').split('/').pop()}: ` : '';
          errors.push(name + String(e?.message || e));
        }
      }
      sendResponse({ started, helper, otfInstead, total: (msg.items || []).length, errors });
    })();
    return true;
  }

  // The popup plays a sound directly first; this is its fallback for sites
  // that refuse requests without the page as Referer.
  if (msg?.type === 'preview') {
    fetchWithReferer(msg.url.split('#')[0], msg.pageUrl, { preview: true }).then(
      (f) => sendResponse({ ok: true, blobUrl: f.blobUrl }),
      (e) => sendResponse({ ok: false, error: String(e?.message || e) })
    );
    return true;
  }

  // From the offscreen page while it joins a stream.
  if (msg?.type === 'stream-progress') {
    if (streamJobs.get(msg.url)?.state === 'joining') streamNote(msg.url, { got: msg.got, pieces: msg.pieces });
    return false;
  }

  if (msg?.type === 'stream-cancel') {
    if (streamJobs.get(msg.url)?.state === 'joining') toOffscreen({ type: 'stream-cancel', url: msg.url }).catch(() => {});
    sendResponse(true);
    return false;
  }

  if (msg?.type === 'stream-jobs') {
    sendResponse([...streamJobs.values()]);
    return false;
  }

  if (msg?.type === 'memory-stats') {
    memoryStats().then(sendResponse, (e) => sendResponse({ error: String(e?.message || e) }));
    return true;
  }

  if (msg?.type === 'cleanup') {
    cleanup().then(sendResponse, (e) => sendResponse({ error: String(e?.message || e) }));
    return true;
  }

  if (msg?.type === 'clear-media') {
    mutate(() => {
      delete state[msg.tabId];
      commit(msg.tabId, true);
      sendResponse(true);
    });
    return true;
  }

  return false;
}

// ---------- downloads ----------
// Many sites protect their files from hotlinking: a request that doesn't carry
// the page as its Referer gets a 404 HTML page instead of the audio. Left to
// itself, Chrome saves that page as "….html" ("File wasn't available on site").
//
// chrome.downloads can't set Referer, and extension network rules don't apply
// to its requests. So the extension fetches the file itself, with a short-lived
// session rule that sets Referer on that exact URL, checks it really got media,
// and hands the result to chrome.downloads as a blob: URL. The blob lives in an
// offscreen document, because a service worker can't create blob: URLs.

const OFFSCREEN_URL = 'offscreen.html';
let ruleChain = Promise.resolve();
let offscreenReady = null;
const blobForDownload = new Map(); // downloadId -> blob: URL to revoke

/** What a browser would send: full page URL same-origin, just the origin cross-origin. */
function refererFor(mediaUrl, pageUrl) {
  try {
    const m = new URL(mediaUrl);
    const p = new URL(pageUrl);
    if (!/^https?:$/.test(p.protocol)) return null;
    if (p.protocol === 'https:' && m.protocol === 'http:') return null;
    p.hash = '';
    return m.origin === p.origin ? p.href : `${p.origin}/`;
  } catch {
    return null;
  }
}

function withRules(fn) {
  ruleChain = ruleChain.then(fn, fn);
  return ruleChain;
}

function addRefererRule(url, referer) {
  return withRules(async () => {
    const rules = await chrome.declarativeNetRequest.getSessionRules();
    const id = rules.reduce((max, r) => Math.max(max, r.id), 0) + 1;
    await chrome.declarativeNetRequest.updateSessionRules({
      addRules: [{
        id,
        priority: 1,
        action: {
          type: 'modifyHeaders',
          requestHeaders: [{ header: 'Referer', operation: 'set', value: referer }],
        },
        condition: {
          urlFilter: `|${url}|`,
          tabIds: [chrome.tabs.TAB_ID_NONE], // only the extension's own fetch, not the page's
        },
      }],
    });
    return id;
  });
}

function removeRule(id) {
  return withRules(() => chrome.declarativeNetRequest.updateSessionRules({ removeRuleIds: [id] }).catch(() => {}));
}

async function ensureOffscreen() {
  const existing = await chrome.runtime.getContexts({ contextTypes: ['OFFSCREEN_DOCUMENT'] });
  if (existing.length) return;
  offscreenReady ||= chrome.offscreen.createDocument({
    url: OFFSCREEN_URL,
    reasons: ['BLOBS'],
    justification: 'Holds a fetched media file as a blob until Chrome has saved it.',
  }).finally(() => { offscreenReady = null; });
  await offscreenReady;
}

function toOffscreen(msg) {
  return chrome.runtime.sendMessage({ ...msg, target: 'offscreen' });
}

// Videos can be huge, so they aren't held in memory: Chrome streams them to
// disk itself. That means no Referer, so hotlink-protected videos can fail.
async function downloadDirect({ url, filename }) {
  try {
    return await chrome.downloads.download({ url, filename, conflictAction: 'uniquify' });
  } catch {
    return chrome.downloads.download({ url, conflictAction: 'uniquify' });
  }
}

/** Fetch into a blob: URL (held by the offscreen document) with the page as Referer. */
async function fetchWithReferer(url, pageUrl, { preview = false, convert = '' } = {}) {
  const referer = pageUrl ? refererFor(url, pageUrl) : null;
  await ensureOffscreen();
  const ruleId = referer ? await addRefererRule(url, referer) : null;
  let fetched;
  activeFetches++;
  try {
    fetched = await toOffscreen({ type: 'fetch-blob', url, preview, convert });
  } finally {
    activeFetches--;
    if (ruleId) removeRule(ruleId);
  }
  if (!fetched?.ok) throw new Error(fetched?.error || 'Could not fetch the file');
  return fetched;
}

async function downloadWithReferer({ url, filename, pageUrl, kind, height, audio, convert }) {
  url = url.split('#')[0];
  const listed = findItem(url);
  // Videos and streams go to SnapBox Helper when it runs (saved as one MP4 by
  // yt-dlp). DASH streams can only be saved that way.
  if (listed?.stream === 'dash') {
    await helperSend([{ url, filename, pageUrl, height, audio }]);
    return 'helper';
  }
  if ((kind === 'video' || listed?.stream) && await helperWanted()) {
    try {
      await helperSend([{ url, filename, pageUrl, height, audio }]);
      return 'helper';
    } catch (e) {
      console.warn('[SnapBox] helper refused, saving in the browser', url, e);
    }
  }
  if (listed?.stream === 'hls') return startStreamDownload(listed, filename, pageUrl, height);
  if (kind === 'video') return downloadDirect({ url, filename });
  const fetched = await fetchWithReferer(url, pageUrl, { convert: kind === 'font' && ['ttf', 'otf'].includes(convert) ? convert : '' });
  // Servers often mislabel fonts: only trust the label when the address gave no type.
  if (fetched.fontExt) filename = `${filename.replace(/\.[a-z0-9]{2,5}$/i, '')}.${fetched.fontExt}`; // converted
  else if (kind === 'font') filename = filename.replace(/\.font$/, `.${FONT_MIMES[(fetched.mime || '').toLowerCase()] || 'font'}`);
  else filename = fixExtension(filename, fetched.mime);

  let downloadId;
  try {
    downloadId = await chrome.downloads.download({ url: fetched.blobUrl, filename, conflictAction: 'uniquify' });
  } catch {
    // A filename Chrome rejects shouldn't block the download.
    const ext = (filename.match(/\.([a-z0-9]{2,5})$/i) || [])[1] || 'bin';
    try {
      downloadId = await chrome.downloads.download({ url: fetched.blobUrl, filename: `media.${ext}`, conflictAction: 'uniquify' });
    } catch (e) {
      toOffscreen({ type: 'revoke', blobUrl: fetched.blobUrl });
      throw e;
    }
  }
  blobForDownload.set(downloadId, fetched.blobUrl);
  return { downloadId, fontExt: fetched.fontExt };
}

// A stream is fetched piece by piece, which takes a while: it runs on its own
// (the popup shows its progress and can stop it) and is saved once joined.
const streamJobs = new Map(); // stream URL -> { got, pieces, state, error }

function streamNote(url, patch) {
  const job = { ...(streamJobs.get(url) || {}), ...patch, url };
  streamJobs.set(url, job);
  chrome.runtime.sendMessage({ type: 'stream-updated', job }).catch(() => {});
  if (['done', 'failed', 'stopped'].includes(job.state)) setTimeout(() => {
    if (streamJobs.get(url) === job) streamJobs.delete(url);
  }, 60_000);
}

/** The stream's plan at the chosen height (the best one when none is chosen). */
function planAtHeight(hls, height) {
  const q = height && hls.qualities?.find((x) => x.height === Number(height));
  if (!q || q.videoUrl === hls.videoUrl) return hls;
  return {
    ...hls,
    videoUrl: q.videoUrl,
    audioUrl: q.audioUrl,
    width: q.width,
    height: q.height,
    audioFormat: q.audioUrl ? hls.audioFormat || soundFormat(hls.format) : null,
  };
}

function startStreamDownload(item, filename, pageUrl, height) {
  const url = item.url;
  if (streamJobs.get(url)?.state === 'joining') return 'already';
  streamNote(url, { state: 'joining', got: 0, pieces: item.hls.pieces, error: '' });
  (async () => {
    const plan = planAtHeight(item.hls, height);
    let res;
    activeFetches++;
    try {
      await ensureOffscreen();
      res = await withHostReferer(plan.hosts, pageUrl || item.pageUrl, () => toOffscreen({
        type: 'stream-blob', url, videoUrl: plan.videoUrl, audioUrl: plan.audioUrl,
        format: plan.format, audioFormat: plan.audioFormat, pieces: plan.pieces,
      }));
    } catch (e) {
      res = { ok: false, error: String(e?.message || e) };
    } finally {
      activeFetches--;
    }
    if (!res?.ok) {
      streamNote(url, { state: res?.stopped ? 'stopped' : 'failed', error: res?.stopped ? '' : res?.error || 'The stream could not be saved' });
      return;
    }
    const names = hlsNames(filename || item.label || 'video', plan);
    try {
      for (const [part, name] of [[res.video, names.video], [res.audio, names.audio]]) {
        if (!part) continue;
        let id;
        try {
          id = await chrome.downloads.download({ url: part.blobUrl, filename: name, conflictAction: 'uniquify' });
        } catch {
          id = await chrome.downloads.download({ url: part.blobUrl, filename: name.replace(/^.*(\.[a-z0-9]+)$/i, 'video$1'), conflictAction: 'uniquify' });
        }
        blobForDownload.set(id, part.blobUrl);
      }
      streamNote(url, { state: 'done', got: plan.pieces, separateSound: !!res.audio });
    } catch (e) {
      for (const part of [res.video, res.audio]) if (part) toOffscreen({ type: 'revoke', blobUrl: part.blobUrl }).catch(() => {});
      streamNote(url, { state: 'failed', error: String(e?.message || e) });
    }
  })();
  return 'started';
}

chrome.downloads.onChanged.addListener((delta) => {
  const state = delta.state?.current;
  if ((state === 'complete' || state === 'interrupted') && blobForDownload.has(delta.id)) {
    toOffscreen({ type: 'revoke', blobUrl: blobForDownload.get(delta.id) }).catch(() => {});
    blobForDownload.delete(delta.id);
  }
});

// Rules from an earlier run (browser crash, extension reload) are stale.
withRules(async () => {
  const rules = await chrome.declarativeNetRequest.getSessionRules();
  if (rules.length) await chrome.declarativeNetRequest.updateSessionRules({ removeRuleIds: rules.map((r) => r.id) });
}).catch(() => {});

// ---------- memory ----------
// Chrome doesn't tell an extension its own process memory (chrome.processes is
// dev-channel only), so the popup's bar adds up what the extension holds:
// files waiting to be saved, the per-tab lists, and the scripts' JS memory.

let activeFetches = 0;

async function offscreenOpen() {
  return (await chrome.runtime.getContexts({ contextTypes: ['OFFSCREEN_DOCUMENT'] })).length > 0;
}

async function memoryStats() {
  await ready;
  const open = await offscreenOpen();
  const off = open ? await toOffscreen({ type: 'stats' }).catch(() => null) : null;
  const items = Object.values(state).reduce((n, tab) => n + Object.keys(tab).length, 0);
  return {
    heldBytes: off?.heldBytes || 0,
    heldCount: off?.heldCount || 0,
    listsBytes: await chrome.storage.session.getBytesInUse(null),
    listsTabs: Object.keys(state).length,
    listsItems: items,
    // performance.memory exists in pages; service workers may not have it.
    scriptsBytes: (self.performance?.memory?.usedJSHeapSize || 0) + (off?.heapBytes || 0),
    offscreenOpen: open,
  };
}

async function cleanup() {
  await ready;
  // 1. Lists kept for tabs that are already closed.
  const openTabs = new Set((await chrome.tabs.query({})).map((t) => t.id));
  let tabsPruned = 0;
  let itemsPruned = 0;
  await mutate(() => {
    for (const id of Object.keys(state)) {
      if (openTabs.has(Number(id))) continue;
      itemsPruned += Object.keys(state[id]).length;
      delete state[id];
      tabsPruned++;
    }
    return chrome.storage.session.set({ media: state });
  });

  // 2. Held files, except ones a download is still reading.
  const running = await chrome.downloads.search({ state: 'in_progress' });
  const keep = running.map((d) => d.url).filter((u) => u.startsWith('blob:'));
  let freedBytes = 0;
  let freedCount = 0;
  let closed = false;
  if (await offscreenOpen()) {
    const res = await toOffscreen({ type: 'release', keep }).catch(() => null);
    freedBytes = res?.freedBytes || 0;
    freedCount = res?.freedCount || 0;
    // 3. Close the hidden page itself when nothing still needs it.
    if (!keep.length && activeFetches === 0 && !(await driveBusy())) {
      await chrome.offscreen.closeDocument().catch(() => {});
      closed = true;
    }
  }
  for (const [id, url] of blobForDownload) if (!keep.includes(url)) blobForDownload.delete(id);

  return { tabsPruned, itemsPruned, freedBytes, freedCount, offscreenClosed: closed, keptDownloads: keep.length };
}
