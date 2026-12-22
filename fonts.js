// SnapBox — reads web fonts out of stylesheets (loaded by background.js).
// Works on text, because a service worker has no CSS parser of its own.

const FONT_EXT_SET = new Set(['woff2', 'woff', 'ttf', 'otf', 'ttc']);
const FONT_FORMATS = {
  woff2: 'woff2', 'woff2-variations': 'woff2', woff: 'woff', 'woff-variations': 'woff',
  truetype: 'ttf', 'truetype-variations': 'ttf', opentype: 'otf', 'opentype-variations': 'otf', collection: 'ttc',
};
const FONT_MIMES = {
  'font/woff2': 'woff2', 'application/font-woff2': 'woff2', 'application/x-font-woff2': 'woff2',
  'font/woff': 'woff', 'application/font-woff': 'woff', 'application/x-font-woff': 'woff',
  'font/ttf': 'ttf', 'application/x-font-ttf': 'ttf', 'application/x-font-truetype': 'ttf',
  'font/otf': 'otf', 'application/x-font-opentype': 'otf', 'font/collection': 'ttc',
};

// Subscription services that license fonts per website: their files aren't listed.
const PROTECTED_FONT_HOSTS = /(^|\.)(typekit\.net|typekit\.com|fonts\.net|typography\.com|typenetwork\.com)$/i;

function protectedFont(url) {
  try { return PROTECTED_FONT_HOSTS.test(new URL(url).hostname); } catch { return true; }
}

const unquote = (s) => String(s || '').trim().replace(/^(["'])([\s\S]*)\1$/, '$2')
  .replace(/\\([0-9a-f]{1,6})\s?/gi, (_, h) => { const n = parseInt(h, 16); return n && n <= 0x10ffff ? String.fromCodePoint(n) : ''; })
  .replace(/\\(.)/g, '$1').trim();

/** Splits on a separator, but not inside quotes or parentheses (data: URLs hold both ; and ,). */
function splitCss(text, sep) {
  const out = [];
  let from = 0, depth = 0, quote = '';
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === '\\') { i++; continue; }
    if (quote) { if (c === quote) quote = ''; continue; }
    if (c === '"' || c === "'") quote = c;
    else if (c === '(') depth++;
    else if (c === ')') depth = Math.max(0, depth - 1);
    else if (c === sep && !depth) { out.push(text.slice(from, i)); from = i + 1; }
  }
  out.push(text.slice(from));
  return out;
}

/** The font files in a "src" value: [{ url, ext }]. Leaves out local(), data:, EOT and SVG fonts. */
function fontSources(src, base) {
  const out = [];
  for (const part of splitCss(src || '', ',')) {
    const m = part.match(/url\(\s*(?:"([^"]*)"|'([^']*)'|([^)]*))\s*\)/i);
    const raw = m && (m[1] ?? m[2] ?? m[3] ?? '').trim();
    if (!raw) continue;
    let u;
    try { u = new URL(raw, base); } catch { continue; }
    if (!/^https?:$/.test(u.protocol)) continue;
    u.hash = '';
    const format = part.match(/format\(\s*["']?([\w-]+)/i)?.[1]?.toLowerCase();
    const pathExt = (u.pathname.match(/\.([a-z0-9]+)$/i) || [])[1]?.toLowerCase();
    const ext = FONT_EXT_SET.has(pathExt) ? pathExt : FONT_FORMATS[format];
    if (!ext || pathExt === 'eot' || pathExt === 'svg' || protectedFont(u.href)) continue;
    if (!out.some((o) => o.url === u.href)) out.push({ url: u.href, ext });
  }
  return out;
}

const SUBSETS = [ // a character each alphabet's file has, most telling first
  ['latin', 0x41], ['cyrillic', 0x430], ['cyrillic-ext', 0x460], ['greek', 0x3b1], ['greek-ext', 0x1f00],
  ['vietnamese', 0x1ea0], ['latin-ext', 0x100], ['arabic', 0x627], ['hebrew', 0x5d0], ['devanagari', 0x905],
  ['thai', 0xe01], ['korean', 0xac00], ['japanese', 0x3042],
];

/** The alphabet a unicode-range covers, e.g. "latin" ('' when there's no range). */
function fontSubset(range) {
  const parts = String(range || '').split(',').map((p) => p.trim().replace(/^u\+/i, '')).filter(Boolean).map((p) => {
    const [a, b] = p.split('-');
    return [parseInt(a.replace(/\?/g, '0'), 16), parseInt((b || a).replace(/\?/g, 'F'), 16)];
  });
  if (!parts.length || parts.some(([a, b]) => a === 0 && b >= 0x10ffff)) return '';
  const has = (c) => parts.some(([a, b]) => c >= a && c <= b);
  return SUBSETS.find(([, c]) => has(c))?.[0] || 'other characters';
}

/** One font face as SnapBox lists it, from its raw @font-face values. */
function fontFace({ family, weight, style, range }) {
  const w = String(weight || '').trim().toLowerCase().replace(/\bnormal\b/g, '400').replace(/\bbold\b/g, '700');
  return {
    family: unquote(family).slice(0, 120),
    weight: /^\d{1,4}(\s+\d{1,4})?$/.test(w) ? w.replace(/\s+/, ' ') : '400',
    style: /italic/i.test(style || '') ? 'italic' : /oblique/i.test(style || '') ? 'oblique' : 'normal',
    subset: fontSubset(range),
  };
}

/** Raw @font-face values and @import addresses in a stylesheet's text. */
function readStylesheet(css) {
  const text = css.replace(/\/\*[\s\S]*?\*\//g, '');
  const faces = [];
  for (const [, body] of text.matchAll(/@font-face\s*\{([^}]*)\}/gi)) {
    const d = {};
    for (const decl of splitCss(body, ';')) {
      const at = decl.indexOf(':');
      if (at < 0) continue;
      const name = decl.slice(0, at).trim().toLowerCase();
      const value = decl.slice(at + 1).trim();
      if (name === 'src') d.src = d.src ? `${d.src},${value}` : value; // the old "EOT first" pattern has two
      else d[name] = value;
    }
    if (d.src && d['font-family']) {
      faces.push({ family: d['font-family'], src: d.src, weight: d['font-weight'], style: d['font-style'], range: d['unicode-range'] });
    }
  }
  const imports = [...text.matchAll(/@import\s+(?:url\(\s*)?(?:"([^"]+)"|'([^']+)'|([^"')\s;]+))/gi)]
    .map((m) => m[1] || m[2] || m[3]);
  return { faces, imports };
}
