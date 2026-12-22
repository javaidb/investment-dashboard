/**
 * What the board would have said, and what happened next.
 *
 * Two backtests, both run through the real engine — the same
 * `computePositionActions` the live board calls — so what is being graded is
 * the rules as they are written today, not a second copy that could drift.
 *
 *  - Across every tracked asset (`UniverseBacktest`). Each asset is treated as
 *    a small position bought a year earlier, and each suggestion the board
 *    would have made on it is scored. This is the broad question: does this
 *    kind of suggestion tend to be right, on any stock?
 *
 *  - On what you actually held (`scoreReplay`). Your real positions, weights
 *    and trades, week by week. Narrower, but it is the only one that can test
 *    the rules about size — bands, sector caps — and compare with what you did.
 *
 * What neither can tell you:
 *
 *  - They apply today's roles, bands and rules to the past. Your framework has
 *    no history.
 *  - Exit verdicts are left out. "Marked for exit" is a decision made with what
 *    you know now; replaying it backwards grades the board on hindsight.
 *  - Anything without a history is silent: price targets, earnings dates,
 *    insiders, Fibonacci zones, the basing record and the risk record.
 *  - They sample weekly, so a signal that came and went inside a week is missed.
 */
import {
  computePositionActions, PositionAction, TrimPolicy, TrimPosition, TrimIndicators,
  RecentTrim, RecentBuy, MarketContext,
} from './trimEngine';
import { ResolvedPosition } from './framework';
import { SectorOverride } from '../data/framework-overrides';

export interface ReplaySnapshot {
  date: string;
  positions: TrimPosition[];
  indicators: Record<string, TrimIndicators>;
  recentTrims: Record<string, RecentTrim>;
  recentBuys: Record<string, RecentBuy>;
  market: MarketContext | null;
  /** Price move over the next 20 and 60 sessions. Never shown to the engine. */
  forward: Record<string, Record<string, number | null>>;
  /** The lowest close inside the same 20 and 60 sessions, as a percent of that day's. */
  forwardLow?: Record<string, Record<string, number | null>>;
  /** Whether you traded it within two weeks after. */
  traded: Record<string, { buy: boolean; sell: boolean }>;
}

/** One batch of `POST /api/pnl/signal-backtest`. */
export interface UniverseBatch {
  dates: string[];
  market: Record<string, MarketContext | null>;
  bySymbol: Record<string, {
    date: string;
    close: number;
    /** The close a year earlier: the stand-in for a cost basis. */
    cost: number;
    ind: TrimIndicators;
    f: Record<string, number | null>;
    /** The lowest close inside each window, as a percent of this day's close. */
    lo?: Record<string, number | null>;
  }[]>;
}

export interface AuditCell {
  count: number;
  /** Share after which the price moved the way the suggestion implied. */
  rightPct: number | null;
  /** Average price move afterwards, as it happened — not signed. */
  meanPct: number | null;
  /**
   * How much better the suggestion did than the typical asset over the same
   * days, in percentage points, signed so that positive always means the
   * suggestion was right: after an add the asset rose more than average; after
   * a trim or a sell it rose less, or fell more.
   */
  edgePct: number | null;
  /**
   * Distinct weeks the outcomes came from. A market dip fires the same add on
   * dozens of assets at once; that is one event, however many rows it fills.
   */
  weeks: number;
  /** The same edge, in the earlier and the later half of the period tested. */
  halves: [number | null, number | null];
  /** The typical lowest point reached inside the window, in percent. */
  dipPct?: number | null;
  /**
   * Trims only: what selling the slice and buying it back
   * `REBUY_PCT` lower would have done against simply holding it, in points.
   * See `rebuyPayoff`. `rebuyEdgePct` is that against the same trade on the
   * average asset over the same days, which is what says the *signal* chose
   * its moment — any trim looks poor in a rising market.
   */
  rebuyPct?: number | null;
  rebuyEdgePct?: number | null;
  rebuyHalves?: [number | null, number | null];
  /** Share of them where the buy-back price was reached. */
  filledPct?: number | null;
}

