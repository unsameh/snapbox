// SnapBox — turns web fonts (WOFF, WOFF2) into TTF or OTF files a computer can
// install. Loaded by the offscreen page; everything happens on this computer.
//
// Both formats are an ordinary font whose tables are compressed. WOFF packs
// each table with zlib. WOFF2 packs them all together with Brotli, and stores
// the glyph outlines in a tighter layout that has to be rebuilt.
// Spec: https://www.w3.org/TR/WOFF2/

const WOFF2_TAGS = ('cmap head hhea hmtx maxp name OS/2 post cvt  fpgm glyf loca prep CFF  VORG EBDT EBLC gasp hdmx kern LTSH PCLT ' +
  'VDMX vhea vmtx BASE GDEF GPOS GSUB EBSC JSTF MATH CBDT CBLC COLR CPAL SVG  sbix acnt avar bdat bloc bsln cvar fdsc feat fmtx ' +
  'fvar gvar hsty just lcar mort morx opbd prop trak Zapf Silf Glat Gloc Feat Sill').match(/.{4}(?: |$)/g).map((t) => t.slice(0, 4));
const MAX_FONT_BYTES = 150 * 1024 * 1024;

class FontReader {
  constructor(bytes) {
    this.bytes = bytes;
    this.view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    this.at = 0;
  }
  u8() { return this.view.getUint8(this.at++); }
  u16() { const v = this.view.getUint16(this.at); this.at += 2; return v; }
  i16() { const v = this.view.getInt16(this.at); this.at += 2; return v; }
  u32() { const v = this.view.getUint32(this.at); this.at += 4; return v; }
  tag() { return String.fromCharCode(...this.take(4)); }
  take(n) {
    if (n < 0 || this.at + n > this.bytes.length) throw new Error('the font file is damaged');
    this.at += n;
    return this.bytes.subarray(this.at - n, this.at);
  }
  /** UIntBase128 */
  base128() {
    let v = 0;
    for (let i = 0; i < 5; i++) {
      const b = this.u8();
      v = v * 128 + (b & 0x7f);
      if (!(b & 0x80)) return v;
    }
    throw new Error('the font file is damaged');
  }
  /** 255UInt16 */
  short255() {
    const c = this.u8();
    if (c === 253) return this.u16();
    if (c === 255) return 253 + this.u8();
    if (c === 254) return 506 + this.u8();
    return c;
  }
}

/** A growing big-endian byte buffer. */
class FontWriter {
  constructor(size = 1024) { this.bytes = new Uint8Array(size); this.at = 0; }
  room(n) {
    if (this.at + n <= this.bytes.length) return;
    const more = new Uint8Array(Math.max(this.bytes.length * 2, this.at + n));
    more.set(this.bytes);
    this.bytes = more;
  }
  u8(v) { this.room(1); this.bytes[this.at++] = v; }
  u16(v) { this.room(2); this.bytes[this.at++] = v >> 8; this.bytes[this.at++] = v; }
  put(b) { this.room(b.length); this.bytes.set(b, this.at); this.at += b.length; }
  pad4() { while (this.at % 4) this.u8(0); }
  done() { return this.bytes.slice(0, this.at); }
}

/**
 * The font as a computer can use it: { bytes, ext }. Fonts that already are
 * keep their bytes. `want` is 'ttf' or 'otf': a font with TrueType outlines may
 * carry either ending, but one with CFF outlines is always an OTF.
 */
async function fontForComputer(input, want = 'ttf') {
  const trueType = want === 'otf' ? 'otf' : 'ttf';
  const bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
  if (bytes.length < 12) throw new Error("it isn't a font file");
  const kind = String.fromCharCode(...bytes.subarray(0, 4));
  if (kind === 'OTTO') return { bytes, ext: 'otf' };
  if (kind === '\0\x01\0\0' || kind === 'true') return { bytes, ext: trueType };
  if (kind === 'ttcf') return { bytes, ext: 'ttc' };
  if (kind !== 'wOFF' && kind !== 'wOF2') throw new Error("it isn't a font file SnapBox knows");
  let font;
  try {
    font = kind === 'wOFF' ? await readWoff(bytes) : await readWoff2(bytes);
  } catch (e) {
    if (e instanceof RangeError) throw new Error('the font file is damaged');
    throw e;
  }
  return { bytes: buildFont(font.flavor, font.tables), ext: font.flavor === 0x4f54544f ? 'otf' : trueType };
}

