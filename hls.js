// SnapBox — HLS streams (.m3u8), shared by the background worker and the
// offscreen page.
//
// Many sites (Pinterest, news sites, course sites) don't play one video file:
// the player reads a playlist (.m3u8) and loads the video in short pieces.
// SnapBox reads that playlist, lists its quality levels (best by default), and
// joins the pieces back into one file: .mp4 for fMP4 streams, .ts for MPEG-TS
// streams. With SnapBox Helper running, yt-dlp saves them as MP4 instead.
//
// Not saved, on purpose: encrypted streams (DRM or AES keys: the site has
// locked them) and live streams (they never end). YouTube and similar sites
// are saved from the page's address by SnapBox Helper (popup.js: lookUpPage).

const HLS_MIME = /^(application\/(vnd\.apple\.mpegurl|x-mpegurl)|audio\/(x-)?mpegurl)$/i;
const HLS_BLOCKED_HOSTS = /(^|\.)()$/i;

function isHls(url, mime) {
  let path = '';
  try { path = new URL(url).pathname; } catch { return false; }
  return /\.m3u8$/i.test(path) || HLS_MIME.test((mime || '').split(';')[0].trim());
}

function hlsBlocked(url) {
  try { return HLS_BLOCKED_HOSTS.test(new URL(url).hostname); } catch { return true; }
}

/** KEY=VALUE,KEY="quoted, value" → { KEY: value } */
function hlsAttrs(text) {
  const out = {};
  const re = /([A-Z0-9-]+)=("[^"]*"|[^,]*)/g;
  let m;
  while ((m = re.exec(text))) out[m[1]] = m[2].replace(/^"|"$/g, '');
  return out;
}

/** "1234@56" → { length, offset } (offset defaults to where the last range ended). */
function hlsRange(text, lastEnd) {
  const [len, off] = String(text).split('@');
  const length = Number(len);
  const offset = off !== undefined ? Number(off) : lastEnd;
  return Number.isFinite(length) && Number.isFinite(offset) ? { length, offset } : null;
}

function parseM3U8(text, base) {
  const lines = String(text || '').split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  if (lines[0] !== '#EXTM3U' && !lines[0]?.startsWith('#EXTM3U')) throw new Error('Not a stream playlist');
  const abs = (u) => new URL(u, base).href;
  const out = {
    master: false, variants: [], media: [],
    segments: [], map: null, keys: [], endlist: false, vod: false, duration: 0,
  };
  let pendingInf = null; // #EXT-X-STREAM-INF waiting for its URI line
  let segDuration = null;
  let segRange = null;
  const lastEnd = {}; // url -> where the last byte range ended
  for (const line of lines) {
    if (line.startsWith('#EXT-X-STREAM-INF:')) { out.master = true; pendingInf = hlsAttrs(line.slice(18)); continue; }
    if (line.startsWith('#EXT-X-MEDIA:')) {
      const a = hlsAttrs(line.slice(13));
      out.master = true;
      out.media.push({ type: a.TYPE, group: a['GROUP-ID'], url: a.URI ? abs(a.URI) : null, isDefault: a.DEFAULT === 'YES', name: a.NAME || '' });
      continue;
    }
    if (line.startsWith('#EXTINF:')) { segDuration = parseFloat(line.slice(8)) || 0; continue; }
    if (line.startsWith('#EXT-X-BYTERANGE:')) { segRange = line.slice(17); continue; }
    if (line.startsWith('#EXT-X-MAP:')) {
      const a = hlsAttrs(line.slice(11));
      if (a.URI) {
        const url = abs(a.URI);
        out.map = { url, range: a.BYTERANGE ? hlsRange(a.BYTERANGE, 0) : null };
      }
      continue;
    }
    if (line.startsWith('#EXT-X-KEY:') || line.startsWith('#EXT-X-SESSION-KEY:')) {
      const a = hlsAttrs(line.slice(line.indexOf(':') + 1));
      out.keys.push((a.METHOD || 'NONE').toUpperCase());
      continue;
    }
    if (line === '#EXT-X-ENDLIST') { out.endlist = true; continue; }
    if (line.startsWith('#EXT-X-PLAYLIST-TYPE:')) { out.vod = /VOD/i.test(line); continue; }
    if (line.startsWith('#')) continue;
    // A URI line.
    if (pendingInf) {
      const res = /^(\d+)x(\d+)$/.exec(pendingInf.RESOLUTION || '');
      out.variants.push({
        url: abs(line),
        bandwidth: Number(pendingInf['AVERAGE-BANDWIDTH'] || pendingInf.BANDWIDTH) || 0,
        width: res ? Number(res[1]) : 0,
        height: res ? Number(res[2]) : 0,
        audio: pendingInf.AUDIO || '',
        codecs: pendingInf.CODECS || '',
      });
      pendingInf = null;
      continue;
    }
    if (segDuration !== null) {
      const url = abs(line);
      let range = null;
      if (segRange) {
        range = hlsRange(segRange, lastEnd[url] || 0);
        if (range) lastEnd[url] = range.offset + range.length;
      }
      out.segments.push({ url, range, duration: segDuration });
      out.duration += segDuration;
      segDuration = null;
      segRange = null;
    }
  }
  return out;
}