export interface AuditRow {
  direction: 'sell' | 'trim' | 'add';
  /** `ask` carried an amount; `close` was only near a trigger. */
  state: 'ask' | 'close';
  kind: string;
  proposals: number;
  /** Distinct assets it fired on. */
  assets: number;
  followed: number;
  at: Record<string, { all: AuditCell; followed: AuditCell; ignored: AuditCell } & Partial<RegimeSplit>>;
}

/**
 * One set of suggestions, split by the market dial on the day each was made:
 * two or more of trend, rates, stress and breadth against buying, or not.
 */
export interface RegimeSplit {
  riskOff: AuditCell;
  calm: AuditCell;
}

export interface ReplayAudit {
  from: string | null;
  to: string | null;
  weeks: number;
  proposals: number;
  /** Assets with enough history to be judged at all. */
  assets: number;
  horizons: number[];
  byKind: AuditRow[];
  /**
   * Every add, of whatever kind, split by the market dial — per horizon. This
   * is the evidence for or against `policy.marketDial`: if adds made in
   * risk-off conditions do no worse, the rule would only cost you entries.
   */
  addsByRegime?: Record<string, RegimeSplit>;
}

export type Verdict = 'worked' | 'backfired' | 'mixed' | 'flat' | 'thin';

/**
 * Outcomes from fewer distinct weeks than this and a line is an anecdote,
 * whatever it says. Weeks, not rows: rows from the same week share one market.
 */
export const MIN_WEEKS = 10;
/** An average edge inside this many points of zero is no effect worth naming. */
export const FLAT_EDGE_PTS = 2;

/**
 * One word for a row, so the table can be read without decoding a number.
 *
 * The longest horizon sets the direction. To be called worked or backfired it
 * must also be backed three ways: the shortest horizon points the same way,
 * and so do the earlier and the later half of the period on their own. An edge
 * that fails any of those is real in the table but not a record to lean on.
 */
export function verdictOf(row: Pick<AuditRow, 'at'> | undefined): Verdict {
  return judge(row, c => ({ edge: c.edgePct, halves: c.halves }));
}

function judge(
  row: Pick<AuditRow, 'at'> | undefined,
  read: (c: AuditCell) => { edge: number | null | undefined; halves: (number | null)[] | undefined },
): Verdict {
  const hs = Object.keys(row?.at ?? {}).map(Number).sort((a, b) => a - b);
  const long = row?.at[hs[hs.length - 1]]?.all;
  const short = row?.at[hs[0]]?.all;
  const l = long ? read(long) : null;
  if (!long || !l || long.weeks < MIN_WEEKS || l.edge == null) return 'thin';
  if (Math.abs(l.edge) < FLAT_EDGE_PTS) return 'flat';
  const dir = Math.sign(l.edge);
  const agrees = (v: number | null | undefined) => v != null && Math.sign(v) === dir;
  if (!agrees(short ? read(short).edge : null) || !(l.halves ?? [null]).every(agrees)) return 'mixed';
  return dir > 0 ? 'worked' : 'backfired';
}

/**
 * How far below the sale a buy-back is assumed to be placed, in percent.
 *
 * A fixed, stated distance rather than "the low": nobody buys the low, and a
 * score that assumed it would flatter every trim.
 */
export const REBUY_PCT = 5;

/**
 * What a trim earned against holding, as a trade that could really be made:
 * sell the slice, and buy it back if price closes `REBUY_PCT` lower inside
 * the window.
 *
 *  - It did: the slice is back, `REBUY_PCT` cheaper. That is the gain.
 *  - It did not: the slice is gone, and whatever the price did since is the
 *    result — a loss of the move if it rose, a gain of it if it drifted down.
 *
 * In points of the slice, positive meaning the trim beat holding.
 */
export function rebuyPayoff(move: number | null | undefined, low: number | null | undefined): number | null {
  if (move == null || low == null) return null;
  return low <= -REBUY_PCT ? REBUY_PCT : -move;
}

/**
 * The same strict test as `verdictOf`, on the buy-back result. Trims and
 * sells only: it answers the question the end-of-window move cannot — whether
 * taking some off left you better placed, even when the price ended higher.
 */
