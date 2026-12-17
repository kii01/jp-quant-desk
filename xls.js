/* 最小限の .xls（Excel 97-2003, BIFF8）読み取り。外部ライブラリなし。
 * JPX の「東証上場銘柄一覧」(data_j.xls) の1枚目のシートを2次元配列で返す。
 * 使い方: const rows = require('./xls.js').readFirstSheet(buffer)
 */
'use strict';

function cfbStream(buf, wanted) {
  const sig = buf.readUInt32LE(0) === 0xE011CFD0 && buf.readUInt32LE(4) === 0xE11AB1A1;
  if (!sig) throw new Error('xls ファイルではありません');
  const ssz = 1 << buf.readUInt16LE(30);
  const msz = 1 << buf.readUInt16LE(32);
  const nFat = buf.readUInt32LE(44);
  const dir0 = buf.readUInt32LE(48);
  const cutoff = buf.readUInt32LE(56);
  const miniFat0 = buf.readUInt32LE(60);
  let difat = buf.readUInt32LE(68);
  const nDifat = buf.readUInt32LE(72);
  const off = s => 512 + s * ssz;
  // FAT セクタの一覧
  const fatSecs = [];
  for (let i = 0; i < 109 && fatSecs.length < nFat; i++) fatSecs.push(buf.readUInt32LE(76 + 4 * i));
  for (let k = 0; k < nDifat && fatSecs.length < nFat; k++) {
    const o = off(difat), per = ssz / 4 - 1;
    for (let i = 0; i < per && fatSecs.length < nFat; i++) fatSecs.push(buf.readUInt32LE(o + 4 * i));
    difat = buf.readUInt32LE(o + 4 * per);
  }
  const fat = [];
  for (const s of fatSecs) { const o = off(s); for (let i = 0; i < ssz / 4; i++) fat.push(buf.readUInt32LE(o + 4 * i)); }
  const chain = (start, table) => { const out = []; let s = start, guard = 0; while (s < 0xFFFFFFFA && guard++ < 1e7) { out.push(s); s = table[s]; } return out; };
  const readChain = start => Buffer.concat(chain(start, fat).map(s => buf.subarray(off(s), off(s) + ssz)));
  // ディレクトリ
  const dir = readChain(dir0);
  const ents = [];
  for (let o = 0; o + 128 <= dir.length; o += 128) {
    const nlen = dir.readUInt16LE(o + 64);
    const name = dir.toString('utf16le', o, o + Math.max(0, nlen - 2));
    ents.push({ name, type: dir[o + 66], start: dir.readUInt32LE(o + 116), size: dir.readUInt32LE(o + 120) });
  }
  const e = ents.find(x => wanted.includes(x.name));
  if (!e) throw new Error('Workbook が見つかりません');
  if (e.size >= cutoff) return readChain(e.start).subarray(0, e.size);
  // 小さいストリームはミニストリームにある
  const root = ents[0];
  const mini = readChain(root.start);
  const mfat = [];
  if (miniFat0 < 0xFFFFFFFA) { const m = readChain(miniFat0); for (let i = 0; i < m.length / 4; i++) mfat.push(m.readUInt32LE(4 * i)); }
  return Buffer.concat(chain(e.start, mfat).map(s => mini.subarray(s * msz, s * msz + msz))).subarray(0, e.size);
}

function records(wb) {
  const out = [];
  for (let o = 0; o + 4 <= wb.length;) {
    const type = wb.readUInt16LE(o), len = wb.readUInt16LE(o + 2);
    out.push({ type, data: wb.subarray(o + 4, o + 4 + len) });
    o += 4 + len;
  }
  return out;
}

// SST（共有文字列）。CONTINUE をまたぐ文字列にも対応する。
function parseSST(chunks) {
  let ci = 0, p = 8; // 先頭8バイトは総数とユニーク数
  const cur = () => chunks[ci];
  const need = n => { if (p + n > cur().length) { ci++; p = 0; } };
  const u8 = () => { need(1); return cur()[p++]; };
  const u16 = () => { need(2); const v = cur().readUInt16LE(p); p += 2; return v; };
  const u32 = () => { need(4); const v = cur().readUInt32LE(p); p += 4; return v; };
  const skip = n => { while (n > 0) { const a = Math.min(n, cur().length - p); p += a; n -= a; if (n > 0) { ci++; p = 0; } } };
  const n = chunks[0].readUInt32LE(4);
  const out = [];
  for (let k = 0; k < n && ci < chunks.length; k++) {
    if (p >= cur().length) { ci++; p = 0; if (ci >= chunks.length) break; }
    const cch = u16(); let flags = u8();
    const rich = flags & 8 ? u16() : 0, ext = flags & 4 ? u32() : 0;
    let s = '', left = cch;
    while (left > 0) {
      if (p >= cur().length) { ci++; p = 0; flags = cur()[p++]; }
      const wide = flags & 1, bpc = wide ? 2 : 1;
      const avail = Math.floor((cur().length - p) / bpc), take = Math.min(left, avail);
      const b = cur().subarray(p, p + take * bpc);
      s += wide ? b.toString('utf16le') : b.toString('latin1');
      p += take * bpc; left -= take;
    }
    skip(rich * 4 + ext);
    out.push(s);
  }
  return out;
}

function rk(v) {
  let x;
  if (v & 2) x = v >> 2;
  else { const b = Buffer.alloc(8); b.writeUInt32LE(v & 0xFFFFFFFC, 4); x = b.readDoubleLE(0); }
  return v & 1 ? x / 100 : x;
}