async function readWoff(bytes) {
  const r = new FontReader(bytes);
  r.at = 4;
  const flavor = r.u32();
  r.at = 12;
  const count = r.u16();
  r.at = 44;
  const tables = new Map();
  let total = 0;
  for (let i = 0; i < count; i++) {
    const tag = r.tag();
    const offset = r.u32(), packed = r.u32(), size = r.u32();
    r.u32(); // checksum: worked out again when the font is built
    total += size;
    if (total > MAX_FONT_BYTES) throw new Error('the font is too big');
    const next = r.at;
    r.at = offset;
    let data = r.take(packed);
    r.at = next;
    if (packed < size) {
      const stream = new Blob([data]).stream().pipeThrough(new DecompressionStream('deflate'));
      try { data = new Uint8Array(await new Response(stream).arrayBuffer()); } catch { throw new Error('the font file is damaged'); }
    }
    if (data.length !== size) throw new Error('the font file is damaged');
    tables.set(tag, data);
  }
  return { flavor, tables };
}

async function readWoff2(bytes) {
  const r = new FontReader(bytes);
  r.at = 4;
  const flavor = r.u32();
  if (flavor === 0x74746366) throw new Error("font collections can't be converted");
  r.at = 12;
  const count = r.u16();
  r.at = 20;
  const packedSize = r.u32();
  r.at = 48;
  const list = [];
  let total = 0;
  for (let i = 0; i < count; i++) {
    const flags = r.u8();
    const tag = (flags & 63) === 63 ? r.tag() : WOFF2_TAGS[flags & 63];
    const version = flags >> 6;
    const size = r.base128();
    // For glyf and loca "0" means rebuilt and "3" plain; for every other table "0" means plain.
    const changed = tag === 'glyf' || tag === 'loca' ? version !== 3 : version !== 0;
    const stored = changed ? r.base128() : size;
    total += Math.max(size, stored);
    if (total > MAX_FONT_BYTES) throw new Error('the font is too big');
    list.push({ tag, changed, stored });
  }
  const { BrotliDecode } = await import('./vendor/brotli/decode.js');
  const packed = r.take(packedSize);
  let plain;
  try {
    plain = BrotliDecode(new Int8Array(packed.buffer, packed.byteOffset, packed.length));
  } catch { throw new Error('the font file is damaged'); }
  const data = new FontReader(new Uint8Array(plain.buffer, plain.byteOffset, plain.length));
  const tables = new Map();
  for (const t of list) { t.data = data.take(t.stored); tables.set(t.tag, t.data); }

  const changed = (tag) => list.find((t) => t.tag === tag)?.changed;
  let glyphs = null;
  if (changed('glyf')) {
    glyphs = rebuildGlyphs(tables.get('glyf'));
    tables.set('glyf', glyphs.glyf);
    tables.set('loca', glyphs.loca);
    const head = tables.get('head')?.slice();
    if (!head || head.length < 54) throw new Error('the font file is damaged');
    head[50] = 0;
    head[51] = glyphs.longLoca ? 1 : 0;
    tables.set('head', head);
  }
  if (changed('hmtx')) {
    if (!glyphs) throw new Error('the font file is damaged');
    const hhea = new FontReader(tables.get('hhea') || new Uint8Array(0));
    hhea.at = 34;
    tables.set('hmtx', rebuildWidths(tables.get('hmtx'), hhea.u16(), glyphs.xMins));
  }
  const odd = list.find((t) => t.changed && !['glyf', 'loca', 'hmtx'].includes(t.tag));
  if (odd) throw new Error(`its "${odd.tag.trim()}" data is stored in an unknown way`);
  return { flavor, tables };
}