export function rebuyVerdictOf(row: (Pick<AuditRow, 'at'> & { direction?: string }) | undefined): Verdict {
  // A sell is not a trade to be reversed: it is right if the price then fell,
  // and the price test already asks that
  if (row?.direction !== 'trim') return 'thin';
  return judge(row, c => ({ edge: c.rebuyEdgePct, halves: c.rebuyHalves }));
}

/**
 * Where a kind of suggestion stands, for the board to act on.
 *
 *  - `proven`: it has passed the strict test. For an add that means the price
 *    then did better than the typical asset, and for a sell that it
 *    did worse. A trim has two honest ways to be right — the price did worse
 *    than typical, or a buy-back lower beat holding by more than it did on
 *    the average asset — and either counts.
 *  - `against`: it has failed the test in the wrong direction, and nothing
 *    speaks for it. Acting on it has done worse than not.
 *  - `unproven`: everything else. No record, too few weeks, no clear effect,
 *    or the horizons and the halves disagree.
 */
export type Standing = 'proven' | 'against' | 'unproven';
export function standingOf(row: (Pick<AuditRow, 'at'> & { direction?: string }) | undefined): Standing {
  const v = verdictOf(row);
  if (row?.direction === 'add') return v === 'worked' ? 'proven' : v === 'backfired' ? 'against' : 'unproven';
  const r = rebuyVerdictOf(row);
  if (v === 'worked' || r === 'worked') return 'proven';
  // Neither test speaks for it by this point, so one failing is enough
  if (v === 'backfired' || r === 'backfired') return 'against';
  return 'unproven';
}

/** "TRANCHE 2/3" and "TRANCHE 1/3" are one kind of suggestion; so are LOCK +100% and +200%. */
export function kindOfTag(tag: string): string {
  return String(tag || '')
    .replace(/\*/g, '')
    .replace(/[+-]?\d+(\.\d+)?%?/g, '')
    .replace(/\/|·|@/g, ' ')
    .replace(/\s+/g, ' ')
    .trim() || 'OTHER';
}

/**
 * The Monday of a date's week. The backtests sample one day a week, so for
 * them this changes nothing; the live record is daily, and there five
 * suggestions first seen Monday to Friday are still one week of evidence.
 */
function weekOf(date: string): string {
  const t = Date.parse(`${date}T00:00:00Z`);
  if (!Number.isFinite(t)) return date;
  const dow = (new Date(t).getUTCDay() + 6) % 7;
  return new Date(t - dow * 864e5).toISOString().slice(0, 10);
}

/** One suggestion and what followed it. Also a row of `GET /api/pnl/board-audit`. */
export interface Proposal {
  date: string;
  symbol: string;
  direction: 'sell' | 'trim' | 'add';
  state: 'ask' | 'close';
  kind: string;
  followed: boolean;
  moves: Record<string, number | null>;
  baseline: Record<string, number | null>;
  /** What the market dial said that day; null or absent where it is not known. */
  riskOff?: boolean | null;
  /** The lowest close inside each window, as a percent of the day's close. */
  lows?: Record<string, number | null>;
  /** What `rebuyPayoff` came to on the typical asset over the same days. */
  baselineRebuy?: Record<string, number | null>;
  /** Live record only: first seen after days on which nothing was logged. */
  afterGap?: boolean;
}

const mean = (xs: number[]) => (xs.length ? xs.reduce((s, v) => s + v, 0) / xs.length : null);

/**
 * The comparison is against the *typical* asset, so it is a median, not a mean.
 *
 * A few names triple in sixty days and drag the mean far above what most
 * assets did. Measured against that, every trim looks right (the trimmed name
 * rose less than an average nobody actually earned) and every add looks wrong.
 * The median is what an asset picked at random did.
 */
const median = (xs: number[]) => {
  if (xs.length === 0) return null;
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};

/**
 * Is this row a suggestion worth scoring, and of what kind?
 *
 * Holds are not, unless they are one step from a trigger. Verdict-driven rows
 * are not — see the note at the top. A signal with no size is a note.
 */