function readFirstSheet(buf) {
  const wb = cfbStream(buf, ['Workbook', 'Book']);
  const recs = records(wb);
  let sst = [], bof = 0;
  const rows = [];
  const put = (r, c, v) => { (rows[r] = rows[r] || [])[c] = v; };
  for (let i = 0; i < recs.length; i++) {
    const { type, data } = recs[i];
    if (type === 0x0809) { bof++; continue; }
    if (type === 0x000A && bof >= 2) break;               // 1枚目のシートの終わり
    if (type === 0x00FC) {                                // SST
      const chunks = [data];
      while (recs[i + 1] && recs[i + 1].type === 0x003C) chunks.push(recs[++i].data);
      sst = parseSST(chunks);
      continue;
    }
    if (bof < 2) continue;
    const r = data.length >= 4 ? data.readUInt16LE(0) : 0, c = data.length >= 4 ? data.readUInt16LE(2) : 0;
    if (type === 0x00FD) put(r, c, sst[data.readUInt32LE(6)]);
    else if (type === 0x0203) put(r, c, data.readDoubleLE(6));
    else if (type === 0x027E) put(r, c, rk(data.readUInt32LE(6)));
    else if (type === 0x00BD) { const last = data.readUInt16LE(data.length - 2); for (let k = c, o = 4; k <= last; k++, o += 6) put(r, k, rk(data.readUInt32LE(o + 2))); }
    else if (type === 0x0204) { const cch = data.readUInt16LE(6), wide = data[8] & 1; put(r, c, wide ? data.toString('utf16le', 9, 9 + cch * 2) : data.toString('latin1', 9, 9 + cch)); }
  }
  return Array.from(rows, x => x || []);
}

/* ---------- xlsx（ZIP + XML）---------- */
const zlib = require('zlib');
function unzip(buf) {
  let e = buf.length - 22;
  while (e >= 0 && buf.readUInt32LE(e) !== 0x06054b50) e--;
  if (e < 0) throw new Error('ZIPの終わりが見つかりません');
  const n = buf.readUInt16LE(e + 10);
  let p = buf.readUInt32LE(e + 16);
  const files = {};
  for (let i = 0; i < n; i++) {
    if (buf.readUInt32LE(p) !== 0x02014b50) throw new Error('ZIPの目次が壊れています');
    const method = buf.readUInt16LE(p + 10), size = buf.readUInt32LE(p + 20);
    const nl = buf.readUInt16LE(p + 28), xl = buf.readUInt16LE(p + 30), cl = buf.readUInt16LE(p + 32), off = buf.readUInt32LE(p + 42);
    const name = buf.toString('utf8', p + 46, p + 46 + nl);
    files[name] = () => {
      const start = off + 30 + buf.readUInt16LE(off + 26) + buf.readUInt16LE(off + 28);
      const raw = buf.subarray(start, start + size);
      return (method === 8 ? zlib.inflateRawSync(raw) : raw).toString('utf8');
    };
    p += 46 + nl + xl + cl;
  }
  return files;
}
const unxml = s => s.replace(/&(#x[0-9a-f]+|#\d+|amp|lt|gt|quot|apos);/gi, (m, k) =>
  k[0] === '#' ? String.fromCodePoint(k[1] === 'x' || k[1] === 'X' ? parseInt(k.slice(2), 16) : +k.slice(1))
    : { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" }[k.toLowerCase()]);
const textOf = x => unxml((x.replace(/<rPh\b[\s\S]*?<\/rPh>/g, '').match(/<t\b[^>]*>[\s\S]*?<\/t>/g) || []).map(t => t.replace(/<[^>]+>/g, '')).join(''));
function readXlsx(buf) {
  const z = unzip(buf);
  const sst = z['xl/sharedStrings.xml'] ? (z['xl/sharedStrings.xml']().match(/<si\b[\s\S]*?<\/si>/g) || []).map(textOf) : [];
  let sheet = 'xl/worksheets/sheet1.xml';
  try {
    const rid = z['xl/workbook.xml']().match(/<sheet\b[^>]*\br:id="([^"]+)"/)[1];
    const rel = z['xl/_rels/workbook.xml.rels']().match(new RegExp('<Relationship\\b[^>]*Id="' + rid + '"[^>]*>'))[0];
    const t = rel.match(/Target="([^"]+)"/)[1];
    sheet = t.startsWith('/') ? t.slice(1) : 'xl/' + t;
  } catch (_) { /* 既定の sheet1 を使う */ }
  const xml = z[sheet]();
  const rows = [];
  const col = ref => { let c = 0; for (const ch of ref.match(/^[A-Z]+/)[0]) c = c * 26 + ch.charCodeAt(0) - 64; return c - 1; };
  for (const m of xml.matchAll(/<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g)) {
    const a = m[1], body = m[2] || '';
    const ref = (a.match(/\br="([A-Z]+)(\d+)"/) || []);
    if (!ref[1]) continue;
    const r = +ref[2] - 1, c = col(ref[1]);
    const t = (a.match(/\bt="([^"]+)"/) || [])[1];
    const v = (body.match(/<v>([\s\S]*?)<\/v>/) || [])[1];
    let val;
    if (t === 's') val = sst[+v];
    else if (t === 'inlineStr') val = textOf(body);
    else if (v == null) continue;
    else if (t === 'str' || t === 'e') val = unxml(v);
    else if (t === 'b') val = v === '1';
    else val = +v;
    (rows[r] = rows[r] || [])[c] = val;
  }
  return Array.from(rows, x => x || []);
}

function readSheet(buf) {
  return buf.readUInt32LE(0) === 0x04034b50 ? readXlsx(buf) : readFirstSheet(buf);
}

module.exports = { readFirstSheet, readXlsx, readSheet, unzip };
