// SnapBox — talks to SnapBox Helper, the small program in helper/ that runs on
// your own computer (yt-dlp + FFmpeg). Loaded by background.js.
//
// Optional. Installed once ("Install SnapBox Helper (Mac).command" or "(Windows).bat"), it's started by
// the browser when SnapBox needs it (native messaging: the browser runs the
// program registered as com.snapbox.helper) and quits when it's idle.
//
// The helper saves streams (HLS and DASH) and videos as one MP4 file when the
// codecs allow it, with real progress. It only listens on this computer
// (127.0.0.1) and only answers this extension (it checks the X-SnapBox header,
// the Origin and the Host), so websites can't use it.
//
// What it is sent: the stream or file address, the page as Referer, the
// browser's User-Agent, a file name and the chosen quality. Never cookies or
// passwords: streams that need a login aren't sent anywhere.

const HELPER_DEFAULT_URL = 'http://127.0.0.1:47823';
const HELPER_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]']);

/** Only plain http on this computer: the helper never listens anywhere else. */
function normalizeHelperUrl(text) {
  try {
    const u = new URL(String(text || '').trim());
    if (u.protocol !== 'http:' || !HELPER_HOSTS.has(u.hostname)) return null;
    return u.origin;
  } catch {
    return null;
  }
}

async function helperSettings() {
  const s = await chrome.storage.local.get(['helperUrl', 'helperForVideos']);
  return {
    url: normalizeHelperUrl(s.helperUrl) || HELPER_DEFAULT_URL,
    forVideos: s.helperForVideos !== false, // on by default
  };
}

const HELPER_OFFLINE = "SnapBox Helper isn't running and couldn't be started (see Settings → SnapBox Helper).";
const HELPER_NOT_INSTALLED = 'SnapBox Helper isn\'t installed. It\'s optional: see Settings → SnapBox Helper for the steps.';
const NATIVE_HOST = 'com.snapbox.helper';

// Starting the helper: one attempt at a time, and not again for a while after
// one fails (the popup asks for the status every few seconds).
let nativeStart = null;
let nativeFailedAt = 0;
let nativeInfo = { installed: null, error: '' };

function startHelper(url) {
  if (nativeStart) return nativeStart;
  if (Date.now() - nativeFailedAt < 20000) return Promise.resolve(false);
  const port = Number(new URL(url).port) || 80;
  nativeStart = chrome.runtime.sendNativeMessage(NATIVE_HOST, { type: 'start', port })
    .then((res) => {
      nativeInfo = { installed: true, error: res?.ok ? '' : res?.error || HELPER_OFFLINE };
      return !!res?.ok;
    }, (e) => {
      // "Specified native messaging host not found." / "…is forbidden."
      const missing = /not found|forbidden/i.test(String(e?.message || e));
      nativeInfo = { installed: !missing, error: missing ? HELPER_NOT_INSTALLED : String(e?.message || e) };
      return false;
    })
    .then((ok) => {
      if (!ok) nativeFailedAt = Date.now();
      nativeStart = null;
      return ok;
    });
  return nativeStart;
}

async function helperFetch(path, { method = 'GET', body, timeout = 5000 } = {}) {
  const { url } = await helperSettings();
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), timeout);
  let res;
  try {
    res = await fetch(url + path, {
      method,
      // The helper only answers requests with this header: web pages can't add it.
      headers: { 'X-SnapBox': '1', ...(body && { 'Content-Type': 'application/json' }) },
      body: body ? JSON.stringify(body) : undefined,
      cache: 'no-store',
      credentials: 'omit',
      signal: abort.signal,
    });
  } catch {
    throw Object.assign(new Error(HELPER_OFFLINE), { offline: true });
  } finally {
    clearTimeout(timer);
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `SnapBox Helper answered HTTP ${res.status}`);
  return data;
}

// The popup asks often; one answer serves a few seconds.
let helperCache = { at: 0, status: null };