function hlsFormat(media) {
  if (media.map) return { ext: 'mp4', mime: 'video/mp4' };
  const first = media.segments[0]?.url || '';
  let path = '';
  try { path = new URL(first).pathname.toLowerCase(); } catch {}
  if (/\.(aac|adts)$/.test(path)) return { ext: 'aac', mime: 'audio/aac' };
  if (/\.(mp4|m4s|m4v|m4a|cmfv|cmfa)$/.test(path)) return { ext: 'mp4', mime: 'video/mp4' };
  if (/\.mp3$/.test(path)) return { ext: 'mp3', mime: 'audio/mpeg' };
  return { ext: 'ts', mime: 'video/mp2t' };
}

/** A sound-only track: fMP4 sound is an .m4a file. */
function soundFormat(f) {
  return f.ext === 'mp4' ? { ext: 'm4a', mime: 'audio/mp4' } : f; // TS sound stays .ts (it isn't raw AAC)
}

function hostsOf(media, extra = []) {
  const hosts = new Set(extra);
  for (const s of media.segments) { try { hosts.add(new URL(s.url).hostname); } catch {} }
  if (media.map) { try { hosts.add(new URL(media.map.url).hostname); } catch {} }
  return [...hosts];
}

/**
 * Reads a stream's playlists: the best quality, its separate sound if any,
 * and whether it can be saved. fetchText(url) → playlist text.
 */
