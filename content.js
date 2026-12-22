// SnapBox — content script.
// Scans the page for <audio>, <video>, <source>, images and links to media
// files, and the addresses of stream manifests (HLS .m3u8, DASH .mpd), and
// reports them to the background worker. Rescans when the page changes. For
// images it reports the largest version the page offers. Web fonts come from
// the page's stylesheets (@font-face).

(() => {
  if (window.__mediaFetcherLoaded) return;
  window.__mediaFetcherLoaded = true;

  const AUDIO_EXT = /\.(mp3|m4a|aac|wav|ogg|oga|opus|flac|weba)$/i;
  const VIDEO_EXT = /\.(mp4|m4v|webm|mov|mkv|ogv|avi)$/i;
  const IMAGE_EXT = /\.(jpe?g|png|gif|webp|avif|bmp|svg|tiff?|heic)$/i;
  const MIN_IMAGE_PX = 64; // smaller than this on both sides: icon or tracking pixel

  let seen = new Set();
  let scannedScripts = new WeakSet(); // inline scripts are read once each
  let scannedSheets = new WeakMap(); // stylesheet -> its rule count when last read
  let seenFonts = new Set(); // font faces, stylesheets and loaded font files already reported
  let freshFonts = false; // the next report comes from a Rescan
  const FONT_EXT = /\.(woff2?|ttf|otf|ttc)$/i;

  // An audio/video address inside attribute values or script data:
  // absolute (https://…) or site-relative (/…), ending in a media extension.
  const MEDIA_URL_IN_TEXT =
    /(?:https?:\/\/|\/)[^\s"'<>()\\]+?\.(?:mp3|m4a|aac|wav|ogg|oga|opus|flac|weba|mp4|m4v|webm|mov|mkv|ogv)(?:\?[^\s"'<>()\\,;]*)?(?=$|[\s"'<>()\\,;])/gi;
  const MEDIA_HINT = /\.(?:mp3|m4a|aac|wav|ogg|oga|opus|flac|weba|mp4|m4v|webm|mov|mkv|ogv)/i;
  const MAX_SCRIPT_CHARS = 2_000_000;

  // A stream's manifest address in an attribute or in script data.
  const MANIFEST_URL_IN_TEXT =
    /(?:https?:\/\/|\/)[^\s"'<>()\\]+?\.(?:m3u8|mpd)(?:\?[^\s"'<>()\\,;]*)?(?=$|[\s"'<>()\\,;])/gi;
  const MANIFEST_HINT = /\.(?:m3u8|mpd)/i;
  const MANIFEST_EXT = /\.(m3u8|mpd)$/i;
  const MANIFEST_TYPE = /mpegurl|dash\+xml/i;
  const MAX_MANIFESTS = 30; // per scan: script data can list a whole catalogue

  /** A readable name for something found in an attribute: nearest heading or label. */
  function nearbyLabel(el) {
    const own = el.getAttribute('title') || el.getAttribute('aria-label');
    if (own) return own.trim().slice(0, 160);
    const box = el.closest('article, li, figure, section, [class*="item"], [class*="card"]');
    const heading = box?.querySelector('h1, h2, h3, h4, h5, [class*="title"]');
    return (heading?.textContent || '').trim().replace(/\s+/g, ' ').slice(0, 160);
  }

  function kindFromUrl(url) {
    try {
      const path = new URL(url).pathname;
      if (MANIFEST_EXT.test(path)) return 'stream';
      if (AUDIO_EXT.test(path)) return 'audio';
      if (VIDEO_EXT.test(path)) return 'video';
      if (IMAGE_EXT.test(path)) return 'image';
    } catch {}
    return null;
  }

  function streamUrl(url) {
    try { return MANIFEST_EXT.test(new URL(url, location.href).pathname); } catch { return false; }
  }

  function labelFor(el) {
    return (
      el.getAttribute('title') ||
      el.getAttribute('aria-label') ||
      el.getAttribute('alt') ||
      el.closest('figure')?.querySelector('figcaption')?.textContent ||
      ''
    ).trim().slice(0, 160);
  }

  /** Largest candidate in a srcset: { url, width } (width only for "w" descriptors). */
  function largestInSrcset(srcset) {
    let best = null;
    // Candidates are separated by a comma followed by whitespace; URLs may contain bare commas.
    for (const part of (srcset || '').split(/,\s+/)) {
      const [url, descriptor = '1x'] = part.trim().split(/\s+/);
      if (!url || url.startsWith('data:')) continue;
      const m = descriptor.match(/^([\d.]+)([wx])$/);
      if (!m) continue;
      const value = parseFloat(m[1]);
      const score = m[2] === 'w' ? value : value * 10000; // a 2x beats any w-list guess
      if (!best || score > best.score) best = { url, score, width: m[2] === 'w' ? value : null };
    }
    return best;
  }

  /** The best full-quality source for an <img>: { url, width, height } or null. */
  function bestImageSource(img) {
    const candidates = [];
    const picture = img.parentElement?.tagName === 'PICTURE' ? img.parentElement : null;
    for (const s of picture ? picture.querySelectorAll('source[srcset]') : []) {
      const c = largestInSrcset(s.getAttribute('srcset'));
      if (c) candidates.push(c);
    }
    const own = largestInSrcset(img.getAttribute('srcset'));
    if (own) candidates.push(own);
    if (candidates.length) {
      const best = candidates.reduce((a, b) => (b.score > a.score ? b : a));
      return { url: best.url, width: best.width, height: null };
    }

    // Lazy-loading libraries keep the real address in a data attribute.
    const lazy = img.dataset.src || img.dataset.original || img.dataset.lazySrc;
    const src = img.currentSrc || img.getAttribute('src');
    const url = !src || src.startsWith('data:') ? lazy : src;
    if (!url) return null;
    return { url, width: img.naturalWidth || null, height: img.naturalHeight || null };
  }

  /** Reports the page's @font-face rules, and stylesheets only the background can read. */
  function collectFonts() {
    const faces = [];
    const sheets = [];
    const loaded = [];
    const once = (key) => !seenFonts.has(key) && !!seenFonts.add(key);
    const base = (sheet) => sheet.href || sheet.ownerNode?.baseURI || document.baseURI;

    const readSheet = (sheet, depth) => {
      if (!sheet || depth > 5) return true;
      let rules;
      try {
        rules = sheet.cssRules;
      } catch { // another site's stylesheet: the page may use it but not read it
        if (/^https?:/i.test(sheet.href || '') && once(`sheet ${sheet.href}`)) sheets.push(sheet.href);
        return true;
      }
      if (!rules || scannedSheets.get(sheet) === rules.length) return true;
      const complete = readRules(rules, base(sheet), depth);
      if (complete) scannedSheets.set(sheet, rules.length);
      return complete;
    };
    const readRules = (rules, from, depth) => {
      let complete = true;
      for (const rule of rules) {
        if (rule instanceof CSSFontFaceRule) {
          const get = (p) => rule.style.getPropertyValue(p);
          // Fonts written into the stylesheet itself (data:) can be megabytes: leave them out.
          const src = get('src').replace(/url\(\s*["']?data:[^)]*\)/gi, 'none');
          if (!/url\(/i.test(src) || src.length > 8000) continue;
          const face = { family: get('font-family'), src, weight: get('font-weight'), style: get('font-style'), range: get('unicode-range').slice(0, 4000), base: from };
          if (once(`face ${JSON.stringify(face)}`)) faces.push(face);
        } else if (rule instanceof CSSImportRule) {
          if (!rule.styleSheet) complete = false; // still loading: read this sheet again later
          else complete = readSheet(rule.styleSheet, depth + 1) && complete;
        } else if (rule.cssRules?.length && !(rule instanceof CSSStyleRule)) { // @media, @supports, @layer
          complete = readRules(rule.cssRules, from, depth) && complete;
        }
      }
      return complete;
    };
    for (const sheet of [...document.styleSheets, ...(document.adoptedStyleSheets || [])]) readSheet(sheet, 0);

    // Which font files the browser really loaded (also ones that came from its cache).
    for (const e of performance.getEntriesByType('resource')) {
      let path;
      try { path = new URL(e.name).pathname; } catch { continue; }
      if ((FONT_EXT.test(path) || (e.initiatorType === 'css' && !IMAGE_EXT.test(path))) && once(`loaded ${e.name}`)) loaded.push(e.name);
    }

    if (!faces.length && !sheets.length && !loaded.length && !freshFonts) return;
    const fresh = freshFonts;
    freshFonts = false;
    try {
      chrome.runtime.sendMessage({ type: 'page-fonts', faces, sheets, loaded, fresh }).catch(() => {});
    } catch {} // the extension was reloaded; collect() stops the scanning
  }

  function collect() {
    collectFonts();
    const found = [];
    const add = (rawUrl, kind, label, extra = {}) => {
      if (!rawUrl) return;
      let url;
      try { url = new URL(rawUrl, location.href).href; } catch { return; }
      // blob: and data: URLs can't be fetched by the downloads API.
      // Keyed with the poster too, so a poster that shows up later is still reported.
      const key = extra.poster ? `${url}\n${extra.poster}` : url;
      if (!/^https?:/i.test(url) || seen.has(key)) return;
      seen.add(key);
      found.push({ url, kind, label: label || '', ...extra });
    };

    for (const el of document.querySelectorAll('audio, video')) {
      const kind = el.tagName === 'AUDIO' ? 'audio' : 'video';
      const label = labelFor(el);
      // A video's poster makes a good thumbnail in the popup.
      let poster = '';
      if (kind === 'video' && el.poster) {
        try { poster = new URL(el.poster, location.href).href; } catch {}
      }
      const extra = poster ? { poster } : {};
      const own = el.currentSrc || el.getAttribute('src');
      add(own, own && streamUrl(own) ? 'stream' : kind, label, extra);
      for (const s of el.querySelectorAll('source[src]')) {
        add(s.src, streamUrl(s.src) || MANIFEST_TYPE.test(s.type) ? 'stream' : kind, label, extra);
      }
    }
    let manifests = 0;
    const addManifest = (rawUrl, label) => {
      if (manifests >= MAX_MANIFESTS) return;
      manifests++;
      add(rawUrl, 'stream', label);
    };

    for (const img of document.images) {
      // Wait for it to load so tiny icons can be told apart (the load event rescans),
      // unless it's lazy and may never load, or srcset already says how big it is.
      const lazy = img.dataset.src || img.dataset.original || img.dataset.lazySrc;
      if (!img.complete && !lazy && !img.getAttribute('srcset')) continue;
      if (img.complete && img.naturalWidth &&
          img.naturalWidth < MIN_IMAGE_PX && img.naturalHeight < MIN_IMAGE_PX) continue;

      const label = labelFor(img);
      const best = bestImageSource(img);
      if (best) add(best.url, 'image', label, { width: best.width, height: best.height });

      // A thumbnail that links to an image file: the link is usually the original.
      const link = img.closest('a[href]');
      if (link && kindFromUrl(link.href) === 'image') add(link.href, 'image', label, { original: true });
    }

    for (const a of document.querySelectorAll('a[href]')) {
      const kind = kindFromUrl(a.href);
      if (kind) add(a.href, kind, (a.textContent || a.title || '').trim().slice(0, 160), kind === 'image' ? { original: true } : {});
    }

    // Players that only load a file when you press play often keep its address
    // in a custom attribute (e.g. data-mp3="…/sound.mp3") or in script data.
    // Audio and video only: script data is full of image addresses.
    for (const el of document.body ? document.body.querySelectorAll('*') : []) {
      for (const attr of el.attributes) {
        if (attr.name === 'src' || attr.name === 'href' || attr.name === 'srcset') continue; // handled above
        if (attr.value.length < 6) continue;
        const value = attr.value.replace(/\\u002F/gi, '/').replace(/\\\//g, '/'); // JSON-escaped slashes
        if (MANIFEST_HINT.test(value)) {
          for (const m of value.matchAll(MANIFEST_URL_IN_TEXT)) addManifest(m[0], nearbyLabel(el));
        }
        if (!MEDIA_HINT.test(value)) continue;
        for (const m of value.matchAll(MEDIA_URL_IN_TEXT)) {
          const kind = kindFromUrl(new URL(m[0], location.href).href);
          if (kind === 'audio' || kind === 'video') add(m[0], kind, nearbyLabel(el));
        }
      }
    }
    for (const script of document.querySelectorAll('script:not([src])')) {
      if (scannedScripts.has(script)) continue;
      scannedScripts.add(script);
      const text = script.textContent;
      if (!text || text.length > MAX_SCRIPT_CHARS) continue;
      const hasMedia = MEDIA_HINT.test(text);
      const hasManifest = MANIFEST_HINT.test(text);
      if (!hasMedia && !hasManifest) continue;
      const unescaped = text.replace(/\\u002F/gi, '/').replace(/\\\//g, '/'); // JSON-escaped slashes
      if (hasManifest) {
        for (const m of unescaped.matchAll(MANIFEST_URL_IN_TEXT)) addManifest(m[0], '');
      }
      if (!hasMedia) continue;
      for (const m of unescaped.matchAll(MEDIA_URL_IN_TEXT)) {
        let url;
        try { url = new URL(m[0], location.href).href; } catch { continue; }
        const kind = kindFromUrl(url);
        if (kind === 'audio' || kind === 'video') add(url, kind, '');
      }
    }

    // The page's share image is often a large, clean version.
    for (const meta of document.querySelectorAll('meta[property="og:image"], meta[name="twitter:image"]')) {
      add(meta.content, 'image', document.title.slice(0, 160));
    }

    if (!found.length) return;
    try {
      chrome.runtime.sendMessage({ type: 'page-media', items: found }).catch(() => {});
    } catch {
      // Extension was reloaded; this old content script is orphaned.
      observer.disconnect();
    }
  }

  let timer = null;
  function scheduleScan() {
    clearTimeout(timer);
    timer = setTimeout(collect, 400);
  }

  const observer = new MutationObserver(scheduleScan);
  observer.observe(document.documentElement, {
    childList: true,
    subtree: true,
    attributes: true,
    attributeFilter: ['src', 'href', 'srcset', 'data-src', 'poster'],
  });

  // Media and image events don't bubble, but capture on document sees them all.
  // Catches players that set .src from script, and images finishing loading.
  for (const ev of ['loadstart', 'play', 'load']) {
    document.addEventListener(ev, scheduleScan, true);
  }

  document.fonts?.addEventListener('loadingdone', scheduleScan);

  // ---------- page picker ----------
  // Started from the popup's wand: hover shows what SnapBox would take, a
  // click adds it to the list (ticked), Esc stops. Only reads the page.

  let picker = null;

  /** Media an element stands for: itself, its <picture>/<a>/player wrapper, a background image. */
  function mediaOf(el) {
    const out = [];
    let streamed = false;
    const push = (rawUrl, kind, label, extra = {}) => {
      if (!rawUrl) return;
      let url;
      try { url = new URL(rawUrl, location.href).href; } catch { return; }
      if (url.startsWith('blob:')) { streamed = true; return; }
      if (!/^https?:/i.test(url) || out.some((o) => o.url === url)) return;
      out.push({ url, kind, label: label || '', ...extra });
    };
    let streamedEl = null;
    const fromMediaEl = (m) => {
      const kind = m.tagName === 'AUDIO' ? 'audio' : 'video';
      if ((m.currentSrc || m.getAttribute('src') || '').startsWith('blob:')) streamedEl ||= m;
      let poster = '';
      if (kind === 'video' && m.poster) { try { poster = new URL(m.poster, location.href).href; } catch {} }
      const extra = poster ? { poster } : {};
      push(m.currentSrc || m.getAttribute('src'), kind, labelFor(m), extra);
      for (const s of m.querySelectorAll('source[src]')) push(s.src, kind, labelFor(m), extra);
    };
    const fromImg = (img) => {
      const best = bestImageSource(img);
      const link = img.closest('a[href]');
      if (link && kindFromUrl(link.href) === 'image') push(link.href, 'image', labelFor(img), { original: true });
      if (best) push(best.url, 'image', labelFor(img), { width: best.width, height: best.height });
    };
    const fromAttrs = (node) => {
      for (const attr of node.attributes || []) {
        if (attr.value.length < 6 || !MEDIA_HINT.test(attr.value)) continue;
        for (const m of attr.value.matchAll(MEDIA_URL_IN_TEXT)) {
          let url; try { url = new URL(m[0], location.href).href; } catch { continue; }
          const kind = kindFromUrl(url);
          if (kind) push(url, kind, nearbyLabel(node));
        }
      }
    };

    // The element, then up to five wrappers around it.
    for (let node = el, depth = 0; node && node.nodeType === 1 && depth < 6; node = node.parentElement, depth++) {
      if (node === document.body || node === document.documentElement) break;
      const tag = node.tagName;
      if (tag === 'VIDEO' || tag === 'AUDIO') fromMediaEl(node);
      else if (tag === 'IMG') fromImg(node);
      else if (tag === 'SOURCE' && node.parentElement) {
        if (node.parentElement.tagName === 'PICTURE') { const i = node.parentElement.querySelector('img'); if (i) fromImg(i); }
        else fromMediaEl(node.parentElement);
      } else if (tag === 'A' && kindFromUrl(node.href)) {
        push(node.href, kindFromUrl(node.href), (node.textContent || node.title || '').trim().slice(0, 160),
          kindFromUrl(node.href) === 'image' ? { original: true } : {});
      }
      fromAttrs(node);
      // A small box (card, player, figure) holding one or two media elements.
      if (!out.length && depth > 0) {
        const inside = node.querySelectorAll('video, audio, img');
        if (inside.length && inside.length <= 2) {
          for (const m of inside) (m.tagName === 'IMG' ? fromImg : fromMediaEl)(m);
        }
      }
      // A background picture.
      if (!out.length) {
        const bg = getComputedStyle(node).backgroundImage;
        const m = bg && bg !== 'none' && bg.match(/url\(["']?(.+?)["']?\)/);
        if (m && !m[1].startsWith('data:')) push(m[1], 'image', nearbyLabel(node));
      }
      if (out.length) return { items: out, box: node, streamed };
      if (streamedEl) {
        const matched = matchStreamed(streamedEl);
        if (matched.length) return { items: matched, box: streamedEl, streamed, matched: true };
      }
    }
    return { items: out, box: streamedEl || el, streamed };
  }

  // Streaming players (Pinterest, many news sites) feed the <video> from a
  // blob: address, but often SnapBox has already found the same video as a
  // whole file. Match it: by poster, or by an id shared with the poster or the
  // player's attributes (e.g. …/thumbnails/…/<hash>.jpg and …/720p/…/<hash>.mp4).
  let foundVideos = [];
  function refreshFoundVideos() {
    try {
      chrome.runtime.sendMessage({ type: 'pick-videos' })
        .then((list) => { if (Array.isArray(list)) foundVideos = list; }).catch(() => {});
    } catch {}
  }

  function idTokens(text) {
    const out = new Set();
    for (const raw of String(text || '').split(/\s+/)) {
      let path = raw;
      try { path = new URL(raw, location.href).pathname; } catch {}
      for (const t of path.match(/[A-Za-z0-9_-]{10,}/g) || []) {
        if (/\d/.test(t) && /[A-Za-z]/.test(t)) out.add(t.toLowerCase());
      }
    }
    return out;
  }

  function matchStreamed(video) {
    const videos = foundVideos;
    if (!videos.length) return [];
    let poster = '';
    try { poster = video.poster ? new URL(video.poster, location.href).href : ''; } catch {}
    const byPoster = poster && videos.filter((v) => v.poster === poster);
    if (byPoster?.length) return byPoster.map(asPick);

    // Ids from the poster and the player's attributes, a few levels up.
    const mine = new Set();
    for (let n = video, d = 0; n && n.nodeType === 1 && d < 5; n = n.parentElement, d++) {
      for (const a of n.attributes) if (!a.value.startsWith('blob:')) for (const t of idTokens(a.value)) mine.add(t);
      if (d > 0) for (const img of [...n.querySelectorAll('img')].slice(0, 3)) for (const t of idTokens(img.currentSrc || img.src)) mine.add(t);
    }
    let best = [], bestScore = 0;
    for (const v of videos) {
      let score = 0;
      for (const t of idTokens(v.url)) if (mine.has(t)) score++;
      if (score > bestScore) { best = [v]; bestScore = score; } else if (score && score === bestScore) best.push(v);
    }
    if (best.length) return best.map(asPick);
    // Only one video found on the whole page: that's the one.
    if (videos.length === 1) return videos.map(asPick);
    return [];
  }

  const asPick = (v) => ({ url: v.url, kind: 'video', label: v.label, ...(v.poster && { poster: v.poster }) });

  /** What's under the pointer, looking through overlays (play buttons, shields). */
  function mediaAt(x, y) {
    let first = null;
    for (const el of document.elementsFromPoint(x, y).slice(0, 8)) {
      if (el === picker?.host) continue;
      const found = mediaOf(el);
      if (found.items.length) return found;
      first ||= found;
    }
    return first || { items: [], box: null, streamed: false };
  }

  const KIND_WORD = { audio: 'Sound', video: 'Video', image: 'Image' };
  function describe(found) {
    if (found.items.length) {
      const it = found.items[0];
      let name = '';
      try { name = decodeURIComponent(new URL(it.url).pathname.split('/').pop() || ''); } catch {}
      const more = found.items.length > 1 ? ` +${found.items.length - 1}` : '';
      return `${KIND_WORD[it.kind]} · ${name.slice(0, 60) || it.label || 'file'}${more}${found.matched ? ' (the file behind this player)' : ''}`;
    }
    if (found.streamed) return 'Streamed video: SnapBox hasn\'t found its file. Let it play a moment, or check the Videos tab';
    return 'No sound, video or image here';
  }

  function startPicker() {
    if (picker) return;
    refreshFoundVideos();
    const videoTimer = setInterval(refreshFoundVideos, 1500); // new files turn up as players load
    const host = document.createElement('snapbox-picker');
    host.style.cssText = 'all:initial;position:fixed;inset:0;pointer-events:none;z-index:2147483647;';
    const root = host.attachShadow({ mode: 'closed' });
    root.innerHTML = `<style>
      .box{position:fixed;border:2px solid #9d97ff;background:rgb(157 151 255 / .16);border-radius:4px;box-shadow:0 0 0 1px rgb(0 0 0 / .35);transition:all .06s;display:none}
      .box.none{border-color:#8a8d98;background:rgb(138 141 152 / .12)}
      .tip{position:fixed;font:600 12px/1.3 system-ui,sans-serif;color:#fff;background:#16171c;border:1px solid #2c2e36;border-radius:6px;padding:4px 8px;max-width:340px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;display:none}
      .bar{position:fixed;top:12px;left:50%;transform:translateX(-50%);display:flex;white-space:nowrap;align-items:center;gap:10px;font:500 13px/1.3 system-ui,sans-serif;color:#fff;background:#16171c;border:1px solid #2c2e36;border-radius:999px;padding:7px 8px 7px 14px;box-shadow:0 8px 24px rgb(0 0 0 / .35);pointer-events:auto}
      .bar b{color:#9d97ff}
      .bar button{font:inherit;font-size:12px;color:#fff;background:#2c2e36;border:0;border-radius:999px;padding:4px 10px;cursor:pointer}
      .bar button:hover{background:#3a3d48}
      .toast{position:fixed;bottom:18px;left:50%;transform:translateX(-50%);font:500 13px/1.3 system-ui,sans-serif;color:#fff;background:#16171c;border:1px solid #2c2e36;border-radius:8px;padding:8px 14px;box-shadow:0 8px 24px rgb(0 0 0 / .35);display:none}
    </style><div class="box"></div><div class="tip"></div><div class="toast"></div>`;
    const box = root.querySelector('.box');
    const tip = root.querySelector('.tip');
    const toast = root.querySelector('.toast');
    if (window === window.top) {
      const bar = document.createElement('div');
      bar.className = 'bar';
      const text = document.createElement('span');
      text.innerHTML = '<b>SnapBox</b> Click a sound, video or image · Esc to stop';
      const cancel = document.createElement('button');
      cancel.textContent = 'Cancel';
      cancel.addEventListener('click', () => stopPicker(true));
      bar.append(text, cancel);
      root.append(bar);
    }
    (document.body || document.documentElement).append(host);

    let toastTimer = null;
    const say = (msg, ms = 2500) => {
      toast.textContent = msg;
      toast.style.display = 'block';
      clearTimeout(toastTimer);
      toastTimer = setTimeout(() => { toast.style.display = 'none'; }, ms);
    };
    const show = (x, y) => {
      const found = mediaAt(x, y);
      if (!found.box) { box.style.display = tip.style.display = 'none'; return; }
      const r = found.box.getBoundingClientRect();
      Object.assign(box.style, { display: 'block', left: `${r.left}px`, top: `${r.top}px`, width: `${r.width}px`, height: `${r.height}px` });
      box.classList.toggle('none', !found.items.length);
      tip.textContent = describe(found);
      tip.style.display = 'block';
      const ty = r.top > 30 ? r.top - 28 : Math.min(r.bottom + 6, innerHeight - 28);
      Object.assign(tip.style, { left: `${Math.max(4, Math.min(r.left, innerWidth - 350))}px`, top: `${ty}px` });
    };
    const ours = (e) => e.composedPath().includes(host);
    const onMove = (e) => { if (!ours(e)) show(e.clientX, e.clientY); };
    const block = (e) => {
      if (ours(e)) return;
      e.preventDefault();
      e.stopImmediatePropagation();
    };
    const onClick = (e) => {
      if (ours(e)) return;
      block(e);
      const found = mediaAt(e.clientX, e.clientY);
      if (!found.items.length) { say(describe(found)); return; }
      stopPicker(false);
      chrome.runtime.sendMessage({ type: 'picked', items: found.items }).then((res) => {
        if (res?.opened) return;
        // The popup couldn't be opened for you: say where to look.
        startToastOnly(`Picked ${found.items.length === 1 ? KIND_WORD[found.items[0].kind].toLowerCase() : `${found.items.length} files`}. Click the SnapBox icon to download it.`);
      }).catch(() => {});
    };
    const onKey = (e) => {
      if (e.key !== 'Escape') return;
      e.preventDefault();
      e.stopImmediatePropagation();
      stopPicker(true);
    };
    const onScroll = () => { box.style.display = tip.style.display = 'none'; };
    const listeners = [
      ['mousemove', onMove], ['click', onClick], ['pointerdown', block], ['mousedown', block],
      ['mouseup', block], ['pointerup', block], ['auxclick', block], ['contextmenu', block], ['keydown', onKey],
      ['scroll', onScroll],
    ];
    for (const [t, fn] of listeners) window.addEventListener(t, fn, true);
    const prevCursor = document.documentElement.style.cursor;
    document.documentElement.style.cursor = 'crosshair';
    picker = { host, listeners, prevCursor, videoTimer };
  }

  function stopPicker(tellOthers) {
    if (!picker) return;
    for (const [t, fn] of picker.listeners) window.removeEventListener(t, fn, true);
    clearInterval(picker.videoTimer);
    document.documentElement.style.cursor = picker.prevCursor;
    picker.host.remove();
    picker = null;
    if (tellOthers) chrome.runtime.sendMessage({ type: 'pick-cancel' }).catch(() => {});
  }

  /** A short note on the page after picking, when the popup couldn't open by itself. */
  function startToastOnly(msg) {
    if (window !== window.top) return;
    const host = document.createElement('snapbox-note');
    host.style.cssText = 'all:initial;position:fixed;inset:0;pointer-events:none;z-index:2147483647;';
    const root = host.attachShadow({ mode: 'closed' });
    const div = document.createElement('div');
    div.style.cssText = 'position:fixed;top:12px;right:16px;font:500 13px/1.35 system-ui,sans-serif;color:#fff;background:#16171c;border:1px solid #9d97ff;border-radius:8px;padding:9px 14px;box-shadow:0 8px 24px rgb(0 0 0 / .35);max-width:300px';
    div.textContent = msg;
    root.append(div);
    (document.body || document.documentElement).append(host);
    setTimeout(() => host.remove(), 6000);
  }

  chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
    if (sender.id !== chrome.runtime.id) return;
    if (msg?.type === 'pick-start') { startPicker(); sendResponse(true); return; }
    if (msg?.type === 'pick-stop') { stopPicker(false); return; }
    // Players that stream (YouTube and most big video sites) feed the <video>
    // from a blob: address in small pieces; there's no whole file to save.
    if (msg?.type === 'stream-info') {
      const players = [...document.querySelectorAll('video')];
      const streamed = [...document.querySelectorAll('video, audio')]
        .filter((el) => (el.currentSrc || el.src || '').startsWith('blob:')).length;
      sendResponse({ streamed, videos: players.length, host: location.hostname });
      return;
    }
    if (msg?.type === 'rescan') {
      seen = new Set();
      scannedScripts = new WeakSet();
      scannedSheets = new WeakMap();
      seenFonts = new Set();
      freshFonts = true;
      collect();
      sendResponse(true);
    }
  });

  collect();
})();
