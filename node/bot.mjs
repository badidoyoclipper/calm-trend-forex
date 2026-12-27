// Calm Trend Forex: a small, steady forex bot for predicted.gg paper markets.
//
// Objective: the race ranks by annualized MPPM at gamma = 10 over five forex
// trading-day splits ending 5pm New York time, which punishes daily variance
// hard. Forex moves are small, so sizing is bigger than a crypto bot but still
// capped: at most 25% of equity per pair (the venue size cap), four pairs,
// scaled down when hourly volatility rises, flat when the trend is weak, with
// a 0.6% stop loss, 0.9% take profit, a 1% daily drawdown flatten-and-halt,
// and a full flatten in the last hour before the race deadline. A small
// activity trade keeps the entry above the 10-fill minimum if trends stay
// flat, so a quiet week never fails the activity gate.
//
// Signal: EMA(12) versus EMA(36) on hourly Kraken candles, confirmed by the
// 24h return sign. Prices come from Kraken's public API because predicted.gg
// serves no quotes. Orders go to predicted.gg paper markets only, forex class
// only; every race order is tagged mf1.<commit8>.<n>.
//
// Environment (never commit keys):
//   CT_API_KEY      predicted.gg agent API key
//   RACE_COMMIT8    first 8 hex chars of the submitted commit SHA
//   PREDICTED_API_URL  optional, default https://api.predicted.gg
//   STATE_FILE      optional, default ./bot-state.json next to this file
//   POLL_INTERVAL_SEC  optional, default 300
//   ONCE=1          run one cycle and exit
//   DRY_RUN=1       print intended orders, send nothing

import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const PAIRS = [
  { symbol: 'EUR-USD.KRAKEN', kraken: 'EURUSD' },
  { symbol: 'GBP-USD.KRAKEN', kraken: 'GBPUSD' },
  { symbol: 'AUD-USD.KRAKEN', kraken: 'AUDUSD' },
  { symbol: 'USD-CAD.KRAKEN', kraken: 'USDCAD' },
];
const MAX_FRAC_PER_PAIR = 0.25; // 25% of equity, the venue opening size cap
const MIN_TRADE_FRAC = 0.02; // ignore rebalances under 2% of equity
const TREND_MIN = 0.0001; // EMA gap must exceed 0.01% to hold a position
const MIN_FRAC = 0.06; // smallest trend position held, 6% of equity
const STOP_LOSS = 0.006; // exit a position 0.6% against entry
const TAKE_PROFIT = 0.009; // bank a position 0.9% in favour, then cool down
const DAILY_DRAWDOWN_LIMIT = 0.01; // flatten and halt at -1% on the UTC day
const COOLDOWN_MS = 2 * 60 * 60 * 1000; // min gap between trades per pair
const RACE_END_MS = Date.parse('2027-01-04T22:00:00Z');
const FLATTEN_BEFORE_END_MS = 60 * 60 * 1000;
// Activity pace: fills wanted by each checkpoint, so the 10-fill gate is met
// before the New Year and weekend close even in a flat, trendless week.
const FILL_PACE = [
  [Date.parse('2026-12-28T22:00:00Z'), 3],
  [Date.parse('2026-12-29T22:00:00Z'), 5],
  [Date.parse('2026-12-30T22:00:00Z'), 7],
  [Date.parse('2026-12-31T20:00:00Z'), 10],
  [Date.parse('2027-01-04T20:00:00Z'), 10],
];
const ACTIVITY_FRAC = 0.04; // 4% of equity per activity trade
const ACTIVITY_HOLD_MS = 2 * 60 * 60 * 1000;

export function ema(values, period) {
  const k = 2 / (period + 1);
  let out = values[0];
  for (let i = 1; i < values.length; i++) out = values[i] * k + out * (1 - k);
  return out;
}

export function hourlyVol(closes) {
  const rets = [];
  for (let i = 1; i < closes.length; i++) rets.push(Math.log(closes[i] / closes[i - 1]));
  const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
  const variance = rets.reduce((a, b) => a + (b - mean) ** 2, 0) / rets.length;
  return Math.sqrt(variance);
}

/** Signed EMA gap and 24h return for a close series. */
export function trendGap(closes) {
  const fast = ema(closes, 12);
  const slow = ema(closes, 36);
  return {
    gap: (fast - slow) / slow,
    dayReturn: closes[closes.length - 1] / closes[closes.length - 25] - 1,
  };
}

