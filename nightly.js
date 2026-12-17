#!/usr/bin/env node
/* 毎晩の検証（Node 18 以上・外部ライブラリなし・AI は呼ばない）
 * 1. JPX の上場銘柄一覧から東証プライムの銘柄と業種を取る
 * 2. Yahoo Finance から日足（調整後終値つき）を取る。前回分はキャッシュし、差分だけ取る
 * 3. engine.js の4戦略を研究ルール通りに検証し、合格した戦略を合わせる
 * 4. site/results.json と site/journal.json を書く（スマホの画面はこれを読むだけ）
 *
 * node nightly.js --inbox inbox   本番（iPhoneのショートカットがYahooから取って inbox/ に置いた株価を取り込む）
 * node nightly.js                 Yahoo から直接取る（家の回線などYahooに断られない場所で動かすとき）
 * node nightly.js --limit 50      銘柄を50に絞って試す
 * node nightly.js --synthetic     ネットを使わず作り物のデータで画面確認用の結果を作る（サンプル表示）
 */
'use strict';
const fs = require('fs'), path = require('path'), zlib = require('zlib');
require('./engine.js');
const E = globalThis.QDesk;
const { readSheet, unzip } = require('./xls.js');

const args = process.argv.slice(2);
const opt = k => { const i = args.indexOf('--' + k); return i < 0 ? null : (args[i + 1] && !args[i + 1].startsWith('--') ? args[i + 1] : true); };
const ROOT = __dirname;
const CACHE = path.resolve(opt('cache') || path.join(ROOT, 'data'));
const OUT = path.resolve(opt('out') || path.join(ROOT, 'site'));
const LIMIT = +opt('limit') || 0;
const GAP_MS = 1500;
const INBOX = opt('inbox');
const BACKFILL = 40;   // iPhoneが1回に過去の分（2005年から）を取る銘柄の数
const FRESH_MS = 6 * 3600e3;   // これより最近に届いた銘柄は、次の回では取り直さない
const SYNTH = !!opt('synthetic');
const START = '2005-01-01';
const JPX_PAGE = 'https://www.jpx.co.jp/markets/statistics-equities/misc/01.html';
const JPX_URL = 'https://www.jpx.co.jp/markets/statistics-equities/misc/tvdivq0000001vg2-att/data_j.xlsx';
const BENCH = '1306';
const SECTOR_ETF = { 1617: '食品', 1618: 'エネルギー資源', 1619: '建設・資材', 1620: '素材・化学', 1621: '医薬品', 1622: '自動車・輸送機',
  1623: '鉄鋼・非鉄', 1624: '機械', 1625: '電機・精密', 1626: '情報通信・サービスその他', 1627: '電力・ガス', 1628: '運輸・物流',
  1629: '商社・卸売', 1630: '小売', 1631: '銀行', 1632: '金融（除く銀行）', 1633: '不動産' };
const UA = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36';
const sleep = ms => new Promise(r => setTimeout(r, ms));
const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);

/* ---------- 1. 銘柄一覧 ---------- */
async function primeUniverse() {
  const file = path.join(CACHE, 'universe.json');
  try {
    // 一覧ファイルの場所（xls / xlsx）は変わることがあるので、案内ページから探す
    let url = JPX_URL;
    try {
      const page = await fetch(JPX_PAGE, { headers: { 'User-Agent': UA } });
      const m = page.ok && (await page.text()).match(/href="([^"]*data_j\.xlsx?)"/);
      if (m) url = new URL(m[1], JPX_PAGE).href;
    } catch (_) { /* 既定の場所を使う */ }
    const res = await fetch(url, { headers: { 'User-Agent': UA } });
    if (!res.ok) throw new Error('HTTP ' + res.status + '（' + url + '）');
    const rows = readSheet(Buffer.from(await res.arrayBuffer()));
    const h = rows[0].map(String);
    const ix = k => h.findIndex(x => x.includes(k));
    const iCode = ix('コード'), iName = ix('銘柄名'), iMkt = ix('市場'), i17 = h.findIndex(x => x.startsWith('17業種コード'));
    const list = [];
    for (const r of rows.slice(1)) {
      if (!String(r[iMkt] || '').startsWith('プライム')) continue;
      const code = String(r[iCode]).replace(/\.0$/, '');
      const s17 = parseInt(r[i17], 10);
      list.push({ code, name: String(r[iName] || code), hedge: s17 >= 1 && s17 <= 17 ? String(1616 + s17) : BENCH });
    }
    if (list.length < 500) throw new Error('プライム銘柄が少なすぎます（' + list.length + '）');
    fs.mkdirSync(CACHE, { recursive: true });
    fs.writeFileSync(file, JSON.stringify({ asOf: String(rows[1][0] || ''), list }));
    log('JPX一覧', list.length, '銘柄');
    return { asOf: String(rows[1][0] || ''), list };
  } catch (e) {
    if (fs.existsSync(file)) { log('JPX一覧の取得に失敗、前回分を使う:', e.message); return JSON.parse(fs.readFileSync(file, 'utf8')); }
    throw new Error('東証プライムの銘柄一覧が取れませんでした: ' + e.message);
  }
}

