// SnapBox — content script.
// Scans the page for <audio>, <video>, <source>, images and links to media
// files, and reports them to the background worker. Rescans when the page
// changes. For images it reports the largest version the page offers.

(() => {
  if (window.__mediaFetcherLoaded) return;
  window.__mediaFetcherLoaded = true;

  const AUDIO_EXT = /\.(mp3|m4a|aac|wav|ogg|oga|opus|flac|weba)$/i;
  const VIDEO_EXT = /\.(mp4|m4v|webm|mov|mkv|ogv|avi)$/i;
  const IMAGE_EXT = /\.(jpe?g|png|gif|webp|avif|bmp|svg|tiff?|heic)$/i;
  const MIN_IMAGE_PX = 64; // smaller than this on both sides: icon or tracking pixel

  let seen = new Set();
  let scannedScripts = new WeakSet(); // inline scripts are read once each

  // An audio/video address inside attribute values or script data:
  // absolute (https://…) or site-relative (/…), ending in a media extension.
  const MEDIA_URL_IN_TEXT =
    /(?:https?:\/\/|\/)[^\s"'<>()\\]+?\.(?:mp3|m4a|aac|wav|ogg|oga|opus|flac|weba|mp4|m4v|webm|mov|mkv|ogv)(?:\?[^\s"'<>()\\,;]*)?(?=$|[\s"'<>()\\,;])/gi;
  const MEDIA_HINT = /\.(?:mp3|m4a|aac|wav|ogg|oga|opus|flac|weba|mp4|m4v|webm|mov|mkv|ogv)/i;
  const MAX_SCRIPT_CHARS = 2_000_000;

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
      if (AUDIO_EXT.test(path)) return 'audio';
      if (VIDEO_EXT.test(path)) return 'video';
      if (IMAGE_EXT.test(path)) return 'image';
    } catch {}
    return null;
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

  function collect() {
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
      add(el.currentSrc || el.getAttribute('src'), kind, label, extra);
      for (const s of el.querySelectorAll('source[src]')) add(s.src, kind, label, extra);
    }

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
        const value = attr.value;
        if (value.length < 6 || !MEDIA_HINT.test(value)) continue;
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
      if (!text || text.length > MAX_SCRIPT_CHARS || !MEDIA_HINT.test(text)) continue;
      const unescaped = text.replace(/\\u002F/gi, '/').replace(/\\\//g, '/'); // JSON-escaped slashes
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

  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    // Players that stream (YouTube and most big video sites) feed the <video>
    // from a blob: address in small pieces; there's no whole file to save.
    if (msg?.type === 'stream-info') {
      const streamed = [...document.querySelectorAll('video, audio')]
        .filter((el) => (el.currentSrc || el.src || '').startsWith('blob:')).length;
      sendResponse({ streamed, host: location.hostname });
      return;
    }
    if (msg?.type === 'rescan') {
      seen = new Set();
      scannedScripts = new WeakSet();
      collect();
      sendResponse(true);
    }
  });

  collect();
})();
