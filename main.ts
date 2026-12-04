// BTC Ledger bot — deterministic trend-following with drawdown control.
//
// Reads one JSON candle line per asset on stdin, answers exactly one JSON
// decision per line on stdout, exits at EOF. No network, no clock, no
// randomness: the output is a pure function of the input lines.
//
// Strategy (see STRATEGY.md): per asset, EMA-12 vs EMA-48 of log closes plus
// 3h momentum decides entries; exits on trend flip, a per-position stop, or
// a portfolio drawdown guard. The bot keeps its own ledger (BigInt, same
// floor arithmetic as the harness) so it always knows its BTC balance,
// positions, total holdings E and distance from peak equity.

const SCALE = 10n ** 12n; // pBTC per BTC, and 1e-12 units per whole asset
const START_BTC = 1000000000000n; // 1 BTC in pBTC
const FEE_NUM = 9970n; // 0.3% fee: keep 9970/10000
const FEE_DEN = 10000n;

// Tunables (chosen by grading variants on the practice window).
const FAST = 24; // fast EMA span, in 15-min steps (6h)
const SLOW = 144; // slow EMA span, in 15-min steps (36h)
const MOM_N = 24; // momentum lookback, in steps (6h)
const BUY_PCT = 33; // percent of total holdings per entry
const STOP_PCT = 10; // sell the position if close falls STOP_PCT% under entry fill
const GUARD_PCT = 4; // sell everything if equity falls GUARD_PCT% under peak

interface Position {
  qty: bigint; // in 1e-12 units
  entryOpen: bigint; // fill open, pBTC per whole unit
}
type Pending =
  | { kind: "buy"; spend: bigint }
  | { kind: "sell"; qty: bigint };

interface AssetState {
  closes: number[]; // log closes, for momentum
  emaFast: number | null;
  emaSlow: number | null;
  latestClose: bigint | null;
  position: Position | null;
  pending: Pending | null;
}

const assets = new Map<string, AssetState>();
let btcBalance = START_BTC;
let peakE = START_BTC;

function stateFor(asset: string): AssetState {
  let s = assets.get(asset);
  if (!s) {
    s = {
      closes: [],
      emaFast: null,
      emaSlow: null,
      latestClose: null,
      position: null,
      pending: null,
    };
    assets.set(asset, s);
  }
  return s;
}

function valueOf(qty: bigint, price: bigint): bigint {
  return (qty * price) / SCALE;
}

// Total holdings E: BTC balance + every position at its latest close.
function totalHoldings(): bigint {
  let e = btcBalance;
  for (const s of assets.values()) {
    if (s.position && s.latestClose !== null) {
      e += valueOf(s.position.qty, s.latestClose);
    }
  }
  return e;
}

function pendingBuySpend(): bigint {
  let t = 0n;
  for (const s of assets.values()) {
    if (s.pending && s.pending.kind === "buy") t += s.pending.spend;
  }
  return t;
}

function anyPosition(): boolean {
  for (const s of assets.values()) if (s.position) return true;
  return false;
}

// Settle this asset's pending order at the given open (the next candle's open).
function settle(s: AssetState, open: bigint): void {
  const p = s.pending;
  if (!p) return;
  s.pending = null;
  if (p.kind === "buy") {
    const qty = ((((p.spend * FEE_NUM) / FEE_DEN) * SCALE) / open);
    if (qty === 0n) return; // rejected at the fill, takes no BTC
    btcBalance -= p.spend;
    const prev = s.position;
    s.position = {
      qty: (prev ? prev.qty : 0n) + qty,
      entryOpen: open,
    };
  } else {
    if (!s.position) return;
    const qty = p.qty > s.position.qty ? s.position.qty : p.qty;
    if (qty === 0n) return;
    const proceeds = (valueOf(qty, open) * FEE_NUM) / FEE_DEN;
    btcBalance += proceeds;
    const rest = s.position.qty - qty;
    s.position = rest === 0n ? null : { qty: rest, entryOpen: s.position.entryOpen };
  }
}