function suggestionOf(a: PositionAction): Pick<Proposal, 'direction' | 'state' | 'kind'> | null {
  const waiting = a.direction === 'hold' && a.pending && a.near;
  if (a.direction === 'hold' && !waiting) return null;
  if (a.direction === 'enter' || a.suppressed) return null;
  if (/^(EXIT|STOP)/.test(a.reasonTag)) return null;
  if (a.add?.onExit || a.add?.informational) return null;
  return {
    direction: (waiting ? a.pending : a.direction) as Proposal['direction'],
    state: waiting ? 'close' : 'ask',
    kind: kindOfTag(a.reasonTag),
  };
}

/** How a line of the audit is named: the same string for a board row and for an `AuditRow`. */
export const recordKey = (r: Pick<AuditRow, 'direction' | 'state' | 'kind'>) => `${r.direction}|${r.state}|${r.kind}`;

/** The line of the audit a board row belongs to, or null if it is not a scored suggestion. */
export function recordKeyOf(a: PositionAction): string | null {
  const sug = suggestionOf(a);
  return sug ? recordKey(sug) : null;
}

/** A scorer for cells drawn from one set of suggestions: they share its midpoint. */
function cellMaker(proposals: Proposal[]) {
  // Midpoint of the period the suggestions span, for the two-halves check
  const times = proposals.map(p => Date.parse(p.date)).filter(Number.isFinite);
  const mid = times.length ? (Math.min(...times) + Math.max(...times)) / 2 : 0;

  const cell = (list: Proposal[], h: number): AuditCell => {
    const done = list.filter(p => p.moves[h] != null);
    if (done.length === 0) return { count: 0, rightPct: null, meanPct: null, edgePct: null, weeks: 0, halves: [null, null] };
    const sign = (p: Proposal) => (p.direction === 'add' ? 1 : -1);
    const scored = done.filter(p => p.baseline[h] != null);
    const edge = (p: Proposal) => sign(p) * ((p.moves[h] as number) - (p.baseline[h] as number));

    // The buy-back, for anything that takes shares off
    const lows = done.map(p => p.lows?.[h]).filter((v): v is number => v != null);
    const sold = list.length > 0 && list[0].direction === 'trim';
    const payoffs = sold
      ? done.map(p => ({ p, pay: rebuyPayoff(p.moves[h], p.lows?.[h]) })).filter((x): x is { p: Proposal; pay: number } => x.pay != null)
      : [];
    const against = payoffs.filter(x => x.p.baselineRebuy?.[h] != null);
    const rebuyEdge = (x: { p: Proposal; pay: number }) => x.pay - (x.p.baselineRebuy![h] as number);
    const rebuy = payoffs.length === 0 ? {} : {
      // Averages, not middles, and on purpose. The buy-back is reached more
      // often than not, so the middle result is simply the buy-back distance
      // for the signal and for everything else alike — it says nothing. What
      // separates a good trim from a bad one is the tail: how much was given up
      // on the ones that ran away. Only an average carries that.
      rebuyPct: mean(payoffs.map(x => x.pay)),
      rebuyEdgePct: mean(against.map(rebuyEdge)),
      rebuyHalves: [
        mean(against.filter(x => Date.parse(x.p.date) <= mid).map(rebuyEdge)),
        mean(against.filter(x => Date.parse(x.p.date) > mid).map(rebuyEdge)),
      ] as [number | null, number | null],
      filledPct: (payoffs.filter(x => (x.p.lows![h] as number) <= -REBUY_PCT).length / payoffs.length) * 100,
    };
    return {
      dipPct: median(lows),
      ...rebuy,
      count: done.length,
      rightPct: (done.filter(p => sign(p) * (p.moves[h] as number) > 0).length / done.length) * 100,
      meanPct: mean(done.map(p => p.moves[h] as number)),
      // The typical gap, for the same reason the baseline is a median
      edgePct: median(scored.map(edge)),
      weeks: new Set(done.map(p => weekOf(p.date))).size,
      halves: [
        median(scored.filter(p => Date.parse(p.date) <= mid).map(edge)),
        median(scored.filter(p => Date.parse(p.date) > mid).map(edge)),
      ],
    };
  };
  return cell;
}

