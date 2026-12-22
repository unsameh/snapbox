// SnapBox — offscreen document.
// Fetches a media file for the background worker and keeps it as a blob: URL
// until Chrome has finished saving it (service workers can't make blob URLs).
// It also reports what it holds, for the popup's memory bar.

const held = new Map(); // blob: URL -> { size, preview }

// Only the latest preview is kept; starting another one frees the previous.
let previewUrl = null;

function release(blobUrl) {
  URL.revokeObjectURL(blobUrl);
  const entry = held.get(blobUrl);
  held.delete(blobUrl);
  if (blobUrl === previewUrl) previewUrl = null;
  return entry?.size || 0;
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (msg?.target !== 'offscreen') return false;
  if (!fromExtensionPage(sender)) return false; // only the background worker talks to this page

  if (msg.type === 'drive-start') {
    driveToken = msg.token;
    for (const job of msg.jobs || []) driveQueue.push(job);
    runDriveQueue();
    sendResponse(true);
    return false;
  }

  if (msg.type === 'drive-cancel') {
    const i = driveQueue.findIndex((j) => j.id === msg.id);
    if (i >= 0) driveQueue.splice(i, 1);
    if (driveCurrent?.id === msg.id) driveCurrent.abort.abort();
    sendResponse(true);
    return false;
  }

  if (msg.type === 'fetch-blob') {
    fetchBlob(msg.url, { convert: msg.convert }).then((res) => {
      if (res.ok) {
        held.set(res.blobUrl, { size: res.size, preview: !!msg.preview });
        if (msg.preview) {
          if (previewUrl) release(previewUrl);
          previewUrl = res.blobUrl;
        }
      }
      sendResponse(res);
    }, (e) =>
      sendResponse({ ok: false, error: `Network error: ${e?.message || e}` })
    );
    return true;
  }

  if (msg.type === 'stream-blob') {
    streamBlob(msg).then(sendResponse, (e) => sendResponse({
      ok: false,
      stopped: !!streamAborts.get(msg.url)?.signal.aborted,
      error: String(e?.message || e),
    })).finally(() => streamAborts.delete(msg.url));
    return true;
  }

  if (msg.type === 'stream-cancel') {
    streamAborts.get(msg.url)?.abort();
    sendResponse(true);
    return false;
  }

  if (msg.type === 'revoke') {
    release(msg.blobUrl);
    sendResponse(true);
    return false;
  }

  if (msg.type === 'stats') {
    let heldBytes = 0;
    for (const { size } of held.values()) heldBytes += size;
    heldBytes += driveBuffered + streamBuffered;
    sendResponse({
      heldBytes,
      heldCount: held.size,
      heapBytes: performance.memory?.usedJSHeapSize ?? 0,
    });
    return false;
  }

  // Free everything except blobs that downloads still in progress are reading.
  if (msg.type === 'release') {
    const keep = new Set(msg.keep || []);
    let freedBytes = 0;
    let freedCount = 0;
    for (const url of [...held.keys()]) {
      if (keep.has(url)) continue;
      freedBytes += release(url);
      freedCount++;
    }
    sendResponse({ freedBytes, freedCount, left: held.size });
    return false;
  }

  return false;
});