/* ---------- 2. Yahoo の日足 ---------- */
const unix = d => Math.floor(Date.parse(d + 'T00:00:00Z') / 1000);
// Yahoo はクッキーと crumb がないと 401/429 を返すことがあるので、先にもらっておく
let session = null, errShown = 0;
async function yahooSession(force) {
  if (session && !force) return session;
  let cookie = '';
  for (const u of ['https://fc.yahoo.com/', 'https://finance.yahoo.com/']) {
    try {
      const r = await fetch(u, { headers: { 'User-Agent': UA }, redirect: 'manual' });
      const sc = typeof r.headers.getSetCookie === 'function' ? r.headers.getSetCookie() : [];
      cookie = sc.map(c => c.split(';')[0]).filter(Boolean).join('; ');
      if (cookie) break;
    } catch (_) { /* 次を試す */ }
  }
  let crumb = '';
  try {
    const r = await fetch('https://query1.finance.yahoo.com/v1/test/getcrumb', { headers: { 'User-Agent': UA, Cookie: cookie } });
    const t = (await r.text()).trim();
    if (r.ok && t && t.length < 40 && !t.includes('<')) crumb = t;
  } catch (_) { /* crumb なしで続ける */ }
  session = { cookie, crumb };
  log('Yahooのセッション', cookie ? 'クッキーあり' : 'クッキーなし', crumb ? 'crumbあり' : 'crumbなし');
  return session;
}
async function yahoo(code, fromDate) {
  const sym = code + '.T';
  let last;
  for (let attempt = 0; attempt < 5; attempt++) {
    const host = attempt % 2 ? 'query2' : 'query1';
    try {
      const ss = await yahooSession(false);
      const q = `?period1=${unix(fromDate)}&period2=${Math.floor(Date.now() / 1000) + 86400}&interval=1d&events=div%2Csplit&includeAdjustedClose=true` + (ss.crumb ? '&crumb=' + encodeURIComponent(ss.crumb) : '');
      const headers = { 'User-Agent': UA, Accept: 'application/json' };
      if (ss.cookie) headers.Cookie = ss.cookie;
      const res = await fetch(`https://${host}.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(sym)}${q}`, { headers });
      if (res.status === 404) return null;
      if (!res.ok) {
        const body = (await res.text().catch(() => '')).replace(/\s+/g, ' ').slice(0, 160);
        if (errShown++ < 6) log('Yahooのエラー', sym, host, res.status, body);
        if (res.status === 401 || res.status === 403 || res.status === 429) await yahooSession(true);
        throw new Error('HTTP ' + res.status);
      }
      const s = parseChart(await res.json());
      if (!s) return { d: [], o: [], h: [], l: [], c: [], a: [], v: [] };
      return s;
    } catch (e) { last = e; await sleep(/429/.test(e.message) ? 30000 * (attempt + 1) : 1500 * 2 ** attempt); }
  }
  throw last;
}
const same = (x, y) => Math.abs(x / y - 1) < 2e-4;
async function prices(code) {
  const file = path.join(CACHE, 'prices', code + '.json.gz');
  let old = null;
  if (fs.existsSync(file)) try { old = JSON.parse(zlib.gunzipSync(fs.readFileSync(file))); } catch (_) { old = null; }
  let s;
  if (old && old.d.length) {
    const lastD = old.d[old.d.length - 1];
    const from = new Date(Date.parse(lastD) - 14 * 864e5).toISOString().slice(0, 10);
    const nw = await yahoo(code, from);
    if (!nw) return old;
    // 重なった日の終値・調整後終値が前回と違えば（分割・配当で調整し直された）全部取り直す
    const at = new Map(old.d.map((d, i) => [d, i]));
    const ov = nw.d.map((d, k) => [at.get(d), k]).filter(x => x[0] != null);
    const ok = ov.length > 0 && ov.every(([i, k]) => same(old.c[i], nw.c[k]) && same(old.a[i], nw.a[k]));
    if (ok) {
      s = old;
      nw.d.forEach((d, k) => { if (d > lastD) for (const f of ['d', 'o', 'h', 'l', 'c', 'a', 'v']) s[f].push(nw[f][k]); });
    } else s = await yahoo(code, START);
  } else s = await yahoo(code, START);
  if (!s) return null;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, zlib.gzipSync(JSON.stringify(s)));
  return s;
}
async function fetchAll(codes) {
  const out = {}, failed = [];
  let i = 0, done = 0;
  const worker = async () => {
    while (i < codes.length) {
      const code = codes[i++];
      try { const s = await prices(code); if (s && s.d.length) out[code] = s; else failed.push(code); }
      catch (e) { failed.push(code); if (failed.length <= 3) log('株価の取得に失敗', code, e.message); }
      if (++done % 100 === 0) log('株価', done, '/', codes.length, '失敗', failed.length);
      // 最初の10銘柄がすべて失敗したら、Yahoo に止められているので早めにやめる
      if (done >= Math.min(10, codes.length) && Object.keys(out).length === 0) throw new Error('Yahooから株価を1つも取れませんでした（最初の' + done + '銘柄）');
      await sleep(GAP_MS);
    }
  };
  // Yahoo の負担にならないよう、1銘柄ずつ間を空けて取る
  await worker();
  return { out, failed };
}