/** The same suggestions, apart by what the market dial said on the day. Unknown days are in neither. */
const byRegime = (list: Proposal[], h: number, cell: (l: Proposal[], h: number) => AuditCell): RegimeSplit => ({
  riskOff: cell(list.filter(p => p.riskOff === true), h),
  calm: cell(list.filter(p => p.riskOff === false), h),
});

function summarise(proposals: Proposal[], horizons: number[]): AuditRow[] {
  const cell = cellMaker(proposals);

  const groups = new Map<string, Proposal[]>();
  for (const p of proposals) {
    const key = `${p.direction}|${p.state}|${p.kind}`;
    groups.set(key, [...(groups.get(key) ?? []), p]);
  }
  return Array.from(groups.values()).map(list => ({
    direction: list[0].direction,
    state: list[0].state,
    kind: list[0].kind,
    proposals: list.length,
    assets: new Set(list.map(p => p.symbol)).size,
    followed: list.filter(p => p.followed).length,
    at: Object.fromEntries(horizons.map(h => [h, {
      all: cell(list, h),
      followed: cell(list.filter(p => p.followed), h),
      ignored: cell(list.filter(p => !p.followed), h),
      ...byRegime(list, h, cell),
    }])),
  })).sort((a, b) => b.proposals - a.proposals);
}

function addsByRegime(proposals: Proposal[], horizons: number[]): Record<string, RegimeSplit> {
  const adds = proposals.filter(p => p.direction === 'add' && p.state === 'ask');
  const cell = cellMaker(adds);
  return Object.fromEntries(horizons.map(h => [h, byRegime(adds, h, cell)]));
}

/** An audit line and where it came from, as the board keeps it. */
export interface TrackRecord {
  row: AuditRow;
  source: 'universe' | 'holdings';
  /** Run under rules that have since changed. */
  stale: boolean;
}

/** The last result of a backtest, with the rules it ran under. */
export interface SavedBacktest { result: ReplayAudit; policyKey: string; ranAt: string }
export type SavedBacktests = Partial<Record<'universe' | 'holdings', SavedBacktest>>;
// v2: cells carry weeks and halves; anything older cannot be given a verdict
export const savedBacktestsKey = (portfolioId: string) => `board-backtests-v2:${portfolioId}`;

/** What identifies the rules tested. Without the audit switch: it governs what is shown, not what is tested. */
export const policyKeyOf = (policy: TrimPolicy) => JSON.stringify({ ...policy, audit: undefined });

/**
 * The verdict behind each kind of suggestion, by `recordKey`. The page and the
 * server's board (headless-board.js) both build it here, so they hold back the same rows.
 *
 * The backtest across every asset is the broader test, so it is read first;
 * the replay of your own holdings fills in what cannot fire there.
 */
export function trackRecords(
  universe: Partial<Pick<SavedBacktest, 'policyKey'>> & { result?: ReplayAudit | null } | null | undefined,
  holdings: Partial<Pick<SavedBacktest, 'policyKey'>> & { result?: ReplayAudit | null } | null | undefined,
  policyKey: string,
): Map<string, TrackRecord> {
  const m = new Map<string, TrackRecord>();
  for (const [saved, source] of [[universe, 'universe'], [holdings, 'holdings']] as const) {
    const rows = saved?.result?.byKind;
    for (const row of Array.isArray(rows) ? rows : []) {
      const k = recordKey(row);
      if (!m.has(k)) m.set(k, { row, source, stale: saved?.policyKey !== policyKey });
    }
  }
  return m;
}

/** Triggers that carry out something you decided in advance, rather than predict. */
const DECLARED_TRIMS = ['exit', 'oversized', 'above-build-target', 'sector-cap', 'profit-target', 'target-reached'];

const pts = (v: number) => `${Math.abs(v).toFixed(1)} point${Math.abs(v).toFixed(1) === '1.0' ? '' : 's'}`;