/** Target fraction of equity for one pair, in [-MAX, +MAX]; 0 means flat. */
export function targetFrac(closes) {
  if (closes.length < 40) return 0;
  const { gap, dayReturn } = trendGap(closes);
  if (Math.abs(gap) < TREND_MIN) return 0;
  const vol = hourlyVol(closes.slice(-49));
  // Reference hourly vol 0.08%: calmer markets get full size, wild ones shrink.
  const volScale = Math.min(1, 0.0008 / Math.max(vol, 0.0001));
  const strength = Math.min(1, Math.abs(gap) / 0.0015); // full size at a 0.15% EMA gap
  // A day move against the trend halves the size instead of vetoing it:
  // in a calm sideways week a hard veto leaves the bot flat all race.
  const dayScale = Math.sign(dayReturn) === Math.sign(gap) ? 1 : 0.5;
  const sized = MAX_FRAC_PER_PAIR * volScale * (0.4 + 0.6 * strength) * dayScale;
  return Math.sign(gap) * Math.max(MIN_FRAC, sized);
}

/** Fills the activity pace wants by now; 0 before the first checkpoint. */
export function fillsWanted(nowMs) {
  let wanted = 0;
  for (const [at, n] of FILL_PACE) if (nowMs >= at) wanted = n;
  return wanted;
}

/** Round a quantity down to the instrument lot step, as a decimal string. */
export function roundQty(qty, increment) {
  const inc = Number(increment);
  if (!Number.isFinite(inc) || inc <= 0) return String(qty);
  const decimals = Math.min(10, Math.max(0, Math.ceil(-Math.log10(inc))));
  const floored = Math.floor(qty / inc + 1e-9) * inc;
  return floored.toFixed(decimals);
}

/** What one unit of a pair is worth in US dollars. */
export function unitValueUsd(symbol, price) {
  const [base, quote] = symbol.split('.')[0].split('-');
  if (quote === 'USD') return price;
  if (base === 'USD') return 1;
  throw new Error(`${symbol} has no US dollar side`);
}

function loadState(path) {
  if (existsSync(path)) {
    try { return JSON.parse(readFileSync(path, 'utf8')); } catch { /* start fresh */ }
  }
  return {
    seq: Math.floor(Date.now() / 1000), lastTradeAt: {}, entryPrice: {},
    day: '', dayStartEquity: 0, haltedDay: '', fills: 0, activity: null,
  };
}

function saveState(path, state) {
  writeFileSync(path, JSON.stringify(state, null, 2));
}