/* ---------- Yahoo の返事（chart）を日足に直す ---------- */
function parseChart(j) {
  const r = j && j.chart && j.chart.result && j.chart.result[0];
  if (!r || !r.timestamp || !r.indicators) return null;
  const off = (r.meta && r.meta.gmtoffset) || 32400;
  const qt = r.indicators.quote[0], adj = (r.indicators.adjclose && r.indicators.adjclose[0].adjclose) || qt.close;
  // 値の数が日付の数と合わないものは、途中で値が抜けているので使わない
  const n = r.timestamp.length;
  if (!qt || !qt.close || qt.close.length !== n || adj.length !== n) return null;
  const s = { d: [], o: [], h: [], l: [], c: [], a: [], v: [] };
  r.timestamp.forEach((ts, i) => {
    const c = qt.close[i]; if (c == null || !(c > 0)) return;
    const d = new Date((ts + off) * 1000).toISOString().slice(0, 10);
    if (s.d.length && s.d[s.d.length - 1] === d) return;
    s.d.push(d); s.c.push(c); s.a.push(adj[i] > 0 ? adj[i] : c);
    s.o.push(qt.open[i] > 0 ? qt.open[i] : c); s.h.push(qt.high[i] > 0 ? qt.high[i] : c); s.l.push(qt.low[i] > 0 ? qt.low[i] : c); s.v.push(qt.volume[i] || 0);
  });
  // 2005年から（上場が後ならその日から）全部そろっているか
  const ftd = r.meta && r.meta.firstTradeDate ? new Date((r.meta.firstTradeDate + off) * 1000).toISOString().slice(0, 10) : null;
  const plus = (d, n) => new Date(Date.parse(d) + n * 864e5).toISOString().slice(0, 10);
  s.full = s.d.length > 0 && (s.d[0] <= plus(START, 15) || (ftd != null && s.d[0] <= plus(ftd < START ? START : ftd, 15)));
  s.sym = r.meta && r.meta.symbol;
  return s;
}