async function hlsPlan(url, fetchText) {
  let kids = [];
  if (hlsBlocked(url)) return { ok: false, reason: 'blocked', error: "SnapBox doesn't save streams from this site." };
  const top = parseM3U8(await fetchText(url), url);
  let videoUrl = url;
  let audioUrl = null;
  let width = 0;
  let height = 0;
  let video = top;
  const qualities = [];
  /** A quality level's separate sound track, if it has one. */
  const soundFor = (v) => {
    if (!v.audio) return null;
    const tracks = top.media.filter((m) => m.type === 'AUDIO' && m.group === v.audio && m.url);
    return (tracks.find((m) => m.isDefault) || tracks[0])?.url || null;
  };
  if (top.master) {
    kids = [...top.variants.map((v) => v.url), ...top.media.map((m) => m.url).filter(Boolean)];
    const variants = top.variants.filter((v) => !/^(mp4a|ac-3|ec-3|opus)/i.test(v.codecs) || v.width); // skip sound-only variants
    const pick = (variants.length ? variants : top.variants)
      .sort((a, b) => (b.height - a.height) || (b.bandwidth - a.bandwidth))[0];
    if (!pick) return { ok: false, reason: 'empty', error: 'The stream lists no videos.' };
    videoUrl = pick.url;
    ({ width, height } = pick);
    audioUrl = soundFor(pick);
    // Every quality level the stream offers, best first, one per height.
    const seen = new Set();
    for (const v of (variants.length ? variants : top.variants)) {
      const key = v.height || v.bandwidth;
      if (seen.has(key)) continue;
      seen.add(key);
      qualities.push({ height: v.height, width: v.width, bandwidth: v.bandwidth, videoUrl: v.url, audioUrl: soundFor(v) });
    }
    qualities.splice(12);
    video = parseM3U8(await fetchText(videoUrl), videoUrl);
  }
  const audio = audioUrl ? parseM3U8(await fetchText(audioUrl), audioUrl) : null;
  const encrypted = [top, video, audio].some((p) => p?.keys.some((k) => k !== 'NONE'));
  if (encrypted) {
    return { ok: false, reason: 'encrypted', error: 'This stream is encrypted (locked by the site). SnapBox can\'t save it.' };
  }
  if (!video.endlist && !video.vod) {
    return { ok: false, reason: 'live', error: 'This is a live stream. It has no end, so there\'s no file to save.' };
  }
  if (!video.segments.length) return { ok: false, reason: 'empty', error: 'The stream has no pieces.' };
  let base = '';
  try { base = new URL(url).hostname; } catch {}
  return {
    ok: true,
    videoUrl,
    audioUrl,
    duration: Math.round(video.duration),
    width,
    height,
    qualities,
    pieces: video.segments.length + (audio?.segments.length || 0) + (video.map ? 1 : 0) + (audio?.map ? 1 : 0),
    kids,
    format: hlsFormat(video),
    audioFormat: audio ? soundFormat(hlsFormat(audio)) : null,
    hosts: [...new Set([base, ...hostsOf(video), ...(audio ? hostsOf(audio) : [])])].filter(Boolean),
  };
}

/**
 * The bytes of one media playlist, in order: its init piece, then every
 * piece. Fetches a few ahead. onPiece(bytes) after each piece arrives.
 */
async function* hlsBytes(mediaUrl, { signal, onPiece } = {}) {
  const getText = async (u) => {
    const res = await fetch(u, { credentials: 'include', cache: 'no-store', signal });
    if (!res.ok) throw new Error(`The site refused the stream (HTTP ${res.status})`);
    return res.text();
  };
  const media = parseM3U8(await getText(mediaUrl), mediaUrl);
  if (media.keys.some((k) => k !== 'NONE')) throw new Error('This stream is encrypted (locked by the site). SnapBox can\'t save it.');
  const list = [...(media.map ? [media.map] : []), ...media.segments];

  const getPiece = async (p) => {
    for (let attempt = 0; ; attempt++) {
      try {
        const headers = p.range ? { Range: `bytes=${p.range.offset}-${p.range.offset + p.range.length - 1}` } : {};
        const res = await fetch(p.url, { credentials: 'include', cache: 'no-store', headers, signal });
        if (!res.ok) throw new Error(`The site refused a piece of the stream (HTTP ${res.status})`);
        const type = (res.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
        if (type === 'text/html') throw new Error('The site sent a web page instead of a piece of the stream');
        return new Uint8Array(await res.arrayBuffer());
      } catch (e) {
        if (signal?.aborted || attempt >= 3) throw e;
        await new Promise((r) => setTimeout(r, 700 * 2 ** attempt));
      }
    }
  };

  const AHEAD = 4;
  const inFlight = [];
  let next = 0;
  const fill = () => {
    while (inFlight.length < AHEAD && next < list.length) {
      const promise = getPiece(list[next++]);
      promise.catch(() => {}); // handled when its turn comes
      inFlight.push(promise);
    }
  };
  fill();
  try {
    while (inFlight.length) {
      const bytes = await inFlight.shift();
      fill();
      onPiece?.(bytes);
      yield bytes;
    }
  } finally {
    inFlight.length = 0;
  }
}

/** Names the parts of a stream download: "clip.mp4", "clip (sound).m4a". */
function hlsNames(filename, plan) {
  const stem = String(filename || 'video').replace(/\.[a-z0-9]{2,5}$/i, '') || 'video';
  const audioExt = plan.audioFormat?.ext || null;
  return {
    video: `${stem}.${plan.format.ext}`,
    audio: audioExt ? `${stem} (sound).${audioExt}` : null,
  };
}