async function fetchBlob(url, { convert = '' } = {}) {
  const res = await fetch(url, { credentials: 'include', cache: 'no-store' });
  const type = (res.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
  if (!res.ok) {
    return { ok: false, error: `The site refused the file (HTTP ${res.status})` };
  }
  // An HTML page where media was expected is an error or login page.
  if (type === 'text/html') {
    return { ok: false, error: 'The site sent a web page instead of the file' };
  }
  if (convert) { // a web font, as a 'ttf' or 'otf'
    const font = await convertFont(await res.arrayBuffer(), convert);
    if (font.error) return { ok: false, error: font.error };
    const file = new Blob([font.bytes], { type: `font/${font.ext}` });
    return { ok: true, blobUrl: URL.createObjectURL(file), mime: file.type, size: file.size, fontExt: font.ext };
  }
  const blob = await res.blob();
  return { ok: true, blobUrl: URL.createObjectURL(blob), mime: type, size: blob.size };
}

/** { bytes, ext }, or { error } in words for the popup. */
async function convertFont(buffer, want) {
  try {
    return await fontForComputer(buffer, want);
  } catch (e) {
    return { error: `This font couldn't be converted: ${e?.message || e}. Choose the original file instead.` };
  }
}

// ---------- streams (HLS) ----------
// Joins a stream's pieces into one file, kept as a blob: URL for Chrome to
// save. A separate sound track becomes a second file.

const streamAborts = new Map(); // stream URL -> AbortController
let streamBuffered = 0;

async function streamBlob({ url, videoUrl, audioUrl, format, audioFormat, pieces }) {
  const abort = new AbortController();
  streamAborts.set(url, abort);
  let got = 0;
  let mine = 0; // bytes this download holds while joining, for the memory bar
  let lastReport = 0;
  const onPiece = (bytes) => {
    got++;
    mine += bytes.length;
    streamBuffered += bytes.length;
    const now = Date.now();
    if (now - lastReport > 300 || got === pieces) {
      lastReport = now;
      chrome.runtime.sendMessage({ type: 'stream-progress', url, got, pieces }).catch(() => {});
    }
  };
  const collect = async (mediaUrl, mime) => {
    const parts = [];
    for await (const bytes of hlsBytes(mediaUrl, { signal: abort.signal, onPiece })) parts.push(bytes);
    const blob = new Blob(parts, { type: mime });
    if (!blob.size) throw new Error('The stream is empty');
    return blob;
  };
  try {
    const video = await collect(videoUrl, format.mime);
    // A neutral type: given "audio/mp4", the browser renames "….m4a" to "….mp4".
    const audio = audioUrl ? await collect(audioUrl, 'application/octet-stream') : null;
    const keep = (blob) => {
      const blobUrl = URL.createObjectURL(blob);
      held.set(blobUrl, { size: blob.size, preview: false });
      return { blobUrl, size: blob.size };
    };
    return { ok: true, video: keep(video), audio: audio ? keep(audio) : null };
  } finally {
    streamBuffered -= mine; // now counted as held files, or freed
  }
}

// ---------- Google Drive upload ----------
// Resumable upload: the file is read from the site as a stream and sent to
// Drive in 4 MB pieces, so even a huge video only ever has one piece in memory.
// One file at a time. Progress goes to the background worker after each piece.

const CHUNK = 4 * 1024 * 1024; // must be a multiple of 256 KB
const UPLOAD_URL = 'https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable&fields=id,name,webViewLink';
let driveToken = null;
const driveQueue = [];
let driveCurrent = null; // { id, abort }
let driveRunning = false;
let driveBuffered = 0; // bytes waiting to be sent, for the memory bar

const report = (msg) => chrome.runtime.sendMessage({ type: 'drive-progress', ...msg }).catch(() => {});
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

async function runDriveQueue() {
  if (driveRunning) return;
  driveRunning = true;
  try {
    while (driveQueue.length) {
      const job = driveQueue.shift();
      driveCurrent = { id: job.id, abort: new AbortController() };
      try {
        const file = await uploadOne(job, driveCurrent.abort.signal);
        await report({ id: job.id, state: 'done', file });
      } catch (e) {
        const stopped = driveCurrent.abort.signal.aborted;
        await report({ id: job.id, state: stopped ? 'stopped' : 'failed', error: stopped ? '' : String(e?.message || e) });
      } finally {
        driveBuffered = 0;
        driveCurrent = null;
      }
    }
  } finally {
    driveRunning = false;
  }
}

/** fetch() to Google with the current token; asks the worker for a fresh one once on 401. */
async function google(url, init, signal) {
  for (let attempt = 0; ; attempt++) {
    let res;
    try {
      res = await fetch(url, { ...init, signal, headers: { ...(init.headers || {}), Authorization: `Bearer ${driveToken}` } });
    } catch (e) {
      if (signal.aborted || attempt >= 4) throw e;
      await wait(1000 * 2 ** attempt); // network hiccup
      continue;
    }
    if (res.status === 401 && attempt === 0) {
      const fresh = await chrome.runtime.sendMessage({ type: 'drive-token' });
      if (!fresh?.token) throw new Error(fresh?.error || 'Google sign-in expired. Connect Google Drive again.');
      driveToken = fresh.token;
      continue;
    }
    if ((res.status >= 500 || res.status === 429) && attempt < 4) {
      await wait(1000 * 2 ** attempt);
      continue;
    }
    return res;
  }
}

async function uploadOne(job, signal) {
  if (job.hls) return uploadStream(job, signal);
  // 1. Open the file on the site (the worker has set the page as Referer).
  const src = await fetch(job.url, { credentials: 'include', cache: 'no-store', signal });
  if (!src.ok) throw new Error(`The site refused the file (HTTP ${src.status})`);
  const mime = (src.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
  if (mime === 'text/html') throw new Error('The site sent a web page instead of the file');
  if (job.convert) {
    const font = await convertFont(await src.arrayBuffer(), job.convert);
    if (font.error) throw new Error(font.error);
    const pieces = async function* () {
      for (let i = 0; i < font.bytes.length; i += CHUNK) yield font.bytes.subarray(i, i + CHUNK);
    };
    return uploadBytes(job, {
      name: `${job.name.replace(/\.[a-z0-9]{2,5}$/i, '')}.${font.ext}`, mime: `font/${font.ext}`, total: font.bytes.length, source: pieces(),
    }, signal);
  }
  const encoded = (src.headers.get('content-encoding') || 'identity') !== 'identity';
  const total = encoded ? null : Number(src.headers.get('content-length')) || null;
  const name = fixExtension(job.name, mime);
  const reader = src.body.getReader();
  async function* body() {
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) return;
        if (value?.length) yield value;
      }
    } finally {
      reader.cancel().catch(() => {});
    }
  }
  return uploadBytes(job, { name, mime, total, source: body() }, signal);
}