/* ---------- iPhone から届いた株価を取り込む ---------- */
const cacheFile = code => path.join(CACHE, 'prices', code + '.json.gz');
function loadCache(code) {
  const f = cacheFile(code);
  if (!fs.existsSync(f)) return null;
  try { return JSON.parse(zlib.gunzipSync(fs.readFileSync(f))); } catch (_) { return null; }
}
function saveCache(code, s) {
  fs.mkdirSync(path.dirname(cacheFile(code)), { recursive: true });
  fs.writeFileSync(cacheFile(code), zlib.gzipSync(JSON.stringify(s)));
}
// 前回分 old に新しい分 nw をつなぐ。重なった最初の日の比で、配当・分割による調整を前回分全体にかけ直す
function stitch(old, nw) {
  const at = new Map(old.d.map((d, i) => [d, i]));
  const k = nw.d.findIndex(d => at.has(d));
  if (k < 0) return null;                       // 重なりがない（間が空きすぎ）
  const i = at.get(nw.d[k]);
  const ra = nw.a[k] / old.a[i], rc = nw.c[k] / old.c[i];
  const s = { d: [], o: [], h: [], l: [], c: [], a: [], v: [], full: old.full };
  for (let j = 0; j < i; j++) {
    s.d.push(old.d[j]); s.a.push(old.a[j] * ra); s.c.push(old.c[j] * rc);
    s.o.push(old.o[j] * rc); s.h.push(old.h[j] * rc); s.l.push(old.l[j] * rc); s.v.push(old.v[j] / rc);
  }
  for (let j = k; j < nw.d.length; j++) for (const f of ['d', 'o', 'h', 'l', 'c', 'a', 'v']) s[f].push(nw[f][j]);
  return s;
}
function readInbox(dir) {
  const texts = [];
  if (!fs.existsSync(dir)) return texts;
  for (const name of fs.readdirSync(dir)) {
    const buf = fs.readFileSync(path.join(dir, name));
    if (buf.length >= 4 && buf.readUInt32LE(0) === 0x04034b50) {
      const z = unzip(buf);
      for (const [n, get] of Object.entries(z)) if (!n.endsWith('/') && !n.startsWith('__MACOSX')) texts.push(get());
    } else texts.push(buf.toString('utf8'));
  }
  return texts;
}
function takeInbox(dir) {
  const texts = readInbox(dir);
  let ok = 0, bad = 0, shown = 0;
  for (const t of texts) {
    for (const chunk of t.split('###')) {
      const c = chunk.trim(); if (!c) continue;
      let j; try { j = JSON.parse(c); } catch (_) { j = null; }
      const nw = j && parseChart(j);
      if (!nw || !nw.sym || !nw.d.length) {
        bad++;
        if (shown++ < 3) log('読めなかった返事', c.replace(/\s+/g, ' ').slice(0, 200));
        continue;
      }
      const code = nw.sym.replace(/\.T$/, '');
      const old = loadCache(code);
      let s;
      if (!old || (!old.full && nw.full)) s = nw;
      else s = stitch(old, nw) || (nw.full ? nw : old);
      delete s.sym; s.at = Date.now();
      saveCache(code, s); ok++;
    }
  }
  log('iPhoneから届いた株価', ok, '件', bad ? '（読めなかった返事 ' + bad + ' 件）' : '');
  return { ok, bad, files: texts.length };
}
// 次の晩に iPhone が取りに行く URL の一覧。前回分がある銘柄は直近だけ、ない銘柄は2005年から少しずつ
function writeFetchList(codes) {
  const url = (code, from) => `https://query1.finance.yahoo.com/v8/finance/chart/${code}.T?period1=${unix(from)}&period2=4102444800&interval=1d&events=div%2Csplit&includeAdjustedClose=true`;
  const lines = [], need = [];
  for (const code of codes) {
    const old = loadCache(code);
    if (old && old.full && old.d.length) {
      if (old.at && Date.now() - old.at < FRESH_MS) continue;
      const from = new Date(Date.parse(old.d[old.d.length - 1]) - 10 * 864e5).toISOString().slice(0, 10);
      lines.push(url(code, from));
    } else need.push(code);
  }
  for (const code of need.slice(0, BACKFILL)) lines.push(url(code, START));
  fs.mkdirSync(OUT, { recursive: true });
  fs.writeFileSync(path.join(OUT, 'fetch-list.txt'), lines.join('\n'));   // 最後に空の行を置かない（ショートカットが空のURLで止まるため）
  log('次の晩に取る URL', lines.length, '（過去の分', Math.min(BACKFILL, need.length), '銘柄、残り', need.length, '銘柄）');
  return { loaded: codes.length - need.length, total: codes.length };
}
// 過去の分を取る順番。コード順だと業種が偏るので、決まった並びで混ぜる（ETFとTOPIXは先頭）
function backfillOrder(codes, head) {
  const h = c => { let x = 2166136261; for (const ch of c) x = Math.imul(x ^ ch.charCodeAt(0), 16777619); return x >>> 0; };
  const rest = codes.filter(c => !head.includes(c)).sort((a, b) => h(a) - h(b));
  return [...head, ...rest];
}

