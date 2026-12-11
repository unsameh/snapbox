// SnapBox — DASH streams (.mpd), read by the background worker.
//
// A DASH player reads a manifest (.mpd, an XML file) that lists the video in
// several qualities, each loaded in short pieces, usually with the sound kept
// apart. SnapBox reads the manifest to list the video and its qualities. It
// doesn't join DASH pieces in the browser: SnapBox Helper (yt-dlp and FFmpeg
// on your computer) saves them as one MP4.
//
// Not listed, on purpose: DRM-protected streams (any <ContentProtection>),
// live streams (type="dynamic": they never end), and blocked hosts (hls.js).
//
// Service workers have no DOMParser, so this reads the XML tags itself. It
// only needs the attributes of a few elements, not a full XML parser.

const DASH_MIME = /^application\/dash\+xml$/i;

function isDash(url, mime) {
  let path = '';
  try { path = new URL(url).pathname; } catch { return false; }
  return /\.mpd$/i.test(path) || DASH_MIME.test((mime || '').split(';')[0].trim());
}

const XML_ENTITIES = { amp: '&', quot: '"', apos: "'", lt: '<', gt: '>' };

/** The attributes of one start tag: ` a="1" b='2'` → { a: '1', b: '2' } */
function xmlAttrs(text) {
  const out = {};
  const re = /([\w:.-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
  let m;
  while ((m = re.exec(text))) {
    out[m[1]] = (m[2] ?? m[3]).replace(/&(amp|quot|apos|lt|gt);/g, (_, e) => XML_ENTITIES[e]);
  }
  return out;
}

/** An ISO 8601 duration ("PT1H2M3.5S") in seconds. */
function isoDuration(text) {
  const m = /^P(?:(\d+(?:\.\d+)?)D)?(?:T(?:(\d+(?:\.\d+)?)H)?(?:(\d+(?:\.\d+)?)M)?(?:(\d+(?:\.\d+)?)S)?)?$/
    .exec(String(text || '').trim());
  if (!m) return 0;
  return Number(m[1] || 0) * 86400 + Number(m[2] || 0) * 3600 + Number(m[3] || 0) * 60 + Number(m[4] || 0);
}

const VIDEO_CODEC = /^(avc|hvc|hev|vp0?[89]|av01|dvh|mp4v)/i;
const AUDIO_CODEC = /^(mp4a|opus|ac-3|ec-3|ac-4|flac|vorbis|mp3|dtsc)/i;

/** What a Representation carries: 'video', 'audio' or '' (subtitles, images…). */
function dashTrackKind(set, rep) {
  const type = (rep.contentType || set.contentType || '').toLowerCase();
  if (type === 'video' || type === 'audio') return type;
  const mime = (rep.mimeType || set.mimeType || '').toLowerCase();
  if (mime.startsWith('video/')) return 'video';
  if (mime.startsWith('audio/')) return 'audio';
  const codecs = rep.codecs || set.codecs || '';
  if (VIDEO_CODEC.test(codecs)) return 'video';
  if (AUDIO_CODEC.test(codecs)) return 'audio';
  return '';
}

/**
 * Reads a DASH manifest: { live, drm, duration, videos: [...], audios: [...] }.
 * Each track is { id, width, height, bandwidth, codecs }.
 */
function parseMPD(text) {
  const xml = String(text || '').replace(/<!--[\s\S]*?-->/g, '');
  if (!/<([\w.-]+:)?MPD[\s>]/.test(xml)) throw new Error('Not a DASH manifest');
  const out = { live: false, drm: false, duration: 0, videos: [], audios: [] };
  const sets = []; // open AdaptationSets, innermost last
  const tag = /<(\/?)([A-Za-z][\w:.-]*)((?:[^>"']|"[^"]*"|'[^']*')*?)(\/?)>/g;
  let m;
  while ((m = tag.exec(xml))) {
    const [, closing, rawName, attrText, selfClosing] = m;
    const name = rawName.replace(/^.*:/, ''); // drop a namespace prefix
    if (closing) {
      if (name === 'AdaptationSet') sets.pop();
      continue;
    }
    const a = xmlAttrs(attrText);
    if (name === 'MPD') {
      out.live = (a.type || '').toLowerCase() === 'dynamic';
      out.duration = isoDuration(a.mediaPresentationDuration);
    } else if (name === 'Period' && !out.duration) {
      out.duration = isoDuration(a.duration);
    } else if (name === 'ContentProtection') {
      out.drm = true; // Widevine, PlayReady, FairPlay, ClearKey: all locked
    } else if (name === 'AdaptationSet') {
      if (!selfClosing) sets.push(a);
    } else if (name === 'Representation') {
      const set = sets[sets.length - 1] || {};
      const kind = dashTrackKind(set, a);
      if (!kind) continue;
      const track = {
        id: a.id || '',
        width: Number(a.width || set.width) || 0,
        height: Number(a.height || set.height) || 0,
        bandwidth: Number(a.bandwidth) || 0,
        codecs: a.codecs || set.codecs || '',
      };
      (kind === 'video' ? out.videos : out.audios).push(track);
    }
  }
  return out;
}

/**
 * Reads a stream's manifest: its qualities and whether it can be saved.
 * fetchText(url) → manifest text.
 */
async function dashPlan(url, fetchText) {
  if (hlsBlocked(url)) return { ok: false, reason: 'blocked', error: "SnapBox doesn't save videos from this site." };
  const mpd = parseMPD(await fetchText(url));
  if (mpd.drm) {
    return { ok: false, reason: 'drm', error: 'This stream is DRM-protected (locked by the site). SnapBox can\'t save it.' };
  }
  if (mpd.live) {
    return { ok: false, reason: 'live', error: 'This is a live stream. It has no end, so there\'s no file to save.' };
  }
  if (!mpd.videos.length && !mpd.audios.length) return { ok: false, reason: 'empty', error: 'The stream lists no videos.' };

  // One quality per height, best first (the highest bandwidth at that height).
  const sorted = [...mpd.videos].sort((a, b) => (b.height - a.height) || (b.bandwidth - a.bandwidth));
  const seen = new Set();
  const qualities = [];
  for (const v of sorted) {
    const key = v.height || v.bandwidth;
    if (seen.has(key)) continue;
    seen.add(key);
    qualities.push({ height: v.height, width: v.width, bandwidth: v.bandwidth });
  }
  const best = qualities[0] || {};
  let host = '';
  try { host = new URL(url).hostname; } catch {}
  return {
    ok: true,
    duration: Math.round(mpd.duration),
    width: best.width || 0,
    height: best.height || 0,
    qualities: qualities.slice(0, 12),
    audioOnly: !mpd.videos.length,
    separateSound: mpd.videos.length > 0 && mpd.audios.length > 0,
    hosts: host ? [host] : [],
  };
}
