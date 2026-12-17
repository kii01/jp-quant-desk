/* 日本株 戦略検証エンジン（外部ライブラリなし）
 * 元ネタ: Carm1ne「How to Use GPT-6.3 Astra to Find & Build Profitable Trading Strategies」(2026-12-12) の
 *   研究ルール（封印期間・コスト・合格条件・攻撃）と戦略を、日本株・円建て・日足データ向けに組み直したもの。
 * 使い方: const E = QDesk; E.run(strategyId, data, opts)
 *   data = { bench: '1306', series: { '7203': {name, d:[], o:[], h:[], l:[], c:[], v:[]}, ... } }
 */
(function (root) {
'use strict';

const DAYS = 245;                 // 東証のおおよその年間営業日
const NaNs = n => new Float64Array(n).fill(NaN);
const isNum = x => typeof x === 'number' && isFinite(x);

/* ---------- CSV ---------- */
// stooq / Yahoo / J-Quants / 日本語ヘッダーの CSV を読む。調整後終値があれば四本値をそれに合わせる。
function parseCSV(text) {
  const lines = text.replace(/^\uFEFF/, '').split(/\r?\n/).filter(s => s.trim());
  if (lines.length < 2) throw new Error('CSVに行がありません');
  const sep = lines[0].includes('\t') ? '\t' : (lines[0].split(';').length > lines[0].split(',').length ? ';' : ',');
  const head = lines[0].split(sep).map(s => s.replace(/"/g, '').trim().toLowerCase());
  const find = (...ks) => head.findIndex(h => ks.some(k => h === k));
  const iD = find('date', '日付', 'datetime', '年月日');
  const iO = find('open', '始値');
  const iH = find('high', '高値');
  const iL = find('low', '安値');
  const iC = find('close', '終値');
  const iA = find('adj close', 'adjclose', 'adjustmentclose', 'adj_close', '調整後終値');
  const iV = find('volume', '出来高', 'vol');
  const iCode = find('code', 'コード', '銘柄コード');
  if (iD < 0 || iC < 0) throw new Error('日付と終値の列が見つかりません（Date, Close など）');
  const rows = [];
  let code = null;
  for (let k = 1; k < lines.length; k++) {
    const f = lines[k].split(sep).map(s => s.replace(/"/g, '').trim());
    const ds = normDate(f[iD]);
    const c = num(f[iC]);
    if (!ds || !isNum(c) || c <= 0) continue;
    const a = iA >= 0 ? num(f[iA]) : c;
    const adj = isNum(a) && a > 0 ? a / c : 1;
    const o = iO >= 0 ? num(f[iO]) : c, h = iH >= 0 ? num(f[iH]) : c, l = iL >= 0 ? num(f[iL]) : c;
    rows.push([ds, (isNum(o) ? o : c) * adj, (isNum(h) ? h : c) * adj, (isNum(l) ? l : c) * adj, c * adj, iV >= 0 ? (num(f[iV]) || 0) : 0]);
    if (iCode >= 0 && !code) code = String(f[iCode]).slice(0, 4);
  }
  rows.sort((a, b) => a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0);
  const s = { d: [], o: [], h: [], l: [], c: [], v: [] };
  let prev = '';
  for (const r of rows) { if (r[0] === prev) continue; prev = r[0]; s.d.push(r[0]); s.o.push(r[1]); s.h.push(r[2]); s.l.push(r[3]); s.c.push(r[4]); s.v.push(r[5]); }
  if (s.d.length < 30) throw new Error('データが少なすぎます（' + s.d.length + '日）');
  return { code, series: s };
}
function num(x) { if (x == null) return NaN; const v = parseFloat(String(x).replace(/,/g, '')); return v; }
function normDate(x) {
  if (!x) return null;
  let m = String(x).match(/^(\d{4})[-\/.年]?(\d{1,2})[-\/.月]?(\d{1,2})/);
  if (!m) return null;
  return m[1] + '-' + m[2].padStart(2, '0') + '-' + m[3].padStart(2, '0');
}

/* ---------- 共通の下ごしらえ ---------- */
// 指標（bench）の営業日に全銘柄をそろえる。欠けた日は NaN。
// only: 使う銘柄だけにしぼる（指標は必ず入る）。stocks: 個別株として扱う銘柄（省略時は指標以外すべて）
function align(data, only, stocks) {
  const B = data.series[data.bench];
  if (!B) throw new Error('指標（' + data.bench + '）のデータがありません');
  const dates = Array.from(B.d);
  const idx = new Map(dates.map((d, i) => [d, i]));
  let syms = only ? [...new Set([data.bench, ...only])] : Object.keys(data.series);
  syms = syms.filter(s => data.series[s]);
  const T = dates.length;
  const M = {};
  for (const s of syms) {
    const src = data.series[s];
    const o = NaNs(T), h = NaNs(T), l = NaNs(T), c = NaNs(T), v = NaNs(T);
    for (let k = 0; k < src.d.length; k++) {
      const i = idx.get(src.d[k]); if (i == null) continue;
      o[i] = src.o[k]; h[i] = src.h[k]; l[i] = src.l[k]; c[i] = src.c[k]; v[i] = src.v[k];
    }
    const r = NaNs(T);
    for (let i = 1; i < T; i++) if (isNum(c[i]) && isNum(c[i - 1])) r[i] = c[i] / c[i - 1] - 1;
    M[s] = { o, h, l, c, v, r, name: src.name || s };
  }
  // 月末（月の最終営業日）
  const monthEnd = dates.map((d, i) => i === T - 1 || dates[i + 1].slice(0, 7) !== d.slice(0, 7));
  const st = (stocks || syms).filter(s => s !== data.bench && M[s]);
  return { dates, T, M, syms, stocks: st, bench: data.bench, monthEnd };
}

// 封印期間の始まり（最後の lockMonths か月）
function lockStart(dates, lockMonths) {
  const last = dates[dates.length - 1];
  let y = +last.slice(0, 4), m = +last.slice(5, 7) - lockMonths;
  while (m <= 0) { m += 12; y--; }
  const cut = y + '-' + String(m).padStart(2, '0') + last.slice(7);
  let i = dates.findIndex(d => d > cut);
  return i < 0 ? dates.length : i;
}

/* ---------- 損益計算 ---------- */
// W[t] = 終値 t で決めた目標ウェイト（{sym: w}）。t+1 のリターンに効く。
// opts.cost: 片道コスト（手数料+スリッページ, 小数）。opts.borrow: 売りの年率コスト（貸株料など）。opts.lag: 何日遅れで執行するか。
function pnl(A, W, opts) {
  const { T, M } = A;
  const cost = opts.cost, borrow = opts.borrow || 0, lag = opts.lag || 0;
  const ret = NaNs(T), gross = NaNs(T), turn = NaNs(T);
  let prev = {};
  for (let t = 1; t < T; t++) {
    const wt = W[t - 1 - lag];
    if (!wt) { prev = {}; continue; }
    let r = 0, g = 0, tc = 0, sh = 0;
    const keys = new Set([...Object.keys(wt), ...Object.keys(prev)]);
    for (const s of keys) {
      const w = wt[s] || 0, p = prev[s] || 0;
      tc += Math.abs(w - p);
      if (w !== 0) {
        const rr = M[s].r[t];
        if (isNum(rr)) r += w * rr;
        g += Math.abs(w);
        if (w < 0) sh += -w;
      }
    }
    ret[t] = r - tc * cost - sh * borrow / DAYS;
    gross[t] = g; turn[t] = tc;
    // 値動きでウェイトがずれるが、ここでは目標ウェイトに毎日戻すとみなし、目標の変化分だけにコストをかける
    prev = wt;
  }
  return { ret, gross, turn };
}

/* ---------- 成績 ---------- */
function stats(ret, dates, from, to) {
  const xs = [];
  let eq = 1, peak = 1, mdd = 0;
  const months = new Map();
  for (let t = from; t < to; t++) {
    const r = ret[t]; if (!isNum(r)) continue;
    xs.push(r);
    eq *= 1 + r; peak = Math.max(peak, eq); mdd = Math.min(mdd, eq / peak - 1);
    const k = dates[t].slice(0, 7);
    months.set(k, (months.get(k) || 1) * (1 + r));
  }
  const n = xs.length;
  if (n < 20) return { n, days: n, cagr: NaN, vol: NaN, sharpe: NaN, mdd: NaN, tstat: NaN, total: NaN, months: 0 };
  const mu = xs.reduce((a, b) => a + b, 0) / n;
  const sd = Math.sqrt(xs.reduce((a, b) => a + (b - mu) ** 2, 0) / (n - 1));
  const mr = [...months.values()].map(v => v - 1);
  const mm = mr.reduce((a, b) => a + b, 0) / mr.length;
  const ms = Math.sqrt(mr.reduce((a, b) => a + (b - mm) ** 2, 0) / Math.max(1, mr.length - 1));
  return {
    n, days: n,
    total: eq - 1,
    cagr: Math.pow(eq, DAYS / n) - 1,
    vol: sd * Math.sqrt(DAYS),
    sharpe: sd > 0 ? mu / sd * Math.sqrt(DAYS) : NaN,
    mdd,
    tstat: ms > 0 ? mm / (ms / Math.sqrt(mr.length)) : NaN,
    months: mr.length
  };
}
function equityCurve(ret, from, to) {
  const out = []; let eq = 1;
  for (let t = from; t < to; t++) { if (isNum(ret[t])) eq *= 1 + ret[t]; out.push(eq); }
  return out;
}

/* ---------- 小道具 ---------- */
function ewmaVol(r, t, com) {   // t までの日次リターンの EWMA 標準偏差（年率）
  const a = 1 / (1 + com);
  let v = NaN, n = 0;
  const start = Math.max(1, t - com * 4);
  for (let i = start; i <= t; i++) {
    const x = r[i]; if (!isNum(x)) continue;
    v = isNum(v) ? (1 - a) * v + a * x * x : x * x; n++;
  }
  return n > com / 2 ? Math.sqrt(v * DAYS) : NaN;
}
function stdev(arr) {
  const xs = arr.filter(isNum); const n = xs.length; if (n < 3) return NaN;
  const m = xs.reduce((a, b) => a + b, 0) / n;
  return Math.sqrt(xs.reduce((a, b) => a + (b - m) ** 2, 0) / (n - 1));
}
function corr(a, b) {
  let n = 0, sa = 0, sb = 0, saa = 0, sbb = 0, sab = 0;
  for (let i = 0; i < a.length; i++) {
    const x = a[i], y = b[i]; if (!isNum(x) || !isNum(y)) continue;
    n++; sa += x; sb += y; saa += x * x; sbb += y * y; sab += x * y;
  }
  if (n < 10) return NaN;
  const cov = sab / n - sa / n * sb / n, va = saa / n - (sa / n) ** 2, vb = sbb / n - (sb / n) ** 2;
  return va > 0 && vb > 0 ? cov / Math.sqrt(va * vb) : NaN;
}
function ranks(vals) {           // NaN を除いた順位（0..1）
  const idx = Array.from(vals, (v, i) => [v, i]).filter(p => isNum(p[0])).sort((a, b) => a[0] - b[0]);
  const out = new Array(vals.length).fill(NaN);
  const n = idx.length;
  for (let k = 0; k < n; k++) out[idx[k][1]] = n > 1 ? k / (n - 1) : 0.5;
  return out;
}
function capGross(w, cap) {
  const g = Object.values(w).reduce((a, b) => a + Math.abs(b), 0);
  if (g > cap) for (const k in w) w[k] *= cap / g;
  return w;
}
const stocksOf = A => A.stocks;

/* =================================================================
 * 戦略 1: 時系列モメンタム（AQR: Moskowitz, Ooi, Pedersen 2012）
 *   signal = sign(過去 L か月のリターン), size = 目標ボラ / σ(EWMA), 月末に入れ替え
 * ================================================================= */
const TSMOM = {
  id: 'tsmom', name: '上昇トレンドに乗る（業種別）', source: 'AQR · Moskowitz, Ooi, Pedersen (2012)',
  idea: '業種ごとのETFを見て、この1年で上がった業種は買い、下がった業種は売ります。値動きの大きい業種は少なめ、小さい業種は多めに持ち、どの業種のリスクも同じくらいにそろえます。',
  formula: '売り買い: 過去12か月の値上がり率がプラスなら買い、マイナスなら売り\n持つ量: 40% ÷ 最近60日の値動きの大きさ（年率）÷ 業種の数\n入れ替え: 月末に1回。合計の量は元手の2倍まで',
  base: { L: 12, volT: 0.40, com: 60, longOnly: false },
  neighbors: [{ L: 9 }, { L: 15 }, { com: 30 }, { com: 120 }],
  extraAttacks: [{ label: '見る期間を1か月に', p: { L: 1 } }, { label: '見る期間を3か月に', p: { L: 3 } }, { label: '見る期間を6か月に', p: { L: 6 } }],
  universe: A => A.syms,      // 指標ETFも対象に含める
  weights(A, p) {
    const W = new Array(A.T).fill(null);
    const U = this.universe(A);
    const look = Math.round(p.L * 21);
    let cur = null;
    for (let t = 0; t < A.T; t++) {
      if (A.monthEnd[t] && t > look) {
        const w = {}; let n = 0;
        const sig = {};
        for (const s of U) {
          const c = A.M[s].c; if (!isNum(c[t]) || !isNum(c[t - look])) continue;
          const sg = Math.sign(c[t] / c[t - look] - 1);
          const vol = ewmaVol(A.M[s].r, t, p.com);
          if (!isNum(vol) || vol <= 0 || sg === 0) continue;
          if (p.longOnly && sg < 0) { n++; continue; }
          sig[s] = sg * p.volT / vol; n++;
        }
        for (const s in sig) w[s] = sig[s] / Math.max(n, 1);
        cur = capGross(w, 2);
      }
      W[t] = cur;
    }
    return W;
  },
  today(A, p) {
    const t = A.T - 1, look = Math.round(p.L * 21), rows = [];
    for (const s of this.universe(A)) {
      const c = A.M[s].c; if (!isNum(c[t]) || !isNum(c[t - look])) continue;
      const r12 = c[t] / c[t - look] - 1, vol = ewmaVol(A.M[s].r, t, p.com);
      rows.push({ sym: s, name: A.M[s].name, side: r12 > 0 ? '買い' : (p.longOnly ? '持たない' : '売り'), note: '1年で ' + pct(r12) + '、値動き ' + pct(vol, 0) });
    }
    return rows.sort((a, b) => a.side < b.side ? -1 : 1);
  }
};

/* =================================================================
 * 戦略 2: 低ベータ買い・高ベータ売り（AQR: Frazzini, Pedersen 2014 Betting Against Beta）
 *   β = ρ(5年・3日リターン) × σi/σm(1年), 縮小 0.6β+0.4, 順位で重み, 両側をβ=1にそろえる
 * ================================================================= */
const BAB = {
  id: 'bab', name: '値動きの小さい株を買い、大きい株を売る', source: 'AQR · Frazzini, Pedersen (2014)',
  idea: '借金をして投資できない人は、大きくもうけようと値動きの大きい株を買いがちです。そのため値動きの大きい株は割高に、小さい株は割安になりやすいと考えます。市場との連動が小さい株を多めに買い、大きい株を売って、相場全体の上げ下げの影響を打ち消します。',
  formula: '連動の強さ（ベータ）= 市場との相関 × 株の値動き ÷ 市場の値動き\n極端な値をならす: 0.6 × ベータ + 0.4\nベータの小さい半分を買い、大きい半分を売る。両側とも市場1倍分の動きにそろえる\n入れ替え: 月末に1回',
  base: { volWin: 245, corrWin: 735, shrink: 0.6 },
  neighbors: [{ shrink: 0.5 }, { shrink: 0.8 }, { corrWin: 490 }, { volWin: 120 }],
  extraAttacks: [],
  betas(A, t, p) {
    const B = A.M[A.bench], out = {};
    const m3 = (r, i) => (1 + r[i]) * (1 + r[i - 1]) * (1 + r[i - 2]) - 1;
    const sdm = stdev(B.r.slice(t - p.volWin + 1, t + 1));
    for (const s of stocksOf(A)) {
      const R = A.M[s].r;
      const sdi = stdev(R.slice(t - p.volWin + 1, t + 1));
      const a = [], b = [];
      for (let i = Math.max(3, t - p.corrWin + 1); i <= t; i++) if (isNum(R[i]) && isNum(R[i - 1]) && isNum(R[i - 2]) && isNum(B.r[i]) && isNum(B.r[i - 1]) && isNum(B.r[i - 2])) { a.push(m3(R, i)); b.push(m3(B.r, i)); }
      if (a.length < 245 || !isNum(sdi) || !isNum(sdm)) continue;
      const rho = corr(a, b);
      if (!isNum(rho)) continue;
      out[s] = p.shrink * rho * sdi / sdm + (1 - p.shrink);
    }
    return out;
  },
  weights(A, p) {
    const W = new Array(A.T).fill(null);
    let cur = null;
    for (let t = 0; t < A.T; t++) {
      if (A.monthEnd[t] && t > 300) {
        const be = this.betas(A, t, p), ks = Object.keys(be);
        if (ks.length >= 4) {
          const z = ranks(ks.map(k => be[k])), zb = z.reduce((a, b) => a + b, 0) / z.length;
          const kk = 2 / z.reduce((a, b) => a + Math.abs(b - zb), 0);
          let bL = 0, bH = 0; const wl = {}, wh = {};
          ks.forEach((s, i) => { const d = kk * (z[i] - zb); if (d < 0) { wl[s] = -d; bL += -d * be[s]; } else if (d > 0) { wh[s] = d; bH += d * be[s]; } });
          const w = {};
          for (const s in wl) w[s] = wl[s] / bL;
          for (const s in wh) w[s] = -wh[s] / bH;
          cur = capGross(w, 3);
        }
      }
      W[t] = cur;
    }
    return W;
  },
  today(A, p) {
    const be = this.betas(A, A.T - 1, p);
    const ks = Object.keys(be).sort((a, b) => be[a] - be[b]);
    const half = ks.length / 2;
    return ks.map((s, i) => ({ sym: s, name: A.M[s].name, side: i < half ? '買い' : '売り', note: '市場との連動 ' + be[s].toFixed(2) + '倍' }));
  }
};

/* =================================================================
 * 戦略 3: 統計的裁定（Avellaneda, Lee 2010）
 *   60日回帰の残差の累積を OU 過程で当てはめ、s-score で売買。κ>8.4 のときだけ。
 *   ヘッジは指標ETF（業種ETFがあれば data.hedge で銘柄ごとに指定可）
 * ================================================================= */
const STATARB = {
  id: 'statarb', name: '業種の動きから外れた株の戻りをねらう', source: 'Avellaneda, Lee (2010)',
  idea: '株価の動きから、その業種全体の動きを差し引いた残りは、いずれ元に戻りやすいと考えます。業種と比べて下がりすぎた株を買い、同じ業種のETFを売ります。上がりすぎた株はその逆です。',
  formula: '最近60日で、株の値動きを業種ETFの値動きで説明し、説明できない残りを積み上げる\n外れ幅 = 残りが平均からどれだけ離れているか（ふだんのぶれの何倍か）\n戻る速さが十分なとき（年8.4回分以上）だけ売買する\n外れ幅 −1.25 より下で買い、−0.50 まで戻ったら手じまい\n外れ幅 +1.25 より上で売り、+0.75 まで戻ったら手じまい',
  base: { win: 60, open: 1.25, closeL: 0.50, closeS: 0.75, kmin: 8.4 },
  neighbors: [{ open: 1.0 }, { open: 1.5 }, { win: 45 }, { win: 90 }],
  extraAttacks: [{ label: '見る期間を120日に', p: { win: 120 } }],
  score(A, s, h, t, p) {
    const R = A.M[s].r, H = A.M[h].r, xs = [], ys = [];
    for (let i = t - p.win + 1; i <= t; i++) { if (i < 1) continue; if (isNum(R[i]) && isNum(H[i])) { xs.push(H[i]); ys.push(R[i]); } }
    const n = xs.length; if (n < p.win * 0.8) return null;
    const mx = xs.reduce((a, b) => a + b, 0) / n, my = ys.reduce((a, b) => a + b, 0) / n;
    let sxy = 0, sxx = 0; for (let i = 0; i < n; i++) { sxy += (xs[i] - mx) * (ys[i] - my); sxx += (xs[i] - mx) ** 2; }
    const beta = sxx > 0 ? sxy / sxx : 0, alpha = my - beta * mx;
    const X = []; let acc = 0; for (let i = 0; i < n; i++) { acc += ys[i] - alpha - beta * xs[i]; X.push(acc); }
    // AR(1): X[k+1] = a + b X[k] + ζ
    let sx = 0, sy = 0, sxx2 = 0, sxy2 = 0; const m = n - 1;
    for (let k = 0; k < m; k++) { sx += X[k]; sy += X[k + 1]; sxx2 += X[k] * X[k]; sxy2 += X[k] * X[k + 1]; }
    const b = (m * sxy2 - sx * sy) / (m * sxx2 - sx * sx), a = (sy - b * sx) / m;
    if (!(b > 0 && b < 1)) return null;
    let sz = 0; for (let k = 0; k < m; k++) sz += (X[k + 1] - a - b * X[k]) ** 2;
    const vz = sz / (m - 2);
    const kappa = -Math.log(b) * 252, mean = a / (1 - b), seq = Math.sqrt(vz / (1 - b * b));
    return { beta, kappa, s: (X[n - 1] - mean) / seq };
  },
  weights(A, p, hedgeOf) {
    const W = new Array(A.T).fill(null);
    const S = stocksOf(A), N = Math.max(S.length, 1);
    const state = {};
    for (let t = p.win + 2; t < A.T; t++) {
      const w = {};
      for (const s of S) {
        const h = (hedgeOf && hedgeOf[s]) || A.bench;
        const sc = this.score(A, s, h, t, p);
        let st = state[s] || 0;
        if (sc && sc.kappa > p.kmin) {
          if (st === 0) { if (sc.s < -p.open) st = 1; else if (sc.s > p.open) st = -1; }
          else if (st === 1 && sc.s > -p.closeL) st = 0;
          else if (st === -1 && sc.s < p.closeS) st = 0;
        } else if (!sc) st = 0;
        state[s] = st;
        if (st !== 0 && sc) {
          w[s] = (w[s] || 0) + st / N;
          w[h] = (w[h] || 0) - st * sc.beta / N;
        }
      }
      W[t] = w;
    }
    return W;
  },
  today(A, p, hedgeOf) {
    const t = A.T - 1, rows = [];
    for (const s of stocksOf(A)) {
      const h = (hedgeOf && hedgeOf[s]) || A.bench;
      const sc = this.score(A, s, h, t, p); if (!sc) continue;
      const ok = sc.kappa > p.kmin;
      const side = !ok ? '対象外' : sc.s < -p.open ? '買い（業種ETFを売る）' : sc.s > p.open ? '売り（業種ETFを買う）' : '様子見';
      rows.push({ sym: s, name: A.M[s].name, side, note: '外れ幅 ' + (sc.s > 0 ? '+' : '') + sc.s.toFixed(2) + '、戻る速さ 年' + sc.kappa.toFixed(0) + '回分' });
    }
    return rows.sort((a, b) => Math.abs(parseFloat(b.note.slice(2))) - Math.abs(parseFloat(a.note.slice(2))));
  }
};

/* =================================================================
 * 戦略 4: WorldQuant の数式アルファ（Kakushadze 2016「101 Formulaic Alphas」から無料データで計算できるもの）
 *   各アルファを年ごとの順位IC で選別 → 生き残りを平均 → 上位を買い・下位を売り（毎日）
 * ================================================================= */
const delta = (x, t, d) => x[t] - x[t - d];
const ALPHAS = {
  '#101': (M, t) => (M.c[t] - M.o[t]) / ((M.h[t] - M.l[t]) + 0.001 * M.c[t]),   // 円建て株価用に 0.001 を価格比に
  '#12': (M, t) => Math.sign(delta(M.v, t, 1)) * (-1 * delta(M.c, t, 1)) / M.c[t],
  '#6': (M, t) => -1 * corr(M.o.slice(t - 9, t + 1), M.v.slice(t - 9, t + 1)),
  '#33': (M, t) => -1 * (1 - M.o[t] / M.c[t]),
  '#53': (M, t) => {
    const f = i => ((M.c[i] - M.l[i]) - (M.h[i] - M.c[i])) / Math.max(M.c[i] - M.l[i], 1e-9 * M.c[i]);
    return -1 * (f(t) - f(t - 9));
  },
  '#54': (M, t) => (-1 * (M.l[t] - M.c[t]) * Math.pow(M.o[t] / M.c[t], 5)) / Math.min(M.l[t] - M.h[t], -1e-9 * M.c[t]),
  '#41': (M, t) => Math.sqrt(M.h[t] * M.l[t]) - (M.h[t] + M.l[t] + M.c[t]) / 3,   // vwap は代表値で代用
  '逆張り5日': (M, t) => -1 * (M.c[t] / M.c[t - 5] - 1)
};
const WQ = {
  id: 'wq', name: '株価と出来高の数式を組み合わせる', source: 'WorldQuant · Kakushadze (2016)',
  idea: '1つの完璧な目印を探すのではなく、株価と出来高から作る短い数式をたくさん集めて使う考え方です。直近2年より前のデータで、それぞれの数式が年ごとに当たっていたかを調べ、安定して当たった数式だけを合わせて売買します。',
  formula: '数式の例: #101 (終値 − 始値) ÷ (高値 − 安値)\n数式の例: #12 出来高が増えた日に下がった株ほど高い点\n数式の例: #6 始値と出来高の10日間の相関の逆\n採用の条件: 翌日の値動きとの順位の相関が0.01を超えた年が7割以上\n似すぎた数式（相関0.7超）は成績の良い方だけ残す\n売買: 合計点の上位20%を買い、下位20%を売る（毎日）',
  base: { q: 0.2, hold: 1 },
  neighbors: [{ q: 0.1 }, { q: 0.3 }, { hold: 2 }, { hold: 3 }],
  extraAttacks: [],
  scores(A, name) {      // [t][i] のアルファ値
    const S = stocksOf(A), f = ALPHAS[name], out = new Array(A.T);
    for (let t = 0; t < A.T; t++) {
      if (t < 12) { out[t] = null; continue; }
      out[t] = S.map(s => { const v = f(A.M[s], t); return isNum(v) ? v : NaN; });
    }
    return out;
  },
  screen(A, L) {         // 封印前のみで選別
    const S = stocksOf(A), res = [];
    for (const name of Object.keys(ALPHAS)) {
      const sc = this.scores(A, name);
      const byYear = new Map(), daily = NaNs(A.T);
      for (let t = 12; t < Math.min(L, A.T) - 1; t++) {
        const a = sc[t]; if (!a) continue;
        const nx = S.map(s => A.M[s].r[t + 1]);
        const ra = ranks(a), rn = ranks(nx);
        const ic = corr(ra, rn); if (!isNum(ic)) continue;
        daily[t] = ic;
        const y = A.dates[t].slice(0, 4);
        if (!byYear.has(y)) byYear.set(y, []);
        byYear.get(y).push(ic);
      }
      const yrs = [...byYear.entries()].filter(e => e[1].length > 60).map(e => [e[0], e[1].reduce((a, b) => a + b, 0) / e[1].length]);
      const pos = yrs.filter(y => y[1] > 0.01).length;
      const all = daily.filter(isNum);
      res.push({ name, ic: all.length ? all.reduce((a, b) => a + b, 0) / all.length : NaN, years: yrs.length, goodYears: pos, share: yrs.length ? pos / yrs.length : 0, daily, sc });
    }
    // 合格: 70%以上の年で IC > 0.01、相互相関 0.7 超は IC の低い方を外す
    const pass = res.filter(r => r.share >= 0.7).sort((a, b) => b.ic - a.ic);
    const keep = [];
    for (const r of pass) if (!keep.some(k => Math.abs(corr(k.daily, r.daily)) > 0.7)) keep.push(r);
    res.forEach(r => r.keep = keep.includes(r));
    return { all: res, keep };
  },
  weights(A, p, _h, ctx) {
    const W = new Array(A.T).fill(null), S = stocksOf(A);
    const keep = ctx.keep.length ? ctx.keep : [];
    if (!keep.length) return W;
    let cur = null;
    for (let t = 12; t < A.T; t++) {
      if ((t - 12) % p.hold === 0) {
        const tot = new Array(S.length).fill(0), cnt = new Array(S.length).fill(0);
        for (const k of keep) {
          const r = ranks(k.sc[t] || []);
          r.forEach((v, i) => { if (isNum(v)) { tot[i] += v; cnt[i]++; } });
        }
        const blend = tot.map((v, i) => cnt[i] ? v / cnt[i] : NaN);
        const rr = ranks(blend), w = {};
        const valid = rr.filter(isNum).length, k = Math.max(1, Math.floor(valid * p.q));
        const order = rr.map((v, i) => [v, i]).filter(x => isNum(x[0])).sort((a, b) => a[0] - b[0]);
        if (valid >= 4) {
          order.slice(0, k).forEach(x => w[S[x[1]]] = -0.5 / k);
          order.slice(-k).forEach(x => w[S[x[1]]] = 0.5 / k);
          cur = w;
        }
      }
      W[t] = cur;
    }
    return W;
  },
  today(A, p, _h, ctx) {
    const W = this.weights(A, p, null, ctx), w = W[A.T - 1] || {};
    return Object.keys(w).sort((a, b) => w[b] - w[a]).map(s => ({ sym: s, name: A.M[s].name, side: w[s] > 0 ? '買い' : '売り', note: w[s] > 0 ? '数式の合計点が上位' : '数式の合計点が下位' }));
  }
};

const STRATEGIES = { tsmom: TSMOM, bab: BAB, statarb: STATARB, wq: WQ };

/* ---------- 1回の検証（研究ルール通り） ---------- */
// opts: { cost: 片道コスト(既定0.001=10bp), borrow: 売りの年率コスト(既定0.011), lockMonths: 24, hedgeOf, longOnly }
function run(id, data, opts) {
  opts = Object.assign({ cost: 0.001, borrow: 0.011, lockMonths: 24 }, opts || {});
  const S = STRATEGIES[id];
  // 銘柄の範囲: tsmom は opts.trendUniverse（業種ETFなど）、ほかは opts.stocks（プライム個別株）
  let only = null, stocks = opts.stocks || null;
  if (id === 'tsmom' && opts.trendUniverse) { only = opts.trendUniverse; stocks = []; }
  else if (opts.stocks) only = [...opts.stocks, ...Object.values(opts.hedgeOf || {})];
  const A = align(data, only, stocks);
  const L = lockStart(A.dates, opts.lockMonths);
  const ctx = {};
  if (id === 'wq') Object.assign(ctx, S.screen(A, L));
  const P = Object.assign({}, S.base, id === 'tsmom' && opts.longOnly ? { longOnly: true } : {});
  if (id === 'wq' && !ctx.keep.length) return noSurvivor(S, A, L, ctx, opts);
  const W = S.weights(A, P, opts.hedgeOf, ctx);
  const firstT = W.findIndex(w => w);
  if (firstT < 0) throw new Error('この戦略を計算するには、データの期間か銘柄の数が足りません');
  const base = pnl(A, W, opts);
  const pre = stats(base.ret, A.dates, firstT, L);
  const lock = stats(base.ret, A.dates, L, A.T);
  const avgGross = mean(base.gross.slice(firstT)), avgTurn = mean(base.turn.slice(firstT)) * DAYS;

  // 攻撃
  const atk = [];
  const dbl = stats(pnl(A, W, Object.assign({}, opts, { cost: opts.cost * 2, borrow: opts.borrow * 2 })).ret, A.dates, firstT, L);
  atk.push({ label: '売買コストを2倍に', s: dbl, pass: dbl.cagr > 0 });
  const late = stats(pnl(A, W, Object.assign({}, opts, { lag: 1 })).ret, A.dates, firstT + 1, L);
  atk.push({ label: '1日遅れて売買', s: late, pass: late.cagr > 0, info: true });
  const nb = S.neighbors.map(n => {
    const p2 = Object.assign({}, P, n);
    const s = stats(pnl(A, S.weights(A, p2, opts.hedgeOf, ctx), opts).ret, A.dates, firstT, L);
    return { label: nbLabel(n), s, pass: isNum(s.sharpe) && isNum(pre.sharpe) && pre.sharpe > 0 && s.sharpe >= 0.5 * pre.sharpe, neighbor: true };
  });
  atk.push(...nb);
  for (const x of S.extraAttacks) {
    const s = stats(pnl(A, S.weights(A, Object.assign({}, P, x.p), opts.hedgeOf, ctx), opts).ret, A.dates, firstT, L);
    atk.push({ label: x.label, s, pass: s.cagr > 0, info: true });
  }

  // 合格条件（RESEARCH.md と同じ4つ）
  const checks = [
    { label: '偶然とは言いにくい成績か（月ごとの成績のt値が2より大きい）', pass: pre.tstat > 2, v: 't値 ' + fmt(pre.tstat) },
    { label: '最後に取っておいた直近' + (opts.lockMonths % 12 ? opts.lockMonths + 'か月' : opts.lockMonths / 12 + '年') + 'でももうかったか', pass: lock.total > 0, v: pct(lock.total) },
    { label: '売買コストが2倍でももうかるか', pass: dbl.cagr > 0, v: '年 ' + pct(dbl.cagr) },
    { label: '設定を少し変えても、成績が半分以上残るか', pass: nb.every(x => x.pass), v: nb.filter(x => x.pass).length + '/4' }
  ];
  const survives = checks.every(c => c.pass);
  const killed = checks.find(c => !c.pass);
  const verdict = [S.name, survives ? '合格' : '不合格', 'シャープレシオ ' + fmt(pre.sharpe) + '（直近2年は ' + fmt(lock.sharpe) + '）', '最大の下落 ' + pct(pre.mdd), 't値 ' + fmt(pre.tstat),
    survives ? '4つの条件をすべて満たした' : '不合格の理由: ' + killed.label,
    survives ? '次: 銘柄や期間を変えて同じ確認をする' : '次: ' + nextTest(killed)].join(' | ');

  // 指標（買って持つだけ）との比較
  const bh = NaNs(A.T); for (let t = 1; t < A.T; t++) bh[t] = A.M[A.bench].r[t];
  return {
    id, strategy: S, params: P, dates: A.dates, firstT, lockT: L, T: A.T,
    pre, lock, benchPre: stats(bh, A.dates, firstT, L), benchLock: stats(bh, A.dates, L, A.T),
    attacks: atk, checks, survives, verdict, avgGross, avgTurn,
    curve: equityCurve(base.ret, firstT, A.T), benchCurve: equityCurve(bh, firstT, A.T),
    ret: base.ret, today: S.today(A, P, opts.hedgeOf, ctx), wq: id === 'wq' ? ctx.all.map(r => ({ name: r.name, ic: r.ic, share: r.share, years: r.years, keep: r.keep })) : null,
    universe: A.syms.length, from: A.dates[firstT], to: A.dates[A.T - 1], lockFrom: A.dates[L]
  };
}
// WorldQuant で選別を通った式が1つもないとき
function noSurvivor(S, A, L, ctx, opts) {
  const e = stats([], A.dates, 0, 0);
  return { id: S.id, strategy: S, params: S.base, dates: A.dates, firstT: 0, lockT: L, T: A.T, pre: e, lock: e, benchPre: e, benchLock: e,
    attacks: [], checks: [{ label: '安定して当たった数式があるか（7割以上の年で当たった）', pass: false, v: '0/' + ctx.all.length }], survives: false,
    verdict: [S.name, '不合格', 'シャープレシオ —', '最大の下落 —', 't値 —', '不合格の理由: 安定して当たった数式がない', '次: 持つ日数を変えて数式を選び直す'].join(' | '),
    avgGross: NaN, avgTurn: NaN, curve: [], benchCurve: [], ret: NaNs(A.T), today: [],
    wq: ctx.all.map(r => ({ name: r.name, ic: r.ic, share: r.share, years: r.years, keep: r.keep })),
    universe: A.syms.length, from: A.dates[0], to: A.dates[A.T - 1], lockFrom: A.dates[L] };
}
const NB = { L: v => '見る期間を' + v + 'か月に', com: v => '値動きを測る期間を' + v + '日に', shrink: v => 'ベータのならし方を' + v + 'に',
  corrWin: v => '相関を測る期間を' + Math.round(v / 245) + '年に', volWin: v => '値動きを測る期間を' + v + '日に', open: v => '売買を始める外れ幅を' + v + 'に',
  win: v => '見る期間を' + v + '日に', q: v => '買う・売る割合を' + Math.round(v * 100) + '%に', hold: v => '持つ日数を' + v + '日に' };
const nbLabel = n => Object.entries(n).map(([k, v]) => NB[k] ? NB[k](v) : k + '=' + v).join('、');
function nextTest(c) {
  if (c.label.startsWith('偶然')) return '期間か銘柄を増やして、もう一度確かめる';
  if (c.label.startsWith('最後')) return '直近2年で相場の何が変わったかを調べる';
  if (c.label.startsWith('売買')) return '売買の回数を減らした形を試す';
  return '少し変えても成績が崩れない設定を探す';
}
const mean = a => { const x = a.filter(isNum); return x.length ? x.reduce((p, q) => p + q, 0) / x.length : NaN; };
function fmt(x, d = 2) { return isNum(x) ? x.toFixed(d) : '—'; }
function pct(x, d = 1) { return isNum(x) ? (x * 100).toFixed(d) + '%' : '—'; }

/* ---------- 生き残りを合わせる（等リスク + 1/4ケリー） ---------- */
function book(results, opts) {
  opts = Object.assign({ kellyFrac: 0.25, maxLev: 1.5, corrMax: 0.6 }, opts || {});
  let ok = results.filter(r => r.survives);
  if (!ok.length) return null;
  const T = ok[0].T, L = ok[0].lockT, dates = ok[0].dates;
  // 相関 0.6 超は封印期間の成績が良い方を残す
  ok.sort((a, b) => (b.lock.sharpe || -9) - (a.lock.sharpe || -9));
  const keep = [];
  for (const r of ok) if (!keep.some(k => corr(k.ret.slice(0, L), r.ret.slice(0, L)) > opts.corrMax)) keep.push(r);
  const vol = keep.map(r => stdev(r.ret.slice(Math.max(0, L - 60), L)) * Math.sqrt(DAYS));
  const inv = vol.map(v => 1 / v), sum = inv.reduce((a, b) => a + b, 0);
  const w = inv.map(v => v / sum);
  const comb = NaNs(T);
  for (let t = 0; t < T; t++) { let s = 0, ok2 = false; keep.forEach((r, i) => { if (isNum(r.ret[t])) { s += w[i] * r.ret[t]; ok2 = true; } }); if (ok2) comb[t] = s; }
  const from = Math.max(...keep.map(r => r.firstT));
  const pre = stats(comb, dates, from, L);
  const mu = pre.cagr, s2 = pre.vol ** 2;
  const fstar = s2 > 0 ? mu / s2 : 0;
  const lev = Math.max(0, Math.min(opts.maxLev, opts.kellyFrac * fstar));
  const lvd = comb.map(x => isNum(x) ? x * lev : x);
  return { members: keep.map((r, i) => ({ name: r.strategy.name, weight: w[i], vol: vol[i] })), kelly: fstar, lev, pre: stats(lvd, dates, from, L), lock: stats(lvd, dates, L, T) };
}

root.QDesk = { parseCSV, align, run, book, STRATEGIES, ALPHAS, stats, pct, fmt, lockStart };
})(typeof window !== 'undefined' ? window : globalThis);
