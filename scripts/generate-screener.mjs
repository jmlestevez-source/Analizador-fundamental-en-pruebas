#!/usr/bin/env node
import { mkdir, readFile, writeFile, rename } from 'node:fs/promises';
import { dirname } from 'node:path';
import { parseArgs } from 'node:util';

const SOURCES = {
  sp500: 'https://en.wikipedia.org/wiki/List_of_S%26P_500_companies',
  nasdaq100: 'https://en.wikipedia.org/wiki/List_of_NASDAQ-100_companies',
  russell1000: 'https://en.wikipedia.org/wiki/List_of_Russell_1000_companies',
};
const bounds = { sp500: [490, 520], nasdaq100: [98, 110], russell1000: [950, 1100] };
const { values: flags } = parseArgs({
  options: { 'universe-only': { type: 'boolean' }, offline: { type: 'boolean' } },
});
const wikiUA = process.env.SCREENER_USER_AGENT || 'StockQualityAnalyzer/1.0 (weekly index reader)';
const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36';
const MAX_CONCURRENCY = Number(process.env.SCREENER_CONCURRENCY || 3);
const LIMIT = Number(process.env.SCREENER_LIMIT || 0);
const file = 'public/data/screener-top-50.json';
const indexInfo = {};
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
let yahooAuthPromise;
let yahooPauseUntil = 0;

async function save(path, data) {
  await mkdir(dirname(path), { recursive: true });
  const temp = `${path}.${process.pid}.tmp`;
  await writeFile(temp, JSON.stringify(data, null, 2) + '\n');
  await rename(temp, path);
}

async function request(url, headers, format = 'json', wiki = false) {
  const attempts = wiki ? 5 : 3;
  for (let i = 0; i < attempts; i++) {
    while (!wiki && yahooPauseUntil > Date.now()) await sleep(yahooPauseUntil - Date.now());
    let status, retry, failure;
    try {
      const r = await fetch(url, { headers, signal: AbortSignal.timeout(30000) });
      status = r.status;
      // fc.yahoo.com can set the A3 cookie on a 404 response.
      if (format === 'cookie' && (r.ok || status === 404)) {
        await r.body?.cancel();
        return r.headers.get('set-cookie')?.match(/\bA3=[^;]+/)?.[0] || '';
      }
      if (r.ok) return format === 'text' ? await r.text() : await r.json();
      retry = r.headers.get('retry-after');
      await r.body?.cancel();
      failure = new Error(`${new URL(url).pathname} HTTP ${status}`);
    } catch (err) {
      failure = new Error(`${new URL(url).pathname}: ${err.name}`);
    }
    failure.status = status;
    if (status >= 400 && ![408, 429, 500, 502, 503, 504].includes(status)) throw failure;
    const requested = retry
      ? /^\d+$/.test(retry)
        ? Number(retry) * 1000
        : Date.parse(retry) - Date.now()
      : 0;
    const delay = Math.max(requested || 0, (wiki ? 5000 : 2000) * 2 ** i) + Math.floor(Math.random() * 1000);
    if (!wiki && status === 429) yahooPauseUntil = Math.max(yahooPauseUntil, Date.now() + delay);
    if (i === attempts - 1 || delay > 300000) throw failure;
    console.warn(`${failure.message}; retry in ${Math.ceil(delay / 1000)}s`);
    await sleep(delay);
  }
}