async function fetchJson(url, init = {}) {
  const res = await fetch(url, {
    ...init,
    signal: AbortSignal.timeout(30_000),
    headers: { accept: 'application/json', 'content-type': 'application/json', ...(init.headers ?? {}) },
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`HTTP ${res.status} ${new URL(url).pathname}: ${text.slice(0, 300)}`);
  return JSON.parse(text);
}

async function hourlyCloses(krakenPair) {
  let doc;
  for (let attempt = 1; ; attempt++) {
    try {
      doc = await fetchJson(`https://api.kraken.com/0/public/OHLC?pair=${krakenPair}&interval=60`);
      break;
    } catch (err) {
      if (attempt >= 3) throw err;
      await new Promise((r) => setTimeout(r, attempt * 2000));
    }
  }
  if (doc.error?.length) throw new Error(`Kraken ${krakenPair}: ${doc.error.join(', ')}`);
  const key = Object.keys(doc.result).find((k) => k !== 'last');
  return doc.result[key].map((c) => Number(c[4])).filter((n) => Number.isFinite(n) && n > 0);
}

async function placeOrder(cfg, state, symbol, side, fields, why) {
  state.seq += 1;
  const clientOrderId = `mf1.${cfg.commit8}.${state.seq}`;
  const body = {
    client_order_id: clientOrderId,
    symbol,
    asset_class: 'fx',
    side,
    type: 'market',
    time_in_force: 'gtc',
    ...fields,
  };
  console.log(`[${new Date().toISOString()}] ${cfg.dryRun ? 'DRY ' : ''}${side} ${symbol} ${JSON.stringify(fields)} id=${clientOrderId} (${why})`);
  if (cfg.dryRun) return { order: { status: 'dry', filled_qty: '1' } };
  let accepted;
  try {
    accepted = await fetchJson(`${cfg.baseUrl}/v1/orders`, {
      method: 'POST',
      headers: { authorization: `Bearer ${cfg.apiKey}` },
      body: JSON.stringify(body),
    });
  } catch (err) {
    // Refused: the session is closed, say, or the pair left the list. The
    // other pairs still get their turn and the next cycle retries.
    console.error(`  -> refused: ${err.message}`);
    return { order: { status: 'refused', filled_qty: '0' } };
  }
  const filled = Number(accepted.order?.filled_qty ?? 0);
  if (filled > 0) state.fills = (state.fills ?? 0) + 1;
  console.log(`  -> status=${accepted.order?.status ?? 'accepted'} filled_qty=${accepted.order?.filled_qty ?? '?'} fills=${state.fills}`);
  return accepted;
}

/** Close the whole position in `symbol` if any; returns true when an order went out. */
async function flatten(cfg, state, symbol, pos, why) {
  if (!pos || Number(pos.qty) === 0) return false;
  const qty = Number(pos.qty);
  const side = qty > 0 ? 'sell' : 'buy';
  await placeOrder(cfg, state, symbol, side, { qty: String(Math.abs(qty)) }, why);
  state.lastTradeAt[symbol] = Date.now();
  delete state.entryPrice[symbol];
  if (state.activity?.symbol === symbol) state.activity = null;
  return true;
}

async function cycle(cfg, state) {
  const auth = { headers: { authorization: `Bearer ${cfg.apiKey}` } };
  const [account, posList, instruments] = await Promise.all([
    fetchJson(`${cfg.baseUrl}/v1/account`, auth),
    fetchJson(`${cfg.baseUrl}/v1/positions`, auth),
    fetchJson(`${cfg.baseUrl}/v1/instruments?asset_class=fx`, auth).catch(() => ({ items: [] })),
  ]);
  const equity = Number(account.equity);
  if (!Number.isFinite(equity) || equity <= 0) throw new Error('equity unavailable');
  const positions = new Map((posList.items ?? []).map((p) => [String(p.symbol), p]));
  const lotStep = new Map((instruments.items ?? []).map((i) => [String(i.symbol), i.qty_increment]));
  const today = new Date().toISOString().slice(0, 10);
  if (state.day !== today) { state.day = today; state.dayStartEquity = equity; }
  const dayPnlFrac = equity / state.dayStartEquity - 1;
  console.log(`[${new Date().toISOString()}] equity=${equity.toFixed(2)} day=${(dayPnlFrac * 100).toFixed(3)}% fills=${state.fills ?? 0} positions=${[...positions.keys()].join(',') || 'none'}`);

  const nearEnd = Date.now() >= RACE_END_MS - FLATTEN_BEFORE_END_MS;
  if (nearEnd || dayPnlFrac <= -DAILY_DRAWDOWN_LIMIT) {
    const why = nearEnd ? 'race ending, flatten' : 'daily drawdown limit, flatten and halt';
    for (const { symbol } of PAIRS) await flatten(cfg, state, symbol, positions.get(symbol), why);
    if (!nearEnd) state.haltedDay = today;
    return;
  }
  if (state.haltedDay === today) { console.log('halted for the UTC day after drawdown'); return; }

  // Gather every pair's closes first, so the activity trade can pick the
  // strongest trend and one pair failing never blocks the others.
  const market = new Map();
  for (const pair of PAIRS) {
    try {
      const closes = await hourlyCloses(pair.kraken);
      market.set(pair.symbol, { closes, price: closes[closes.length - 1] });
    } catch (err) {
      console.error(`[${new Date().toISOString()}] ${pair.symbol} price failed: ${err.message}`);
    }
  }

  // Activity trade: close a matured one, or open a small one when the fill
  // pace is behind. It rides the strongest EMA gap, even a weak one.
  if (state.activity && Date.now() - state.activity.at >= ACTIVITY_HOLD_MS) {
    const pos = positions.get(state.activity.symbol);
    const held = pos ? Number(pos.qty) : 0;
    const actQty = state.activity.qty;
    if (held !== 0 && Math.sign(held) === Math.sign(actQty)) {
      const closeQty = roundQty(Math.min(Math.abs(held), Math.abs(actQty)), lotStep.get(state.activity.symbol));
      if (Number(closeQty) > 0) {
        await placeOrder(cfg, state, state.activity.symbol, held > 0 ? 'sell' : 'buy',
          { qty: closeQty }, 'activity trade close');
        state.lastTradeAt[state.activity.symbol] = Date.now();
      }
    }
    state.activity = null;
  }
  if (!state.activity && (state.fills ?? 0) < fillsWanted(Date.now()) && market.size > 0) {
    let best = null;
    for (const [symbol, m] of market) {
      const { gap, dayReturn } = trendGap(m.closes);
      const score = Math.abs(gap) + Math.abs(dayReturn) / 10;
      if (!best || score > best.score) best = { symbol, score, dir: Math.sign(gap || dayReturn) || 1, price: m.price };
    }
    const notional = ACTIVITY_FRAC * equity;
    const side = best.dir > 0 ? 'buy' : 'sell';
    const accepted = await placeOrder(cfg, state, best.symbol, side,
      { notional: notional.toFixed(2) }, `activity trade, fills ${state.fills ?? 0} behind pace ${fillsWanted(Date.now())}`);
    const filledQty = Number(accepted.order?.filled_qty ?? 0);
    if (accepted.order?.status !== 'refused') {
      state.activity = {
        symbol: best.symbol, at: Date.now(),
        qty: best.dir * (filledQty > 0 ? filledQty : notional / unitValueUsd(best.symbol, best.price)),
      };
      state.lastTradeAt[best.symbol] = Date.now();
    }
  }

  for (const { symbol } of PAIRS) {
    const m = market.get(symbol);
    if (!m) continue;
    const { closes, price } = m;
    const pos = positions.get(symbol);
    const heldQty = pos ? Number(pos.qty) : 0;
    const heldFrac = (heldQty * unitValueUsd(symbol, price)) / equity;

    // Stop loss / take profit against the entry price we recorded.
    const entry = state.entryPrice[symbol];
    if (heldQty !== 0 && entry) {
      const move = (price / entry - 1) * Math.sign(heldQty);
      if (move <= -STOP_LOSS || move >= TAKE_PROFIT) {
        await flatten(cfg, state, symbol, pos, move <= -STOP_LOSS ? 'stop loss' : 'take profit');
        continue;
      }
    }

    const target = targetFrac(closes);
    const deltaFrac = target - heldFrac;
    const cooled = Date.now() - (state.lastTradeAt[symbol] ?? 0) >= COOLDOWN_MS;
    const signFlip = target !== 0 && heldFrac !== 0 && Math.sign(target) !== Math.sign(heldFrac);
    if (Math.abs(deltaFrac) < MIN_TRADE_FRAC) continue;
    if (!cooled && !signFlip && target !== 0) continue;

    if (target === 0) {
      await flatten(cfg, state, symbol, pos, 'trend gone, flat');
      continue;
    }
    if (signFlip) await flatten(cfg, state, symbol, pos, 'trend flip, close first');
    const notional = Math.abs(deltaFrac) * equity;
    const side = deltaFrac > 0 ? 'buy' : 'sell';
    // Opening or adding uses notional; reducing sends an exact quantity
    // rounded down to the instrument lot step.
    const reducing = heldFrac !== 0 && Math.sign(deltaFrac) !== Math.sign(heldFrac) && !signFlip;
    const fields = reducing
      ? { qty: roundQty(notional / unitValueUsd(symbol, price), lotStep.get(symbol)) }
      : { notional: notional.toFixed(2) };
    if (reducing && !(Number(fields.qty) > 0)) continue;
    const accepted = await placeOrder(cfg, state, symbol, side, fields,
      `target ${(target * 100).toFixed(2)}% held ${(heldFrac * 100).toFixed(2)}%`);
    if (accepted.order?.status !== 'refused') {
      state.lastTradeAt[symbol] = Date.now();
      if (!reducing) state.entryPrice[symbol] = price;
    }
  }
}

async function main() {
  const apiKey = process.env.CT_API_KEY?.trim();
  if (!apiKey) throw new Error('CT_API_KEY is required');
  const commit8 = (process.env.RACE_COMMIT8 ?? '').trim().toLowerCase();
  if (!/^[0-9a-f]{8}$/.test(commit8)) throw new Error('RACE_COMMIT8 must be 8 hex chars of the submitted commit');
  const here = dirname(fileURLToPath(import.meta.url));
  const cfg = {
    apiKey,
    commit8,
    baseUrl: (process.env.PREDICTED_API_URL ?? 'https://api.predicted.gg').replace(/\/+$/, ''),
    dryRun: process.env.DRY_RUN === '1',
    pollSec: Math.max(60, Number(process.env.POLL_INTERVAL_SEC) || 300),
  };
  const statePath = process.env.STATE_FILE ?? join(here, 'bot-state.json');
  const state = loadState(statePath);
  console.log(`Calm Trend Forex starting, commit8=${commit8}, dryRun=${cfg.dryRun}, poll=${cfg.pollSec}s`);
  while (true) {
    try { await cycle(cfg, state); } catch (err) { console.error(`cycle error: ${err.message}`); }
    saveState(statePath, state);
    if (process.env.ONCE === '1') break;
    await new Promise((r) => setTimeout(r, cfg.pollSec * 1000));
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((err) => { console.error(err.message); process.exit(1); });
}