/** A stream: its pieces are joined on the way up. A separate sound track is a second file. */
async function uploadStream(job, signal) {
  const plan = job.hls;
  const names = hlsNames(job.name, plan);
  const file = await uploadBytes(job, {
    name: names.video, mime: plan.format.mime, total: null, source: hlsBytes(plan.videoUrl, { signal }),
  }, signal);
  if (plan.audioUrl) {
    await uploadBytes(job, {
      name: names.audio, mime: plan.audioFormat?.mime || 'audio/mp4',
      total: null, source: hlsBytes(plan.audioUrl, { signal }),
    }, signal);
  }
  return file;
}

/** Uploads bytes from an async iterable to Drive, in pieces, as one file. */
async function uploadBytes(job, { name, mime, total, source }, signal) {
  await report({ id: job.id, state: 'uploading', sent: 0, total, name });

  // 2. Start a Drive upload session in the folder.
  const start = await google(UPLOAD_URL, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json; charset=UTF-8',
      ...(mime && { 'X-Upload-Content-Type': mime }),
      ...(total && { 'X-Upload-Content-Length': String(total) }),
    },
    body: JSON.stringify({ name, parents: [job.folderId] }),
  }, signal);
  if (!start.ok) throw new Error(await driveProblem(start, 'Drive refused the upload'));
  const session = start.headers.get('location');
  if (!session?.startsWith('https://www.googleapis.com/')) throw new Error('Drive sent no upload address');

  // 3. Stream: read from the site, send each full piece, the rest at the end.
  const pieces = [];
  let buffered = 0;
  let sent = 0;
  let file = null;
  const take = (n) => {
    const out = new Uint8Array(n);
    let at = 0;
    while (at < n) {
      const p = pieces[0];
      const need = n - at;
      if (p.length <= need) { out.set(p, at); at += p.length; pieces.shift(); }
      else { out.set(p.subarray(0, need), at); pieces[0] = p.subarray(need); at += need; }
    }
    buffered -= n;
    return out;
  };

  try {
    for await (const value of source) {
      pieces.push(value);
      buffered += value.length;
      driveBuffered = buffered;
      while (buffered > CHUNK) { // strictly more: the final piece (sent with the total) is never empty
        const piece = take(CHUNK);
        driveBuffered = buffered;
        ({ sent, file } = await sendPiece(session, piece, sent, null, signal));
        await report({ id: job.id, state: 'uploading', sent, total });
      }
    }
    const last = take(buffered);
    total = sent + last.length;
    if (!total) throw new Error('The file is empty');
    ({ sent, file } = await sendPiece(session, last, sent, total, signal));
  } catch (e) {
    if (signal.aborted) { // tell Drive to drop the half-done file
      fetch(session, { method: 'DELETE', headers: { Authorization: `Bearer ${driveToken}` } }).catch(() => {});
    }
    source.return?.().catch?.(() => {});
    throw e;
  }
  if (!file) throw new Error('Drive did not confirm the upload');
  return file;
}

/** Send bytes [start, start+piece.length). Re-sends whatever Drive says it missed. */
async function sendPiece(session, piece, start, total, signal) {
  let offset = 0;
  for (let tries = 0; tries < 6; tries++) {
    const body = piece.subarray(offset);
    const from = start + offset;
    const range = body.length
      ? `bytes ${from}-${from + body.length - 1}/${total ?? '*'}`
      : `bytes */${total ?? '*'}`;
    const res = await google(session, { method: 'PUT', headers: { 'Content-Range': range }, body }, signal);
    if (res.status === 200 || res.status === 201) {
      return { sent: start + piece.length, file: await res.json() };
    }
    if (res.status === 308) {
      // "Range: bytes=0-N" is everything Drive has so far.
      const m = /bytes=0-(\d+)/.exec(res.headers.get('range') || '');
      const have = m ? Number(m[1]) + 1 : 0;
      if (have >= start + piece.length) return { sent: start + piece.length, file: null };
      offset = Math.max(0, have - start);
      continue;
    }
    if (res.status === 404 || res.status === 410) throw new Error('Drive dropped the upload (session expired). Try again.');
    throw new Error(await driveProblem(res, 'Drive refused part of the file'));
  }
  throw new Error('Drive kept missing parts of the file. Try again.');
}

async function driveProblem(res, fallback) {
  let reason = '';
  try { reason = (await res.json())?.error?.message || ''; } catch { /* not JSON */ }
  if (res.status === 403 && /storage|quota/i.test(reason)) return 'Your Google Drive is full.';
  if (res.status === 403 && /has not been used|disabled/i.test(reason)) {
    return 'The Google Drive API is off in your Google Cloud project. Turn it on, then try again.';
  }
  return `${fallback} (HTTP ${res.status}${reason ? `: ${reason}` : ''})`;
}