function cleanHtml(s) {
  return s
    .replace(/<(sup|style|script)\b[^>]*>[\s\S]*?<\/\1>/gi, '')
    .replace(/<[^>]*>/g, '')
    .replace(/&nbsp;|&#160;/gi, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&#39;/g, "'")
    .replace(/\[[^\]]*\]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}
function normalizeYahooSymbol(s) {
  return s.trim().toUpperCase().replaceAll('.', '-');
}
function parseConstituents(html) {
  const tables = [...html.matchAll(/<table\b[^>]*>[\s\S]*?<\/table>/gi)].map((m) => m[0]);
  const preferred = tables.find((t) => /^<table\b[^>]*\bid\s*=\s*["']constituents["']/i.test(t));
  const candidates = [];
  for (const table of preferred ? [preferred] : tables) {
    const rows = [...table.matchAll(/<tr\b[^>]*>([\s\S]*?)<\/tr>/gi)]
      .map((r) => [...r[1].matchAll(/<t[dh]\b[^>]*>([\s\S]*?)<\/t[dh]>/gi)].map((c) => cleanHtml(c[1])))
      .filter((r) => r.length);
    const headers = rows.shift() || [];
    const symbol = headers.findIndex((h) => /^(ticker( symbol)?|symbol)$/i.test(h));
    const name = headers.findIndex((h) => /^(security|company( name)?|name)$/i.test(h));
    if (symbol < 0 || name < 0 || !headers.some((h) => /sector|industry/i.test(h))) continue;
    candidates.push(
      rows.map((row) => ({ symbol: normalizeYahooSymbol(row[symbol] || ''), name: row[name] })),
    );
  }
  if (candidates.length !== 1) throw new Error(`Expected one constituent table, found ${candidates.length}`);
  return candidates[0];
}
function validate(source, items) {
  const [min, max] = bounds[source];
  if (
    !Array.isArray(items) ||
    items.length < min ||
    items.length > max ||
    items.some((x) => typeof x?.symbol !== 'string' || !/^[A-Z]{1,6}(-[A-Z])?$/.test(x.symbol) || !x.name) ||
    new Set(items.map((x) => x.symbol)).size !== items.length
  )
    throw new Error(`Invalid ${source} table (${items?.length} rows)`);
}
async function getUniverse() {
  const bySymbol = new Map();
  for (const [source, url] of Object.entries(SOURCES)) {
    const path = `public/data/universe/${source}.json`;
    let data,
      fallback = false;
    try {
      if (flags.offline) throw new Error('offline mode');
      if (source !== 'sp500') await sleep(3500);
      const html = await request(url, { 'User-Agent': wikiUA, Accept: 'text/html' }, 'text', true);
      const items = parseConstituents(html);
      validate(source, items);
      data = { source, url, fetchedAt: new Date().toISOString(), items };
    } catch (err) {
      console.warn(`::warning::${source}: ${err.message}; checking saved snapshot`);
      data = JSON.parse(await readFile(path, 'utf8'));
      const age = Date.now() - Date.parse(data.fetchedAt);
      if (
        data.source !== source ||
        data.url !== url ||
        !Number.isFinite(age) ||
        age < 0 ||
        age > 30 * 86400000
      )
        throw new Error(`Unusable or expired snapshot: ${source}`);
      validate(source, data.items);
      fallback = true;
    }
    if (!fallback && !LIMIT) await save(path, data);
    indexInfo[source] = { fetchedAt: data.fetchedAt, fallback, count: data.items.length };
    console.log(`${source}: ${data.items.length} (${fallback ? 'cache' : 'web'}, ${data.fetchedAt})`);
    for (const { symbol, name } of data.items) {
      if (!bySymbol.has(symbol)) bySymbol.set(symbol, { symbol, name, sources: [] });
      bySymbol.get(symbol).sources.push(source);
    }
  }
  return [...bySymbol.values()].sort((a, b) => a.symbol.localeCompare(b.symbol));
}

async function main() {
  if (
    !Number.isSafeInteger(MAX_CONCURRENCY) ||
    MAX_CONCURRENCY < 1 ||
    MAX_CONCURRENCY > 10 ||
    !Number.isSafeInteger(LIMIT) ||
    LIMIT < 0
  )
    throw new Error('Invalid concurrency or limit');
  const constituents = await getUniverse();
  const universe = LIMIT ? constituents.slice(0, LIMIT) : constituents;
  console.log(`Universe: ${universe.length} unique tickers`);
  if (flags['universe-only']) return;
  const sp500Series = await getChartSeries('^GSPC', '10y', '1d');
  if (sp500Series.length < 2200) throw new Error('Incomplete benchmark');
  await getYahooAuth();
  const rows = [];
  let next = 0,
    done = 0,
    chartFailures = 0,
    abort;
  async function worker() {
    while (!abort && next < universe.length) {
      const item = universe[next++];
      try {
        const summary = await getQuoteSummary(item.symbol);
        const data = summary?.quoteSummary?.result?.[0];
        if (!data || !Object.values(data.financialData || {}).some((v) => Number.isFinite(v?.raw)))
          throw new Error('Missing financial data');
        let chart = null;
        try {
          chart = await getChartSeries(item.symbol, '10y', '1d');
        } catch (err) {
          if (err.status === 429) throw err;
          chartFailures++;
          console.warn(`[neutral technical] ${item.symbol}: ${err.message}`);
        }
        rows.push(scoreTicker(item, sp500Series, data, chart));
      } catch (err) {
        console.warn(`[skip] ${item.symbol}: ${err.message}`);
        if ([429, 401, 403].includes(err.status)) abort = err;
      }
      done++;
      if (done % 25 === 0) console.log(`Processed ${done}/${universe.length}, scored ${rows.length}`);
      if (!LIMIT && (done - rows.length > universe.length * 0.1 || chartFailures > universe.length * 0.1))
        abort = new Error('Too many data failures');
      await sleep(200);
    }
  }
  await Promise.all(Array.from({ length: MAX_CONCURRENCY }, worker));
  if (abort) throw abort;
  rows.sort(
    (a, b) =>
      b.globalScore - a.globalScore ||
      b.qualityScore - a.qualityScore ||
      b.technicalScore - a.technicalScore ||
      a.symbol.localeCompare(b.symbol),
  );
  const top50 = rows.slice(0, 50).map((row, i) => ({ rank: i + 1, ...row }));
  if (
    !LIMIT &&
    (top50.length !== 50 || rows.length < 0.9 * universe.length || chartFailures > 0.1 * rows.length)
  )
    throw new Error('Insufficient coverage');
  const output = {
    generatedAt: new Date().toISOString(),
    sources: SOURCES,
    indexInfo,
    universeCount: universe.length,
    scoredCount: rows.length,
    chartFailures,
    methodology:
      'Average of financial health, profitability/moat, growth, valuation and technical scores. Technical score uses SMA50, SMA200, 52-week Mansfield RSC vs ^GSPC and 5y/10y CAGR vs ^GSPC.',
    top50,
  };
  const dest = LIMIT ? 'screener-test.json' : file;
  await save(dest, output);
  console.log(`Wrote ${dest} with ${top50.length} rows`);
}

function getYahooAuth() {
  if (!yahooAuthPromise)
    yahooAuthPromise = (async () => {
      const cookie = await request('https://fc.yahoo.com', { 'User-Agent': UA }, 'cookie');
      if (!cookie) throw new Error('Missing Yahoo cookie');
      const crumb = (
        await request(
          'https://query2.finance.yahoo.com/v1/test/getcrumb',
          { 'User-Agent': UA, Cookie: cookie },
          'text',
        )
      ).trim();
      if (!crumb || /[\s<>]/.test(crumb)) throw new Error('Invalid Yahoo crumb');
      return { cookie, crumb };
    })().catch((err) => {
      yahooAuthPromise = null;
      throw err;
    });
  return yahooAuthPromise;
}
async function getQuoteSummary(symbol, refresh = true) {
  const modules = 'assetProfile,financialData,defaultKeyStatistics,summaryDetail,price';
  const pending = getYahooAuth();
  const auth = await pending;
  const url = `https://query2.finance.yahoo.com/v10/finance/quoteSummary/${encodeURIComponent(symbol)}?modules=${modules}&crumb=${encodeURIComponent(auth.crumb)}`;
  try {
    return await request(url, { 'User-Agent': UA, Accept: 'application/json', Cookie: auth.cookie });
  } catch (err) {
    if (!refresh || err.status !== 401) throw err;
    if (pending === yahooAuthPromise) yahooAuthPromise = null;
    return getQuoteSummary(symbol, false);
  }
}
async function getChartSeries(symbol, range, interval) {
  const url = `https://query2.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(symbol)}?interval=${interval}&range=${range}`;
  const json = await request(url, { 'User-Agent': UA, Accept: 'application/json' });
  const result = json?.chart?.result?.[0];
  const closes = result?.indicators?.quote?.[0]?.close || [];
  const series = (result?.timestamp || [])
    .map((t, i) => ({ date: new Date(t * 1000), close: closes[i] }))
    .filter((x) => Number.isFinite(x.close) && x.close > 0);
  if (!series.length) throw new Error('no chart');
  return series;
}

// Same thresholds, rounding, fallbacks and weights as the original generator.
function scoreTicker(item, sp500Series, data, chart) {
  const f = data.financialData || {},
    k = data.defaultKeyStatistics || {},
    d = data.summaryDetail || {},
    price = data.price || {};
  const cash = raw(f.totalCash, 0),
    debt = raw(f.totalDebt, 0),
    ocf = raw(f.operatingCashflow, 0);
  const netCash = cash - debt;
  const netCashScore =
    netCash > 0
      ? 100
      : ocf > 0
        ? threshold(
            Math.abs(netCash) / ocf,
            [
              [1.5, 80],
              [3, 60],
              [5, 40],
            ],
            20,
            true,
          )
        : 15;
  const de = raw(f.debtToEquity);
  const debtScore =
    de == null
      ? debt === 0
        ? 100
        : 50
      : threshold(
          de > 5 ? de : de * 100,
          [
            [25, 100],
            [50, 85],
            [100, 65],
            [150, 45],
            [200, 25],
          ],
          10,
          true,
        );
  const current = raw(f.currentRatio),
    quick = raw(f.quickRatio);
  const financialHealthScore = avg([
    netCashScore,
    debtScore,
    current == null
      ? 50
      : threshold(
          current,
          [
            [2, 100],
            [1.5, 85],
            [1.1, 65],
            [0.8, 40],
          ],
          15,
        ),
    quick == null
      ? null
      : threshold(
          quick,
          [
            [1.5, 100],
            [1, 85],
            [0.7, 60],
            [0.5, 35],
          ],
          15,
        ),
  ]);
  const revenue = raw(f.totalRevenue, 0);
  const profitabilityScore = avg([
    margin(
      raw(f.operatingMargins),
      [
        [0.25, 100],
        [0.15, 85],
        [0.08, 60],
        [0.03, 35],
      ],
      10,
    ),
    margin(
      raw(f.grossMargins),
      [
        [0.6, 100],
        [0.4, 85],
        [0.2, 60],
        [0.1, 35],
      ],
      10,
    ),
    margin(
      raw(f.returnOnEquity),
      [
        [0.25, 100],
        [0.15, 85],
        [0.08, 60],
        [0, 30],
      ],
      5,
    ),
    margin(
      raw(f.returnOnAssets),
      [
        [0.12, 100],
        [0.07, 85],
        [0.04, 60],
        [0, 30],
      ],
      5,
    ),
    margin(
      revenue > 0 ? raw(f.freeCashflow, 0) / revenue : null,
      [
        [0.2, 100],
        [0.12, 85],
        [0.05, 60],
        [0, 35],
      ],
      10,
    ),
  ]);
  const growthScore = avg([
    margin(
      raw(f.revenueGrowth),
      [
        [0.2, 100],
        [0.1, 85],
        [0.05, 70],
        [0, 50],
      ],
      25,
    ),
    margin(
      raw(f.earningsGrowth),
      [
        [0.25, 100],
        [0.12, 85],
        [0.05, 70],
        [0, 50],
      ],
      20,
    ),
  ]);
  const trailing = raw(d.trailingPE, raw(k.trailingPE)),
    forward = raw(d.forwardPE, raw(k.forwardPE));
  const peg = raw(k.pegRatio),
    ev = raw(k.enterpriseToEbitda);
  const parts = [];
  if (trailing)
    parts.push(
      valuation(trailing, [
        [12, 95],
        [18, 85],
        [25, 65],
        [35, 40],
      ]),
    );
  if (forward)
    parts.push(
      valuation(forward, [
        [10, 95],
        [15, 85],
        [22, 65],
        [30, 40],
      ]),
    );
  if (peg != null)
    parts.push(
      valuation(peg, [
        [1, 100],
        [1.5, 85],
        [2.2, 60],
        [3, 35],
      ]),
    );
  if (ev)
    parts.push(
      valuation(ev, [
        [8, 95],
        [12, 80],
        [18, 60],
        [25, 35],
      ]),
    );
  const valuationScore = avg(parts);
  const technicalScore = chart ? calculateTechnicalScore(chart, sp500Series) : 50;
  const qualityScore = Math.round(financialHealthScore * 0.3 + profitabilityScore * 0.4 + growthScore * 0.3);
  const globalScore = avg([
    financialHealthScore,
    profitabilityScore,
    growthScore,
    valuationScore,
    technicalScore,
  ]);
  return {
    symbol: item.symbol,
    name: price.longName || price.shortName || item.name,
    sources: item.sources,
    globalScore,
    qualityScore,
    financialHealthScore,
    profitabilityScore,
    growthScore,
    valuationScore,
    technicalScore,
    price: raw(price.regularMarketPrice),
    currency: price.currency || 'USD',
  };
}
function raw(obj, fallback = null) {
  return obj?.raw ?? fallback;
}
function avg(values) {
  const xs = values.filter(Number.isFinite);
  return xs.length ? Math.round(xs.reduce((a, b) => a + b, 0) / xs.length) : 50;
}
function threshold(v, levels, fallback, lower = false) {
  for (const [t, score] of levels) if (lower ? v <= t : v >= t) return score;
  return fallback;
}
function margin(v, levels, fallback) {
  return v == null || Number.isNaN(v) ? 50 : threshold(v, levels, fallback);
}
function valuation(v, levels) {
  return v <= 0 ? 5 : threshold(v, levels, 15, true);
}
function sma(values, period) {
  return values.length < period ? null : values.slice(-period).reduce((a, b) => a + b, 0) / period;
}
function calculateTechnicalScore(stockSeries, sp500Series) {
  if (!stockSeries || stockSeries.length < 220) return 50;
  const closes = stockSeries.map((x) => x.close);
  const price = closes.at(-1);
  let score = 0;
  if (price > sma(closes, 50)) score += 25;
  if (price > sma(closes, 200)) score += 25;
  const rsc = mansfield(toWeekly(stockSeries), toWeekly(sp500Series), 52);
  if (Number.isFinite(rsc) && rsc > 0) score += 25;
  const cagr = cagrComparison(stockSeries, sp500Series, 10) || cagrComparison(stockSeries, sp500Series, 5);
  if (cagr && cagr.stock > cagr.sp500) score += 25;
  return score;
}
function mansfield(stockW, spW, period) {
  const sp = new Map(spW.map((x) => [x.date.toISOString().slice(0, 10), x.close]));
  const rs = stockW.map((x) => x.close / sp.get(x.date.toISOString().slice(0, 10))).filter(Number.isFinite);
  if (rs.length < period + 1) return null;
  return 10 * (rs.at(-1) / sma(rs, period) - 1);
}
function cagrComparison(stock, sp, years) {
  const end = stock.at(-1);
  const startDate = new Date(end.date);
  startDate.setUTCFullYear(startDate.getUTCFullYear() - years);
  const s0 = stock.find((x) => x.date >= startDate),
    p0 = sp.find((x) => x.date >= startDate);
  if (!s0 || !p0) return null;
  return {
    stock: Math.pow(end.close / s0.close, 1 / years) - 1,
    sp500: Math.pow(sp.at(-1).close / p0.close, 1 / years) - 1,
  };
}
function toWeekly(series) {
  const m = new Map();
  for (const x of series) m.set(`${x.date.getUTCFullYear()}-${isoWeek(x.date)}`, x);
  return [...m.values()];
}
function isoWeek(date) {
  const d = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()));
  const day = d.getUTCDay() || 7;
  d.setUTCDate(d.getUTCDate() + 4 - day);
  const start = new Date(Date.UTC(d.getUTCFullYear(), 0, 1));
  return Math.ceil(((d - start) / 86400000 + 1) / 7);
}
main().catch((err) => {
  console.error(err.message);
  process.exitCode = 1;
});