/* ---------- 作り物のデータ（画面確認用。--synthetic のときだけ） ---------- */
function synthetic(n) {
  let seed = 7; const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
  const g = () => { const u = rnd() || 1e-9, v = rnd(); return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v); };
  const dates = []; const d = new Date(Date.UTC(2008, 0, 7)), end = Date.UTC(2026, 11, 16);
  while (d.getTime() <= end) { const w = d.getUTCDay(); if (w && w < 6) dates.push(d.toISOString().slice(0, 10)); d.setUTCDate(d.getUTCDate() + 1); }
  const T = dates.length, mkt = dates.map(() => 0.00025 + 0.011 * g());
  const series = (rets, startAt) => { const s = { d: [], o: [], h: [], l: [], c: [], a: [], v: [] }; let p = 1000;
    for (let t = startAt; t < T; t++) { const o = p * (1 + 0.003 * g()); p *= 1 + rets[t]; s.d.push(dates[t]); s.o.push(o); s.c.push(p); s.a.push(p); s.h.push(Math.max(o, p) * (1 + 0.004 * rnd())); s.l.push(Math.min(o, p) * (1 - 0.004 * rnd())); s.v.push(Math.round(1e6 * (0.5 + rnd()))); }
    return s; };
  const out = { [BENCH]: series(mkt, 0) }, sec = {};
  for (const e of Object.keys(SECTOR_ETF)) { let drift = 0; sec[e] = mkt.map((m, t) => { if (t % 245 === 0) drift = (rnd() - 0.5) * 0.0016; return (0.7 + 0.6 * rnd()) * m + drift + 0.006 * g(); }); out[e] = series(sec[e], 0); }
  const list = [];
  for (let k = 0; k < n; k++) {
    const code = String(1301 + k * 5), hedge = String(1617 + (k % 17)), b = 0.5 + rnd(), start = rnd() < 0.15 ? Math.floor(rnd() * T * 0.6) : 0;
    let x = 0;
    const r = mkt.map((m, t) => { const nx = 0.85 * x + 0.012 * g(); const e = nx - x; x = nx; return b * (sec[hedge][t] - 0.0001) + e + 0.01 * g(); });
    out[code] = series(r, start);
    list.push({ code, name: 'サンプル銘柄' + (k + 1), hedge });
  }
  return { list, prices: out };
}

/* ---------- 3. 検証 ---------- */
const r4 = x => (typeof x === 'number' && isFinite(x) ? Math.round(x * 1e4) / 1e4 : null);
const slim = s => s && { sharpe: r4(s.sharpe), cagr: r4(s.cagr), vol: r4(s.vol), mdd: r4(s.mdd), tstat: r4(s.tstat), total: r4(s.total), months: s.months, days: s.days };
function curvePoints(r) {
  const out = [];
  const n = r.curve.length;
  for (let k = 0; k < n; k++) if (k % 5 === 0 || k === n - 1) out.push([r.dates[r.firstT + k], r4(r.curve[k]), r4(r.benchCurve[k])]);
  return out;
}
function pickToday(id, rows) {
  if (!rows) return [];
  if (id === 'statarb') rows = rows.filter(x => x.side.startsWith('買い') || x.side.startsWith('売り'));
  if (rows.length > 30 && (id === 'bab' || id === 'wq')) {
    const buy = rows.filter(x => x.side === '買い'), sell = rows.filter(x => x.side === '売り');
    rows = [...buy.slice(0, 15), ...sell.slice(-15)];
  }
  return rows.slice(0, 40).map(x => ({ code: x.sym, name: x.name, side: x.side, note: x.note }));
}