async function helperStatus({ fresh = false } = {}) {
  if (!fresh && helperCache.status && Date.now() - helperCache.at < 4000) return helperCache.status;
  const { url, forVideos } = await helperSettings();
  let status;
  try {
    let h;
    try {
      h = await helperFetch('/health', { timeout: 1500 });
    } catch (e) {
      // Not running: have the browser start it, then ask again.
      if (!e?.offline || !(await startHelper(url))) throw e;
      h = await helperFetch('/health', { timeout: 3000 });
    }
    status = { ...h, online: h.app === 'snapbox-helper' && !!h.ytdlp, url, forVideos };
    if (h.app !== 'snapbox-helper') status.error = 'Something else answers at that address.';
    else if (!h.ytdlp) status.error = 'SnapBox Helper is running, but yt-dlp is missing. Run "Install SnapBox Helper" again (see Settings).';
  } catch (e) {
    status = {
      online: false, url, forVideos,
      installed: nativeInfo.installed,
      error: e?.offline && nativeInfo.error ? nativeInfo.error : String(e?.message || e),
    };
  }
  helperCache = { at: Date.now(), status };
  return status;
}

/** Whether a video's Download should go to the helper right now. */
async function helperWanted() {
  const s = await helperStatus();
  return s.online && s.forVideos;
}

/**
 * Sends files or streams to the helper. items: [{ url, filename, pageUrl,
 * height, kind }]. Returns the helper's new jobs.
 */
async function helperSend(items) {
  const status = await helperStatus(); // starts the helper if it had stopped
  if (!status.online) throw new Error(status.error || HELPER_OFFLINE);
  const jobs = [];
  for (const it of items) {
    if (!/^https?:/i.test(it?.url || '')) continue;
    const listed = findItem(it.url);
    const pageUrl = it.pageUrl || listed?.pageUrl || '';
    const page = it.stream === 'page'; // a page yt-dlp knows (YouTube…): it fetches what it needs itself
    jobs.push({
      url: it.url,
      referer: pageUrl && !page ? refererFor(it.url, pageUrl) || '' : '',
      title: String(it.filename || listed?.label || 'video').replace(/\.[a-z0-9]{2,5}$/i, '').slice(0, 150),
      height: Number(it.height) || 0,
      ...(it.start != null && it.end != null && { start: Number(it.start), end: Number(it.end) }), // a part only
      ...(['mp3', 'm4a'].includes(it.audio) && { audio: it.audio }), // the sound only
      stream: page ? 'page' : listed?.stream || '',
      userAgent: navigator.userAgent,
    });
  }
  if (!jobs.length) throw new Error('Nothing to send to SnapBox Helper.');
  const res = await helperFetch('/jobs', { method: 'POST', body: { jobs }, timeout: 20000 });
  helperCache.at = 0;
  return res.jobs || [];
}

/**
 * Asks the helper whether yt-dlp knows the page you're on (YouTube and many
 * other sites) and which qualities its video comes in.
 */
async function helperLookUpPage(url) {
  if (!/^https?:\/\//i.test(url || '')) return { supported: false };
  const status = await helperStatus();
  if (!status.online || !status.pages) return { supported: false }; // not running, or too old
  return helperFetch('/pages/look', { method: 'POST', body: { url }, timeout: 75000 });
}

/** Messages from the popup and settings page about the helper. */
function handleHelperMessage(msg, sendResponse) {
  const reply = (p) => p.then(sendResponse, (e) => sendResponse({ error: String(e?.message || e), offline: !!e?.offline }));
  switch (msg?.type) {
    case 'helper-status':
      reply(helperStatus({ fresh: !!msg.fresh }));
      return true;
    case 'helper-page':
      reply(helperLookUpPage(msg.url));
      return true;
    case 'helper-jobs':
      reply(helperFetch('/jobs', { timeout: 2000 }));
      return true;
    case 'helper-send':
      reply(helperSend(msg.items || []).then((jobs) => ({ jobs })));
      return true;
    case 'helper-cancel':
      reply(helperFetch(`/jobs/${encodeURIComponent(msg.id)}/cancel`, { method: 'POST', body: {} }));
      return true;
    case 'helper-reveal':
      reply(helperFetch(`/jobs/${encodeURIComponent(msg.id)}/reveal`, { method: 'POST', body: {} }));
      return true;
    case 'helper-clear':
      reply(helperFetch('/jobs/clear', { method: 'POST', body: {} }));
      return true;
    case 'helper-save-settings': {
      const url = msg.url ? normalizeHelperUrl(msg.url) : HELPER_DEFAULT_URL;
      if (!url) {
        sendResponse({ error: 'The address must be http://127.0.0.1:<port> or http://localhost:<port>.' });
        return false;
      }
      reply(chrome.storage.local.set({ helperUrl: url, helperForVideos: msg.forVideos !== false })
        .then(() => helperStatus({ fresh: true })));
      return true;
    }
    default:
      return null; // not a helper message
  }
}