/** A record in one sentence: what was measured, on how much, and what it came to. */
export function standingNote(rec: TrackRecord | undefined, standing: Standing | 'declared'): string {
  if (standing === 'declared') return 'your own plan, carried out — not a prediction, so there is no record to hold it to';
  if (!rec) return 'never backtested — open AUDIT to run it';
  const hs = Object.keys(rec.row.at).map(Number).sort((a, b) => a - b);
  const h = hs[hs.length - 1];
  const c = rec.row.at[h]?.all;
  const where = rec.source === 'universe' ? 'across every tracked asset' : 'on your own holdings';
  if (!c || c.count === 0 || c.edgePct == null) return `no outcomes yet ${where}`;
  const sold = rec.row.direction === 'trim';
  const ret = `${h} days on, the price did ${pts(c.edgePct)} ${c.edgePct >= 0 ? 'better' : 'worse'} for this call than the typical asset`;
  const back = sold && c.rebuyEdgePct != null
    ? `; buying back ${REBUY_PCT}% lower was possible ${(c.filledPct ?? 0).toFixed(0)}% of the time and came out ${pts(c.rebuyEdgePct)} ${c.rebuyEdgePct >= 0 ? 'ahead of' : 'behind'} the same trade on the average asset`
    : '';
  const head = standing === 'proven' ? 'proven' : standing === 'against' ? 'its record is against it' : 'unproven';
  return `${head} — ${c.count} calls over ${c.weeks} separate weeks ${where}: ${ret}${back}`
    + (c.weeks < MIN_WEEKS ? ` (under ${MIN_WEEKS} weeks: too few to conclude anything)` : '')
    + (rec.stale ? '. Tested before the rules last changed' : '');
}

/**
 * The board, with each rule's record deciding whether it may give an order.
 *
 * Every scored suggestion is stamped with where its kind stands. One whose
 * record is against it — or, in strict mode, anything not proven — loses its
 * instruction: it becomes a hold that says what it would have asked and why
 * it is not asking. Nothing is hidden; a withheld suggestion is information.
 *
 * Left untouched: rows that are not suggestions at all, and rows already
 * acted on. Rules that carry out your own declared plan are stamped
 * `declared` and always stand.
 */
export function governActions(
  actions: PositionAction[],
  records: Map<string, TrackRecord>,
  opts: { enabled: boolean; strict: boolean },
): PositionAction[] {
  if (!opts.enabled) return actions;
  return actions.map(a => {
    const key = recordKeyOf(a);
    if (!key) return a;
    const declared = !!a.trim && DECLARED_TRIMS.includes(a.trim.trigger);
    const rec = records.get(key);
    const standing: Standing | 'declared' = declared ? 'declared' : rec ? standingOf(rec.row) : 'unproven';
    const note = standingNote(rec, standing);
    const instruction = a.direction === 'sell' || a.direction === 'trim' || a.direction === 'add';
    const withheld = instruction && (standing === 'against' || (opts.strict && standing === 'unproven'));
    if (!withheld) {
      return { ...a, governed: { standing, note, recordKey: key }, points: a.points ? [...a.points, { k: 'Track record', v: note }] : a.points };
    }
    const from = a.direction as 'sell' | 'trim' | 'add';
    const why = standing === 'against'
      ? 'this kind of suggestion has done worse than doing nothing'
      : 'only proven suggestions are being proposed, and this kind is not proven';
    return {
      ...a,
      direction: 'hold' as const,
      pending: undefined,
      near: false,
      governed: { standing, note, from, recordKey: key },
      label: `Not proposed (${from}): ${why}. ${a.label}`,
      points: [
        { k: 'Not proposed', v: `a ${from} would have been suggested here, but ${why} — ${note}`, key: true },
        ...(a.points ?? []).map(p => ({ ...p, key: false })),
      ],
    };
  });
}

// ── on what you actually held ────────────────────────────────────────────────