/** WOFF2's split-up outlines back to a "glyf" and "loca" table. */
function rebuildGlyphs(bytes) {
  const r = new FontReader(bytes);
  r.u16();
  const options = r.u16();
  const count = r.u16();
  const longWanted = r.u16() === 1;
  const sizes = Array.from({ length: 7 }, () => r.u32());
  const [contours, pointCounts, flagBytes, coords, composites, boxes, instructions] = sizes.map((n) => new FontReader(r.take(n)));
  const overlap = options & 1 ? r.take((count + 7) >> 3) : null;
  const boxBits = boxes.take(((count + 31) >> 5) << 2);
  const bit = (bits, i) => (bits[i >> 3] >> (7 - (i & 7))) & 1;

  const out = new FontWriter(bytes.length * 2);
  const offsets = [0];
  const xMins = new Int16Array(count);
  for (let g = 0; g < count; g++) {
    const n = contours.i16();
    const boxed = bit(boxBits, g);
    if (n === 0) {
      if (boxed) throw new Error('the font file is damaged');
    } else {
      out.u16(n);
      if (n < 0) { // made of other glyphs
        if (!boxed) throw new Error('the font file is damaged');
        const box = boxes.take(8);
        xMins[g] = (box[0] << 8) | box[1];
        out.put(box);
        let flags, instructed = false;
        do {
          const from = composites.at;
          flags = composites.u16();
          instructed ||= !!(flags & 0x100);
          const size = 4 + (flags & 1 ? 4 : 2) + (flags & 8 ? 2 : flags & 0x40 ? 4 : flags & 0x80 ? 8 : 0);
          composites.at = from;
          out.put(composites.take(size));
        } while (flags & 0x20);
        if (instructed) {
          const len = coords.short255();
          out.u16(len);
          out.put(instructions.take(len));
        }
      } else {
        const ends = [];
        let points = 0;
        for (let c = 0; c < n; c++) { points += pointCounts.short255(); ends.push(points - 1); }
        const on = new Uint8Array(points), dx = new Int32Array(points), dy = new Int32Array(points);
        let x = 0, y = 0, xMin = Infinity, yMin = Infinity, xMax = -Infinity, yMax = -Infinity;
        for (let p = 0; p < points; p++) {
          const f = flagBytes.u8();
          on[p] = f >> 7 ? 0 : 1;
          readStep(f & 0x7f, coords, dx, dy, p);
          x += dx[p]; y += dy[p];
          if (x < xMin) xMin = x; if (x > xMax) xMax = x;
          if (y < yMin) yMin = y; if (y > yMax) yMax = y;
        }
        const len = coords.short255();
        if (boxed) {
          const box = boxes.take(8);
          xMins[g] = (box[0] << 8) | box[1];
          out.put(box);
        } else {
          if (!points) xMin = yMin = xMax = yMax = 0;
          xMins[g] = xMin;
          for (const v of [xMin, yMin, xMax, yMax]) out.u16(v);
        }
        for (const e of ends) out.u16(e);
        out.u16(len);
        out.put(instructions.take(len));
        writePoints(out, on, dx, dy, overlap ? bit(overlap, g) : 0);
      }
      out.pad4();
    }
    offsets.push(out.at);
  }

  const longLoca = longWanted || out.at > 0x1fffe;
  const loca = new FontWriter(offsets.length * 4);
  for (const o of offsets) { if (longLoca) { loca.u16(o >>> 16); loca.u16(o & 0xffff); } else loca.u16(o >> 1); }
  return { glyf: out.done(), loca: loca.done(), longLoca, xMins };
}

/** One point's distance from the last: WOFF2's "triplet" encoding. */
function readStep(f, r, dx, dy, p) {
  const sign = (s, v) => (s & 1 ? v : -v);
  if (f < 10) {
    dy[p] = sign(f, ((f & 14) << 7) + r.u8());
  } else if (f < 20) {
    dx[p] = sign(f, (((f - 10) & 14) << 7) + r.u8());
  } else if (f < 84) {
    const a = f - 20, b = r.u8();
    dx[p] = sign(f, 1 + (a & 0x30) + (b >> 4));
    dy[p] = sign(f >> 1, 1 + ((a & 0x0c) << 2) + (b & 0x0f));
  } else if (f < 120) {
    const a = f - 84;
    dx[p] = sign(f, 1 + (Math.floor(a / 12) << 8) + r.u8());
    dy[p] = sign(f >> 1, 1 + (((a % 12) >> 2) << 8) + r.u8());
  } else if (f < 124) {
    const a = r.u8(), b = r.u8(), c = r.u8();
    dx[p] = sign(f, (a << 4) + (b >> 4));
    dy[p] = sign(f >> 1, ((b & 0x0f) << 8) + c);
  } else {
    dx[p] = sign(f, r.u16());
    dy[p] = sign(f >> 1, r.u16());
  }
}