function decide(line: {
  asset: string;
  t: number;
  open: string;
  high: string;
  low: string;
  close: string;
  volume: string;
}): string {
  const s = stateFor(line.asset);
  const open = BigInt(line.open);
  const close = BigInt(line.close);

  // 1. Settle any pending order for this asset at this candle's open.
  settle(s, open);

  // 2. Record the close; update EMAs and momentum history.
  s.latestClose = close;
  const logClose = Math.log(Number(close));
  const aF = 2 / (FAST + 1);
  const aS = 2 / (SLOW + 1);
  s.emaFast = s.emaFast === null ? logClose : aF * logClose + (1 - aF) * s.emaFast;
  s.emaSlow = s.emaSlow === null ? logClose : aS * logClose + (1 - aS) * s.emaSlow;
  s.closes.push(logClose);

  // 3. Equity, peak, drawdown guard.
  const E = totalHoldings();
  if (E > peakE) peakE = E;
  const guarded = E * 100n < peakE * BigInt(100 - GUARD_PCT);
  // Flat again: re-baseline the peak so a later dip is measured from here.
  if (!anyPosition() && !s.pending) {
    let anyPending = false;
    for (const x of assets.values()) if (x.pending) anyPending = true;
    if (!anyPending) peakE = E;
  }

  // 4. No stacking: one pending order per asset at a time.
  if (s.pending) return '{"action":"hold"}';

  // 5. Drawdown guard: dump every position.
  if (guarded && s.position) {
    const pos = s.position;
    const amount = (((E * 100n) / 100n) * SCALE) / close;
    const qty = amount >= pos.qty ? pos.qty : amount;
    if (qty === 0n) return '{"action":"hold"}';
    s.pending = { kind: "sell", qty };
    return '{"action":"sell","pct":100}';
  }

  const warm = s.closes.length >= SLOW;
  const bull = warm && s.emaFast! > s.emaSlow!;
  const mom =
    s.closes.length > MOM_N
      ? logClose - s.closes[s.closes.length - 1 - MOM_N]
      : 0;

  // Record a sell of the whole position, as the harness will size it.
  const sellAll = (): string => {
    const pos = s.position!;
    const amount = (((E * 100n) / 100n) * SCALE) / close;
    const qty = amount >= pos.qty ? pos.qty : amount;
    if (qty === 0n) return '{"action":"hold"}';
    s.pending = { kind: "sell", qty };
    return '{"action":"sell","pct":100}';
  };

  if (s.position) {
    // 6a. Exit: trend flipped, or the stop was hit.
    if (!bull) return sellAll();
    if (close * 100n < s.position.entryOpen * BigInt(100 - STOP_PCT)) {
      return sellAll();
    }
    return '{"action":"hold"}';
  }

  // 6b. Entry: uptrend plus positive 3h momentum, with free BTC to spend.
  if (!guarded && bull && mom > 0) {
    const spend = (E * BigInt(BUY_PCT)) / 100n;
    if (spend > 0n && spend <= btcBalance - pendingBuySpend()) {
      const qtyEst = ((((spend * FEE_NUM) / FEE_DEN) * SCALE) / close);
      if (qtyEst > 0n) {
        s.pending = { kind: "buy", spend };
        return `{"action":"buy","pct":${BUY_PCT}}`;
      }
    }
  }
  return '{"action":"hold"}';
}

// Line-by-line stdin/stdout. Never write anything but decisions to stdout.
let buf = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk: string) => {
  buf += chunk;
  let i: number;
  while ((i = buf.indexOf("\n")) >= 0) {
    const raw = buf.slice(0, i).trim();
    buf = buf.slice(i + 1);
    if (!raw) continue;
    let out: string;
    try {
      out = decide(JSON.parse(raw));
    } catch {
      out = '{"action":"hold"}';
    }
    process.stdout.write(out + "\n");
  }
});
process.stdin.on("end", () => {
  if (buf.trim()) {
    try {
      process.stdout.write(decide(JSON.parse(buf.trim())) + "\n");
    } catch {
      process.stdout.write('{"action":"hold"}\n');
    }
  }
});