export function scoreReplay(
  snapshots: ReplaySnapshot[],
  resolved: Record<string, ResolvedPosition>,
  sectorOverrides: Record<string, SectorOverride>,
  policy: TrimPolicy,
  horizons: number[] = [20, 60],
): ReplayAudit {
  const proposals: Proposal[] = [];
  const assets = new Set<string>();
  let prev = new Set<string>();

  for (const snap of snapshots) {
    const board = computePositionActions({
      positions: snap.positions,
      resolved,
      sectorOverrides,
      recentTrims: snap.recentTrims,
      recentBuys: snap.recentBuys,
      indicators: snap.indicators,
      market: snap.market,
      policy,
    });
    for (const p of snap.positions) assets.add(p.symbol);

    // What simply holding everything did over the same days
    const baseline: Record<string, number | null> = {};
    for (const h of horizons) {
      baseline[h] = median(snap.positions
        .map(p => snap.forward[p.symbol]?.[h])
        .filter((v): v is number => v != null));
    }

    const baselineRebuy: Record<string, number | null> = {};
    for (const h of horizons) {
      baselineRebuy[h] = mean(snap.positions
        .map(p => rebuyPayoff(snap.forward[p.symbol]?.[h], snap.forwardLow?.[p.symbol]?.[h]))
        .filter((v): v is number => v != null));
    }

    const seen = new Set<string>();
    for (const a of board.actions) {
      const sug = suggestionOf(a);
      if (!sug) continue;
      // Anything on a position marked for exit is shaped by a verdict the past
      // did not have
      if (resolved[a.symbol]?.verdict === 'sell') continue;
      // Keyed by kind as well: a trim whose reason changes mid-run is a new
      // call, and its outcome belongs to the new reason, not the first one
      const key = `${a.symbol}|${sug.direction}|${sug.state}|${sug.kind}`;
      seen.add(key);
      // Counted once, on the first week of the run it appeared in
      if (prev.has(key)) continue;
      proposals.push({
        ...sug,
        date: snap.date,
        symbol: a.symbol,
        followed: !!snap.traded[a.symbol]?.[sug.direction === 'add' ? 'buy' : 'sell'],
        moves: snap.forward[a.symbol] ?? {},
        baseline,
        lows: snap.forwardLow?.[a.symbol] ?? {},
        baselineRebuy,
        riskOff: snap.market?.dial?.riskOff ?? null,
      });
    }
    prev = seen;
  }

  return {
    from: snapshots[0]?.date ?? null,
    to: snapshots[snapshots.length - 1]?.date ?? null,
    weeks: snapshots.length,
    proposals: proposals.length,
    assets: assets.size,
    horizons,
    byKind: summarise(proposals, horizons),
    addsByRegime: addsByRegime(proposals, horizons),
  };
}

// ── what the board actually showed ───────────────────────────────────────────

/**
 * The live record, scored exactly as the backtests are.
 *
 * The server keeps what the board showed each day and works out what followed;
 * the scoring is done here so that a verdict on this tab is held to the same
 * bar — separate weeks, both horizons, both halves — as on the other two.
 */
export function scoreLive(
  logged: (Proposal & { peers?: { moves: Record<string, number | null>; lows: Record<string, number | null> }[] })[],
  horizons: number[] = [20, 60],
): ReplayAudit {
  // A suggestion first seen after days away is dated from the day you came
  // back, not the day it began. Scoring it would measure from the wrong price.
  const rows: Proposal[] = logged.filter(r => !r.afterGap).map(({ peers, ...r }) => ({
    ...r,
    baselineRebuy: r.baselineRebuy ?? (peers
      ? Object.fromEntries(horizons.map(h => [h, mean(peers
        .map(x => rebuyPayoff(x.moves?.[h], x.lows?.[h]))
        .filter((v): v is number => v != null))]))
      : undefined),
  }));
  const dates = rows.map(r => r.date).sort();
  return {
    from: dates[0] ?? null,
    to: dates[dates.length - 1] ?? null,
    weeks: new Set(dates.map(weekOf)).size,
    proposals: rows.length,
    assets: new Set(rows.map(r => r.symbol)).size,
    horizons,
    byKind: summarise(rows, horizons),
    addsByRegime: addsByRegime(rows, horizons),
  };
}

// ── across every tracked asset ───────────────────────────────────────────────

/**
 * Each asset, on its own, as a small position bought a year before.
 *
 * There is no real position to hang the rules on, so one is assumed, and the
 * assumptions are chosen to leave only the *signals* in play:
 *
 *  - 5% of a notional sleeve, with a band wide enough that it is never under
 *    or over it. Band and sector-cap rules cannot fire; they are about your
 *    book, and are tested on it in the other backtest.
 *  - A cost basis of the close a year earlier. Several rules only act on a
 *    position in profit, so there has to be a gain or a loss to read, and "had
 *    you bought it a year ago" is the plainest one available.
 *  - No trade history, so no cooldowns and no rungs already taken.
 *  - "Never sell at a loss" off, so a signal is scored as a signal rather than
 *    disappearing into a hold.
 *
 * Fed in batches — a few hundred assets over two years is too much to hold at
 * once — and the comparison ("better than the average asset") is only settled
 * at the end, once every asset's move on every date is known.
 */