/** Points in the "glyf" layout: flags (repeats counted), then x steps, then y steps. */
function writePoints(out, on, dx, dy, overlap) {
  const flags = new Uint8Array(on.length);
  for (let p = 0; p < on.length; p++) {
    let f = on[p] | (p === 0 && overlap ? 0x40 : 0);
    if (dx[p] === 0) f |= 0x10; else if (Math.abs(dx[p]) < 256) f |= dx[p] > 0 ? 0x12 : 0x02;
    if (dy[p] === 0) f |= 0x20; else if (Math.abs(dy[p]) < 256) f |= dy[p] > 0 ? 0x24 : 0x04;
    flags[p] = f;
  }
  for (let p = 0; p < flags.length;) {
    let same = 0;
    while (same < 255 && p + same + 1 < flags.length && flags[p + same + 1] === flags[p]) same++;
    if (same) { out.u8(flags[p] | 8); out.u8(same); } else out.u8(flags[p]);
    p += same + 1;
  }
  for (const steps of [dx, dy]) {
    for (const v of steps) {
      if (v === 0) continue;
      if (Math.abs(v) < 256) out.u8(Math.abs(v)); else out.u16(v);
    }
  }
}

/** An "hmtx" table whose left bearings were left out because the outlines give them. */
function rebuildWidths(bytes, wide, xMins) {
  const r = new FontReader(bytes);
  const flags = r.u8();
  const count = xMins.length;
  if (!wide || wide > count) throw new Error('the font file is damaged');
  const widths = Array.from({ length: wide }, () => r.u16());
  const bearing = new Int16Array(count);
  for (let g = 0; g < wide; g++) bearing[g] = flags & 1 ? xMins[g] : r.i16();
  for (let g = wide; g < count; g++) bearing[g] = flags & 2 ? xMins[g] : r.i16();
  const out = new FontWriter(count * 4);
  for (let g = 0; g < count; g++) { if (g < wide) out.u16(widths[g]); out.u16(bearing[g]); }
  return out.done();
}

function fontChecksum(bytes) {
  let sum = 0;
  const whole = bytes.length & ~3;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  for (let i = 0; i < whole; i += 4) sum = (sum + view.getUint32(i)) >>> 0;
  let last = 0;
  for (let i = whole; i < whole + 4; i++) last = last * 256 + (i < bytes.length ? bytes[i] : 0);
  return (sum + last) >>> 0;
}

/** An ordinary font file from its tables. */
function buildFont(flavor, tables) {
  const names = [...tables.keys()].sort((a, b) => (a < b ? -1 : 1));
  const n = names.length;
  if (!n || !tables.has('head') || tables.get('head').length < 12) throw new Error('the font file is damaged');
  tables.set('head', tables.get('head').slice());
  tables.get('head').fill(0, 8, 12); // the whole file's checksum goes here at the end
  let size = 12 + 16 * n;
  for (const t of names) size += (tables.get(t).length + 3) & ~3;
  const out = new Uint8Array(size);
  const view = new DataView(out.buffer);
  const log = Math.floor(Math.log2(n));
  view.setUint32(0, flavor);
  view.setUint16(4, n);
  view.setUint16(6, 16 << log);
  view.setUint16(8, log);
  view.setUint16(10, n * 16 - (16 << log));
  let at = 12 + 16 * n;
  let headAt = 0;
  names.forEach((tag, i) => {
    const data = tables.get(tag);
    const entry = 12 + 16 * i;
    for (let c = 0; c < 4; c++) out[entry + c] = tag.charCodeAt(c);
    view.setUint32(entry + 4, fontChecksum(data));
    view.setUint32(entry + 8, at);
    view.setUint32(entry + 12, data.length);
    out.set(data, at);
    if (tag === 'head') headAt = at;
    at += (data.length + 3) & ~3;
  });
  view.setUint32(headAt + 8, (0xb1b0afba - fontChecksum(out)) >>> 0);
  return out;
}