async function main() {
  const t0 = Date.now();
  let uni, px, failed = [], progress = null;
  if (SYNTH) {
    const s = synthetic(LIMIT || 300); uni = { asOf: 'サンプル', list: s.list }; px = s.prices;
  } else {
    uni = await primeUniverse();
    if (LIMIT) uni.list = uni.list.slice(0, LIMIT);
    const codes = [...new Set([BENCH, ...Object.keys(SECTOR_ETF), ...uni.list.map(x => x.code)])];
    if (INBOX) {
      takeInbox(INBOX === true ? 'inbox' : INBOX);
      progress = writeFetchList(backfillOrder(codes, [BENCH, ...Object.keys(SECTOR_ETF)]));
      px = {};
      for (const c of codes) { const s = loadCache(c); if (s && s.d.length) px[c] = s; }
    } else {
      const f = await fetchAll(codes);
      px = f.out; failed = f.failed;
    }
    if (!px[BENCH]) {
      log('TOPIX連動ETF（1306）の株価がまだありません。iPhoneから届くのを待ちます');
      return;
    }
  }
  // 調整後の四本値に直して engine の形にする
  const nameOf = { [BENCH]: 'TOPIX連動ETF', ...Object.fromEntries(Object.entries(SECTOR_ETF).map(([k, v]) => [k, '業種ETF（' + v + '）'])) };
  uni.list.forEach(x => { nameOf[x.code] = x.name; });
  const series = {};
  for (const [code, s] of Object.entries(px)) {
    const k = s.d.findIndex(d => d >= START); if (k < 0) continue;
    const S = { name: nameOf[code] || code, d: [], o: [], h: [], l: [], c: [], v: [] };
    for (let i = k; i < s.d.length; i++) { const f = s.a[i] / s.c[i]; S.d.push(s.d[i]); S.o.push(s.o[i] * f); S.h.push(s.h[i] * f); S.l.push(s.l[i] * f); S.c.push(s.a[i]); S.v.push(s.v[i]); }
    series[code] = S;
  }
  const data = { bench: BENCH, series };
  const stocks = uni.list.map(x => x.code).filter(c => series[c] && series[c].d.length >= 250);
  const hedgeOf = Object.fromEntries(uni.list.filter(x => series[x.hedge]).map(x => [x.code, x.hedge]));
  const trendUniverse = Object.keys(SECTOR_ETF).filter(c => series[c]);
  log('検証に使う銘柄', stocks.length, '業種ETF', trendUniverse.length);

  const results = [], full = [];
  for (const id of ['tsmom', 'bab', 'statarb', 'wq']) {
    const t1 = Date.now();
    try {
      const r = E.run(id, data, { stocks, hedgeOf, trendUniverse });
      full.push(r);
      const S = r.strategy;
      results.push({ id, name: S.name, source: S.source, idea: S.idea, formula: S.formula, survives: r.survives, verdict: r.verdict,
        pre: slim(r.pre), lock: slim(r.lock), benchPre: slim(r.benchPre), benchLock: slim(r.benchLock),
        checks: r.checks, attacks: r.attacks.map(a => ({ label: a.label, pass: a.pass, info: !!a.info, neighbor: !!a.neighbor, sharpe: r4(a.s.sharpe), cagr: r4(a.s.cagr) })),
        from: r.from, to: r.to, lockFrom: r.lockFrom, universe: r.universe, avgGross: r4(r.avgGross), avgTurn: r4(r.avgTurn),
        curve: r.curve.length ? curvePoints(r) : [], today: pickToday(id, r.today),
        wq: r.wq && r.wq.map(x => ({ name: x.name, ic: r4(x.ic), share: r4(x.share), keep: x.keep })) });
      log(id, r.survives ? 'SURVIVES' : 'DIES', ((Date.now() - t1) / 1000).toFixed(0) + 's');
    } catch (e) {
      results.push({ id, name: E.STRATEGIES[id].name, source: E.STRATEGIES[id].source, idea: E.STRATEGIES[id].idea, formula: E.STRATEGIES[id].formula, error: e.message });
      log(id, 'エラー', e.message);
    }
  }
  const bk = E.book(full);
  const book = bk && { members: bk.members.map(m => ({ name: m.name, weight: r4(m.weight), vol: r4(m.vol) })), kelly: r4(bk.kelly), lev: r4(bk.lev), pre: slim(bk.pre), lock: slim(bk.lock) };
  const asOf = series[BENCH].d[series[BENCH].d.length - 1];
  const out = {
    sample: SYNTH, generatedAt: new Date().toISOString(), asOf, seconds: Math.round((Date.now() - t0) / 1000),
    universe: { listAsOf: uni.asOf, prime: uni.list.length, used: stocks.length, failed: failed.length, loaded: progress && progress.loaded, total: progress && progress.total },
    rules: { cost: '片道0.10%（手数料+スリッページ）', borrow: '売りは年1.1%（貸株料）', lockMonths: 24, start: START },
    results, book
  };
  fs.mkdirSync(OUT, { recursive: true });
  fs.writeFileSync(path.join(OUT, 'results.json'), JSON.stringify(out));
  // 判定の記録（研究ノート）。同じ日の分は上書き
  const jf = path.join(OUT, 'journal.json');
  let journal = []; try { journal = JSON.parse(fs.readFileSync(jf, 'utf8')); } catch (_) {}
  journal = journal.filter(j => j.asOf !== asOf);
  journal.push({ asOf, lines: results.map(r => r.verdict || (r.name + ' | 計算できず | ' + r.error)) });
  fs.writeFileSync(jf, JSON.stringify(journal.slice(-120)));
  log('完了', out.seconds + '秒', '取得失敗', failed.length);
}
main().catch(e => { console.error(e); process.exit(1); });