export class UniverseBacktest {
  private proposals: Proposal[] = [];
  private assets = new Set<string>();
  /** Every asset's move on every date and horizon, for the median at the end. */
  private moves: Record<string, number[]> = {};
  /** The same, for what a trim-and-buy-back would have done on each. */
  private rebuys: Record<string, number[]> = {};
  private dates: string[] = [];
  private readonly policy: TrimPolicy;

  constructor(
    policy: TrimPolicy,
    private readonly sectors: Record<string, string>,
    private readonly horizons: number[] = [20, 60],
  ) {
    this.policy = {
      ...policy,
      neverSellAtALoss: false,
      riskTrim: { ...policy.riskTrim, sectorCap: false },
    };
  }

  add(batch: UniverseBatch) {
    if (batch.dates.length > this.dates.length) this.dates = batch.dates;
    for (const [symbol, rows] of Object.entries(batch.bySymbol)) {
      this.assets.add(symbol);
      const sector = this.sectors[symbol] ?? 'Unknown';
      const resolved: Record<string, ResolvedPosition> = {
        [symbol]: { symbol, sector, role: 'Speculative', floorPct: 0, capPct: 100 },
      };
      let prev = new Set<string>();

      for (const row of rows) {
        for (const h of this.horizons) {
          const v = row.f[h];
          if (v == null) continue;
          const k = `${row.date}|${h}`;
          (this.moves[k] = this.moves[k] ?? []).push(v);
          const pay = rebuyPayoff(v, row.lo?.[h]);
          if (pay != null) (this.rebuys[k] = this.rebuys[k] ?? []).push(pay);
        }
        if (!(row.close > 0) || !(row.cost > 0)) continue;

        const board = computePositionActions({
          positions: [
            { symbol, shares: 100, marketValue: 5000, totalCost: 5000 * (row.cost / row.close), sector, type: 's' },
            { symbol: '·rest', shares: 1, marketValue: 95000, totalCost: 95000, sector: '·rest', type: 's' },
          ],
          resolved,
          indicators: { [symbol]: row.ind },
          market: batch.market[row.date] ?? null,
          policy: this.policy,
        });

        const seen = new Set<string>();
        const a = board.actions.find(x => x.symbol === symbol);
        const sug = a ? suggestionOf(a) : null;
        if (sug) {
          const key = `${sug.direction}|${sug.state}|${sug.kind}`;
          seen.add(key);
          // One suggestion per run: three weeks of the same call is one call
          if (!prev.has(key)) {
            this.proposals.push({
              ...sug, date: row.date, symbol, followed: false, moves: row.f, baseline: {}, lows: row.lo ?? {},
              riskOff: batch.market[row.date]?.dial?.riskOff ?? null,
            });
          }
        }
        prev = seen;
      }
    }
  }

  result(): ReplayAudit {
    // The typical asset's move over the same days, now that all are in
    const typical: Record<string, number | null> = {};
    for (const [k, xs] of Object.entries(this.moves)) typical[k] = median(xs);
    for (const p of this.proposals) {
      p.baseline = Object.fromEntries(this.horizons.map(h => [h, typical[`${p.date}|${h}`] ?? null]));
      p.baselineRebuy = Object.fromEntries(this.horizons.map(h => [h, mean(this.rebuys[`${p.date}|${h}`] ?? [])]));
    }
    return {
      from: this.dates[0] ?? null,
      to: this.dates[this.dates.length - 1] ?? null,
      weeks: this.dates.length,
      proposals: this.proposals.length,
      assets: this.assets.size,
      horizons: this.horizons,
      byKind: summarise(this.proposals, this.horizons),
      addsByRegime: addsByRegime(this.proposals, this.horizons),
    };
  }
}
