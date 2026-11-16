/**
 * Trim sizing across three independent reasons to take something off:
 *
 *  1. Structural — the position breached a band, target or exit verdict you
 *     declared. Scale-aware and the only reason that knows about the sleeve.
 *  2. Profit ladder — a rule of thumb for locking in gains: at +50% take 10%,
 *     at +100% take 15%, and so on. Anchors get the rungs stretched, since the
 *     framework means them to compound.
 *  3. Extended — the position ran hot and is likely to give some back. Sized
 *     small ("trim slightly"), and only when the position is actually in profit.
 *
 * They are independent axes, so a position can trip more than one. Each symbol
 * still gets exactly one row: the highest-precedence reason names it, every
 * reason that fired is listed, and the size is the largest of them — the bigger
 * trim satisfies the smaller one.
 *
 * The ladder's hard problem is that it does not self-clear. Under average cost,
 * selling does not move your average, so a position up 120% is still up 120%
 * the day after you trim it — a naive rung fires forever. The rung is marked
 * taken by the gain you actually *booked*: `epoch.maxRealizedGainPct` from
 * /api/pnl/recent-trims. Trimming at +65% retires the +50 rung, and the next
 * prompt waits for +100%.
 *
 * Account-blind by construction: `accountType` never reaches the P&L pipeline
 * (it groups by symbol only) and ~26% of trades carry none. Nothing here can
 * tell you whether a trim is taxable — the card must say so.
 */
import { FundamentalsReading, fundamentalsNote } from './fundamentals';
import { SECTOR_POLICIES, PositionRole, LIMITS } from '../data/portfolio-framework';
import { SectorOverride } from '../data/framework-overrides';
import { ResolvedPosition, sleeveMembers, sleeveValueOf } from './framework';

export interface LadderRung {
  /** Unrealized gain that arms this rung. */
  atGainPct: number;
  /** How much of the position to take off when it does. */
  trimPct: number;
}

export type LadderPresetKey = 'multiples' | 'free-carry' | 'steady' | 'custom';

/**
 * Conventional profit-taking ladders, as selectable schemes rather than one
 * baked-in opinion. Each is a different answer to the same question — how much
 * of a winner to keep — and the trade-off is stated so it can be argued with.
 *
 * Rungs are unrealized gain %, so +100% is a double (2x cost), +200% a triple.
 */
export const LADDER_PRESETS: Record<Exclude<LadderPresetKey, 'custom'>, {
  label: string;
  note: string;
  rungs: LadderRung[];
  anchorMultiplier: number;
}> = {
  multiples: {
    label: '2x / 3x / 5x',
    note: 'A slice at every multiple of cost. Scale-invariant — the rungs mean the same thing on a $500 position and a $50k one — and far enough out that a genuine compounder is never cut short.',
    rungs: [
      { atGainPct: 100, trimPct: 20 },   // 2x
      { atGainPct: 200, trimPct: 20 },   // 3x
      { atGainPct: 400, trimPct: 25 },   // 5x
    ],
    anchorMultiplier: 1.5,
  },
  'free-carry': {
    label: 'Free carry',
    note: 'At a double, sell half: the original capital is back in your pocket and everything left rides on house money. Aggressive early, then patient. Caps the biggest winners hardest.',
    rungs: [
      { atGainPct: 100, trimPct: 50 },
      { atGainPct: 300, trimPct: 20 },
      { atGainPct: 600, trimPct: 20 },
    ],
    anchorMultiplier: 1.5,
  },
  steady: {
    label: 'Steady',
    note: 'Smaller, earlier slices. De-risks sooner and books profit more often, at the cost of trimming positions that were about to do the real work.',
    rungs: [
      { atGainPct: 50, trimPct: 10 },
      { atGainPct: 100, trimPct: 15 },
      { atGainPct: 200, trimPct: 20 },
    ],
    anchorMultiplier: 2,
  },
};

export interface TrimPolicy {
  /** Trim back to the top of the band, not its middle — halves the churn. */
  trimTo: 'cap';
  /** Slack before a cap breach counts. 1.0 mirrors `getPositionStatus`'s `capPct + 1`. */
  overshootTolerancePct: number;
  /** Never propose a trade too small to be worth the commission or the thought. */
  minTradeCAD: number;
  /** Ceiling on any single pass, so nothing gets gutted in one go. */
  maxTrimPctOfPosition: number;
  /**
   * How far through a line counts as through it, in percent.
   *
   * Daily closes wobble around their averages, so a strict comparison turns a
   * 0.1% dip under the 20-day into "lost support" and flips the row on and off
   * from one close to the next. A reading has to clear the line by this much
   * before it counts as a crack or as fading.
   */
  noiseBandPct: number;
  /**
   * Do not propose a rule-of-thumb trim on an Anchor that is under its floor.
   *
   * An Anchor is the thing meant to compound, and under its floor the framework
   * is asking for *more* of it. Taking 10% off because it is above its averages
   * works against both. Bands, sector caps, price targets and profit rungs
   * still apply — those are instructions you gave; this only stops the
   * chart-reading triggers. Speculatives are unaffected.
   */
  protectSubscaleAnchors: boolean;
  /** A position trimmed this recently drops out of the action list. */
  cooldownDays: number;
  /**
   * The same idea for adds: bought this recently and the row greys out.
   *
   * Much shorter than the trim cooldown, because the two events have opposite
   * frequencies. A trim is a deliberate, occasional decision, so 45 days of
   * quiet is right. Buying is continuous — 25 of 36 positions here were bought
   * inside 45 days, so reusing that number would grey out almost every add,
   * including candidates last touched a month ago. Two weeks separates "I have
   * just acted on this" from "I bought some a while back".
   */
  addCooldownDays: number;
  /**
   * Do not propose selling anything at a loss — not an exit, not a trim.
   *
   * This overrides an exit verdict, which is otherwise the strongest signal in
   * the framework. It has a real cost: a position over its cap while under
   * water simply stays over its cap, so the risk rule loses to the loss rule.
   * That is the trade being chosen, so it is a toggle rather than a constant.
   */
  neverSellAtALoss: boolean;
  /**
   * Sectors whose holdings are exempt from the indicator-driven triggers.
   *
   * A broad-market fund living above its own moving averages is its resting
   * state, not a signal, and mean reversion is a single-stock idea. Bands,
   * verdicts and the profit ladder still apply — those are about size and
   * gains, not about timing a trend.
   */
  technicalsExemptSectors: string[];
  ladder: {
    enabled: boolean;
    preset: LadderPresetKey;
    rungs: LadderRung[];
    /** Anchors are meant to compound, so their rungs sit further out. */
    anchorMultiplier: number;
    /**
     * When a crossed rung becomes a trade.
     *
     * `level` fires the moment P&L crosses it — predictable, but it sells into
     * the middle of a run as often as at the end of one. `weakness` treats the
     * crossing as arming the rung and waits for the move to stall, so you take
     * profit into a wave that is rolling over rather than one still building.
     * The cost is real: in an uninterrupted run the rung stays armed, and a
     * position that gaps down without stalling first fires late.
     */
    fireOn: 'level' | 'weakness';
  };
  spike: {
    enabled: boolean;
    rsiAbove: number;
    aboveMA50Pct: number;
    momentum5Pct: number;
    bollingerAbove: number;
    /** How many of the four signals must agree before it counts as a spike. */
    minSignals: number;
    trimPct: number;
    /** Trimming a spike in a position you are down on is a different decision. */
    requireProfit: boolean;
  };
  /** The mirror of `spike`: a pullback in something you already want to own. */
  dip: {
    enabled: boolean;
    rsiBelow: number;
    belowMA50Pct: number;
    momentum5Pct: number;
    bollingerBelow: number;
    minSignals: number;
    addPct: number;
    /**
     * Anchors only by default. A dip is a reason to add to a position you have
     * already decided to hold for years; on a Speculative it is just as likely
     * to be the thesis breaking, and this cannot tell the difference.
     */
    anchorsOnly: boolean;
  };
  /**
   * Still above the long trend, but the near-term structure is cracking.
   *
   * The mirror of `reclaim` on the way down, and distinct from `aboveTrend`:
   * that one says "extended and there is a gain to protect", this one says the
   * protection has started to fail. Losing the 20-day and the 50 while holding
   * the 200 is the first crack, and it is the last point at which trimming is
   * still selling strength rather than capitulating.
   */
  losingSupport: {
    enabled: boolean;
    /** Must still be clear of the 200 — below it this is no longer a trim. */
    minAbove200Pct: number;
    /** Of {lost MA20, lost EMA50, 5-day negative, MACD rolled over}. */
    minSignals: number;
    trimPct: number;
    /** There has to be a gain worth protecting. `0` would fire at breakeven. */
    minProfitPct: number;
  };
  /**
   * Sitting above both its own trend lines, in profit.
   *
   * Weaker than a spike and deliberately so: this is not "it ran too hot", it
   * is "it is extended against its own trend and there is a real gain to
   * protect". A position rolling over while still above both EMAs is the case
   * worth seeing — the wave has crested but the profit is still there.
   */
  aboveTrend: {
    enabled: boolean;
    /** Above the 50 EMA as well as the 200, rather than the 200 alone. */
    requireBoth: boolean;
    minAbove50Pct: number;
    minAbove200Pct: number;
    trimPct: number;
    /** The whole premise is "a gain to protect", so it needs a real one. */
    minProfitPct: number;
    /**
     * How unusual the stretch has to be for this symbol.
     *
     * Today's distance above the 200 EMA, ranked against the symbol's own last
     * three years: 80 means it has been closer to its 200 on four days in
     * five. This is what makes "above trend" a statement — without it the rule
     * fires on every healthy uptrend. Where there is too little history to
     * rank, the fixed `minAbove200Pct` is all there is.
     */
    minPercentile: number;
  };
  /**
   * Price taking back its own trend lines.
   *
   * Distinct from `reversal`, which looks for a bounce off a low. This is the
   * other entry shape: price arriving at, or just through, the 50 or 200 EMA on
   * the way up. `tolerancePct` is what "at" means — a band either side of the
   * line, since an exact touch never happens on daily closes.
   *
   * `maxAbove200Pct` closes the window. Once price is clear of the long trend
   * by more than that, the reclaim has already happened and buying it is just
   * chasing.
   */
  reclaim: {
    enabled: boolean;
    /**
     * The band is deliberately asymmetric. Coming up from underneath, a few
     * percent short of the line is the same setup a hair above it — the cross
     * has not happened yet, which is the point. Being clear of it on the upside
     * is a different thing entirely, so that side is tight.
     */
    withinBelowPct: number;
    maxAbove200Pct: number;
    /** A falling knife also passes through its EMAs; require it be moving up. */
    requireRising: boolean;
    addPct: number;
    anchorsOnly: boolean;
    /**
     * Also flag a reclaim on a position you have marked for exit. Not a
     * contradiction: adding into the recovery lowers the average, which brings
     * breakeven — and therefore the exit — closer.
     */
    includeExits: boolean;
    /**
     * Let an exit add exceed the position cap.
     *
     * The cap answers "how much of this do I want to own", which is a question
     * already settled for something marked for exit — the answer is none, and
     * the only open question is how fast. Enforcing it here silently deleted the
     * signal on exactly the positions that need it most: an oversized loser is
     * both the furthest over its cap and the one whose breakeven is worth
     * shortening. OVRC sat at 18% of its sleeve against a 4% cap, so a reclaim
     * add of $301 was discarded for want of headroom it could never have.
     */
    capExemptOnExit: boolean;
    /**
     * Roles whose cap a reclaim may exceed.
     *
     * Speculative by default, Anchor never. The two caps mean different things.
     * An Anchor's is a concentration limit on something meant to be held for
     * years, and breaching it is how a portfolio quietly becomes one position.
     * A Speculative's is a loss budget on a thesis still being tested, and a
     * reclaim is evidence about that thesis — the one moment where going a few
     * percent over buys something. An Anchor at its cap still gets the signal
     * reported, just with no size attached.
     */
    capExemptRoles: PositionRole[];
    /**
     * Size multiplier when the position is under water.
     *
     * Reclaiming from a loss is where an add does the most work: it pulls the
     * average down, so the rise still needed to reach flat shrinks. Above water
     * there is no gap to bridge and the ordinary size applies.
     *
     * Only ever scales the percent-of-position path. A structural gap is sized
     * to reach a band, and overshooting that band is not "more incentive" — it
     * is being wrong in the other direction, and the next render would ask for
     * a trim.
     */
    underwaterMultiplier: number;
  };
  /**
   * Just under the 200 EMA, on a symbol that has historically not stayed there.
   *
   * The one add trigger argued from the symbol's own record rather than from the
   * shape of the last few weeks. Every threshold here exists because the naive
   * version of this rule — "under the 200 is a buy" — loses money: across PIPE's
   * full history it returned -1.9% at 60 days against a +1.2% baseline, and it
   * only works at all in the recent regime, on shallow dips, on names that
   * demonstrably snap back. Each gate below removes one of the ways that reads
   * as true when it is not.
   */
  meanReversion: {
    enabled: boolean;
    /** Shallow only. A third under the line is a downtrend, not a dip. */
    maxBelowPct: number;
    /** Fresh only — measured from the crossing, not from the low. */
    maxDaysBelow: number;
    /** Below this many past crossings the sample says nothing. */
    minEvents: number;
    maxMedianReclaimDays: number;
    /** The tail is the point: a good median with a 300-day p90 is a trap. */
    maxP90ReclaimDays: number;
    /** Share of past dips that were higher 60 days later. */
    minForward60WinPct: number;
    addPct: number;
    anchorsOnly: boolean;
  };
  /**
   * Months under the 200, but the range has tightened and the trend has levelled.
   *
   * The complement to `meanReversion`, which handles a fresh shallow dip and
   * throws out anything deep or long. This covers what that discards: GRAB, 10.4%
   * under its 200 for 151 days with volatility down from 14.5% to 5.1%, matched
   * no trigger at all.
   *
   * What counts as compressed and level is defined server-side, because the
   * backtest has to measure the same shape that fires — a client-side definition
   * could drift from the one the win rate describes. Only the evidence bar lives
   * here.
   */
  basing: {
    enabled: boolean;
    /**
     * Deliberately lower than `meanReversion.minEvents`, and it has to be. A dip
     * below the 200 is a crossing and happens 13 times in three years on the
     * median name; a base is a sustained state and happens twice. Requiring five
     * would mean only 34 of 170 symbols could ever qualify. Three is thin
     * evidence — that is the honest cost of the shape being rare, and the reason
     * the win-rate bar is not lowered to match.
     */
    minEpisodes: number;
    minForward60WinPct: number;
    addPct: number;
    anchorsOnly: boolean;
  };
  /**
   * Things no single position can see: how it moves against the others, how
   * much it moves at all, what its sector is doing, and how many signals are
   * firing at once.
   *
   * None of these is a trigger. Each only changes *how much* of an action the
   * board asks for, and says so on the row — a size that moved for a reason the
   * row does not state is a size nobody can argue with.
   */
  portfolio: {
    /**
     * Scale percent-of-position sizes by how much the symbol moves.
     *
     * Ten percent of a position is several times the risk on a name that moves
     * 5% a day as on one that moves 1%. Against the sleeve's median: a calmer
     * name gets a larger add and a smaller trim, a wilder one the reverse,
     * within `min`–`max`. Sizes that close a gap to a band are left alone —
     * the band already says how big the position should be.
     */
    volSizing: { enabled: boolean; min: number; max: number };
    /** Multiply an add by this while the position's sector fund is bearish or correcting. */
    weakSectorAddScale: number;
    /**
     * Holdings whose daily moves correlate at `minCorr` or above are one bet.
     * When a position and the peers it moves with already exceed `capPct` of
     * the sleeve between them, an add to it is multiplied by `addScale`.
     */
    cluster: { enabled: boolean; minCorr: number; capPct: number; addScale: number };
    /**
     * Many adds firing together is usually one market move, not many
     * opportunities. From `minAdds` up each row says so, and if together they
     * exceed `maxTotalPct` of the sleeve they are all scaled back to it.
     */
    crowding: { enabled: boolean; minAdds: number; maxTotalPct: number };
  };
  /**
   * Reasons to take something off that are about risk rather than about the
   * chart: where the position sits in its sector, against the price you set for
   * it, and what is about to happen to it.
   *
   * Two are triggers in their own right, because each restates something you
   * already declared — a sector cap, a price target. Two are amplifiers only:
   * earnings next week, or a sector that has turned down, is no reason to trim
   * a position on its own, but it is a reason to take a little more when
   * something else already says trim.
   */
  riskTrim: {
    enabled: boolean;
    /**
     * Trim a sector back to its cap. The excess is shared between the sector's
     * positions in proportion to how far each sits above its own floor, and no
     * position is taken below that floor — fixing one band by breaking another
     * would just move the alert.
     */
    sectorCap: boolean;
    /** Slice to take when price reaches the target you set for it. */
    targetTrimPct: number;
    /** "Reached" includes this close to it. */
    targetWithinPct: number;
    /** Also act on the analyst mean where you have set no target of your own. */
    analystTargets: boolean;
    /** Earnings inside this many days makes an existing trim larger. */
    earningsDays: number;
    /** So does the position's sector fund being bearish or in a correction. */
    weakSector: boolean;
    /** Extra percent of the position per amplifier, on rule-of-thumb trims. */
    stepPct: number;
  };
  /**
   * A sell on a position you have *not* marked for exit, argued from risk.
   *
   * Every other sell on the board is your own verdict. This is the engine
   * saying the position has stopped behaving like something worth holding, and
   * because that is a large claim it is never made on one reading: five named
   * factors, and `minSignals` of them have to agree.
   *
   *   long trend broken    well under the 200 EMA, with the 50 beneath it
   *   beyond its record    deeper, or more legs, than its past corrections
   *   loss budget          down more than `lossPct` on cost
   *   still falling        a new leg down underway, or a steep 20-day slide
   *   dips have failed     past dips under the 200 mostly kept losing
   *
   * It obeys `neverSellAtALoss` like any other sale. Nearly every risk exit is
   * a loss, so with that rule on these wait in Hold, flagged — which is the
   * honest reading of two rules that disagree — and they veto an add on the
   * same position, since buying more of something three factors are warning
   * about is the one thing both rules agree against.
   */
  riskExit: {
    enabled: boolean;
    minSignals: number;
    /** How much to sell when it fires. 100 closes the position. */
    sellPct: number;
    /** "Well under": this far below the 200 EMA, with the 50 under the 200. */
    belowEma200Pct: number;
    /** Unrealized loss on cost that counts as the budget being spent. */
    lossPct: number;
    /** A 20-day move at or below this counts as still falling. */
    momentum20Pct: number;
    /**
     * Judge the two price factors against the market rather than in isolation.
     *
     * A stock down 18% in a month is a different fact when its sector is down
     * 12% than when its sector is flat. With this on, both price factors —
     * trend broken, still falling — are measured *in excess of* a benchmark:
     * whichever of the S&P 500 and the position's own sector fund is weaker.
     * The weaker one, because the question is how much of the fall the position
     * can be excused for, and that is the most it can be excused.
     */
    marketAdjust: boolean;
    /**
     * At least one of the agreeing factors must be more than price.
     *
     * Trend broken, still falling and down on cost are three readings of one
     * fact — it went down a lot. On their own they are a sharp drop, not a
     * reason. "Beyond its own record" and "its dips have failed" are evidence
     * of a different kind, and one of them has to be in the count.
     */
    requireEvidence: boolean;
    /** Anchors are meant to compound: a higher bar before one is called a risk… */
    anchorMinSignals: number;
    /** …and a reduction rather than a full exit when it is. */
    anchorSellPct: number;
    /**
     * Only propose a sale where this symbol's own history backs it.
     *
     * The server replays the same factors over the symbol's past (see
     * `risk-backtest.js`). A sale is proposed only if that many factors have
     * agreed before often enough to count, and the price was usually lower
     * sixty days on. Otherwise the factors are shown as a watch, with no
     * amount — the rule has an opinion but no evidence.
     */
    requireRecord: boolean;
    recordMinEvents: number;
    recordMinLowerPct: number;
    /**
     * And by how many points that rate has to beat the symbol's rate on any
     * ordinary day. A name that is lower sixty days later half the time anyway
     * has not been singled out by a signal that is followed by a fall 55% of
     * the time — the signal has to add something to the base rate.
     */
    recordMinEdgePct: number;
    /**
     * Which window the bar is measured over, in trading days: 20, 60 or 120.
     * All three are shown on the row whichever is chosen — a signal that is
     * right for a month and wrong by half a year is a different thing from one
     * that holds, and only reading them side by side says which.
     */
    recordHorizonDays: number;
    /**
     * Count insiders being net sellers as a sixth factor.
     *
     * It is the one factor that is neither price nor price history: people who
     * know the company, acting on it. So it also satisfies `requireEvidence`.
     * It cannot be replayed — there is no history of it to replay — so like
     * your loss on cost it does not enter the record.
     */
    insiderSelling: boolean;
    /**
     * Only propose a sale when the business itself is among the factors.
     * Price falling, however far, then stays a watch: a decline is a reason to
     * look at the company again, not a reason to sell it.
     */
    requireFundamentals: boolean;
  };
  /**
   * What a band is allowed to do.
   *
   * A floor, a cap, a build target and a sector cap are sizes you chose, and a
   * size chosen by feel is a poor reason to trade. With `decide` off — the
   * default — a band never starts a trade and never stops one. It only says
   * how much:
   *
   *  - Over its cap, its target or its sector's cap is not, on its own, a
   *    trim. When something else says to trim, the excess over the band is
   *    what sizes it. With nothing else, the row is a hold that says so.
   *  - Under its band is not a reason to buy (it never was) and no longer a
   *    reason not to trim: a chart-based trim there is multiplied by
   *    `offBandScale` instead of standing down.
   *  - At or past its cap no longer silences an add that has a signal: the
   *    add is multiplied by `offBandScale` instead of reduced to nothing.
   *
   * With `decide` on, bands behave as they used to: over a band is a trim by
   * itself, an Anchor under its floor is protected from chart-based trims, and
   * an add at its cap is reported with no size.
   */
  bands: { decide: boolean; offBandScale: number };
  /**
   * Let each rule's record decide whether it may give an instruction.
   *
   * The audit grades every kind of suggestion. Without this, a rule the audit
   * has shown to do worse than doing nothing still prints a dollar figure on
   * the board, in the same colour as one that has earned it. With it:
   *
   *  - a kind whose record is *against* it is no longer proposed. The row
   *    moves to Hold and says what the record is.
   *  - `strict` goes further: only what is *proven* may be proposed, and
   *    everything unproven is held back the same way.
   *
   * Rules that carry out a plan you declared — a band, a sector cap, a ladder
   * rung, a target you set, an exit you marked — are not predictions and are
   * never held back: there is nothing for a record to prove.
   *
   * Applied to what the board shows, never inside the backtests: a rule that
   * was held back must keep being scored, or it could never earn its way back.
   */
  audit: { enabled: boolean; strict: boolean };
  /**
   * What an add stands to make against what it stands to lose.
   *
   * Every add trigger says *why now*. None says what would prove it wrong, or
   * what it is reaching for — and an add with a 4% upside to the last high and
   * a 15% drop to the low it is leaning on is a bad trade however good the
   * signal. Each add is given:
   *
   *  - a stop, the price at which the reason for it has failed: the low of the
   *    correction it is in, or `stopVolMult` times its typical daily move
   *    where there is no such low. Never closer than one ordinary day's move.
   *  - a target: the price you set for it; failing that, the nearer of its
   *    high before the correction and the analyst target.
   *  - the ratio of the two. Under `minRatio` the add is held back — the row
   *    stays, with no size, and says what the odds are.
   *
   * And a size: no add may be larger than would lose `riskPct` of the sleeve
   * if the stop were hit. A far stop makes a small add.
   *
   * With no target to reach for there is no ratio, and nothing is refused —
   * the stop still sizes it. Exit adds are left out: they are sized to leave.
   */
  odds: { enabled: boolean; minRatio: number; stopVolMult: number; riskPct: number };
  /**
   * A turn needs money behind it.
   *
   * "Turning up" and "reclaiming" both read price alone, and price can lift
   * off a low on no volume at all. Chaikin money flow over twenty sessions
   * says whether the buying was real: above `minMoneyFlow` it was. Where
   * there is no volume to read — a mutual fund — the signal stands as before.
   *
   * Off by default. Backtested on 260 tracked assets over the two years to
   * November 2026, requiring it removed about two thirds of these adds and the
   * ones left did worse, not better: "turning up" went from 0.3 to 1.2 points
   * behind the typical asset at 60 days, "reclaiming" from level to 3.2 behind.
   * Kept as a switch so it can be tried again on a different period.
   */
  volume: { enabled: boolean; minMoneyFlow: number };
  /**
   * Raise the bar for adds when conditions are against buying.
   *
   * The dial (`MarketContext.dial`) counts four things: the index under its
   * 200-day, long rates rising fast, stress in volatility or credit, and
   * narrow breadth. Two or more is risk-off. Then an add is multiplied by
   * `addScale` and must clear `minRatio` instead of the ordinary one.
   *
   * Off by default, on purpose. Whether adds made in risk-off conditions
   * actually do worse is a question the audit answers — it splits every add
   * by the dial — and this should be switched on only if they do.
   */
  marketDial: { enabled: boolean; addScale: number; minRatio: number };
  /**
   * What the business itself says, from the Quality Scorecard.
   *
   * Every other rule here reads price, size or risk. None of them knows
   * whether the company is any good, so the board would stage tranches into a
   * deteriorating business exactly as it would into a sound one that had
   * merely fallen. This is the missing vote, and it acts in three places,
   * never as a blended score:
   *
   *  - `gateAdds`: an add to a business rated weak is held back. The signal
   *    still earns its row, with no size — the same treatment as an add that
   *    is already at its cap.
   *  - `stretchedTrims`: a stretched valuation makes a chart-based trim one
   *    step larger, as earnings next week does. Never a trigger on its own:
   *    expensive things stay expensive for years.
   *  - `riskFactor`: the business getting worse counts as a risk factor
   *    beside the price ones, once `minDeteriorating` separate signs agree.
   *
   * Where the scorecard has no view — a fund, a crypto asset, too few answered
   * checks — none of this applies. Absent evidence blocks nothing.
   *
   * None of it can be replayed: there is no history of what the scorecard
   * would have said. Only the live record will grade these.
   */
  fundamentals: {
    enabled: boolean;
    gateAdds: boolean;
    /**
     * Gate adds on Anchors only. A Speculative is usually held for what the
     * business might become, and a scorecard built on trailing returns on
     * capital will fail most of them by construction.
     */
    anchorsOnly: boolean;
    stretchedTrims: boolean;
    riskFactor: boolean;
    minDeteriorating: number;
    /**
     * Hold back an add while the price is stretched against the business, in
     * either tier. A fall in price is not, by itself, good value.
     */
    gateValuation: boolean;
    /** Hold back an add while the business is getting worse: reassess first. */
    gateDeteriorating: boolean;
    /**
     * Propose taking `richTrimPct` off a position in profit whose price is
     * stretched against the business. The one trim that is about value rather
     * than about the chart: a price that has run is not a reason to sell, a
     * price the business cannot justify is.
     */
    trimWhenRich: boolean;
    richTrimPct: number;
    /**
     * Propose reducing by `deterioratingTrimPct` when `minDeteriorating`
     * separate signs say the business is getting worse — whatever the price
     * is doing, and whether or not the position is under water.
     */
    reduceWhenDeteriorating: boolean;
    deterioratingTrimPct: number;
  };
  /**
   * A correction, bought in tranches as its waves complete.
   *
   * Every other add trigger reads a single snapshot, so the first bounce of a
   * decline and the low after its third leg are the same signal to them — and
   * the first bounce is the one that most often fails. While a position is in
   * a correction this replaces those triggers rather than competing with them:
   * one tranche per confirmed low, and the last on the structure turning.
   *
   * What a correction, a confirmed low and a lower high *are* is defined
   * server-side (`correction-waves.js`), for the same reason as `basing`: the
   * record that decides whether to wait has to describe the shape that fires.
   */
  correction: {
    enabled: boolean;
    /**
     * Share of the plan each stage releases. One per confirmed low — a further
     * leg down that then holds, or a retest that held above the last one — and
     * the final one also on a close back above the last lower high.
     */
    tranches: number[];
    /**
     * The whole plan, as a percent of the position, when it is already inside
     * its band. Under its band the plan is the gap to the band instead.
     */
    addPct: number;
    /** Below this many finished corrections the record says nothing. */
    minEpisodes: number;
    /**
     * If first lows on this symbol were later undercut more often than this,
     * the first one releases nothing and the plan starts at the second. Thin
     * history is treated the same way — absent evidence is not licence.
     */
    maxFirstLowUndercutPct: number;
    anchorsOnly: boolean;
    /**
     * Stop staging buys once the fall has stopped being a correction.
     *
     * The plan releases a tranche at every confirmed low, and a stock that
     * keeps falling keeps confirming lows — PHRM had all three released 870
     * days and 70% into a decline it had no record of recovering from. When
     * the server calls it a downtrend the tranches are suspended, and come
     * back only on evidence of an actual turn: a close back above the 200 EMA,
     * or a base forming under it.
     */
    suspendInDowntrend: boolean;
  };
  /**
   * Extra strictness for opening a position, over topping one up.
   *
   * The add column is bounded by what you already own — a few dozen rows at
   * most, each about a position you have already decided to have. The entry
   * column is drawn from a ~190-name watchlist, so the same thresholds produce
   * a screener dump: 39 rows, 30 of them a reclaim as weak as "nearing the EMA50
   * while down 10% over five days". These gates exist to make it a shortlist.
   */
  entry: {
    enabled: boolean;
    /**
     * Must actually be going up. `reclaim` accepts MACD alone as evidence of
     * rising, which is fair for adding to something you hold and much too loose
     * for a new position — it admitted names down double digits on the week.
     */
    requirePositiveMomentum5: boolean;
    /** A shortlist you will read, not a list you will scroll past. */
    maxRows: number;
    /**
     * The score, out of 100, a name has to reach to be listed at all. The
     * universe is several hundred names; this is what makes the column the few
     * with a good entry rather than everything with a signal.
     */
    minScore: number;
    /** Starter size, as a percent of the sleeve, for a name with no role yet. */
    starterPct: number;
  };
  /**
   * A rally out of a dip: still down over 20 days, up over 5, with something
   * confirming the turn. Buying the bounce rather than the falling knife, so
   * unlike `dip` this is not restricted to Anchors by default.
   */
  reversal: {
    enabled: boolean;
    /** The bounce: 5-day move must be at least this. */
    rebound5Pct: number;
    /** The dip it is bouncing from: 20-day move must still be at or below this. */
    maxMomentum20Pct: number;
    /** Of {MACD bullish, back above MA20, RSI still low enough to have room}. */
    minConfirmations: number;
    rsiBelow: number;
    addPct: number;
    anchorsOnly: boolean;
  };
}

export const DEFAULT_TRIM_POLICY: TrimPolicy = {
  trimTo: 'cap',
  overshootTolerancePct: 1,
  minTradeCAD: 250,
  maxTrimPctOfPosition: 33,
  noiseBandPct: 1,
  protectSubscaleAnchors: true,
  cooldownDays: 45,
  addCooldownDays: 14,
  neverSellAtALoss: true,
  technicalsExemptSectors: ['Broad Market'],
  ladder: {
    enabled: true,
    preset: 'multiples',
    rungs: LADDER_PRESETS.multiples.rungs,
    anchorMultiplier: LADDER_PRESETS.multiples.anchorMultiplier,
    fireOn: 'weakness',
  },
  spike: {
    enabled: true,
    rsiAbove: 70,
    aboveMA50Pct: 15,
    momentum5Pct: 12,
    bollingerAbove: 1,
    minSignals: 2,
    trimPct: 10,
    requireProfit: true,
  },
  losingSupport: {
    enabled: true,
    minAbove200Pct: 0,
    minSignals: 2,
    trimPct: 10,
    minProfitPct: 10,
  },
  aboveTrend: {
    enabled: true,
    requireBoth: true,
    minAbove50Pct: 0,
    minAbove200Pct: 15,
    trimPct: 10,
    minProfitPct: 10,
    minPercentile: 80,
  },
  dip: {
    enabled: true,
    rsiBelow: 35,
    belowMA50Pct: 10,
    momentum5Pct: 8,
    bollingerBelow: 0,
    minSignals: 2,
    addPct: 10,
    anchorsOnly: true,
  },
  reclaim: {
    enabled: true,
    withinBelowPct: 6,
    maxAbove200Pct: 2,
    requireRising: true,
    addPct: 10,
    anchorsOnly: false,
    includeExits: true,
    capExemptOnExit: true,
    capExemptRoles: ['Speculative'],
    underwaterMultiplier: 1.5,
  },
  meanReversion: {
    enabled: true,
    maxBelowPct: 5,
    maxDaysBelow: 15,
    minEvents: 5,
    maxMedianReclaimDays: 10,
    maxP90ReclaimDays: 30,
    minForward60WinPct: 55,
    addPct: 10,
    anchorsOnly: false,
  },
  basing: {
    enabled: true,
    minEpisodes: 3,
    minForward60WinPct: 55,
    addPct: 10,
    anchorsOnly: false,
  },
  portfolio: {
    volSizing: { enabled: true, min: 0.5, max: 1.5 },
    weakSectorAddScale: 0.5,
    cluster: { enabled: true, minCorr: 0.6, capPct: 30, addScale: 0.5 },
    crowding: { enabled: true, minAdds: 5, maxTotalPct: 10 },
  },
  riskTrim: {
    enabled: true,
    sectorCap: true,
    targetTrimPct: 25,
    targetWithinPct: 2,
    analystTargets: false,
    earningsDays: 7,
    weakSector: true,
    stepPct: 5,
  },
  riskExit: {
    enabled: true,
    minSignals: 3,
    sellPct: 100,
    belowEma200Pct: 10,
    lossPct: 40,
    momentum20Pct: -15,
    marketAdjust: true,
    requireEvidence: true,
    anchorMinSignals: 4,
    anchorSellPct: 50,
    requireRecord: true,
    recordMinEvents: 5,
    recordMinLowerPct: 55,
    recordMinEdgePct: 15,
    recordHorizonDays: 60,
    insiderSelling: true,
    requireFundamentals: false,
  },
  bands: { decide: false, offBandScale: 0.5 },
  audit: { enabled: true, strict: false },
  odds: { enabled: true, minRatio: 2, stopVolMult: 3, riskPct: 0.5 },
  volume: { enabled: false, minMoneyFlow: 0 },
  marketDial: { enabled: false, addScale: 0.5, minRatio: 3 },
  fundamentals: {
    enabled: true,
    gateAdds: true,
    anchorsOnly: true,
    stretchedTrims: true,
    riskFactor: true,
    minDeteriorating: 2,
    gateValuation: true,
    gateDeteriorating: true,
    trimWhenRich: true,
    richTrimPct: 15,
    reduceWhenDeteriorating: true,
    deterioratingTrimPct: 25,
  },
  correction: {
    enabled: true,
    tranches: [30, 30, 40],
    addPct: 20,
    minEpisodes: 3,
    maxFirstLowUndercutPct: 50,
    anchorsOnly: false,
    suspendInDowntrend: true,
  },
  entry: {
    enabled: true,
    requirePositiveMomentum5: true,
    maxRows: 12,
    minScore: 55,
    starterPct: 2,
  },
  reversal: {
    enabled: true,
    rebound5Pct: 1.5,
    maxMomentum20Pct: 0,
    minConfirmations: 1,
    rsiBelow: 55,
    addPct: 10,
    anchorsOnly: false,
  },
};

export type TrimTrigger =
  | 'exit' | 'risk-exit' | 'above-build-target' | 'oversized' | 'sector-cap'
  | 'profit-target' | 'target-reached' | 'valuation' | 'deteriorating'
  | 'losing-support' | 'extended' | 'above-trend';

/**
 * Structural reasons outrank rules of thumb; within structural, an exit wins.
 * Losing support sits above "ran hot" because it has already started happening,
 * where an overbought reading only says it might.
 */
const TRIGGER_RANK: Record<TrimTrigger, number> = {
  'exit': 0,
  // Outranks a band breach: it is a claim about whether to own it at all
  'risk-exit': 0.5,
  'oversized': 1,
  'above-build-target': 1,
  // A sector cap is a band you declared, one level up from the position's own
  'sector-cap': 1,
  'profit-target': 2,
  // The same kind of instruction as a rung: a price you named in advance
  'target-reached': 2,
  // The business getting worse is a claim about whether to own it; a rich
  // price is a claim about how much. Both outrank anything read off a chart.
  'deteriorating': 0.7,
  'valuation': 2.5,
  'losing-support': 3,
  'extended': 4,
  'above-trend': 5,
};

export interface TrimPosition {
  symbol: string;
  shares: number;
  /** CAD. */
  marketValue: number;
  /** CAD. */
  totalCost: number;
  sector?: string;
  type?: string;
}

/**
 * Indicators as `/api/rebalancing-recommendations/all-active` returns them.
 * The `distanceFrom*` fields arrive as percent-suffixed strings.
 */
export interface TrimIndicators {
  rsi?: number | null;
  momentum5?: number | null;
  momentum20?: number | null;
  distanceFromMA20?: string | number | null;
  distanceFromMA50?: string | number | null;
  bollingerB?: number | null;
  atrPercent?: number | null;
  macdBullish?: boolean | null;
  /** From /api/pnl/ema-batch — the same EMAs the price chart draws. */
  aboveEma50Pct?: number | null;
  aboveEma200Pct?: number | null;
  /** How this symbol has behaved after past dips under its 200 EMA. */
  reversion?: ReversionStats | null;
  /** Whether it is basing under the 200, and how past bases resolved. */
  basing?: BasingStats | null;
  /** Where it is in a correction, and how this symbol's past ones unfolded. */
  correction?: CorrectionStats | null;
  /** How stretched above its 200 EMA it is, against its own last three years. */
  extension?: ExtensionStats | null;
  /** What followed, on this symbol, the last times several risk factors agreed. */
  riskRecord?: RiskRecord | null;
  /** Insider transactions over the last 90 days, as the Insights tab reads them. */
  insider?: { sentiment: 'BUY' | 'SELL' | 'NEUTRAL'; buyCount: number; sellCount: number } | null;
  /** Where price sits in its 6-month range, in Fibonacci terms. */
  fib?: { label: string; signal: string; holdingAbove?: boolean; strength?: string } | null;
  /** Typical daily move over the last three months, in percent. */
  volatilityPct?: number | null;
  /** Other holdings it moves with, most correlated first. */
  peers?: { symbol: string; r: number }[];
  /** Latest close in CAD — the same series the chart draws. */
  closeCAD?: number | null;
  /** The price target for it in CAD, and whose it is. */
  targetCAD?: number | null;
  targetSource?: 'yours' | 'analyst';
  /** Days until its next earnings report; null when none is scheduled. */
  earningsInDays?: number | null;
  /** Chaikin money flow over twenty sessions, -1 to +1. Positive is net buying. */
  cmf?: number | null;
  /** The Quality Scorecard's view of the business; null where it has none. */
  fundamentals?: FundamentalsReading | null;
  sellScore?: number | null;
  buyScore?: number | null;
}

/** Triggers that are only about how big a position is against a size you chose. */
const BAND_TRIGGERS: TrimTrigger[] = ['oversized', 'above-build-target', 'sector-cap'];

/** A single booked sell, as `/api/pnl/recent-trims` reports it. */
export interface TrimEvent {
  date: string;
  daysAgo: number;
  shares: number;
  sharesAfter: number;
  proceedsCAD: number;
  priceCAD: number;
  /** Share of the position sold — comparable across positions of any size. */
  pctOfPosition: number;
  realizedPnL: number | null;
  realizedPnLPercent: number | null;
  /** A sell that took the position to zero is an exit, not a trim. */
  closedOut: boolean;
  accountType: string | null;
}

/** One symbol's entry from `GET /api/pnl/recent-trims/:portfolioId`. */
export interface RecentTrim {
  /** null when there was no sell inside the requested window. */
  lastTrimDate: string | null;
  daysAgo: number | null;
  trimCount: number;
  lastTrimShares: number;
  lastTrimProceedsCAD: number;
  lastTrimPctOfPosition: number;
  totalSharesSold: number;
  totalProceedsCAD: number;
  realizedPnLCAD: number;
  closedOut: boolean;
  /** Not windowed — the current holding period, since the position last hit zero. */
  epoch: {
    startDate: string | null;
    sellCount: number;
    /** Highest gain % actually booked this epoch. Retires every rung at or below it. */
    maxRealizedGainPct: number | null;
  };
  /** Sells inside the requested window, newest first. */
  events?: TrimEvent[];
}

export interface TrimCandidate {
  symbol: string;
  sector: string;
  /** Highest-precedence reason that fired. */
  trigger: TrimTrigger;
  /** Which reason produced the winning (largest) size. */
  sizedBy: TrimTrigger;
  /** Every reason that fired, most important first. */
  reasons: string[];
  currentPct: number;
  /** The band edge breached. Absent for ladder- or spike-only rows. */
  bandHi?: number;
  currentValueCAD: number;
  targetValueCAD?: number;
  /** Before the policy clamps. */
  rawTrimCAD: number;
  trimCAD: number;
  trimShares: number;
  /** Sleeve % once this trim lands, holding the rest of the sleeve fixed. */
  resultingPct: number;
  capReason?: 'max-trim-pct' | 'below-min-trade';
  /** Undefined when cost basis is unknown. */
  unrealizedPnLPct?: number;
  ladder?: {
    rungAtGainPct: number;
    rungTrimPct: number;
    rungsCrossed: number;
    alreadyBookedPct: number | null;
    stretchedForAnchor: boolean;
  };
  spike?: {
    signals: string[];
    sellScore?: number | null;
  };
  aboveTrend?: {
    aboveEma50Pct: number | null;
    aboveEma200Pct: number | null;
    /** Above both lines but the near-term move has turned — the crested case. */
    fading: boolean;
  };
  /** Your own declared exitCondition, evaluated. Undefined when unevaluable. */
  exitConditionMet?: boolean;
  exitConditionLabel?: string;
  /** The risk factors behind a `risk-exit`, each named. */
  risk?: { signals: string[]; of: number; marketNote?: string; recordNote?: string; horizonNote?: string; sellPct?: number };
  /** How its volatility changed the size of a rule-of-thumb trim. */
  volNote?: string;
  /** Risk that made a rule-of-thumb trim larger, and by how many points. */
  amplifiers?: { reasons: string[]; addedPct: number };
  sectorOverCap?: { sector: string; sectorPct: number; cap: number };
  /** Under its band even so — reported with the trim, not a reason to hide it. */
  belowBand?: { bandLo: number; kind: 'floor' | 'target' };
  lastTrim?: RecentTrim;
  suppressed: boolean;
  /** Fired, but selling it would realize a loss. See `neverSellAtALoss`. */
  blockedByLoss: boolean;
  urgency: number;
}

export interface TrimResult {
  sleeveValue: number;
  /** Sleeve after the actionable trims land — proceeds leave the sleeve. */
  postTrimSleeveValue: number;
  totalTrimCAD: number;
  /** Actionable, most urgent first. */
  candidates: TrimCandidate[];
  /** Fired, but trimmed inside the cooldown. Shown muted, not acted on. */
  suppressed: TrimCandidate[];
  /** Fired, but under water. Not a trade until it is back to breakeven. */
  blocked: TrimCandidate[];
  /**
   * Risk factors agree, but not enough to propose a sale: no factor beyond
   * price, an Anchor short of its higher bar, or no record that backs it.
   */
  watch: RiskWatch[];
  /**
   * Over a band, with no other reason to trim. Not a trade — see
   * `policy.bands` — but worth saying, and it is what would size one.
   */
  overBand: { symbol: string; trigger: TrimTrigger; excessCAD: number; label: string }[];
  /** Rung crossed, waiting for the run to stall. See `ladder.fireOn`. */
  armed: {
    symbol: string;
    rungAtGainPct: number;
    rungTrimPct: number;
    gainPct: number;
    wouldTrimCAD: number;
  }[];
  policy: TrimPolicy;
}

export interface RiskWatch {
  symbol: string;
  signals: string[];
  reason: 'price-only' | 'anchor' | 'unproven';
  /** What would have to be true for this to become a sale. */
  needs: string;
  /** For `unproven`: which part of the record falls short. */
  gap?: string;
  /** How much would be sold if it did become a sale: under 100 is a trim. */
  sellPct?: number;
  marketNote?: string;
  recordNote?: string;
  horizonNote?: string;
}

export interface TrimEngineInput {
  positions: TrimPosition[];
  resolved: Record<string, ResolvedPosition>;
  sectorOverrides?: Record<string, SectorOverride>;
  recentTrims?: Record<string, RecentTrim>;
  recentBuys?: Record<string, RecentBuy>;
  indicators?: Record<string, TrimIndicators>;
  /** The market's own state, so a risk exit can tell whose weakness it is seeing. */
  market?: MarketContext | null;
  /**
   * Cash on hand and the share of sleeve-plus-cash to keep in reserve. Adds
   * are scaled so that together they leave the reserve intact. Absent or null:
   * cash is not known, and nothing is scaled on a guess.
   */
  cash?: { balanceCAD: number; minPct: number } | null;
  policy?: Partial<TrimPolicy>;
}

/** The S&P 500 as `GET /api/market/regime` summarises it. */
export interface MarketContext {
  /** -100 (bearish) to +100 (bullish). */
  score: number;
  label: string;
  drawdownPct: number;
  /** 10% or more below its one-year high. */
  inCorrection: boolean;
  return20dPct: number | null;
  /** Percent above (negative: below) its 200-day average. */
  vs200Pct?: number | null;
  /** The same reading for each sector's fund, keyed by sector name. */
  bySector?: Record<string, SectorContext>;
  /** Rates, stress and breadth beside the trend. See `policy.marketDial`. */
  dial?: MarketDial | null;
}

/** Whether conditions are against buying, as a count of named factors. */
export interface MarketDial {
  /** Two or more factors agree. */
  riskOff: boolean;
  count: number;
  /** How many of the four could be read at all. */
  known: number;
  of: number;
  factors: string[];
}

export interface SectorContext {
  etf: string;
  label?: string;
  drawdownPct: number;
  return20dPct: number | null;
  vs200Pct?: number | null;
  inCorrection: boolean;
}

/**
 * Measured behaviour after this symbol slipped under its 200 EMA, last 3 years.
 *
 * `eligible` is false when there is not three years of EMA-200-valid history to
 * measure — a four-crossing sample will cheerfully "confirm" any pattern you
 * like, so the engine treats absent evidence as failure rather than licence.
 */
export interface ReversionStats {
  eligible: boolean;
  reason?: string;
  events?: number;
  unreclaimed?: number;
  medianReclaimDays?: number | null;
  p90ReclaimDays?: number | null;
  forward60WinPct?: number | null;
  forward60MeanPct?: number | null;
  forward60Count?: number;
  below?: boolean;
  belowByPct?: number;
  daysBelow?: number;
}

/**
 * A base under the 200 EMA: compressed range, flat trend, and how past ones went.
 *
 * `basingNow` is the server's verdict on the current bar against the same
 * definition its `episodes` were counted with, so the live signal and the win
 * rate cannot describe different shapes.
 */
export interface BasingStats {
  eligible: boolean;
  reason?: string;
  episodes?: number;
  forward60WinPct?: number | null;
  forward60MeanPct?: number | null;
  forward60Count?: number;
  basingNow?: boolean;
  belowEma200Pct?: number;
  cvRecent?: number | null;
  cvBaseline?: number | null;
  cvRatio?: number | null;
  ema50SlopePct?: number | null;
}

/**
 * A correction as `correction-waves.js` measures it: the live state machine's
 * reading, and the record of finished corrections on the same symbol.
 */
export interface CorrectionStats {
  eligible: boolean;
  reason?: string;
  /** Corrections that have finished — only sent with the chart's price series. */
  past?: PastCorrection[];
  /** The swing size that counts as a reversal for this symbol, in percent. */
  thresholdPct?: number;
  minDepthPct?: number;
  history?: {
    sufficientSpan: boolean;
    episodes: number;
    medianLegs: number | null;
    maxLegs?: number | null;
    medianDepthPct: number | null;
    p90DepthPct?: number | null;
    medianDaysToLow?: number | null;
    recovered?: number;
    /** After the 1st, 2nd and 3rd-or-later confirmed low. */
    byLow: {
      low: number;
      count: number;
      /** Share later closed beneath, inside the same correction. */
      undercutPct: number | null;
      forward60WinPct: number | null;
      forward60MeanPct: number | null;
      forward60Count: number;
    }[];
  };
  now?: {
    inCorrection: boolean;
    drawdownPct: number;
    peakDate?: string;
    peakPrice?: number;
    /** The lowest close of the correction so far. */
    lowPrice?: number;
    daysSincePeak?: number;
    maxDepthPct?: number;
    retracedPct?: number;
    /** `rallying` means the last swing was a confirmed low that is holding. */
    phase?: 'declining' | 'rallying';
    legsDown?: number;
    /** Falling and already through every confirmed low. */
    newLegUnderway?: boolean;
    confirmedLows?: number;
    higherLows?: number;
    firstLowDate?: string | null;
    lastLow?: {
      date: string; price: number; kind: 'lower' | 'higher';
      confirmedDate: string; bouncePct: number;
    } | null;
    lastLowerHigh?: { date: string; price: number } | null;
    brokeLowerHigh?: boolean;
    /**
     * Set when the fall has gone past being a correction: a year without
     * recovering, or deeper than the symbol has come back from before.
     */
    downtrend?: { reasons: string[] } | null;
    /** Every swing of this correction, oldest first — what the chart draws. */
    swings?: CorrectionSwing[];
  };
}

/** A correction that has finished, as the chart draws it. */
export interface PastCorrection {
  peakDate: string;
  peakPrice: number;
  /** The first day the fall was deep enough to be called a correction. */
  flaggedDate: string;
  lowDate: string;
  lowPrice: number;
  depthPct: number;
  legs: number;
  endDate: string;
  /** `recovered`: retraced most of the fall. `based`: the low held for a year. */
  endReason: 'recovered' | 'based';
  swings: CorrectionSwing[];
}

export interface CorrectionSwing {
  date: string;
  price: number;
  type: 'peak' | 'low' | 'high';
  kind?: 'lower' | 'higher';
  /** Which leg down this low ended; null for a retest that held. */
  leg?: number | null;
  /** The day a bounce confirmed the low — the first day it could be acted on. */
  confirmedDate?: string;
}

/** One row of the risk backtest: the times at least this many factors agreed. */
export interface RiskRecordRow {
  count: number;
  /** Signals too recent to have their sixty days yet. */
  pending?: number;
  /** Share of them after which the price was lower sixty sessions on. */
  lowerPct: number | null;
  meanPct: number | null;
  worstPct?: number | null;
  bestPct?: number | null;
  lastDate?: string | null;
  /** The same reading at each measured window, keyed by trading days. */
  horizons?: Record<string, Omit<RiskRecordRow, 'horizons'>>;
}

/** `risk-backtest.js`: the board's risk factors replayed over a symbol's history. */
export interface RiskRecord {
  eligible: boolean;
  reason?: string;
  /** Keyed by how many of the four replayable factors agreed: "2", "3", "4". */
  byCount?: Record<string, RiskRecordRow>;
  /** Share of all days after which the price was lower sixty sessions on. */
  baselineLowerPct?: number | null;
  /** The any-day rate at each measured window. */
  baselineByHorizon?: Record<string, number | null>;
  benchFromDate?: string | null;
  fromDate?: string | null;
}

/** Today's distance above the 200 EMA, ranked against the symbol's own history. */
export interface ExtensionStats {
  eligible: boolean;
  reason?: string;
  days?: number;
  current?: number;
  /** Share of days in the last three years it sat lower against its 200. */
  percentile?: number;
  median?: number;
  p80?: number;
  p90?: number;
}

/** Buys inside the requested window — the mirror of `RecentTrim`, for adds. */
export interface RecentBuy {
  /** Each buy, so a staged add can tell which tranches are already in. */
  events?: { date: string; shares: number; amountCAD: number }[];
  lastBuyDate: string | null;
  daysAgo: number | null;
  buyCount: number;
  lastBuyShares: number;
  lastBuyAmountCAD: number;
  totalSharesBought: number;
  totalAmountCAD: number;
}

/** Deep-ish merge: ladder and spike are nested, so a partial must not blank them. */
export function mergePolicy(partial?: Partial<TrimPolicy>): TrimPolicy {
  return {
    ...DEFAULT_TRIM_POLICY,
    ...partial,
    ladder: { ...DEFAULT_TRIM_POLICY.ladder, ...partial?.ladder },
    spike: { ...DEFAULT_TRIM_POLICY.spike, ...partial?.spike },
    losingSupport: { ...DEFAULT_TRIM_POLICY.losingSupport, ...partial?.losingSupport },
    aboveTrend: { ...DEFAULT_TRIM_POLICY.aboveTrend, ...partial?.aboveTrend },
    dip: { ...DEFAULT_TRIM_POLICY.dip, ...partial?.dip },
    reclaim: { ...DEFAULT_TRIM_POLICY.reclaim, ...partial?.reclaim },
    meanReversion: { ...DEFAULT_TRIM_POLICY.meanReversion, ...partial?.meanReversion },
    basing: { ...DEFAULT_TRIM_POLICY.basing, ...partial?.basing },
    correction: { ...DEFAULT_TRIM_POLICY.correction, ...partial?.correction },
    riskExit: { ...DEFAULT_TRIM_POLICY.riskExit, ...partial?.riskExit },
    fundamentals: { ...DEFAULT_TRIM_POLICY.fundamentals, ...partial?.fundamentals },
    bands: { ...DEFAULT_TRIM_POLICY.bands, ...partial?.bands },
    audit: { ...DEFAULT_TRIM_POLICY.audit, ...partial?.audit },
    odds: { ...DEFAULT_TRIM_POLICY.odds, ...partial?.odds },
    volume: { ...DEFAULT_TRIM_POLICY.volume, ...partial?.volume },
    marketDial: { ...DEFAULT_TRIM_POLICY.marketDial, ...partial?.marketDial },
    riskTrim: { ...DEFAULT_TRIM_POLICY.riskTrim, ...partial?.riskTrim },
    portfolio: {
      ...DEFAULT_TRIM_POLICY.portfolio, ...partial?.portfolio,
      volSizing: { ...DEFAULT_TRIM_POLICY.portfolio.volSizing, ...partial?.portfolio?.volSizing },
      cluster: { ...DEFAULT_TRIM_POLICY.portfolio.cluster, ...partial?.portfolio?.cluster },
      crowding: { ...DEFAULT_TRIM_POLICY.portfolio.crowding, ...partial?.portfolio?.crowding },
    },
    entry: { ...DEFAULT_TRIM_POLICY.entry, ...partial?.entry },
    reversal: { ...DEFAULT_TRIM_POLICY.reversal, ...partial?.reversal },
  };
}

/**
 * The rules, set for owning businesses for years rather than trading them.
 *
 * Decisions come from the business and its price; the chart is confirmation.
 * Applied to a policy, this:
 *
 *  - stops selling because a price rose: the profit ladder, "ran hot",
 *    "above trend" and "losing support" no longer propose trims. What trims
 *    instead is a price the business cannot justify.
 *  - stops holding because a price fell: "never sell at a loss" is off. What
 *    you paid is not a reason to keep something.
 *  - stops selling because a price fell: a risk sale needs the business among
 *    its reasons. A decline alone is a watch.
 *  - stops adding to recover a loss: no larger add for being under water, and
 *    no adds on positions marked for exit.
 *  - holds every add, in either tier, to the business first: not weak, not
 *    getting worse, not stretched.
 *
 * Everything not listed keeps your own setting. Nothing here is proven by the
 * backtests — fundamentals have no history to replay — so this is a choice of
 * approach, graded only by the live record.
 */
export function withLongTermApproach(p: TrimPolicy): TrimPolicy {
  return mergePolicy({
    ...p,
    neverSellAtALoss: false,
    ladder: { ...p.ladder, enabled: false },
    spike: { ...p.spike, enabled: false },
    aboveTrend: { ...p.aboveTrend, enabled: false },
    losingSupport: { ...p.losingSupport, enabled: false },
    reclaim: { ...p.reclaim, includeExits: false, underwaterMultiplier: 1 },
    riskExit: { ...p.riskExit, requireFundamentals: true },
    fundamentals: {
      ...p.fundamentals,
      enabled: true, gateAdds: true, anchorsOnly: false, gateValuation: true, gateDeteriorating: true,
      trimWhenRich: true, reduceWhenDeteriorating: true, riskFactor: true,
    },
  });
}

/** Whether a policy already matches `withLongTermApproach`. */
export function isLongTermApproach(p: TrimPolicy): boolean {
  return JSON.stringify(withLongTermApproach(p)) === JSON.stringify(mergePolicy(p));
}

/** Where the user's tuned policy lives — the Action Board edits it, Confluence reads it. */
export const TRIM_POLICY_KEY = 'trim-policy-v1';

export function loadTrimPolicy(): TrimPolicy {
  try { return mergePolicy(JSON.parse(localStorage.getItem(TRIM_POLICY_KEY) ?? '{}')); }
  catch { return mergePolicy(); }
}

/** `distanceFromMA50` arrives as "8.63%"; everything else is already numeric. */
function num(v: string | number | null | undefined): number | null {
  if (v == null) return null;
  const n = typeof v === 'number' ? v : parseFloat(v);
  return Number.isFinite(n) ? n : null;
}

const money = (v: number) => `$${Math.round(v).toLocaleString('en-CA')}`;

function sectorCapOf(sector: string, overrides?: Record<string, SectorOverride>): number | undefined {
  // Your cap for it, then the hand-set one, then the default for any sector
  return overrides?.[sector]?.cap ?? SECTOR_POLICIES[sector]?.cap ?? LIMITS.sectorCapPct ?? undefined;
}

/**
 * Evaluate the exit condition the user attached to this position.
 * `custom` is unevaluable by design — it is free text, so it stays a prompt.
 */
function evaluateExit(
  fw: ResolvedPosition | null,
  unrealizedPnLPct?: number,
): {
  met?: boolean;
  label?: string;
  kind?: 'now' | 'custom' | 'breakeven' | 'target' | 'stop';
  /** Unrealized P&L % the condition is waiting for. */
  targetPct?: number;
} {
  const ec = fw?.exitCondition;
  if (!ec) return {};
  if (ec.type === 'now') return { met: true, label: 'Exit now', kind: 'now' };
  if (ec.type === 'custom') {
    return { label: ec.note ? `Exit when: ${ec.note}` : 'Exit (condition)', kind: 'custom' };
  }
  if (ec.type === 'pnl') {
    if (ec.breakeven) {
      return {
        met: unrealizedPnLPct == null ? undefined : unrealizedPnLPct >= 0,
        label: 'Exit at breakeven',
        kind: 'breakeven',
        targetPct: 0,
      };
    }
    if (typeof ec.pnlPct === 'number') {
      // A negative target is a stop: it is met by falling to it, not by rising
      // past it. Same reading as the sidebar's exit alerts, which this used to
      // contradict — "exit at -20%" was "met" at every price above -20%.
      if (ec.pnlPct < 0) {
        return {
          met: unrealizedPnLPct == null ? undefined : unrealizedPnLPct <= ec.pnlPct,
          label: `Stop at ${ec.pnlPct}%`,
          kind: 'stop',
          targetPct: ec.pnlPct,
        };
      }
      return {
        met: unrealizedPnLPct == null ? undefined : unrealizedPnLPct >= ec.pnlPct,
        label: `Exit at ${ec.pnlPct > 0 ? '+' : ''}${ec.pnlPct}%`,
        kind: 'target',
        targetPct: ec.pnlPct,
      };
    }
  }
  return {};
}

/**
 * Structural trigger precedence mirrors `getPositionStatus` exactly — verdict,
 * then buildTarget, then cap. If these two ever disagree the card and the
 * framework view will label the same position differently, which is worse than
 * either being wrong on its own.
 *
 * `decide` and the review queue produce nothing structural: there is no band to
 * breach. They can still trip the ladder or a spike, which are role-agnostic.
 */
function structuralTrigger(
  fw: ResolvedPosition,
  currentPct: number,
  policy: TrimPolicy,
  /** `false` only when you attached a condition and it has not happened yet. */
  exitMet?: boolean,
): { trigger: TrimTrigger; bandHi: number } | null {
  // An exit you made conditional is not an exit until the condition is met.
  // Unevaluable ones — free text, or no cost basis — still fire: the verdict
  // stands and the row shows the condition for you to judge.
  if (fw.verdict === 'sell') return exitMet === false ? null : { trigger: 'exit', bandHi: 0 };
  if (fw.verdict === 'decide') return null;
  if (fw.role === null) return null;
  if (fw.buildTarget != null) {
    return currentPct > fw.buildTarget
      ? { trigger: 'above-build-target', bandHi: fw.buildTarget }
      : null;
  }
  if (fw.capPct != null && currentPct > fw.capPct + policy.overshootTolerancePct) {
    return { trigger: 'oversized', bandHi: fw.capPct };
  }
  return null;
}

/**
 * The lowest rung you have crossed but not yet banked, if any.
 *
 * Rungs at or below `bookedPct` are already taken — that gain has been realized
 * once, and the ladder is about locking in *new* profit. When several rungs are
 * open at once (a position that gapped from +40% to +130%), the highest wins:
 * the deeper rung's larger slice is the one that situation calls for.
 */
function ladderRung(
  policy: TrimPolicy,
  gainPct: number,
  bookedPct: number | null,
  isAnchor: boolean,
): { rung: LadderRung; rungsCrossed: number; stretched: boolean } | null {
  if (!policy.ladder.enabled || policy.ladder.rungs.length === 0) return null;

  const mult = isAnchor ? policy.ladder.anchorMultiplier : 1;
  const rungs = policy.ladder.rungs
    .map(r => ({ atGainPct: r.atGainPct * mult, trimPct: r.trimPct }))
    .sort((a, b) => a.atGainPct - b.atGainPct);

  const booked = bookedPct ?? -Infinity;
  const open = rungs.filter(r => r.atGainPct <= gainPct && r.atGainPct > booked);
  if (open.length === 0) return null;

  return { rung: open[open.length - 1], rungsCrossed: open.length, stretched: mult !== 1 };
}

/**
 * Is the framework asking for this position to be *bigger*, and against what?
 *
 * This used to gate the rules of thumb: no trim on anything under its band. That
 * was right when an add fired on subscale alone, because the two would then have
 * contradicted each other on every such position. Once adds started requiring a
 * timing reason of their own, the guaranteed conflict disappeared and the gate
 * was left quietly eating correct trim signals.
 *
 * So it is now context rather than a veto. "Should eventually be bigger" and
 * "is cracking after a run, take something off" are statements about different
 * horizons, and both belong on the row.
 *
 * Structural trims need no such guard: `structuralTrigger` only fires above a
 * band and this only reports below one, so they cannot both be true.
 *
 * Deliberately independent of `minTradeCAD` — being under the band is a fact
 * about the position, not about whether the top-up is worth trading today.
 */
function belowBandInfo(
  fw: ResolvedPosition, currentPct: number,
): { bandLo: number; kind: 'floor' | 'target' } | null {
  if (fw.verdict === 'sell' || fw.verdict === 'decide') return null;
  if (fw.role === null) return null;
  if (fw.buildTarget != null) {
    return currentPct < fw.buildTarget ? { bandLo: fw.buildTarget, kind: 'target' } : null;
  }
  if (fw.floorPct != null && currentPct < fw.floorPct - 0.5) {
    return { bandLo: fw.floorPct, kind: 'floor' };
  }
  return null;
}

/**
 * Has the run stalled? The trigger for an armed rung under `fireOn: 'weakness'`.
 *
 * Kept deliberately blunt — five-day momentum gone flat or MACD rolling over.
 * A subtler exhaustion test would need intraday history this does not have, and
 * a rung that waits for certainty never fires at all.
 */
function stallSignals(ind?: TrimIndicators): string[] {
  if (!ind) return [];
  const out: string[] = [];
  if (ind.momentum5 != null && ind.momentum5 <= 0) out.push(`${ind.momentum5.toFixed(1)}% in 5d`);
  if (ind.macdBullish === false) out.push('MACD rolled over');
  return out;
}

/**
 * Near-term support giving way while the long trend still holds.
 *
 * The 200 gate is what separates this from simply falling: below it there is no
 * uptrend left to be losing, and a trim there is capitulation, not discipline.
 */
function losingSupportSignals(policy: TrimPolicy, ind?: TrimIndicators): string[] {
  const ls = policy.losingSupport;
  if (!ls.enabled || !ind) return [];

  const e200 = ind.aboveEma200Pct ?? null;
  if (e200 == null || e200 <= ls.minAbove200Pct) return [];

  const out: string[] = [];
  const ma20 = num(ind.distanceFromMA20);
  const e50 = ind.aboveEma50Pct ?? null;

  const band = policy.noiseBandPct;
  if (ma20 != null && ma20 <= -band) out.push(`lost MA20 (${ma20.toFixed(1)}%)`);
  if (e50 != null && e50 <= -band) out.push(`lost EMA50 (${e50.toFixed(1)}%)`);
  if (ind.momentum5 != null && ind.momentum5 <= -band) out.push(`${ind.momentum5.toFixed(1)}% in 5d`);
  if (ind.macdBullish === false) out.push('MACD rolled over');

  return out.length >= ls.minSignals
    ? [...out, `still +${e200.toFixed(1)}% over EMA200`]
    : [];
}

/**
 * Is today's stretch above the 200 EMA unusual *for this symbol*?
 *
 * With a record, the rank decides. Without one, this passes and the fixed
 * thresholds in `policy.aboveTrend` are the whole test.
 */
function unusuallyExtended(policy: TrimPolicy, ind?: TrimIndicators): boolean {
  const x = ind?.extension;
  if (x?.eligible && x.percentile != null) return x.percentile >= policy.aboveTrend.minPercentile;
  return true;
}

/** "Rarely this stretched", in words, when there is a record to say it from. */
function extensionNote(ind?: TrimIndicators): string {
  const x = ind?.extension;
  if (!x?.eligible || x.percentile == null) return '';
  return ` — further above its EMA200 than on ${Math.round(x.percentile)}% of days in three years`;
}

/** The near-term move has turned: past the noise band, or MACD has crossed. */
function isFading(policy: TrimPolicy, ind?: TrimIndicators): boolean {
  return (ind?.momentum5 != null && ind.momentum5 <= -policy.noiseBandPct) || ind?.macdBullish === false;
}

/** Named signals rather than a blended score, so the row can say why. */
function spikeSignals(policy: TrimPolicy, ind?: TrimIndicators): string[] {
  if (!policy.spike.enabled || !ind) return [];
  const out: string[] = [];
  const { rsi, momentum5, bollingerB } = ind;
  const ma50 = num(ind.distanceFromMA50);

  if (rsi != null && rsi >= policy.spike.rsiAbove) out.push(`RSI ${rsi.toFixed(0)}`);
  if (ma50 != null && ma50 >= policy.spike.aboveMA50Pct) out.push(`${ma50.toFixed(0)}% over MA50`);
  if (momentum5 != null && momentum5 >= policy.spike.momentum5Pct) out.push(`+${momentum5.toFixed(0)}% in 5d`);
  if (bollingerB != null && bollingerB >= policy.spike.bollingerAbove) out.push('above upper band');
  return out;
}

/**
 * `sell` and `trim` are split because they are different decisions: one closes
 * a position you have decided against, the other takes something off one you
 * are keeping. Rendering both in the same red said they were the same act.
 */
export type ActionDirection = 'sell' | 'trim' | 'add' | 'hold' | 'enter';

export interface AddCandidate {
  /** Why *now*. Being under a band is not on this list — that is only a size. */
  trigger: 'dip' | 'reversal' | 'reclaim' | 'meanReversion' | 'basing' | 'correction';
  /** Why this much: the band it is short of, when it is short of one. */
  structural?: 'subscale' | 'below-build-target';
  bandLo?: number;
  targetValueCAD?: number;
  addCAD: number;
  addShares: number;
  signals: string[];
  /** The position is marked for exit; this add is to get out sooner, not to keep. */
  onExit?: boolean;
  /** Already past its cap — allowed only by an exemption. */
  overCap?: boolean;
  /** Sized up because the position is under water and reclaiming. */
  underwaterBoosted?: boolean;
  /**
   * The signal fired but no size could be derived. Reported, never tradeable:
   * `unroled` has no band to size against, `at-cap` is already full size,
   * `weak-business` is held back by the scorecard — see `policy.fundamentals`.
   */
  informational?: 'unroled' | 'at-cap' | 'at-ceiling' | 'weak-business' | 'poor-odds';
  /** Set with `weak-business` and `poor-odds`: the objection, in words. */
  heldBack?: string;
  /** What this add risks and what it reaches for. See `policy.odds`. */
  odds?: AddOdds;
  /** Set on a `correction` add: which tranche this is, and what is already in. */
  tranche?: { index: number; of: number; planCAD: number; filledCAD: number };
  /** Why the size is not the plain one: volatility, a weak sector, a crowded cluster. */
  adjustments?: string[];
}

/** The stop, the target and the ratio between them, for one add. */
export interface AddOdds {
  stopCAD: number;
  stopBasis: string;
  /** Percent below the current price. */
  riskPct: number;
  targetCAD: number | null;
  targetBasis?: string;
  /** Percent above the current price; negative when already past the target. */
  rewardPct: number | null;
  /** Reward over risk; null with no target. */
  ratio: number | null;
}

const price = (v: number) => `C$${v >= 100 ? v.toFixed(0) : v.toFixed(2)}`;

export function addOdds(policy: TrimPolicy, ind?: TrimIndicators): AddOdds | null {
  const o = policy.odds;
  const px = ind?.closeCAD;
  if (!o.enabled || !ind || px == null || !(px > 0)) return null;
  const vol = ind.volatilityPct ?? ind.atrPercent ?? null;
  const now = ind.correction?.eligible && ind.correction.now?.inCorrection ? ind.correction.now : undefined;

  let stop: number | null = null;
  let stopBasis = '';
  if (now?.lowPrice != null && now.lowPrice > 0 && now.lowPrice < px) {
    stop = now.lowPrice;
    stopBasis = "the correction's low";
    // Sitting on the low: a stop inside one ordinary day's move is noise
    if (vol != null && vol > 0 && px - now.lowPrice < px * (vol / 100)) {
      stop = px * (1 - vol / 100);
      stopBasis = "one day's typical move — it is sitting on the correction's low";
    }
  } else if (vol != null && vol > 0) {
    stop = px * (1 - (o.stopVolMult * vol) / 100);
    stopBasis = `${o.stopVolMult}× its typical daily move`;
  }
  if (stop == null || !(stop > 0) || stop >= px) return null;

  let target: { v: number; basis: string } | null = null;
  if (ind.targetCAD != null && ind.targetSource === 'yours') {
    // Yours stands even when price is past it: an add above your own target
    // is exactly what the ratio should refuse
    target = { v: ind.targetCAD, basis: 'your target' };
  } else {
    const cands: { v: number; basis: string }[] = [];
    if (ind.targetCAD != null && ind.targetCAD > px) cands.push({ v: ind.targetCAD, basis: 'the analyst target' });
    if (now?.peakPrice != null && now.peakPrice > px) cands.push({ v: now.peakPrice, basis: 'its high before the correction' });
    // The nearer one: the reward should be the one more likely to be reached
    target = cands.sort((a, b) => a.v - b.v)[0] ?? null;
  }

  const riskPct = ((px - stop) / px) * 100;
  const rewardPct = target ? ((target.v - px) / px) * 100 : null;
  return {
    stopCAD: stop, stopBasis, riskPct,
    targetCAD: target?.v ?? null, targetBasis: target?.basis,
    rewardPct,
    ratio: rewardPct != null && riskPct > 0 ? rewardPct / riskPct : null,
  };
}

function oddsNote(o: AddOdds): string {
  return `stop ${price(o.stopCAD)} (-${o.riskPct.toFixed(0)}%, ${o.stopBasis}) · `
    + (o.targetCAD != null && o.rewardPct != null && o.ratio != null
      ? `target ${price(o.targetCAD)} (${o.rewardPct >= 0 ? '+' : ''}${o.rewardPct.toFixed(0)}%, ${o.targetBasis}) · ${o.ratio.toFixed(1)} to 1`
      : 'no target to measure the reward against');
}

/** Where a correction stands, and what it has released. See `policy.correction`. */
export interface WavePlan {
  /** Tranches released so far. */
  earned: number;
  of: number;
  /** The share of the plan those make up, 0–100. */
  earnedPct: number;
  /** Only while a confirmed low is holding — never into a decline in progress. */
  actionable: boolean;
  skipFirstLow: boolean;
  tag: string;
  state: string[];
  evidence: string;
  /** What releases the next tranche; null once they all are. */
  next: string | null;
  /** In plain words, what has to happen before this row asks you to buy. */
  addWhen: string;
  peakDate?: string;
  /** Bought since the peak, and so already counted against the plan. */
  filledCAD: number;
  /** Why this is past being a correction. Tranches are suspended while set. */
  downtrend?: string[];
}

/**
 * Read the correction a symbol is in, as a staged plan.
 *
 * Returns null outside a correction, which hands the position back to the
 * snapshot triggers — they are the right tool for a pullback inside an uptrend.
 */
export function wavePlan(policy: TrimPolicy, ind?: TrimIndicators | null): WavePlan | null {
  const w = policy.correction;
  const c = ind?.correction;
  const n = c?.now;
  if (!w.enabled || !c?.eligible || !n?.inCorrection) return null;
  const tranches = w.tranches.filter(t => t > 0);
  if (tranches.length === 0) return null;

  const h = c.history;
  const first = h?.byLow?.find(b => b.low === 1);
  const episodes = h?.episodes ?? 0;
  const thin = episodes < w.minEpisodes || first?.undercutPct == null;
  const skipFirstLow = thin || first!.undercutPct! > w.maxFirstLowUndercutPct;

  const confirmed = n.confirmedLows ?? 0;
  const lows = Math.max(0, confirmed - (skipFirstLow ? 1 : 0));
  // The break only counts on top of a low: a rally with no low behind it is
  // the first bounce, which is the thing this exists not to buy.
  const earned = Math.min(tranches.length, lows + (n.brokeLowerHigh && lows >= 1 ? 1 : 0));
  const total = tranches.reduce((s, t) => s + t, 0);
  const earnedPct = (tranches.slice(0, earned).reduce((s, t) => s + t, 0) / total) * 100;
  const rallying = n.phase === 'rallying';

  // Past being a correction — unless it has actually turned. A reclaim of the
  // long trend or a base under it is the evidence; another bounce is not.
  const turned = (ind?.aboveEma200Pct != null && ind.aboveEma200Pct >= 0) || !!ind?.basing?.basingNow;
  const downtrend = w.suspendInDowntrend && n.downtrend?.reasons?.length && !turned
    ? n.downtrend.reasons : undefined;

  const state: string[] = [
    `${n.drawdownPct.toFixed(0)}% off its ${n.peakDate ?? 'recent'} high`
      + (n.maxDepthPct != null && n.maxDepthPct - n.drawdownPct >= 1
        ? ` (${n.maxDepthPct.toFixed(0)}% at worst)` : ''),
  ];
  if (n.newLegUnderway) {
    state.push(`leg ${n.legsDown ?? 1} down underway, no low yet`);
  } else if (n.lastLow && rallying) {
    state.push(`${n.lastLow.kind === 'lower' ? `leg ${n.legsDown ?? 1} low` : 'higher low'} of ${n.lastLow.date} holding, `
      + `+${n.lastLow.bouncePct.toFixed(0)}% off it`);
  } else if (n.lastLow) {
    state.push(`falling back toward the ${n.lastLow.date} low `
      + `(${n.lastLow.bouncePct >= 0 ? '+' : ''}${n.lastLow.bouncePct.toFixed(0)}% from it)`);
  }
  if (n.brokeLowerHigh) state.push('closed above its last lower high');

  const evidence = thin
    ? `only ${episodes} finished correction${episodes === 1 ? '' : 's'} on record — the first low is not trusted`
    : `${episodes} past corrections: first low undercut ${first!.undercutPct!.toFixed(0)}% of the time`
      + (h?.medianLegs != null ? `, median ${h.medianLegs} leg${h.medianLegs === 1 ? '' : 's'}` : '')
      + (h?.medianDepthPct != null ? `, ${h.medianDepthPct.toFixed(0)}% deep` : '');

  let next: string | null = null;
  if (earned < tranches.length) {
    const swing = c.thresholdPct != null ? `${c.thresholdPct.toFixed(0)}%` : 'full-swing';
    if (!rallying) {
      next = `a ${swing} bounce to confirm a low`;
    } else if (lows >= 1 && n.lastLowerHigh && !n.brokeLowerHigh) {
      next = `a close above the $${n.lastLowerHigh.price.toFixed(2)} lower high, or another confirmed low`;
    } else {
      next = 'another confirmed low — a retest that holds, or a further leg';
    }
  }

  // The same conditions as `next`, phrased as an answer to "when do I buy?"
  const bounce = c.thresholdPct != null ? `${c.thresholdPct.toFixed(0)}%` : 'a full swing';
  let addWhen: string;
  if (!rallying) {
    if (earned > 0) {
      addWhen = `price bounces ${bounce} off a low, confirming it — the released tranche${earned > 1 ? 's' : ''} `
        + `can then be bought` + (earned < tranches.length ? `, and that low releases tranche ${earned + 1} too` : '');
    } else if ((skipFirstLow ? 2 : 1) - confirmed >= 2) {
      addWhen = `two lows have been confirmed, each by a ${bounce} bounce — the first is skipped, the second releases tranche 1`;
    } else {
      addWhen = `price bounces ${bounce} off a low, confirming it — that releases tranche 1`;
    }
  } else if (earned === 0) {
    addWhen = 'a second low is confirmed — a retest that holds, or a further leg down. The first low is skipped; the second releases tranche 1';
  } else if (earned < tranches.length) {
    addWhen = (n.lastLowerHigh && !n.brokeLowerHigh
      ? `price closes above the $${n.lastLowerHigh.price.toFixed(2)} lower high, or another low is confirmed`
      : 'another low is confirmed — a retest that holds, or a further leg down')
      + ` — that releases tranche ${earned + 1}`;
  } else {
    addWhen = `not in this correction — all ${tranches.length} tranches are released and bought`;
  }
  if (downtrend) {
    addWhen = 'it shows an actual turn — a close back above its 200-day EMA, or a base forming under it. Another bounce is not enough';
  }

  return {
    earned,
    of: tranches.length,
    earnedPct,
    addWhen,
    // Nothing is bought in a downtrend, however many lows it confirms
    actionable: rallying && !downtrend,
    downtrend,
    skipFirstLow,
    tag: downtrend ? 'DOWNTREND' : earned > 0 ? `TRANCHE ${earned}/${tranches.length}` : `CORRECTION · LEG ${n.legsDown ?? 1}`,
    state,
    evidence,
    next,
    peakDate: n.peakDate,
    filledCAD: 0,
  };
}

/** What a position's sizing needs to know about the rest of the sleeve. */
interface SleeveContext {
  /** Typical daily move across the sleeve's holdings, to scale against. */
  medianVolPct: number | null;
  /** This position plus the peers it moves with, as a share of the sleeve. */
  clusterPct: number;
  clusterPeers: string[];
  sector?: SectorContext | null;
  dial?: MarketDial | null;
}

const median = (xs: number[]): number | null => {
  if (xs.length === 0) return null;
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};

function sleeveMedianVol(members: TrimPosition[], indicators?: Record<string, TrimIndicators>): number | null {
  return median(members.map(p => indicators?.[p.symbol]?.volatilityPct).filter((v): v is number => v != null && v > 0));
}

/** median ÷ own for an add (calmer gets more), own ÷ median for a trim (wilder gives more). */
function volFactor(policy: TrimPolicy, ownPct: number | null | undefined, medianPct: number | null, side: 'add' | 'trim'): number {
  const v = policy.portfolio.volSizing;
  if (!v.enabled || !ownPct || !medianPct) return 1;
  const raw = side === 'add' ? medianPct / ownPct : ownPct / medianPct;
  return Math.max(v.min, Math.min(v.max, raw));
}

/**
 * What else is known about the name that is not a trigger: insiders, and where
 * price sits in its range. Shown on any row that is weighing a buy, as lines of
 * their own — corroboration to read, not something folded into a score.
 */
function contextPoints(ind?: TrimIndicators): ActionPoint[] {
  const out: ActionPoint[] = [];
  if (ind?.fundamentals) out.push({ k: 'Business', v: fundamentalsNote(ind.fundamentals) });
  const ins = ind?.insider;
  if (ins && ins.sentiment !== 'NEUTRAL') {
    out.push({
      k: 'Insiders',
      v: `net ${ins.sentiment === 'BUY' ? 'buyers' : 'sellers'} over 90 days — ${ins.buyCount} buy${ins.buyCount === 1 ? '' : 's'}, ${ins.sellCount} sale${ins.sellCount === 1 ? '' : 's'}`
        + (ins.sentiment === 'BUY' ? ' (grants are counted as buys, so read this loosely)' : ''),
    });
  }
  const fib = ind?.fib;
  if (fib) {
    out.push({
      k: 'Fibonacci',
      v: `${fib.label} of its 6-month range — ${fib.signal.toLowerCase()}`
        + (fib.holdingAbove && (fib.strength === 'strong' || fib.strength === 'moderate') ? ', and holding the level' : ''),
    });
  }
  return out;
}

/** Slot extra lines in just above the first actionable one. */
function withExtras(points: ActionPoint[] | undefined, extras: ActionPoint[]): ActionPoint[] | undefined {
  if (!points || extras.length === 0) return points;
  const at = points.findIndex(p => p.key);
  return at < 0 ? [...points, ...extras] : [...points.slice(0, at), ...extras, ...points.slice(at)];
}

/** A price move this small or smaller, to reach a trigger, counts as close to it. */
export const NEAR_MOVE_PCT = 15;

/** One line of a row's summary, for the detail panel. */
export interface ActionPoint {
  k: string;
  v: string;
  /** The line that says what to do, or what would change the call. */
  key?: boolean;
}

/**
 * The correction summary as separate facts rather than one long sentence.
 *
 * Always ends on the actionable line: the amount when there is something to buy
 * today, otherwise the event that would turn this row into an add.
 */
function wavePoints(wave: WavePlan, o: { dueCAD?: number; band?: string }): ActionPoint[] {
  const pts: ActionPoint[] = [{ k: 'Drawdown', v: wave.state[0] }];
  if (wave.state.length > 1) pts.push({ k: 'Wave', v: wave.state.slice(1).join('; ') });
  if (wave.downtrend) pts.push({ k: 'Not a correction', v: wave.downtrend.join('; ') });
  pts.push({
    k: 'Tranches',
    v: wave.downtrend
      ? 'suspended — staging buys assumes a recovery, and this has gone past where that can be assumed'
      : `${wave.earned} of ${wave.of} released`
      + (wave.earned === 0
        ? (wave.skipFirstLow ? ' — the first low does not count for this symbol' : '')
        : o.dueCAD != null
          ? ` — ${money(o.dueCAD)} of it still to buy`
          : wave.actionable
            ? ' — already covered by what you bought'
            : ' — on hold while price is falling'),
  });
  pts.push({
    k: 'Bought',
    v: wave.filledCAD > 0 ? `${money(wave.filledCAD)} since the peak` : 'nothing since the peak',
  });
  pts.push({ k: 'Track record', v: wave.evidence });
  if (o.band) pts.push({ k: 'Size', v: o.band });
  if (o.dueCAD != null) {
    pts.push({ k: 'Add now', v: `${money(o.dueCAD)} — tranche ${wave.earned} of ${wave.of}`, key: true });
    if (wave.next) pts.push({ k: 'Next tranche when', v: wave.addWhen });
  } else {
    pts.push({ k: 'Becomes an add when', v: wave.addWhen, key: true });
  }
  return pts;
}

/** What turns a position that is merely short of its band into an add. */
const ADD_SIGNALS =
  'a timing signal fires — turning up off a low, reclaiming its 50/200 EMA, or a dip or base its own history supports';

const TRIGGER_NAME: Record<AddCandidate['trigger'], string> = {
  dip: 'Pulled back',
  reversal: 'Turning up',
  reclaim: 'Reclaiming trend',
  meanReversion: 'Dips here have not stuck',
  basing: 'Basing under the 200',
  correction: 'Correction',
};

const sharesText = (n: number) => `${Math.abs(n).toFixed(Math.abs(n) < 10 ? 2 : 1)} sh`;

/** One sentence for a row that is in a correction but has nothing to buy today. */
function waveNote(wave: WavePlan): string {
  const status = wave.downtrend
    ? `past being a correction (${wave.downtrend.join('; ')}) — tranches suspended`
    : wave.earned === 0
    ? 'no tranche released yet'
    : !wave.actionable
      ? `tranche ${wave.earned} of ${wave.of} was released, but it is falling again — not buying into the decline`
      : wave.filledCAD > 0
        ? `tranche ${wave.earned} of ${wave.of} already in (${money(wave.filledCAD)} bought since the peak)`
        : `tranche ${wave.earned} of ${wave.of} released`;
  return `${wave.downtrend ? 'In a downtrend' : 'In a correction'}: ${wave.state.join(', ')} — ${status}`
    + (wave.next ? `; next on ${wave.next}` : '')
    + ` · ${wave.evidence}`;
}

/** Structurally short of its band. A size, and on its own never a reason to act. */
interface StructuralGap {
  kind: 'subscale' | 'below-build-target';
  bandLo: number;
  targetValueCAD: number;
  gapCAD: number;
}

function structuralGap(
  fw: ResolvedPosition, p: TrimPosition, currentPct: number, sleeveValue: number,
): StructuralGap | null {
  if (fw.verdict === 'sell' || fw.verdict === 'decide') return null;
  if (fw.role === null) return null;

  let kind: StructuralGap['kind'];
  let bandLo: number;
  if (fw.buildTarget != null) {
    if (currentPct >= fw.buildTarget) return null;
    kind = 'below-build-target';
    bandLo = fw.buildTarget;
  } else if (fw.floorPct != null && currentPct < fw.floorPct - 0.5) {
    kind = 'subscale';
    bandLo = fw.floorPct;
  } else {
    return null;
  }

  const targetValueCAD = (bandLo / 100) * sleeveValue;
  return { kind, bandLo, targetValueCAD, gapCAD: targetValueCAD - p.marketValue };
}

/** The mirror of `spikeSignals` — a pullback rather than a run. */
function dipSignals(policy: TrimPolicy, ind?: TrimIndicators): string[] {
  if (!policy.dip.enabled || !ind) return [];
  const out: string[] = [];
  const { rsi, momentum5, bollingerB } = ind;
  const ma50 = num(ind.distanceFromMA50);

  if (rsi != null && rsi <= policy.dip.rsiBelow) out.push(`RSI ${rsi.toFixed(0)}`);
  if (ma50 != null && ma50 <= -policy.dip.belowMA50Pct) out.push(`${ma50.toFixed(0)}% under MA50`);
  if (momentum5 != null && momentum5 <= -policy.dip.momentum5Pct) out.push(`${momentum5.toFixed(0)}% in 5d`);
  if (bollingerB != null && bollingerB <= policy.dip.bollingerBelow) out.push('below lower band');
  return out;
}

/**
 * At, or just through, the 50 / 200 EMA on the way up.
 *
 * Names which line it is crossing, because "reclaiming the 200" and "reclaiming
 * the 50" are different statements about how far along a recovery is.
 */
function reclaimSignals(policy: TrimPolicy, ind?: TrimIndicators): string[] {
  const r = policy.reclaim;
  if (!r.enabled || !ind) return [];
  const e50 = ind.aboveEma50Pct ?? null;
  const e200 = ind.aboveEma200Pct ?? null;
  if (e50 == null && e200 == null) return [];

  // Clear of the long trend by more than the tolerance: the reclaim already
  // happened, and what is left is chasing.
  if (e200 != null && e200 > r.maxAbove200Pct) return [];

  // A knife falls through its EMAs too — crossing only counts going up.
  const rising = (ind.momentum5 != null && ind.momentum5 > 0) || ind.macdBullish === true;
  if (r.requireRising && !rising) return [];

  // Approaching from below counts within a wider band than sitting above it
  const near = (v: number | null) =>
    v != null && v >= -r.withinBelowPct && v <= r.maxAbove200Pct;
  const word = (v: number) => (v >= 0 ? 'at' : 'nearing');

  const at: string[] = [];
  if (near(e200)) at.push(`${word(e200!)} EMA200 (${e200! >= 0 ? '+' : ''}${e200!.toFixed(1)}%)`);
  if (near(e50)) at.push(`${word(e50!)} EMA50 (${e50! >= 0 ? '+' : ''}${e50!.toFixed(1)}%)`);
  if (at.length === 0) return [];

  if (ind.momentum5 != null) at.push(`${ind.momentum5 >= 0 ? '+' : ''}${ind.momentum5.toFixed(1)}% in 5d`);
  return at;
}

/**
 * Just under the 200 EMA, on a symbol whose own record says that does not last.
 *
 * Reads the measured stats rather than the chart: the question is not "is it
 * below the line" — it is below the line for 43% of all days on some names —
 * but "when this one has gone below, what happened next, and is this dip the
 * same shape as those". Every gate must pass; there is no scoring, because a
 * strong win rate cannot excuse a 300-day tail and a short median cannot excuse
 * losing money afterward.
 */
function meanReversionSignals(policy: TrimPolicy, ind?: TrimIndicators): string[] {
  const m = policy.meanReversion;
  if (!m.enabled || !ind) return [];
  const r = ind.reversion;
  // No stats, or not enough history to have any — absent evidence is not licence
  if (!r || !r.eligible) return [];

  if (!r.below) return [];
  if ((r.belowByPct ?? Infinity) > m.maxBelowPct) return [];
  if ((r.daysBelow ?? Infinity) > m.maxDaysBelow) return [];

  if ((r.events ?? 0) < m.minEvents) return [];
  if (r.medianReclaimDays == null || r.medianReclaimDays > m.maxMedianReclaimDays) return [];
  if (r.p90ReclaimDays == null || r.p90ReclaimDays > m.maxP90ReclaimDays) return [];
  if (r.forward60WinPct == null || r.forward60WinPct < m.minForward60WinPct) return [];

  const out = [
    `${r.belowByPct!.toFixed(1)}% under EMA200 for ${r.daysBelow}d`,
    `last ${r.events} dips reclaimed in ${r.medianReclaimDays}d median (p90 ${r.p90ReclaimDays}d)`,
    `${r.forward60WinPct.toFixed(0)}% were higher 60d later`,
  ];
  // The one that did not come back is the whole risk, so it is never hidden
  if ((r.unreclaimed ?? 0) > 0) out.push(`${r.unreclaimed} never reclaimed`);
  return out;
}

/**
 * Basing under the 200: the setup `meanReversion` is built to reject.
 *
 * Whether it is basing is the server's call — see `basingStats` — because that
 * same test defined the historical episodes behind the win rate. What is decided
 * here is only whether the evidence is strong enough to act on.
 */
function basingSignals(policy: TrimPolicy, ind?: TrimIndicators): string[] {
  const b = policy.basing;
  if (!b.enabled || !ind) return [];
  const s = ind.basing;
  if (!s || !s.eligible || !s.basingNow) return [];
  if ((s.episodes ?? 0) < b.minEpisodes) return [];
  if (s.forward60WinPct == null || s.forward60WinPct < b.minForward60WinPct) return [];

  const out = [`${(s.belowEma200Pct ?? 0).toFixed(1)}% under EMA200`];
  if (s.cvRatio != null) {
    out.push(`range compressed to ${(s.cvRatio * 100).toFixed(0)}% of its usual`);
  }
  if (s.ema50SlopePct != null) {
    out.push(`EMA50 flat (${s.ema50SlopePct >= 0 ? '+' : ''}${s.ema50SlopePct.toFixed(1)}% over 60d)`);
  }
  out.push(`${s.episodes} past bases, ${s.forward60WinPct.toFixed(0)}% higher 60d later`);
  return out;
}

/**
 * What this symbol's own record says about buying it under the 200 EMA.
 *
 * Exported for Confluence, whose dip-buy cards (below MA, fib zone, oversold,
 * drawdown) all read "price went down" as bullish without asking whether this
 * name has ever come back from it. The answer is a multiplier on those votes:
 *
 *   proven    passes the same gates as the Action Board's ADD (meanReversion
 *             or basing) — the two views cannot disagree on a name. ×1.25
 *   mixed     enough history, but below the ADD bar, or this dip is deeper /
 *             longer than the ones that came back.                    ×0.6
 *   failed    past dips mostly lost money 60 days on — a veto.        ×0
 *   unproven  too little history to measure. Absent evidence is not
 *             licence, same as in the engine, but not proof of harm.  ×0.5
 *
 * Returns null above the 200 EMA: the stats describe dips under it, and say
 * nothing about a pullback inside an uptrend.
 */
export type DipVerdict = 'proven' | 'mixed' | 'failed' | 'unproven';
export interface DipHistory {
  verdict: DipVerdict;
  multiplier: number;
  note: string;
}

export const DIP_MULTIPLIER: Record<DipVerdict, number> = {
  proven: 1.25, mixed: 0.6, failed: 0, unproven: 0.5,
};
/** Under this share of past dips higher 60d later, the dip-buy is vetoed. */
const DIP_FAIL_WIN_PCT = 45;

export function dipHistoryVerdict(policy: TrimPolicy, ind?: TrimIndicators | null): DipHistory | null {
  if (!ind || ind.aboveEma200Pct == null || ind.aboveEma200Pct >= 0) return null;
  const mk = (verdict: DipVerdict, note: string): DipHistory =>
    ({ verdict, multiplier: DIP_MULTIPLIER[verdict], note });

  // Force the gates on: a user disabling the ADD trigger on the board should
  // not also switch off the evidence check here
  const gated = { ...policy,
    meanReversion: { ...policy.meanReversion, enabled: true },
    basing: { ...policy.basing, enabled: true },
  };
  const mr = meanReversionSignals(gated, ind);
  if (mr.length) return mk('proven', mr.slice(1, 3).join(' · '));
  const bs = basingSignals(gated, ind);
  if (bs.length) return mk('proven', bs[bs.length - 1]);

  // Basing is the more specific shape, so its record wins when it applies —
  // but only with enough episodes to mean something; a two-base sample must
  // not hide a long dip record (UTIL: 2 bases, 10 dips at 25% win)
  const b = ind.basing, r = ind.reversion;
  const useBase = !!(b?.eligible && b.basingNow && (b.episodes ?? 0) >= policy.basing.minEpisodes);
  const n    = useBase ? (b!.episodes ?? 0) : (r?.eligible ? (r.events ?? 0) : 0);
  const minN = useBase ? policy.basing.minEpisodes : policy.meanReversion.minEvents;
  const win  = useBase ? b!.forward60WinPct : r?.forward60WinPct;
  const mean = useBase ? b!.forward60MeanPct : r?.forward60MeanPct;
  const what = useBase ? 'bases' : 'dips under EMA200';

  if ((!useBase && !r?.eligible) || n < minN || win == null) {
    return mk('unproven', r?.reason ?? `only ${n} past ${what} — too few to trust`);
  }
  const record = `${n} past ${what}, ${win.toFixed(0)}% higher 60d later`
    + (mean != null ? ` (avg ${mean >= 0 ? '+' : ''}${mean.toFixed(1)}%)` : '');
  if (win < DIP_FAIL_WIN_PCT || (mean != null && mean < 0)) return mk('failed', record);

  // Say which ADD gate it missed, so "mixed" is not a shrug
  const m = policy.meanReversion;
  let why = '';
  if (!useBase && r) {
    if ((r.belowByPct ?? 0) > m.maxBelowPct || (r.daysBelow ?? 0) > m.maxDaysBelow) {
      why = ` — this one is ${r.belowByPct?.toFixed(1)}% under for ${r.daysBelow}d, deeper/longer than the ADD bar`;
    } else if (win >= m.minForward60WinPct) {
      why = ` — slow to reclaim (median ${r.medianReclaimDays ?? '?'}d, p90 ${r.p90ReclaimDays ?? '?'}d)`;
    }
  }
  return mk('mixed', record + why);
}

/**
 * A rally out of a dip.
 *
 * The shape is two-sided and both sides are required: still down over 20 days
 * (so there was a dip to bounce from) and up over 5 (so it is bouncing). A
 * position simply grinding higher fails the first test — that is a trend you
 * are already in, not an entry — and one still falling fails the second.
 * Confirmations then separate a turn from a dead-cat bounce.
 */
function reversalSignals(policy: TrimPolicy, ind?: TrimIndicators): string[] {
  if (!policy.reversal.enabled || !ind) return [];
  const { rebound5Pct, maxMomentum20Pct, minConfirmations, rsiBelow } = policy.reversal;
  const { rsi, momentum5, momentum20, macdBullish } = ind;
  const ma20 = num(ind.distanceFromMA20);

  if (momentum5 == null || momentum20 == null) return [];
  if (momentum5 < rebound5Pct) return [];
  if (momentum20 > maxMomentum20Pct) return [];

  const confirmations: string[] = [];
  if (macdBullish === true) confirmations.push('MACD turned up');
  if (ma20 != null && ma20 >= 0) confirmations.push('back above MA20');
  if (rsi != null && rsi <= rsiBelow) confirmations.push(`RSI ${rsi.toFixed(0)}`);
  if (confirmations.length < minConfirmations) return [];

  return [
    `+${momentum5.toFixed(1)}% in 5d`,
    `${momentum20.toFixed(0)}% in 20d`,
    ...confirmations,
  ];
}

/** One tile in the board: every sleeve position, with or without something to do. */
export interface PositionAction {
  symbol: string;
  sector: string;
  direction: ActionDirection;
  currentPct: number;
  currentValueCAD: number;
  /** 0 when holding. */
  amountCAD: number;
  shares: number;
  unrealizedPnLPct?: number;
  label: string;
  /**
   * The reason, short enough to sit on the row itself. "Because you said exit"
   * and "because it is up 50% and you lock in at 50%" are different arguments,
   * and a board that renders both as a red box is not telling you anything.
   */
  reasonTag: string;
  trim?: TrimCandidate;
  add?: AddCandidate;
  /**
   * Where this kind of suggestion stands on its record, set by the board
   * after the engine has run (`governActions`). `from` is present when the
   * record has taken the instruction away: the row is a hold that says why.
   */
  governed?: {
    standing: 'proven' | 'unproven' | 'against' | 'declared';
    note: string;
    from?: 'sell' | 'trim' | 'add';
    recordKey?: string;
  };
  /** The summary as separate lines, when the row has one. `label` stays the sentence. */
  points?: ActionPoint[];
  /** Entry rows only: how good the entry is, out of 100. */
  score?: number;
  /**
   * A hold that is waiting on a specific trigger, and which way it would go.
   *
   * "Hold" was doing two jobs: positions with nothing to do, and positions the
   * board has an opinion about but no trigger for yet — an exit waiting for
   * breakeven, a correction waiting for a low. The second kind is most of the
   * column and the part worth reading, so it says which action it is waiting
   * to become. Still a hold: no amount, nothing to act on today.
   */
  pending?: 'sell' | 'trim' | 'add';
  /**
   * Whether that trigger is close.
   *
   * Every exit under water is "waiting to sell" and every position short of its
   * band is "waiting to add", which put most of the book in the action columns
   * and made them as unreadable as the Hold column had been. Close means one
   * identifiable step away: a released tranche waiting for a bounce, an exit a
   * short move from its condition, a rung already armed, a risk watch. The
   * rest stay in Hold, marked with which way they lean.
   */
  near?: boolean;
  /**
   * An action you already took — a trim inside `cooldownDays`, or a buy inside
   * `addCooldownDays`. Still a live signal, just not asking again, and greyed
   * on the board so it stops competing with the rows you have not answered.
   */
  suppressed: boolean;
  lastTrimDaysAgo?: number | null;
  lastBuyDaysAgo?: number | null;
  urgency: number;
}

export interface ActionBoardResult {
  sleeveValue: number;
  /** Where cash stands against its reserve, when a balance was given. */
  cash?: { balanceCAD: number; pct: number; reserveCAD: number; freeCAD: number; askedCAD: number };
  postTrimSleeveValue: number;
  actions: PositionAction[];
  trim: TrimResult;
}

/**
 * The mirror of the structural trim: a position under its target or floor.
 *
 * Mirrors `getPositionStatus`'s `building` and `subscale` exactly, including
 * the half-point of slack on the floor. Nothing here adds for a *reason* the
 * way the ladder trims for one — there is no "buy the dip" rule, only the
 * bands you declared.
 */
function addCandidate(
  fw: ResolvedPosition,
  p: TrimPosition,
  currentPct: number,
  sleeveValue: number,
  policy: TrimPolicy,
  rawInd?: TrimIndicators,
  bought?: RecentBuy,
  ctx?: SleeveContext,
): { candidate: AddCandidate | null; gap: StructuralGap | null; wave?: WavePlan | null } {
  if (fw.verdict === 'decide') return { candidate: null, gap: null };
  // An exit-marked position can still take a reclaim add — see `includeExits`.
  const onExit = fw.verdict === 'sell';
  if (onExit && !policy.reclaim.includeExits) return { candidate: null, gap: null };
  // No role means no band, so nothing can be sized — but the signal is still
  // worth reporting, since "this is moving and you never classified it" is the
  // prompt to classify it. Reported below with no size rather than dropped.
  const unroled = !onExit && fw.role === null;

  const gap = structuralGap(fw, p, currentPct, sleeveValue);
  const shares = (cad: number) => (p.marketValue > 0 ? p.shares * (cad / p.marketValue) : 0);
  const isAnchor = fw.role === 'Anchor';

  // Why now. Being under a floor is a standing fact — it was true yesterday and
  // will be true tomorrow — so on its own it can only ever say "eventually".
  // A broad-market fund is not entering or exiting a trend in a way worth
  // trading; the band is the only thing that should size it.
  const ind = policy.technicalsExemptSectors.includes(fw.sector) ? undefined : rawInd;

  const dip = dipSignals(policy, ind);
  const rev = reversalSignals(policy, ind);
  const rec = reclaimSignals(policy, ind);
  const mrv = meanReversionSignals(policy, ind);
  const bas = basingSignals(policy, ind);
  // A turn with money leaving is not a turn yet. Unknown flow blocks nothing.
  const flowOk = !policy.volume.enabled || ind?.cmf == null || ind.cmf > policy.volume.minMoneyFlow;
  const dipFires = dip.length >= policy.dip.minSignals && (!policy.dip.anchorsOnly || isAnchor);
  const revFires = rev.length > 0 && flowOk && (!policy.reversal.anchorsOnly || isAnchor);
  const recFires = rec.length > 0 && flowOk && (!policy.reclaim.anchorsOnly || isAnchor);
  const mrvFires = mrv.length > 0 && (!policy.meanReversion.anchorsOnly || isAnchor);
  const basFires = bas.length > 0 && (!policy.basing.anchorsOnly || isAnchor);

  // Most specific first: a bounce off a low is a stronger statement than
  // arriving at a trend line, which is stronger than simply being beaten down.
  /**
   * In a correction the wave plan governs, and the snapshot triggers step down
   * to corroboration. Left to compete, `reversal` would fire the full size on
   * the first bounce — the exact trade the plan exists to stage.
   */
  const wave = !onExit && (!policy.correction.anchorsOnly || isAnchor) ? wavePlan(policy, ind) : null;
  if (wave?.peakDate) {
    wave.filledCAD = (bought?.events ?? [])
      .filter(e => e.date >= wave.peakDate!)
      .reduce((s, e) => s + e.amountCAD, 0);
  }
  let waveDueCAD: number | null = null;
  let wavePlanCAD = 0;

  let trigger: AddCandidate['trigger'];
  let signals: string[];
  // On the way out, only a reclaim qualifies: buying a dip in something you
  // have decided against is averaging down, not shortening the exit.
  if (onExit) {
    if (!recFires) return { candidate: null, gap };
    trigger = 'reclaim';
    signals = rec;
  } else if (wave) {
    if (wave.earned === 0 || !wave.actionable) return { candidate: null, gap, wave };
    // The plan as it stood before any of it was bought: what is still short,
    // plus what has already gone in. Fills are then netted off the released
    // share, so a tranche you have bought stops asking.
    wavePlanCAD = gap
      ? gap.gapCAD + wave.filledCAD
      : Math.max(0, p.marketValue - wave.filledCAD) * (policy.correction.addPct / 100);
    waveDueCAD = wavePlanCAD * (wave.earnedPct / 100) - wave.filledCAD;
    if (waveDueCAD <= 0) return { candidate: null, gap, wave };
    trigger = 'correction';
    const also = [
      revFires ? 'turning up' : null,
      recFires ? 'reclaiming trend' : null,
      mrvFires ? 'dips here have reverted' : null,
      basFires ? 'basing' : null,
    ].filter(Boolean);
    signals = [...wave.state, ...(also.length ? [`also ${also.join(', ')}`] : [])];
  } else if (revFires) { trigger = 'reversal'; signals = rev; }
  else if (recFires) { trigger = 'reclaim'; signals = rec; }
  // Above a bare dip, below the two that show the turn already happening: this
  // is an argument from history, and history is weaker evidence than price
  // actually turning up in front of you.
  else if (mrvFires) { trigger = 'meanReversion'; signals = mrv; }
  // Below mean-reversion: a base is a longer argument on thinner evidence than
  // a shallow dip that has repeatedly snapped back.
  else if (basFires) { trigger = 'basing'; signals = bas; }
  else if (dipFires) { trigger = 'dip'; signals = dip; }
  else return { candidate: null, gap, wave };

  // Never past the cap: a timing signal is not a reason to end up overweight,
  // which would have this board asking for a trim on the next render. Two narrow
  // exceptions — an exit add is not building toward a target size at all, and a
  // Speculative's cap is a loss budget rather than a concentration limit. See
  // `capExemptOnExit` and `capExemptRoles`.
  const rawHeadroom = fw.capPct != null ? (fw.capPct / 100) * sleeveValue - p.marketValue : Infinity;
  const roleExempt = trigger === 'reclaim' && fw.role != null
    && policy.reclaim.capExemptRoles.includes(fw.role);
  const capExempt = (onExit && policy.reclaim.capExemptOnExit) || roleExempt;
  // Unless bands decide, being at the cap does not silence a signal: it
  // shrinks the add. Short of the cap, the room left still limits it.
  const atCapScaled = !policy.bands.decide && !capExempt && rawHeadroom <= 0;
  const headroom = capExempt || atCapScaled ? Infinity : rawHeadroom;
  // Worth saying on the row: this is an add to something already past the size
  // you set for it, which is a fact about the trade, not a reason to hide it.
  const overCap = capExempt && rawHeadroom <= 0;

  // Under water, a reclaim add does double duty — see `underwaterMultiplier`
  const underwater = p.totalCost > 0 && p.marketValue < p.totalCost;
  const boosted = trigger === 'reclaim' && underwater;
  const addPct = policy[trigger].addPct * (boosted ? policy.reclaim.underwaterMultiplier : 1);
  // The gap to the band is the real size when there is one; otherwise this is a
  // top-up of a position already the size you meant it to be.
  const plain = waveDueCAD ?? (gap ? gap.gapCAD : p.marketValue * (addPct / 100));

  // ── the rest of the sleeve has a say in how much ─────────────────────
  const adjustments: string[] = [];
  let scale = 1;
  // Volatility only where the size is a percent of the position: a gap to a
  // band is already a statement of how big this should be.
  if (!gap && ctx) {
    const f = volFactor(policy, rawInd?.volatilityPct, ctx.medianVolPct, 'add');
    if (Math.abs(f - 1) >= 0.05) {
      scale *= f;
      adjustments.push(`${f < 1 ? 'smaller' : 'larger'} (×${f.toFixed(2)}): it moves ${rawInd!.volatilityPct!.toFixed(1)}% a day against a sleeve median of ${ctx.medianVolPct!.toFixed(1)}%`);
    }
  }
  // An exit add is about getting out, not about owning more of a weak sector
  const sc = ctx?.sector;
  if (!onExit && sc && (sc.inCorrection || sc.label === 'Bearish') && policy.portfolio.weakSectorAddScale < 1) {
    scale *= policy.portfolio.weakSectorAddScale;
    adjustments.push(`smaller (×${policy.portfolio.weakSectorAddScale}): ${fw.sector} (${sc.etf}) is ${(sc.label ?? 'weak').toLowerCase()}, ${sc.drawdownPct.toFixed(0)}% off its high`);
  }
  const cl = policy.portfolio.cluster;
  if (!onExit && cl.enabled && ctx && ctx.clusterPeers.length > 0 && ctx.clusterPct >= cl.capPct) {
    scale *= cl.addScale;
    adjustments.push(`smaller (×${cl.addScale}): it moves with ${ctx.clusterPeers.join(', ')} — together ${ctx.clusterPct.toFixed(0)}% of the sleeve, over the ${cl.capPct}% line for one bet`);
  }
  if (atCapScaled && fw.capPct != null) {
    scale *= policy.bands.offBandScale;
    adjustments.push(`smaller (×${policy.bands.offBandScale}): already ${currentPct.toFixed(1)}% of the sleeve against its ${fw.capPct}% cap`);
  }
  // Conditions against buying halve the size and raise the bar — when that
  // rule is on, which it is not until the audit says it should be
  const riskOff = policy.marketDial.enabled && !onExit && !!ctx?.dial?.riskOff;
  if (riskOff) {
    scale *= policy.marketDial.addScale;
    adjustments.push(`smaller (×${policy.marketDial.addScale}): conditions are risk-off — ${ctx!.dial!.factors.join('; ')}`);
  }
  let wanted = plain * scale;
  // What it risks against what it reaches for
  const odds = onExit ? null : addOdds(policy, ind);
  const minRatio = riskOff ? Math.max(policy.odds.minRatio, policy.marketDial.minRatio) : policy.odds.minRatio;
  const poorOdds = !!odds && odds.ratio != null && odds.ratio < minRatio;
  if (odds && policy.odds.riskPct > 0) {
    const most = ((policy.odds.riskPct / 100) * sleeveValue) / (odds.riskPct / 100);
    if (wanted > most) {
      adjustments.push(`smaller: sized so that a stop-out at ${price(odds.stopCAD)} costs ${policy.odds.riskPct}% of the sleeve`);
      wanted = most;
    }
  }
  // The business has a say before the size does. Not on an exit add — that
  // one is about leaving, and the scorecard already agrees with leaving.
  const fnd = policy.fundamentals;
  const reading = rawInd?.fundamentals ?? null;
  const gated = fnd.enabled && !onExit && !unroled && !!reading;
  // The ceiling is a risk limit, not a preference about size: the most that may
  // ride on one company. A cap shrinks an add; the ceiling stops it.
  const atCeiling = !onExit && !unroled && fw.ceilingPct != null && currentPct >= fw.ceilingPct;
  const objection: string | null = atCeiling
    ? `it is already ${currentPct.toFixed(1)}% of the sleeve, at or past the ${fw.ceilingPct}% ceiling for any one stock`
    : !gated ? null
    : fnd.gateAdds && (!fnd.anchorsOnly || isAnchor) && reading!.quality === 'weak'
      ? `the scorecard rates the business weak — ${reading!.passed} of ${reading!.counted} checks pass`
        + (reading!.failing.length ? `, failing ${reading!.failing.join(', ')}` : '')
    : fnd.gateDeteriorating && reading!.deteriorating.length >= fnd.minDeteriorating
      ? `the business is getting worse — ${reading!.deteriorating.join('; ')}. Reassess it before adding`
    : fnd.gateValuation && reading!.clearlyRich
      ? `the price is stretched against the business${reading!.valuationNote ? ` (${reading!.valuationNote})` : ''}. A lower price is not the same as good value`
    : null;
  const weakBusiness = objection != null;
  const addCAD = unroled || weakBusiness || poorOdds ? 0 : Math.min(wanted, headroom);
  const tranche = wave && trigger === 'correction'
    ? { index: wave.earned, of: wave.of, planCAD: wavePlanCAD, filledCAD: wave.filledCAD }
    : undefined;
  // Same rule as trims: too small to be worth trading is a note on the row,
  // not grounds for deleting a signal that fired.

  /**
   * A signal that fired but cannot be sized still earns its row.
   *
   * Two ways to land here: no role, so there is no band to size against; or at
   * the cap with no exemption, where the honest answer is "this is moving, and
   * it is already as big as you said it should be". Both are things you want in
   * front of you — the same reasoning that reports `above-trend` when it cannot
   * become a trim. Zero dollars keeps it from ever reading as a trade.
   */
  if (addCAD <= 0) {
    if (!unroled && !weakBusiness && !poorOdds && rawHeadroom > 0) return { candidate: null, gap, wave };
    return {
      candidate: {
        trigger,
        structural: gap?.kind,
        bandLo: gap?.bandLo,
        targetValueCAD: gap?.targetValueCAD,
        addCAD: 0,
        addShares: 0,
        signals,
        onExit,
        informational: unroled ? 'unroled' : atCeiling ? 'at-ceiling' : weakBusiness ? 'weak-business' : poorOdds ? 'poor-odds' : 'at-cap',
        heldBack: objection != null
          ? objection
          : poorOdds && odds
            ? `the odds are ${odds.ratio!.toFixed(1)} to 1, under the ${minRatio} to 1 it needs${riskOff ? ' in risk-off conditions' : ''} — ${oddsNote(odds)}`
            : undefined,
        odds: odds ?? undefined,
        tranche,
        adjustments: adjustments.length ? adjustments : undefined,
      },
      gap,
      wave,
    };
  }

  return {
    candidate: {
      trigger,
      structural: gap?.kind,
      bandLo: gap?.bandLo,
      targetValueCAD: gap?.targetValueCAD,
      addCAD,
      addShares: shares(addCAD),
      signals,
      onExit,
      overCap,
      underwaterBoosted: boosted,
      odds: odds ?? undefined,
      tranche,
      adjustments: adjustments.length ? adjustments : undefined,
    },
    gap,
    wave,
  };
}

/** Short enough for a row chip; the full sentence stays in `label`. */
function trimTag(c: TrimCandidate): string {
  switch (c.trigger) {
    case 'exit': return 'EXIT';
    case 'risk-exit': return `RISK ${c.risk?.signals.length ?? ''}/${c.risk?.of ?? RISK_FACTORS}`;
    case 'oversized': return 'OVER CAP';
    case 'sector-cap': return 'SECTOR CAP';
    case 'target-reached': return 'AT TARGET';
    case 'valuation': return 'RICH';
    case 'deteriorating': return 'DETERIORATING';
    case 'above-build-target': return 'OVER TGT';
    case 'profit-target': return `LOCK +${c.ladder?.rungAtGainPct ?? ''}%`;
    case 'losing-support': return 'LOSING SUPPORT';
    case 'extended': return 'RAN HOT';
    case 'above-trend': return c.aboveTrend?.fading ? 'TREND FADING' : 'ABOVE TREND';
    default: return 'TRIM';
  }
}

function addTag(a: AddCandidate): string {
  if (a.informational === 'at-ceiling') return 'AT CEILING';
  if (a.informational === 'weak-business') return 'HELD BACK';
  if (a.informational === 'poor-odds') return 'POOR ODDS';
  switch (a.trigger) {
    case 'dip': return 'ON A DIP';
    case 'reversal': return 'TURNING UP';
    case 'reclaim': return 'RECLAIMING';
    case 'meanReversion': return 'DIP REVERTS';
    case 'basing': return 'BASING';
    case 'correction': return a.tranche ? `TRANCHE ${a.tranche.index}/${a.tranche.of}` : 'CORRECTION';
    default: return 'ADD';
  }
}

/**
 * Every sleeve position with its action, for the board. Trims come straight
 * from `computeTrimCandidates` so the two views cannot disagree; adds and holds
 * are filled in around them.
 */
export function computePositionActions(input: TrimEngineInput): ActionBoardResult {
  const policy = mergePolicy(input.policy);
  const trim = computeTrimCandidates({ ...input, policy });

  const members = sleeveMembers(input.positions, input.resolved);
  const sleeveValue = trim.sleeveValue;

  const trimBySymbol = new Map<string, { c: TrimCandidate; suppressed: boolean }>();
  for (const c of trim.candidates) trimBySymbol.set(c.symbol, { c, suppressed: false });
  for (const c of trim.suppressed) trimBySymbol.set(c.symbol, { c, suppressed: true });
  const blockedBySymbol = new Map(trim.blocked.map(c => [c.symbol, c]));
  const armedBySymbol = new Map(trim.armed.map(a => [a.symbol, a]));
  const watchBySymbol = new Map(trim.watch.map(w => [w.symbol, w]));

  const medianVolPct = sleeveMedianVol(members, input.indicators);
  const pctBySymbol = new Map(members.map(m => [m.symbol, sleeveValue > 0 ? (m.marketValue / sleeveValue) * 100 : 0]));
  const sleeveContext = (symbol: string, sector: string): SleeveContext => {
    const peers = (input.indicators?.[symbol]?.peers ?? [])
      .filter(x => x.r >= policy.portfolio.cluster.minCorr && pctBySymbol.has(x.symbol));
    return {
      medianVolPct,
      clusterPeers: peers.map(x => x.symbol),
      clusterPct: (pctBySymbol.get(symbol) ?? 0) + peers.reduce((s, x) => s + (pctBySymbol.get(x.symbol) ?? 0), 0),
      sector: input.market?.bySector?.[sector] ?? null,
      dial: input.market?.dial ?? null,
    };
  };

  const actions: PositionAction[] = members.map(p => {
    const fw: ResolvedPosition | null = input.resolved[p.symbol] ?? null;
    const currentPct = sleeveValue > 0 ? (p.marketValue / sleeveValue) * 100 : 0;
    const unrealizedPnLPct =
      p.totalCost > 0 ? ((p.marketValue - p.totalCost) / p.totalCost) * 100 : undefined;
    const sector = fw?.sector ?? p.sector ?? 'Unknown';
    const base = { symbol: p.symbol, sector, currentPct, currentValueCAD: p.marketValue, unrealizedPnLPct };

    // Computed early: a reclaim on an exit-marked position outranks the
    // "waiting for breakeven" hold, because it is the thing that shortens the
    // wait rather than another reminder that you are waiting.
    const { candidate: add, gap, wave } = fw
      ? addCandidate(fw, p, currentPct, sleeveValue, policy, input.indicators?.[p.symbol], input.recentBuys?.[p.symbol], sleeveContext(p.symbol, sector))
      : { candidate: null, gap: null, wave: null };

    /**
     * Under water and therefore not a trade. Kept visible rather than dropped:
     * you still want to know the intent stands, just not that you should act.
     *
     * A real add outranks it. Being under water is precisely when a reclaim is
     * worth acting on — it pulls the average down and shortens the wait this row
     * is otherwise just restating. An informational add carries no size, so it
     * cannot replace this row; it rides along in the label instead.
     */
    const held = blockedBySymbol.get(p.symbol);
    // …unless what is blocked is a risk exit. Averaging into something several
    // risk factors are warning about is the one thing no rule here wants.
    const riskHeld = held?.trigger === 'risk-exit';
    if (held && (riskHeld || !(add && !add.informational))) {
      const isExit = held.trigger === 'exit';
      // Price gain needed to get back to flat: -33% needs +49%, not +33%.
      const toBreakeven = unrealizedPnLPct != null && unrealizedPnLPct > -100
        ? (1 / (1 + unrealizedPnLPct / 100) - 1) * 100
        : null;
      return {
        ...base,
        direction: 'hold' as const,
        amountCAD: 0,
        shares: 0,
        label: `${isExit ? 'Marked exit' : held.reasons[0]} — waiting for breakeven`
          + (toBreakeven != null ? ` (needs +${toBreakeven.toFixed(0)}%)` : '')
          // The signal that could not be sized, so the row is not silent about
          // something moving underneath it
          + (add?.informational ? ` · ${add.signals.join(', ')}` : '')
          + (add?.informational === 'unroled' ? ' · no role set — classify it to size an add' : '')
          + (add?.heldBack ? ` · add held back — ${add.heldBack}` : '')
          + (add?.informational === 'at-cap' && fw?.capPct != null
            ? ` · signal only — already ${currentPct.toFixed(1)}% vs its ${fw.capPct}% cap`
            : ''),
        reasonTag: isExit ? 'EXIT @ BE' : riskHeld ? `RISK ${held.risk?.signals.length ?? ''}/${RISK_FACTORS} @ BE` : 'TRIM @ BE',
        pending: isExit || (riskHeld && (held.risk?.sellPct ?? 100) >= 100) ? 'sell' as const : 'trim' as const,
        // A risk exit held back is a warning whatever the distance; the others
        // are close only when breakeven is
        near: riskHeld || (toBreakeven != null && toBreakeven <= NEAR_MOVE_PCT),
        points: [
          ...(isExit ? [{ k: 'Intent', v: 'Marked for exit' }] : reasonPoints(held)),
          {
            k: 'Blocked by',
            v: `it is under water (${unrealizedPnLPct != null ? `${unrealizedPnLPct.toFixed(0)}%` : 'at a loss'}) and "never sell at a loss" is on`,
          },
          ...(add?.informational
            ? [{
                k: 'Also',
                v: `${add.signals.join(', ')} — ` + (add.informational === 'unroled'
                  ? 'no role set, so no add can be sized'
                  : add.heldBack
                  ? `add held back: ${add.heldBack}`
                  : `signal only, already ${currentPct.toFixed(1)}% vs its ${fw?.capPct}% cap`),
              }]
            : []),
          ...(riskHeld && add && !add.informational
            ? [{ k: 'Add vetoed', v: `${add.signals.join(', ')} — not adding while ${held.risk?.signals.length ?? 'several'} risk factors agree` }]
            : []),
          {
            k: isExit || (riskHeld && (held.risk?.sellPct ?? 100) >= 100) ? 'Becomes a sell when' : 'Becomes a trim when',
            v: 'it is back to breakeven' + (toBreakeven != null ? ` — needs +${toBreakeven.toFixed(0)}% from here` : '')
              + ', or "no sells at a loss" is switched off',
            key: true,
          },
        ],
        trim: held,
        add: add ?? undefined,
        suppressed: false,
        urgency: 0,
      };
    }

    /**
     * When both sides fire on a position under its band, the add wins.
     *
     * The add agrees with the structural direction and is usually far larger —
     * TSM showed a $176 "above trend" trim against a $2,980 top-up while five
     * points under its floor. A weak technical read should not overrule the
     * band. A structural trim or a profit rung still does: those are claims of
     * the same kind, or an explicit instruction about size.
     */
    const hit = trimBySymbol.get(p.symbol);
    const structuralTrim = hit != null && (
      hit.c.trigger === 'exit' || hit.c.trigger === 'risk-exit' || hit.c.trigger === 'oversized'
      || hit.c.trigger === 'above-build-target' || hit.c.trigger === 'profit-target'
      || hit.c.trigger === 'sector-cap' || hit.c.trigger === 'target-reached'
    );
    // A zero-dollar informational add is a note, never a competing instruction:
    // it must not displace a trim that is telling you to do something real.
    const addWins = !!add && !add.informational && !!hit && !!hit.c.belowBand && !structuralTrim;

    if (hit && !addWins) {
      // A risk exit that closes the position is a sell; a partial one is a trim
      const isExit = hit.c.trigger === 'exit'
        || (hit.c.trigger === 'risk-exit' && (hit.c.risk?.sellPct ?? 100) >= 100);
      return {
        ...base,
        direction: isExit ? ('sell' as const) : ('trim' as const),
        amountCAD: hit.c.trimCAD,
        shares: hit.c.trimShares,
        label: (hit.c.reasons[0] ?? 'Trim')
          // Both horizons on one row: take some off now, still short long-term
          + (hit.c.belowBand
            ? ` — and ${currentPct.toFixed(1)}% vs ${hit.c.belowBand.bandLo}% ${hit.c.belowBand.kind}`
            : '')
          /**
           * The trim stands, but not silently over a signal pointing the other
           * way. A structural instruction about size outranks a timing read, so
           * this does not change the recommendation — but "trim it, and by the
           * way it is reclaiming its 200" is a materially different row to read
           * than "trim it", and the second one hides the thing you would want
           * to weigh before selling into a turn.
           */
          + (add ? ` · but ${add.signals.join(', ')}` : '')
          // Selling into a correction is a different act from selling into a
          // run, so the row says which one this is
          + (!add && wave ? ` · ${waveNote(wave)}` : '')
          + (hit.c.capReason === 'below-min-trade' ? ` · under the ${money(policy.minTradeCAD)} min trade` : '')
          + (hit.c.capReason === 'max-trim-pct' ? ` · capped, full size ${money(hit.c.rawTrimCAD)}` : ''),
        reasonTag: trimTag(hit.c),
        points: [
          ...reasonPoints(hit.c),
          ...(hit.c.amplifiers
            ? [
                ...hit.c.amplifiers.reasons.map(r => ({ k: 'Adds risk', v: r })),
                { k: 'Sized up', v: `+${hit.c.amplifiers.addedPct}% of the position for that` },
              ]
            : []),
          ...(hit.c.volNote ? [{ k: 'Sized', v: hit.c.volNote }] : []),
          ...(hit.c.unrealizedPnLPct != null
            ? [{ k: 'Gain', v: `${hit.c.unrealizedPnLPct >= 0 ? '+' : ''}${hit.c.unrealizedPnLPct.toFixed(0)}% unrealized` }]
            : []),
          ...(hit.c.belowBand
            ? [{ k: 'Long term', v: `still short: ${currentPct.toFixed(1)}% of sleeve vs ${hit.c.belowBand.bandLo}% ${hit.c.belowBand.kind}` }]
            : []),
          // Already the headline when the sector cap is what fired
          ...(hit.c.sectorOverCap && !hit.c.reasons.some(r => r.includes('share of the excess'))
            ? [{ k: 'Sector', v: `${hit.c.sectorOverCap.sector} is ${hit.c.sectorOverCap.sectorPct.toFixed(0)}% vs its ${hit.c.sectorOverCap.cap}% cap` }]
            : []),
          ...(hit.c.exitConditionLabel
            ? [{ k: 'Your condition', v: hit.c.exitConditionLabel + (hit.c.exitConditionMet === true ? ' — met' : hit.c.exitConditionMet === false ? ' — not met yet' : '') }]
            : []),
          ...(add ? [{ k: 'Other way', v: add.signals.join(', ') }] : []),
          ...(!add && wave ? [{ k: 'Correction', v: `${wave.state.join(', ')} — ${wave.earned} of ${wave.of} tranches released` }] : []),
          ...(hit.c.capReason === 'max-trim-pct'
            ? [{ k: 'Capped', v: `full size would be ${money(hit.c.rawTrimCAD)}; limited to ${policy.maxTrimPctOfPosition}% of the position per pass` }]
            : []),
          hit.suppressed
            ? {
                k: 'Asks again in',
                v: `${Math.max(0, policy.cooldownDays - (input.recentTrims?.[p.symbol]?.daysAgo ?? 0))} days — you trimmed `
                  + `${input.recentTrims?.[p.symbol]?.daysAgo ?? '?'}d ago (${policy.cooldownDays}-day cooldown); it would be ${money(hit.c.trimCAD)}`,
                key: true,
              }
            : {
                k: isExit ? 'Sell now' : 'Trim now',
                v: `${money(hit.c.trimCAD)} · ${sharesText(hit.c.trimShares)}`
                  + (hit.c.capReason === 'below-min-trade' ? ` — under the ${money(policy.minTradeCAD)} minimum trade, may not be worth it` : ''),
                key: true,
              },
        ],
        trim: hit.c,
        // Carried so the row can show that a signal fired the other way
        add: add ?? undefined,
        suppressed: hit.suppressed,
        lastTrimDaysAgo: input.recentTrims?.[p.symbol]?.daysAgo ?? null,
        urgency: hit.c.urgency,
      };
    }

    /**
     * Extended above both its own trend lines, in profit — reported even when
     * it cannot become a trim.
     *
     * Most of these are subscale, so the growth gate stops them proposing a
     * sale, and small ones fall under `minTradeCAD`. Neither is a reason to
     * hide the fact: "you are up and it is stretched" is exactly what you want
     * on the row when you come to decide.
     */
    const tInd = policy.technicalsExemptSectors.includes(sector)
      ? undefined
      : input.indicators?.[p.symbol];
    const t50 = tInd?.aboveEma50Pct ?? null;
    const t200 = tInd?.aboveEma200Pct ?? null;
    const stretched = policy.aboveTrend.enabled
      && (unrealizedPnLPct ?? -Infinity) >= policy.aboveTrend.minProfitPct
      && t200 != null && t200 > policy.aboveTrend.minAbove200Pct
      && (!policy.aboveTrend.requireBoth || (t50 != null && t50 > policy.aboveTrend.minAbove50Pct))
      && unusuallyExtended(policy, tInd);
    const fadingNow = isFading(policy, tInd);
    const trendNote = stretched
      ? ` · ${fadingNow ? 'fading' : 'held'} above trend (+${t50?.toFixed(0)}%/+${t200!.toFixed(0)}% vs EMA50/200)${extensionNote(tInd)}`
      : '';

    if (add) {
      const bandPhrase = add.bandLo != null
        ? ` — ${currentPct.toFixed(1)}% vs ${add.bandLo}% ${add.structural === 'subscale' ? 'floor' : 'target'}`
        : '';
      /**
       * Already acted on — the mirror of the trim cooldown, and greyed the same
       * way. The signal is still true, you have just already done something
       * about it, and a row you have satisfied should stop competing for
       * attention with the ones you have not.
       */
      const boughtRecently = input.recentBuys?.[p.symbol];
      // A tranche is netted against what you have actually bought, which is a
      // sharper version of the same idea — and a blanket cooldown would mute
      // tranche two for having just bought tranche one.
      const addSuppressed =
        add.trigger !== 'correction' &&
        !!boughtRecently?.lastBuyDate &&
        boughtRecently.daysAgo != null &&
        boughtRecently.daysAgo <= policy.addCooldownDays;
      const addPoints: ActionPoint[] = [
        { k: 'Signal', v: `${TRIGGER_NAME[add.trigger]}: ${add.signals.join(', ')}` },
        ...(add.odds && !add.heldBack ? [{ k: 'Odds', v: oddsNote(add.odds) }] : []),
        ...(add.bandLo != null
          ? [{ k: 'Size', v: `${currentPct.toFixed(1)}% of sleeve vs ${add.bandLo}% ${add.structural === 'subscale' ? 'floor' : 'target'} — sized to close the gap` }]
          : !add.informational
            ? [{
                k: 'Size',
                // An exit has no band to be "in" — the top-up is only there to shorten the way out
                v: add.onExit
                  ? `${currentPct.toFixed(1)}% of sleeve — a ${policy[add.trigger].addPct}% top-up, to shorten the exit rather than to hold`
                  : `already in its band at ${currentPct.toFixed(1)}% of sleeve — a ${policy[add.trigger].addPct}% top-up`,
              }]
            : []),
        ...(add.onExit && p.totalCost > 0 && p.marketValue > 0
          ? [{
              k: 'Marked exit',
              v: `needs +${((p.totalCost / p.marketValue - 1) * 100).toFixed(0)}% to break even now, `
                + `+${(((p.totalCost + add.addCAD) / (p.marketValue + add.addCAD) - 1) * 100).toFixed(0)}% after this add`,
            }]
          : []),
        ...(add.overCap && fw?.capPct != null
          ? [{ k: 'Over cap', v: `already ${currentPct.toFixed(1)}% vs ${fw.capPct}% — ${add.onExit ? 'sized to shorten the exit, not to hold' : 'over budget on a live thesis'}` }]
          : []),
        ...(add.underwaterBoosted
          ? [{ k: 'Sized up', v: `${policy.reclaim.underwaterMultiplier}x, because it is under water and reclaiming` }]
          : []),
        add.informational
          ? {
              k: 'No size',
              v: add.informational === 'unroled'
                ? 'no role set — classify it to size an add'
                : add.heldBack
                ? `held back — ${add.heldBack}`
                : `signal only — already ${currentPct.toFixed(1)}% vs its ${fw?.capPct}% cap`,
              key: true,
            }
          : addSuppressed
            ? {
                k: 'Asks again in',
                v: `${Math.max(0, policy.addCooldownDays - (boughtRecently!.daysAgo ?? 0))} days — you added `
                  + `${money(boughtRecently!.lastBuyAmountCAD)} ${boughtRecently!.daysAgo}d ago; it would be ${money(add.addCAD)}`,
                key: true,
              }
            : {
                k: 'Add now',
                v: `${money(add.addCAD)} · ${sharesText(add.addShares)}`
                  + (add.addCAD < policy.minTradeCAD ? ` — under the ${money(policy.minTradeCAD)} minimum trade, may not be worth it` : ''),
                key: true,
              },
      ];
      return {
        ...base,
        direction: 'add' as const,
        amountCAD: add.addCAD,
        shares: add.addShares,
        label: `${({
          dip: 'Pulled back',
          reversal: 'Turning up',
          reclaim: 'Reclaiming trend',
          meanReversion: 'Dips here have not stuck',
          basing: 'Basing under the 200',
          correction: add.tranche
            ? `Correction, tranche ${add.tranche.index} of ${add.tranche.of}`
            : 'Correction',
        })[add.trigger]}`
          + `: ${add.signals.join(', ')}${bandPhrase}`
          /**
           * The honest version. Averaging down never *reaches* breakeven — the
           * average only asymptotes toward the current price from above, so a
           * price rise is always still required. What the add does is shrink
           * that required rise, and the two numbers say by how much.
           */
          + (add.onExit && p.totalCost > 0 && p.marketValue > 0
            ? ` — marked exit: needs +${((p.totalCost / p.marketValue - 1) * 100).toFixed(0)}% to break even,`
              + ` +${(((p.totalCost + add.addCAD) / (p.marketValue + add.addCAD) - 1) * 100).toFixed(0)}% after this add`
            : '')
          + (add.overCap && fw?.capPct != null
            ? ` · already ${currentPct.toFixed(1)}% vs ${fw.capPct}% cap`
              + (add.onExit ? ' — sized to shorten the exit, not to hold' : ' — over budget on a live thesis')
            : '')
          + (add.tranche
            ? ` · ${money(add.tranche.planCAD)} plan`
              + (add.tranche.filledCAD > 0 ? `, ${money(add.tranche.filledCAD)} already in since the peak` : '')
              + (wave?.next ? ` · next on ${wave.next}` : '')
              + (wave ? ` · ${wave.evidence}` : '')
            : '')
          + (add.underwaterBoosted ? ` · sized up ${policy.reclaim.underwaterMultiplier}x to close the gap faster` : '')
          // No size, and the row says why rather than showing a dollar figure
          // that would be invented
          + (add.informational === 'unroled' ? ' · no role set — classify it to size an add' : '')
          + (add.heldBack ? ` · add held back — ${add.heldBack}` : '')
          + (add.informational === 'at-cap' && fw?.capPct != null
            ? ` · signal only — already ${currentPct.toFixed(1)}% vs its ${fw.capPct}% cap`
            : '')
          + (!add.informational && add.addCAD < policy.minTradeCAD
            ? ` · under the ${money(policy.minTradeCAD)} min trade` : '')
          + (addSuppressed
            ? ` · already added ${money(boughtRecently!.lastBuyAmountCAD)} ${boughtRecently!.daysAgo}d ago`
            : ''),
        reasonTag: addTag(add),
        add,
        points: withExtras(add.tranche && wave && !add.informational
          ? wavePoints(wave, {
              dueCAD: add.addCAD,
              band: add.bandLo != null
                ? `${currentPct.toFixed(1)}% of sleeve vs ${add.bandLo}% ${add.structural === 'subscale' ? 'floor' : 'target'}`
                : undefined,
            })
          : addPoints, [
            ...contextPoints(input.indicators?.[p.symbol]),
            ...(add.adjustments ?? []).map(v => ({ k: 'Sized', v })),
          ]),
        suppressed: addSuppressed,
        lastBuyDaysAgo: boughtRecently?.daysAgo ?? null,
        // How short of the band it is, so the biggest structural need leads;
        // a top-up with no gap behind it sorts last.
        urgency: add.bandLo != null ? add.bandLo - currentPct : 0.5,
      };
    }

    // Rung crossed, run still going. Shown so you know the trim is queued and
    // roughly what it will be, without being told to sell into strength.
    const arm = armedBySymbol.get(p.symbol);
    if (arm) {
      return {
        ...base,
        direction: 'hold' as const,
        amountCAD: 0,
        shares: 0,
        label: `Up ${arm.gainPct.toFixed(0)}% — +${arm.rungAtGainPct}% rung armed`
          + `, waiting for the run to stall (would take ${money(arm.wouldTrimCAD)})`,
        reasonTag: `ARMED +${arm.rungAtGainPct}%`,
        pending: 'trim' as const,
        near: true,
        points: [
          { k: 'Gain', v: `up ${arm.gainPct.toFixed(0)}% unrealized` },
          { k: 'Rung', v: `+${arm.rungAtGainPct}% crossed — it would take ${arm.rungTrimPct}% of the position (${money(arm.wouldTrimCAD)})` },
          { k: 'Waiting', v: 'the run is still going, so the rung is armed rather than fired' },
          { k: 'Becomes a trim when', v: 'the run stalls — 5-day momentum turns flat or negative, or MACD rolls over', key: true },
        ],
        suppressed: false,
        urgency: 0,
      };
    }

    // Risk factors agree, but not enough to propose selling. Shown, with the
    // factors and what is missing — a warning, not a trade.
    const watched = watchBySymbol.get(p.symbol);
    if (watched) {
      return {
        ...base,
        direction: 'hold' as const,
        amountCAD: 0,
        shares: 0,
        label: `Risk watch — ${watched.signals.length} of ${RISK_FACTORS} factors agree: ${watched.signals.join('; ')}`,
        reasonTag: `RISK ${watched.signals.length}/${RISK_FACTORS} · WATCH`,
        // An Anchor on watch would only ever be reduced, not closed
        pending: (watched.sellPct ?? 100) >= 100 ? 'sell' as const : 'trim' as const,
        near: true,
        points: [
          ...watched.signals.map((sg, j) => ({ k: `Risk ${j + 1} of ${watched.signals.length}`, v: sg })),
          ...(watched.marketNote ? [{ k: 'Market', v: watched.marketNote }] : []),
          ...(watched.recordNote ? [{ k: 'Its record', v: watched.recordNote }] : []),
          ...(watched.horizonNote ? [{ k: 'Other windows', v: watched.horizonNote }] : []),
          // Insiders selling is already one of the numbered factors when it fired
          ...contextPoints(input.indicators?.[p.symbol])
            .filter(pt => !(pt.k === 'Insiders' && watched.signals.some(sg => sg.startsWith('insiders')))),
          {
            k: 'Not a sell because',
            v: watched.reason === 'anchor' ? 'it is an Anchor, which needs more agreement'
              : watched.reason === 'price-only' ? 'every factor here is a reading of the price having fallen'
              : (watched.gap ?? 'its own history does not back the signal'),
          },
          { k: 'Becomes a sell when', v: watched.needs, key: true },
        ],
        suppressed: false,
        urgency: 0,
      };
    }

    // Marked for exit, but on a condition that has not happened yet. A hold, and
    // it says exactly what it is waiting for.
    const pending = fw?.verdict === 'sell' ? evaluateExit(fw, unrealizedPnLPct) : null;
    if (pending && pending.met === false && pending.targetPct != null && unrealizedPnLPct != null) {
      const t = pending.targetPct;
      // Price move from here that lands on the target: +3% to +25% is +21%
      const move = unrealizedPnLPct > -100 ? ((1 + t / 100) / (1 + unrealizedPnLPct / 100) - 1) * 100 : null;
      const reach = pending.kind === 'stop'
        ? `it falls to ${t}%`
        : pending.kind === 'breakeven' ? 'it is back to breakeven' : `it reaches +${t}%`;
      return {
        ...base,
        direction: 'hold' as const,
        amountCAD: 0,
        shares: 0,
        label: `Marked exit — ${pending.label!.toLowerCase()}, now ${unrealizedPnLPct >= 0 ? '+' : ''}${unrealizedPnLPct.toFixed(0)}%`,
        pending: 'sell' as const,
        near: move != null && Math.abs(move) <= NEAR_MOVE_PCT,
        reasonTag: pending.kind === 'breakeven' ? 'EXIT @ BE'
          : pending.kind === 'stop' ? `STOP AT ${t}%` : `EXIT AT +${t}%`,
        points: [
          { k: 'Intent', v: 'Marked for exit' },
          { k: 'Your condition', v: `${pending.label} — not met yet` },
          { k: 'Now', v: `${unrealizedPnLPct >= 0 ? '+' : ''}${unrealizedPnLPct.toFixed(0)}% unrealized` },
          {
            k: 'Becomes a sell when',
            v: reach + (move != null ? ` — a ${move >= 0 ? '+' : ''}${move.toFixed(0)}% move from here` : ''),
            key: true,
          },
        ],
        suppressed: false,
        urgency: 0,
      };
    }

    // In a correction with nothing to buy today: no low yet, a tranche already
    // filled, or a new decline underway. Said out loud, because "waiting for an
    // entry" does not tell you what the entry is waiting *for*.
    if (wave) {
      return {
        ...base,
        direction: 'hold' as const,
        amountCAD: 0,
        shares: 0,
        label: waveNote(wave)
          + (gap ? ` · ${currentPct.toFixed(1)}% vs ${gap.bandLo}% ${gap.kind === 'subscale' ? 'floor' : 'target'}` : ''),
        points: withExtras(wavePoints(wave, {
          band: gap
            ? `${currentPct.toFixed(1)}% of sleeve vs ${gap.bandLo}% ${gap.kind === 'subscale' ? 'floor' : 'target'} — ${money(gap.gapCAD)} short`
            : undefined,
        }), contextPoints(input.indicators?.[p.symbol])),
        // A released tranche sitting in Hold needs to say why it is not an add:
        // bought already, or held back because price turned down again.
        // Nothing left to wait for once every tranche is released and bought
        pending: wave.next || !wave.actionable ? 'add' as const : undefined,
        // Close only when a tranche is already released and a bounce is all it
        // lacks. No low yet, or a tranche already bought, is further off.
        near: wave.earned > 0 && !wave.actionable && !wave.downtrend,
        reasonTag: wave.downtrend || wave.earned === 0
          ? wave.tag
          : `T${wave.earned}/${wave.of} ${wave.actionable ? 'FILLED' : 'PAUSED'}`,
        suppressed: false,
        urgency: 0,
      };
    }

    // Short of its band with nothing saying "now". Visible, because you do want
    // to know what you are underweight in — just not presented as an action.
    if (gap && gap.gapCAD >= policy.minTradeCAD) {
      return {
        ...base,
        direction: 'hold' as const,
        amountCAD: 0,
        shares: 0,
        label: `${currentPct.toFixed(1)}% vs ${gap.bandLo}% ${gap.kind === 'subscale' ? 'floor' : 'target'}`
          + ` — waiting for an entry (${money(gap.gapCAD)} short)${trendNote}`,
        reasonTag: gap.kind === 'subscale' ? 'SUBSCALE' : 'BUILDING',
        pending: 'add' as const,
        // Short of its band with no signal in sight: leaning, not close
        near: false,
        points: [
          { k: 'Size', v: `${currentPct.toFixed(1)}% of sleeve vs ${gap.bandLo}% ${gap.kind === 'subscale' ? 'floor' : 'target'} — ${money(gap.gapCAD)} short` },
          { k: 'Timing', v: 'nothing says buy now' + (trendNote ? ` — ${trendNote.replace(/^ · /, '')}` : '') },
          { k: 'Becomes an add when', v: `${ADD_SIGNALS}. It would be sized to the ${money(gap.gapCAD)} gap`, key: true },
        ],
        suppressed: false,
        urgency: 0,
      };
    }

    const over = trim.overBand.find(o => o.symbol === p.symbol);
    if (over) {
      const tag = over.trigger === 'oversized' ? 'OVER CAP' : over.trigger === 'sector-cap' ? 'SECTOR CAP' : 'OVER TGT';
      return {
        ...base,
        direction: 'hold' as const,
        amountCAD: 0,
        shares: 0,
        label: `${over.label} — a size, not a reason to sell: nothing else is asking for a trim${trendNote}`,
        reasonTag: tag,
        points: [
          { k: 'Size', v: `${over.label} — ${money(over.excessCAD)} over` },
          { k: 'Timing', v: 'nothing says trim now. Being over a size you chose does not decide a trade here' },
          { k: 'Becomes a trim when', v: `a rung is reached, a target is hit, or it runs hot, loses support or fades above trend. It would be sized to the ${money(over.excessCAD)} excess`, key: true },
        ],
        suppressed: false,
        urgency: 0,
      };
    }

    return {
      ...base,
      direction: 'hold' as const,
      amountCAD: 0,
      shares: 0,
      label: (fw ? 'In band' : 'Unclassified') + trendNote,
      reasonTag: stretched && fw ? (fadingNow ? 'TREND FADING' : 'ABOVE TREND') : fw ? 'IN BAND' : 'UNCLASSED',
      points: fw
        ? [
            {
              k: 'Size',
              v: fw.verdict === 'decide'
                ? `${currentPct.toFixed(1)}% of sleeve — marked "decide", so no band applies`
                : fw.role === null
                  ? `${currentPct.toFixed(1)}% of sleeve — in the review queue, so no band applies`
                  : `${currentPct.toFixed(1)}% of sleeve — inside its band`
                    + (fw.buildTarget != null ? ` (target ${fw.buildTarget}%)`
                      : fw.floorPct != null && fw.capPct != null ? ` (${fw.floorPct}–${fw.capPct}%)` : ''),
            },
            ...(unrealizedPnLPct != null
              ? [{ k: 'Gain', v: `${unrealizedPnLPct >= 0 ? '+' : ''}${unrealizedPnLPct.toFixed(0)}% unrealized` }]
              : []),
            ...(trendNote ? [{ k: 'Trend', v: trendNote.replace(/^ · /, '') }] : []),
            ...(fw.verdict === 'decide' || fw.role === null
              ? [{ k: 'Becomes an add when', v: 'you give it a role — without one there is no band to size against', key: true }]
              : [{ k: 'Becomes an add when', v: `${ADD_SIGNALS}, with room left under its ${fw.capPct ?? '—'}% cap`, key: true }]),
            {
              k: 'Becomes a trim when',
              v: (fw.capPct != null && fw.role !== null && fw.verdict !== 'decide'
                ? `it passes ${fw.buildTarget ?? fw.capPct + policy.overshootTolerancePct}% of sleeve, ` : '')
                + 'a profit rung is crossed and the run stalls, or it runs hot or loses support while in profit',
              key: true,
            },
          ]
        : [
            { k: 'Size', v: `${currentPct.toFixed(1)}% of sleeve — never classified, so it has no band` },
            { k: 'Becomes an add when', v: 'you give it a role — without one there is no band to size against', key: true },
            { k: 'Becomes a trim when', v: 'a profit rung is crossed and the run stalls, or it runs hot or loses support while in profit', key: true },
          ],
      suppressed: false,
      urgency: 0,
    };
  });

  // ── crowding: many adds at once is one market move ───────────────────
  const cr = policy.portfolio.crowding;
  const asks = actions.filter(a => a.direction === 'add' && !a.suppressed && a.amountCAD > 0);
  if (cr.enabled && asks.length >= cr.minAdds) {
    const total = asks.reduce((s, a) => s + a.amountCAD, 0);
    const limit = (cr.maxTotalPct / 100) * sleeveValue;
    const f = total > limit && total > 0 ? limit / total : 1;
    // Deepest under water first — the same order the column is read in
    const ranked = [...asks].sort((a, b) => (a.unrealizedPnLPct ?? 0) - (b.unrealizedPnLPct ?? 0));
    ranked.forEach((a, i) => {
      const note = `one of ${asks.length} adds firing together (ranked ${i + 1}) — likely one market move, not ${asks.length} separate opportunities`
        + (f < 1 ? `; all scaled ×${f.toFixed(2)} so they total ${cr.maxTotalPct}% of the sleeve, not ${((total / sleeveValue) * 100).toFixed(0)}%` : '');
      if (f < 1) {
        a.amountCAD *= f;
        a.shares *= f;
        // The actionable line quotes the amount, so it is rewritten to match
        a.points = a.points?.map(pt => (pt.k === 'Add now'
          ? { ...pt, v: `${money(a.amountCAD)} · ${sharesText(a.shares)}` + (a.add?.tranche ? ` — tranche ${a.add.tranche.index} of ${a.add.tranche.of}` : '') }
          : pt));
      }
      a.points = withExtras(a.points, [{ k: 'Crowded', v: note }]);
    });
  }

  // ── cash: adds cannot spend the reserve ──────────────────────────────
  let cash: ActionBoardResult['cash'];
  if (input.cash && Number.isFinite(input.cash.balanceCAD)) {
    const { balanceCAD, minPct } = input.cash;
    const base = sleeveValue + balanceCAD;
    const reserveCAD = (minPct / 100) * base;
    const freeCAD = Math.max(0, balanceCAD - reserveCAD);
    const buying = actions.filter(a => a.direction === 'add' && !a.suppressed && a.amountCAD > 0);
    const askedCAD = buying.reduce((s, a) => s + a.amountCAD, 0);
    cash = { balanceCAD, pct: base > 0 ? (balanceCAD / base) * 100 : 0, reserveCAD, freeCAD, askedCAD };
    if (askedCAD > freeCAD) {
      const f = askedCAD > 0 ? freeCAD / askedCAD : 0;
      const note = `${money(balanceCAD)} in cash, of which ${money(reserveCAD)} is the ${minPct}% reserve — ${money(freeCAD)} free for ${money(askedCAD)} of adds`
        + (f > 0 ? `, so each is scaled ×${f.toFixed(2)}` : ': nothing is free, so no add is sized until cash is above the reserve');
      for (const a of buying) {
        a.amountCAD *= f;
        a.shares *= f;
        a.points = a.points?.map(pt => (pt.k === 'Add now'
          ? { ...pt, v: f > 0 ? `${money(a.amountCAD)} · ${sharesText(a.shares)}` : 'nothing — cash is at or under its reserve' }
          : pt));
        a.points = withExtras(a.points, [{ k: 'Cash', v: note }]);
      }
    }
  }

  return {
    sleeveValue,
    cash,
    postTrimSleeveValue: trim.postTrimSleeveValue,
    actions,
    trim,
  };
}

/** How many factors `riskSignals` weighs — the denominator on the row chip. */
const RISK_FACTORS = 7;

/**
 * The risk factors currently true of a position, each named.
 *
 * Deliberately a count of agreeing factors rather than a blended score: three
 * things you can read and disagree with beat one number you cannot. Each is
 * also a different kind of evidence — where price is, how this compares to the
 * symbol's own past, what it has cost you, which way it is moving, and whether
 * buying its dips has ever worked — so agreement between them means something.
 */
function riskSignals(
  policy: TrimPolicy,
  ind: TrimIndicators | undefined,
  unrealizedPnLPct?: number,
  market?: MarketContext | null,
  sector?: string,
): string[] {
  const r = policy.riskExit;
  const out: string[] = [];
  const mkt = r.marketAdjust ? market ?? null : null;
  const sec = mkt && sector ? mkt.bySector?.[sector] ?? null : null;
  // The benchmark for each measure is the weaker of the market and the sector
  const weaker = (a?: number | null, b?: number | null): number | null =>
    (a == null ? (b ?? null) : b == null ? a : Math.min(a, b));
  const bench20 = weaker(mkt?.return20dPct, sec?.return20dPct);
  const bench200 = Math.min(0, weaker(mkt?.vs200Pct, sec?.vs200Pct) ?? 0);
  const benchCorrecting = !!(mkt?.inCorrection || sec?.inCorrection);
  const benchName = (m?: number | null, s?: number | null) =>
    (sec && s != null && (m == null || s <= m) ? `its sector (${sec.etf})` : 'the market');
  if (!ind) {
    // No indicators at all: the loss budget is the only factor that can speak
    if (unrealizedPnLPct != null && unrealizedPnLPct <= -r.lossPct) out.push(`down ${Math.abs(unrealizedPnLPct).toFixed(0)}% on cost`);
    return out;
  }

  // 1. Long trend broken. EMA50 under EMA200 is read off the two distances:
  //    the further above its EMA50 price sits relative to its EMA200, the lower
  //    the EMA50 must be.
  const e50 = ind.aboveEma50Pct ?? null;
  const e200 = ind.aboveEma200Pct ?? null;
  //    Counted on the gap *beyond* the benchmark's own: 12% under the 200 is
  //    ordinary when the sector fund is 9% under its own.
  const trendBroken = e200 != null && e50 != null && e200 - bench200 <= -r.belowEma200Pct && e50 > e200;
  if (trendBroken) {
    out.push(`long trend broken — ${Math.abs(e200!).toFixed(0)}% under its EMA200`
      + (bench200 <= -1 ? ` (${benchName(mkt?.vs200Pct, sec?.vs200Pct)} is ${Math.abs(bench200).toFixed(0)}% under its own)` : '')
      + ', with the EMA50 beneath it');
  }

  // 2. Beyond its own record
  const c = ind.correction;
  const h = c?.history;
  const n = c?.eligible ? c.now : undefined;
  if (n?.inCorrection && h && h.episodes >= policy.correction.minEpisodes) {
    if (h.p90DepthPct != null && n.maxDepthPct != null && n.maxDepthPct > h.p90DepthPct) {
      out.push(`${n.maxDepthPct.toFixed(0)}% off its high — deeper than 90% of its ${h.episodes} past corrections (${h.p90DepthPct.toFixed(0)}%)`);
    } else if (h.maxLegs != null && n.legsDown != null && n.legsDown > h.maxLegs) {
      out.push(`leg ${n.legsDown} down — more than any of its ${h.episodes} past corrections (${h.maxLegs})`);
    }
  }

  // 3. Loss budget
  if (unrealizedPnLPct != null && unrealizedPnLPct <= -r.lossPct) {
    out.push(`down ${Math.abs(unrealizedPnLPct).toFixed(0)}% on cost`);
  }

  // 4. Still falling. Measured against the market when that is known: the
  //    question is whether *this* is falling, not whether everything is.
  const excess20 = ind.momentum20 != null ? ind.momentum20 - (bench20 ?? 0) : null;
  if (excess20 != null && excess20 <= r.momentum20Pct) {
    out.push(bench20 != null
      ? `still falling — ${ind.momentum20!.toFixed(0)}% in 20 days, ${Math.abs(excess20).toFixed(0)} points worse than ${benchName(mkt?.return20dPct, sec?.return20dPct)}`
      : `still falling — ${ind.momentum20!.toFixed(0)}% in 20 days`);
  } else if (n?.inCorrection && n.newLegUnderway && !benchCorrecting
    && !(bench20 != null && excess20 != null && excess20 > 0)) {
    // A new leg down counts on its own only while neither the market nor the
    // sector is correcting, and only if it is not holding up better than them.
    // Otherwise it has to show up as an excess fall, above.
    out.push(`still falling — leg ${n.legsDown ?? 1} down underway, no low yet`);
  }

  // 5. Buying its dips has not worked
  const dip = dipHistoryVerdict(policy, ind);
  if (dip?.verdict === 'failed') out.push(`dips have failed here — ${dip.note}`);

  // 6. The people who know it best are selling
  if (r.insiderSelling && ind.insider?.sentiment === 'SELL') {
    out.push(`insiders are net sellers — ${ind.insider.sellCount} sale${ind.insider.sellCount === 1 ? '' : 's'} against ${ind.insider.buyCount} buy${ind.insider.buyCount === 1 ? '' : 's'} in 90 days`);
  }

  // 7. The business itself is getting worse. The only factor that is about
  //    the company rather than its price or the people trading it.
  const fnd = policy.fundamentals;
  const worse = ind.fundamentals?.deteriorating ?? [];
  if (fnd.enabled && fnd.riskFactor && worse.length >= fnd.minDeteriorating) {
    out.push(`fundamentals deteriorating — ${worse.join('; ')}`);
  }

  return out;
}

/**
 * Which of the factors a `riskSignals` line is.
 *
 * Read off the wording, which is fixed by `riskSignals` just above — every
 * line opens with the name of its factor, except "beyond its record", which is
 * whatever is left.
 */
type RiskKind = 'trend' | 'record' | 'loss' | 'falling' | 'dips' | 'insider' | 'fundamentals';
function riskKind(text: string): RiskKind {
  if (text.startsWith('long trend broken')) return 'trend';
  if (text.startsWith('still falling')) return 'falling';
  if (text.startsWith('dips have failed')) return 'dips';
  if (text.startsWith('insiders are net sellers')) return 'insider';
  if (text.startsWith('fundamentals deteriorating')) return 'fundamentals';
  if (text.startsWith('down ') && text.endsWith('on cost')) return 'loss';
  return 'record';
}

/** The backtest row for this many replayable factors: 2, 3 or 4. */
function riskRecordRow(record: RiskRecord | null | undefined, replayable: number): RiskRecordRow | null {
  if (!record?.eligible || !record.byCount) return null;
  return record.byCount[String(Math.max(2, Math.min(4, replayable)))] ?? null;
}

/**
 * The record at one window: how often the signal has happened, what followed,
 * and the symbol's any-day rate over the same window to hold it against.
 *
 * Falls back to the row's own top-level numbers for 60 days, which is where a
 * record without per-horizon detail keeps them.
 */
function riskAt(record: RiskRecord | null | undefined, replayable: number, days: number):
  { count: number; lowerPct: number | null; meanPct: number | null; baseline: number | null } | null {
  const row = riskRecordRow(record, replayable);
  if (!row) return null;
  const h = row.horizons?.[String(days)] ?? (days === 60 ? row : null);
  if (!h) return null;
  const baseline = record?.baselineByHorizon?.[String(days)]
    ?? (days === 60 ? record?.baselineLowerPct ?? null : null);
  return { count: h.count, lowerPct: h.lowerPct, meanPct: h.meanPct, baseline };
}

function riskRecordNote(record: RiskRecord | null | undefined, replayable: number, days: number): string {
  if (!record) return 'no record loaded for this symbol';
  if (!record.eligible) return 'too little price history to check this against';
  const k = Math.max(2, Math.min(4, replayable));
  const at = riskAt(record, replayable, days);
  if (!at || at.count === 0) return `${k} or more of these have never agreed on it before — nothing to check against`;
  return `${at.count} past time${at.count === 1 ? '' : 's'} ${k}+ of these agreed: lower ${days} days later `
    + `${at.lowerPct!.toFixed(0)}% of the time (average ${at.meanPct! >= 0 ? '+' : ''}${at.meanPct!.toFixed(0)}%)`
    + (at.baseline != null ? `, against ${at.baseline.toFixed(0)}% on any day` : '');
}

/** The other measured windows, in one line, so the three can be read together. */
function riskHorizonNote(record: RiskRecord | null | undefined, replayable: number, days: number): string | undefined {
  const row = riskRecordRow(record, replayable);
  if (!row?.horizons) return undefined;
  const parts = Object.keys(row.horizons).map(Number).filter(h => h !== days).sort((a, b) => a - b)
    .map(h => {
      const at = riskAt(record, replayable, h);
      if (!at || at.count === 0) return `${h} days: no outcomes yet`;
      return `${h} days: lower ${at.lowerPct!.toFixed(0)}% of ${at.count} (average ${at.meanPct! >= 0 ? '+' : ''}${at.meanPct!.toFixed(0)}%`
        + (at.baseline != null ? `, any day ${at.baseline.toFixed(0)}%` : '') + ')';
    });
  return parts.length ? parts.join(' · ') : undefined;
}

/** A candidate's reasons as lines, with a risk exit opened out factor by factor. */
function reasonPoints(c: TrimCandidate): ActionPoint[] {
  return c.reasons.flatMap((r, i) => (c.risk && r.startsWith('Risk: ')
    ? [
        ...c.risk.signals.map((sg, j) => ({ k: `Risk ${j + 1} of ${c.risk!.signals.length}`, v: sg })),
        ...(c.risk.marketNote ? [{ k: 'Market', v: c.risk.marketNote }] : []),
        ...(c.risk.recordNote ? [{ k: 'Its record', v: c.risk.recordNote }] : []),
        ...(c.risk.horizonNote ? [{ k: 'Other windows', v: c.risk.horizonNote }] : []),
      ]
    : [{ k: i === 0 ? 'Why' : 'Also', v: r }]));
}

export function computeTrimCandidates(input: TrimEngineInput): TrimResult {
  const policy = mergePolicy(input.policy);
  const { resolved, sectorOverrides, recentTrims, indicators } = input;

  const members = sleeveMembers(input.positions, resolved);
  const sleeveValue = sleeveValueOf(input.positions, resolved);

  const empty: TrimResult = {
    sleeveValue,
    postTrimSleeveValue: sleeveValue,
    totalTrimCAD: 0,
    overBand: [],
    candidates: [],
    suppressed: [],
    blocked: [],
    watch: [],
    armed: [],
    policy,
  };
  if (sleeveValue <= 0) return empty;

  const pctOf = (p: TrimPosition) => (p.marketValue / sleeveValue) * 100;

  // Sector totals over the same membership, so a sector's share and a
  // position's share are always fractions of the same denominator.
  const sectorPct: Record<string, number> = {};
  for (const p of members) {
    const sector = resolved[p.symbol]?.sector ?? p.sector ?? 'Unknown';
    sectorPct[sector] = (sectorPct[sector] ?? 0) + pctOf(p);
  }

  /**
   * Each position's share of its sector's excess over the sector cap.
   *
   * Shared by room above the position's own floor, and capped at that room: a
   * sector trim that pushed an Anchor under its floor would trade one breach
   * for another. An exit-marked position has no floor to protect.
   */
  const sectorTrim: Record<string, { cad: number; sector: string; sectorPct: number; cap: number }> = {};
  if (policy.riskTrim.enabled && policy.riskTrim.sectorCap) {
    const bySector: Record<string, TrimPosition[]> = {};
    for (const p of members) {
      const s = resolved[p.symbol]?.sector ?? p.sector ?? 'Unknown';
      (bySector[s] = bySector[s] ?? []).push(p);
    }
    for (const [sector, list] of Object.entries(bySector)) {
      const cap = sectorCapOf(sector, sectorOverrides);
      const sPct = sectorPct[sector] ?? 0;
      if (cap == null || sPct <= cap + policy.overshootTolerancePct) continue;
      const excess = ((sPct - cap) / 100) * sleeveValue;
      const room = list.map(p => {
        const fw = resolved[p.symbol];
        const floorPct = fw?.verdict === 'sell' ? 0 : (fw?.buildTarget ?? fw?.floorPct ?? 0);
        // Under the loss rule a position under water cannot be sold, so it has
        // no room to give — and its share goes to the ones that can, rather
        // than sitting on a row that will never be acted on.
        if (policy.neverSellAtALoss && p.totalCost > 0 && p.marketValue < p.totalCost) return 0;
        return Math.max(0, p.marketValue - (floorPct / 100) * sleeveValue);
      });
      const totalRoom = room.reduce((s, v) => s + v, 0);
      if (totalRoom <= 0) continue;
      list.forEach((p, i) => {
        const cad = Math.min(room[i], excess * (room[i] / totalRoom));
        if (cad > 0) sectorTrim[p.symbol] = { cad, sector, sectorPct: sPct, cap };
      });
    }
  }

  const medianVolPct = sleeveMedianVol(members, indicators);

  const all: TrimCandidate[] = [];
  const armed: TrimResult['armed'] = [];
  const overBand: TrimResult['overBand'] = [];
  const watch: RiskWatch[] = [];

  for (const p of members) {
    // Structural rules need a declared framework; the ladder and spike do not,
    // so an unclassified position that has doubled still gets surfaced.
    const fw: ResolvedPosition | null = resolved[p.symbol] ?? null;

    const currentPct = pctOf(p);
    const sector = fw?.sector ?? p.sector ?? 'Unknown';
    const unrealizedPnLPct =
      p.totalCost > 0 ? ((p.marketValue - p.totalCost) / p.totalCost) * 100 : undefined;

    const proposals: { trigger: TrimTrigger; trimCAD: number; label: string }[] = [];

    // ── 1. structural ────────────────────────────────────────────────────
    const exit = evaluateExit(fw, unrealizedPnLPct);
    const hit = fw ? structuralTrigger(fw, currentPct, policy, exit.met) : null;
    let bandHi: number | undefined;
    let targetValueCAD: number | undefined;
    if (hit) {
      bandHi = hit.bandHi;
      targetValueCAD = (hit.bandHi / 100) * sleeveValue;
      const amount = Math.max(0, p.marketValue - targetValueCAD);
      if (amount > 0) {
        proposals.push({
          trigger: hit.trigger,
          trimCAD: amount,
          label: hit.trigger === 'exit'
            ? 'Exit verdict'
            : `${currentPct.toFixed(1)}% vs ${hit.bandHi}% ${hit.trigger === 'oversized' ? 'cap' : 'target'}`
              + (fw?.ceilingPct != null && currentPct > fw.ceilingPct ? ` — past the ${fw.ceilingPct}% ceiling for any one stock` : ''),
        });
      }
    }

    // ── 1b. the sector is over its cap ───────────────────────────────────
    const st = sectorTrim[p.symbol];
    if (st) {
      proposals.push({
        trigger: 'sector-cap',
        trimCAD: st.cad,
        label: `${st.sector} is ${st.sectorPct.toFixed(0)}% of the sleeve vs its ${st.cap}% cap — this is its share of the excess`,
      });
    }

    // ── 1c. at the price you set for it ──────────────────────────────────
    const tInd = indicators?.[p.symbol];
    const tgt = tInd?.targetCAD ?? null;
    const px = tInd?.closeCAD ?? null;
    const targetHit = policy.riskTrim.enabled && tgt != null && tgt > 0 && px != null
      && (tInd?.targetSource !== 'analyst' || policy.riskTrim.analystTargets)
      && px >= tgt * (1 - policy.riskTrim.targetWithinPct / 100)
      && (unrealizedPnLPct ?? 0) > 0;
    if (targetHit) {
      const whose = tInd?.targetSource === 'analyst' ? 'the analyst mean target' : 'your price target';
      proposals.push({
        trigger: 'target-reached',
        trimCAD: p.marketValue * (policy.riskTrim.targetTrimPct / 100),
        label: `At ${whose}: $${px!.toFixed(2)} vs $${tgt!.toFixed(2)}`
          + (px! >= tgt! ? ` (${((px! / tgt! - 1) * 100).toFixed(0)}% past it)` : ` (${((1 - px! / tgt!) * 100).toFixed(1)}% short)`)
          + ` — take ${policy.riskTrim.targetTrimPct}%`,
      });
    }

    // ── 1d. what the business and its price say ──────────────────────────
    const biz = policy.fundamentals.enabled ? tInd?.fundamentals : null;
    if (biz && policy.fundamentals.reduceWhenDeteriorating && biz.deteriorating.length >= policy.fundamentals.minDeteriorating) {
      proposals.push({
        trigger: 'deteriorating',
        trimCAD: p.marketValue * (policy.fundamentals.deterioratingTrimPct / 100),
        label: `The business is getting worse: ${biz.deteriorating.join('; ')} — reduce by ${policy.fundamentals.deterioratingTrimPct}% and reassess`,
      });
    }
    if (biz && policy.fundamentals.trimWhenRich && biz.clearlyRich && (unrealizedPnLPct ?? 0) > 0) {
      proposals.push({
        trigger: 'valuation',
        trimCAD: p.marketValue * (policy.fundamentals.richTrimPct / 100),
        label: `The price is stretched against the business${biz.valuationNote ? ` (${biz.valuationNote})` : ''} — take ${policy.fundamentals.richTrimPct}%`,
      });
    }

    // Reported alongside the trim, not used to suppress it — see belowBandInfo.
    const belowBand = fw ? belowBandInfo(fw, currentPct) : null;
    // Indicator-driven triggers only; bands and the ladder still apply.
    const techExempt = policy.technicalsExemptSectors.includes(sector);

    // ── 2. profit ladder ─────────────────────────────────────────────────
    const booked = recentTrims?.[p.symbol]?.epoch?.maxRealizedGainPct ?? null;
    const openRung = unrealizedPnLPct == null
      ? null
      : ladderRung(policy, unrealizedPnLPct, booked, fw?.role === 'Anchor');

    // Crossing the rung arms it; the stall is what pulls the trigger. Without
    // this the ladder sells into the middle of a run as often as the end of one.
    const stall = policy.ladder.fireOn === 'weakness'
      ? stallSignals(indicators?.[p.symbol])
      : ['level'];
    const rung = openRung && stall.length > 0 ? openRung : null;

    if (openRung && !rung) {
      armed.push({
        symbol: p.symbol,
        rungAtGainPct: openRung.rung.atGainPct,
        rungTrimPct: openRung.rung.trimPct,
        gainPct: unrealizedPnLPct!,
        wouldTrimCAD: p.marketValue * (openRung.rung.trimPct / 100),
      });
    }

    if (rung) {
      proposals.push({
        trigger: 'profit-target',
        trimCAD: p.marketValue * (rung.rung.trimPct / 100),
        label: `+${rung.rung.atGainPct}% rung — take ${rung.rung.trimPct}%`
          + (policy.ladder.fireOn === 'weakness' ? ` (${stall.join(', ')})` : ''),
      });
    }

    // ── 3. extended ──────────────────────────────────────────────────────
    const signals = techExempt ? [] : spikeSignals(policy, indicators?.[p.symbol]);
    const inProfit = unrealizedPnLPct != null && unrealizedPnLPct > 0;
    // See `protectSubscaleAnchors`: chart-reading trims stand down here
    const protectedAnchor = policy.bands.decide && policy.protectSubscaleAnchors && fw?.role === 'Anchor' && !!belowBand;
    const spiked = !protectedAnchor
      && signals.length >= policy.spike.minSignals && (!policy.spike.requireProfit || inProfit);
    if (spiked) {
      proposals.push({
        trigger: 'extended',
        trimCAD: p.marketValue * (policy.spike.trimPct / 100),
        label: `Extended: ${signals.join(', ')}`,
      });
    }

    // ── 4. the uptrend cracking underneath it ────────────────────────────
    const lsSignals = techExempt ? [] : losingSupportSignals(policy, indicators?.[p.symbol]);
    const losingSupport = !protectedAnchor && lsSignals.length > 0
      && (unrealizedPnLPct ?? -Infinity) >= policy.losingSupport.minProfitPct;
    if (losingSupport) {
      proposals.push({
        trigger: 'losing-support',
        trimCAD: p.marketValue * (policy.losingSupport.trimPct / 100),
        label: `Losing support: ${lsSignals.join(', ')}`,
      });
    }

    // ── 5. above its own trend, with a gain to protect ───────────────────
    const at = policy.aboveTrend;
    const ind = techExempt ? undefined : indicators?.[p.symbol];
    const e50 = ind?.aboveEma50Pct ?? null;
    const e200 = ind?.aboveEma200Pct ?? null;
    const clearsTrend = !protectedAnchor
      && at.enabled && (unrealizedPnLPct ?? -Infinity) >= at.minProfitPct
      && e200 != null && e200 > at.minAbove200Pct
      && (!at.requireBoth || (e50 != null && e50 > at.minAbove50Pct))
      && unusuallyExtended(policy, ind);
    // Crested: still above both lines, but the near-term move has turned.
    const fading = isFading(policy, ind);
    if (clearsTrend) {
      const where = [
        `+${e50!.toFixed(0)}% over EMA50`,
        `+${e200!.toFixed(0)}% over EMA200`,
      ];
      proposals.push({
        trigger: 'above-trend',
        trimCAD: p.marketValue * (at.trimPct / 100),
        label: `${fading ? 'Fading above trend' : 'Above trend'}: ${where.join(', ')}`
          + (fading && ind?.momentum5 != null ? `, ${ind.momentum5.toFixed(1)}% in 5d` : '')
          + extensionNote(ind),
      });
    }

    // ── risk that makes a rule-of-thumb trim larger ──────────────────────
    // Never a trigger: earnings next week is not a reason to trim, it is a
    // reason to take a little more off something already asking to be trimmed.
    const ampReasons: string[] = [];
    if (policy.riskTrim.enabled && !techExempt) {
      const d = tInd?.earningsInDays;
      if (d != null && d >= 0 && d <= policy.riskTrim.earningsDays) {
        ampReasons.push(d === 0 ? 'earnings today' : `earnings in ${d} day${d === 1 ? '' : 's'}`);
      }
      const sc = policy.riskTrim.weakSector ? input.market?.bySector?.[sector] : null;
      if (sc && (sc.inCorrection || sc.label === 'Bearish')) {
        ampReasons.push(`${sector} (${sc.etf}) is ${(sc.label ?? 'weak').toLowerCase()}, ${sc.drawdownPct.toFixed(0)}% off its high`);
      }
    }
    const fr = policy.fundamentals.enabled && policy.fundamentals.stretchedTrims && !techExempt
      ? indicators?.[p.symbol]?.fundamentals : null;
    if (fr?.valuation === 'stretched') {
      ampReasons.push(`the price is stretched against the business${fr.valuationNote ? ` (${fr.valuationNote})` : ''}`);
    }
    const amplifiable = proposals.filter(pr =>
      pr.trigger === 'extended' || pr.trigger === 'losing-support' || pr.trigger === 'above-trend');
    const addedPct = amplifiable.length > 0 ? ampReasons.length * policy.riskTrim.stepPct : 0;
    // Volatility first, on the base slice; the amplifiers are added after it
    const vf = volFactor(policy, tInd?.volatilityPct, medianVolPct, 'trim');
    const volNote = amplifiable.length > 0 && Math.abs(vf - 1) >= 0.05
      ? `${vf > 1 ? 'larger' : 'smaller'} (×${vf.toFixed(2)}): it moves ${tInd!.volatilityPct!.toFixed(1)}% a day against a sleeve median of ${medianVolPct!.toFixed(1)}%`
      : undefined;
    if (volNote) for (const pr of amplifiable) pr.trimCAD *= vf;
    for (const pr of amplifiable) pr.trimCAD += p.marketValue * (addedPct / 100);

    // ── 6. risk: several factors agreeing it is no longer worth holding ──
    // Not on something already marked for exit — that decision is made.
    const risk = techExempt || fw?.verdict === 'sell'
      ? []
      : riskSignals(policy, indicators?.[p.symbol], unrealizedPnLPct, input.market, sector);
    // Said on the row either way: whose weakness this is changes what the
    // factors mean, and a reader should not have to go and check the index.
    const mktCtx = policy.riskExit.marketAdjust ? input.market : null;
    const secCtx = mktCtx ? mktCtx.bySector?.[sector] ?? null : null;
    const marketNote = mktCtx
      ? `S&P 500 ${mktCtx.label.toLowerCase()}, ${mktCtx.drawdownPct.toFixed(1)}% off its high`
        + (secCtx
          ? `; ${sector} (${secCtx.etf}) ${secCtx.drawdownPct.toFixed(0)}% off its high`
            + (secCtx.return20dPct != null ? `, ${secCtx.return20dPct >= 0 ? '+' : ''}${secCtx.return20dPct.toFixed(0)}% in 20 days` : '')
          : '')
        + (mktCtx.inCorrection || secCtx?.inCorrection
          ? ' — the price factors above are counted only beyond the weaker of these'
          : ' — neither is in a correction, so this weakness is the position\'s own')
      : undefined;
    const rx = policy.riskExit;
    const anchorPos = fw?.role === 'Anchor';
    const riskMin = anchorPos ? Math.max(rx.minSignals, rx.anchorMinSignals) : rx.minSignals;
    const riskSellPct = Math.min(100, anchorPos ? Math.min(rx.sellPct, rx.anchorSellPct) : rx.sellPct);
    const kinds = risk.map(riskKind);
    // Evidence is anything that is not the price itself: the symbol's record,
    // the people inside the company, or the company's own accounts
    const hasEvidence = rx.requireFundamentals
      ? kinds.includes('fundamentals')
      : kinds.some(k => k === 'record' || k === 'dips' || k === 'insider' || k === 'fundamentals');
    // The record is kept by the four factors that can be replayed; your loss
    // on cost is not one of them
    const replayable = kinds.filter(k => k !== 'loss' && k !== 'insider' && k !== 'fundamentals').length;
    const rec = riskAt(indicators?.[p.symbol]?.riskRecord, replayable, rx.recordHorizonDays);
    const baseline = rec?.baseline ?? null;
    const recordOk = !rx.requireRecord
      || (!!rec && rec.count >= rx.recordMinEvents && rec.lowerPct != null
        && rec.lowerPct >= rx.recordMinLowerPct
        // With no base rate to compare against, the edge cannot be shown
        && baseline != null && rec.lowerPct - baseline >= rx.recordMinEdgePct);
    // Which part of the bar the record falls short on, for the row to say
    const recordGap = !rec || rec.count === 0 ? 'it has not happened on this symbol before'
      : rec.count < rx.recordMinEvents ? `it has only happened ${rec.count} time${rec.count === 1 ? '' : 's'} — too few to trust`
      : rec.lowerPct != null && rec.lowerPct < rx.recordMinLowerPct ? 'the price usually recovered afterwards'
      : 'it was followed by a fall barely more often than any ordinary day';
    const recordNote = rx.requireRecord || rec
      ? riskRecordNote(indicators?.[p.symbol]?.riskRecord, replayable, rx.recordHorizonDays)
      : undefined;
    const horizonNote = riskHorizonNote(indicators?.[p.symbol]?.riskRecord, replayable, rx.recordHorizonDays);

    // Worth showing from the base threshold up; worth selling only past every gate
    const riskSeen = rx.enabled && risk.length >= rx.minSignals;
    const riskGap: RiskWatch['reason'] | null = !riskSeen ? null
      : risk.length < riskMin ? 'anchor'
      : rx.requireEvidence && !hasEvidence ? 'price-only'
      : !recordOk ? 'unproven'
      : null;
    const riskHit = riskSeen && riskGap === null;
    if (riskHit) {
      proposals.push({
        trigger: 'risk-exit',
        trimCAD: p.marketValue * (riskSellPct / 100),
        label: `Risk: ${risk.join('; ')}`,
      });
    } else if (riskSeen && riskGap) {
      watch.push({
        symbol: p.symbol,
        signals: risk,
        reason: riskGap,
        needs: riskGap === 'anchor'
          ? `${riskMin - risk.length} more factor${riskMin - risk.length === 1 ? ' agrees' : 's agree'} — an Anchor needs ${riskMin} of ${RISK_FACTORS}, and then only ${riskSellPct}% is sold`
          : riskGap === 'price-only'
            ? 'a factor that is more than price joins them — it goes beyond its own past corrections, its dip record fails, or insiders turn net sellers'
            : `its own history backs it — at least ${rx.recordMinEvents} past signals, lower ${rx.recordHorizonDays} days later ${rx.recordMinLowerPct}% of the time or more, and ${rx.recordMinEdgePct} points above its any-day rate`,
        gap: riskGap === 'unproven' ? recordGap : undefined,
        sellPct: riskSellPct,
        marketNote,
        recordNote,
        horizonNote,
      });
    }

    if (proposals.length === 0) continue;

    proposals.sort((a, b) => TRIGGER_RANK[a.trigger] - TRIGGER_RANK[b.trigger]);
    // A band says how much, not whether. Unless bands decide, something other
    // than a band has to be asking for this trim; the band then sizes it.
    const deciding = policy.bands.decide ? proposals : proposals.filter(pr => !BAND_TRIGGERS.includes(pr.trigger));
    if (deciding.length === 0) {
      const biggest = proposals.reduce((a, b) => (b.trimCAD > a.trimCAD ? b : a));
      overBand.push({ symbol: p.symbol, trigger: proposals[0].trigger, excessCAD: biggest.trimCAD, label: proposals.map(pr => pr.label).join(' · ') });
      continue;
    }
    const primary = deciding[0].trigger;
    const isExit = primary === 'exit';
    // Closing the position on risk behaves like an exit: not clamped, not muted
    const fullRiskExit = primary === 'risk-exit' && riskSellPct >= 100;

    // The largest proposal subsumes the smaller ones: one trim satisfies every
    // reason that fired, so there is no case for adding them together.
    const winner = proposals.reduce((a, b) => (b.trimCAD > a.trimCAD ? b : a));
    const rawTrimCAD = winner.trimCAD;

    // `maxTrimPctOfPosition` guards against *derived* sizes — a band gap can be
    // arbitrarily large. A stated one is different: an exit verdict says sell
    // it all, and a rung says take exactly this slice. Clamping either silently
    // overrules the instruction, so both are exempt. (Free carry's 50% rung
    // would otherwise be quietly cut to 33% and stop being free carry.)
    const explicitSize = isExit || winner.trigger === 'profit-target' || winner.trigger === 'risk-exit'
      || winner.trigger === 'target-reached' || winner.trigger === 'valuation' || winner.trigger === 'deteriorating';
    let trimCAD = rawTrimCAD;
    let capReason: TrimCandidate['capReason'];
    // Under its band and being trimmed on a chart reading: smaller, not vetoed
    const underBandScaled = !policy.bands.decide && !!belowBand && !explicitSize && policy.bands.offBandScale < 1;
    if (underBandScaled) trimCAD *= policy.bands.offBandScale;
    if (!explicitSize) {
      const maxCAD = p.marketValue * (policy.maxTrimPctOfPosition / 100);
      if (trimCAD > maxCAD) {
        trimCAD = maxCAD;
        capReason = 'max-trim-pct';
      }
    }
    // `minTradeCAD` marks a trim as not worth the trade; it does not delete it.
    // A signal that fired is information whatever the position is worth, and a
    // row that silently vanishes is indistinguishable from a rule that is
    // broken — which is exactly how this one read on a $1,600 holding.
    if (!isExit && !fullRiskExit && trimCAD < policy.minTradeCAD) {
      capReason = 'below-min-trade';
    }

    // Proportional to market value rather than `trimCAD / currentPrice`:
    // `currentPrice` is not reliably CAD for US listings, and this needs no
    // exchange rate at all.
    const trimShares = p.marketValue > 0 ? p.shares * (trimCAD / p.marketValue) : 0;

    const cap = sectorCapOf(sector, sectorOverrides);
    const sPct = sectorPct[sector] ?? 0;
    const sectorOverCap = cap != null && sPct > cap ? { sector, sectorPct: sPct, cap } : undefined;

    // Selling here would book a loss. Even an exit verdict waits: the rule is
    // about the trade, and an exit is still a sale.
    // One exception: a stop you set yourself. "Exit at -20%" can only ever be a
    // loss, so holding it to the loss rule would make it a rule that never fires.
    const stopHit = isExit && exit.kind === 'stop' && exit.met === true;
    const blockedByLoss =
      policy.neverSellAtALoss && unrealizedPnLPct != null && unrealizedPnLPct < 0 && !stopHit;

    const last = recentTrims?.[p.symbol];
    // A cooldown never hides an exit: that verdict stands until the position is
    // gone, and a partial trim against it is progress, not completion. A trim
    // that closed the position out is stale too — the shares here are a re-buy.
    const suppressed =
      !isExit &&
      !fullRiskExit &&
      !!last?.lastTrimDate &&
      !last.closedOut &&
      last.daysAgo != null &&
      last.daysAgo <= policy.cooldownDays;

    all.push({
      symbol: p.symbol,
      sector,
      trigger: primary,
      sizedBy: winner.trigger,
      reasons: [
        ...proposals.map(pr => (!policy.bands.decide && BAND_TRIGGERS.includes(pr.trigger) ? `${pr.label} (sets the size, not the decision)` : pr.label)),
        ...(underBandScaled ? [`smaller (×${policy.bands.offBandScale}): it is under its band`] : []),
      ],
      currentPct,
      bandHi,
      currentValueCAD: p.marketValue,
      targetValueCAD,
      rawTrimCAD,
      trimCAD,
      trimShares,
      resultingPct: ((p.marketValue - trimCAD) / sleeveValue) * 100,
      capReason,
      unrealizedPnLPct,
      ladder: rung
        ? {
            rungAtGainPct: rung.rung.atGainPct,
            rungTrimPct: rung.rung.trimPct,
            rungsCrossed: rung.rungsCrossed,
            alreadyBookedPct: booked,
            stretchedForAnchor: rung.stretched,
          }
        : undefined,
      amplifiers: addedPct > 0 ? { reasons: ampReasons, addedPct } : undefined,
      volNote,
      spike: spiked ? { signals, sellScore: indicators?.[p.symbol]?.sellScore } : undefined,
      exitConditionMet: exit.met,
      exitConditionLabel: exit.label,
      risk: riskHit ? { signals: risk, of: RISK_FACTORS, marketNote, recordNote, horizonNote, sellPct: riskSellPct } : undefined,
      sectorOverCap,
      belowBand: belowBand ?? undefined,
      lastTrim: last,
      suppressed,
      blockedByLoss,
      aboveTrend: clearsTrend ? { aboveEma50Pct: e50, aboveEma200Pct: e200, fading } : undefined,
      urgency: isExit
        ? 1000
        : (riskHit ? 500 : 0) + (hit ? currentPct - hit.bandHi : 0)
          + (rung ? 6 + 2 * (rung.rungsCrossed - 1) : 0)
          + (spiked ? 4 : 0)
          // Already breaking, not merely stretched — the strongest of the
          // technical trim reasons.
          + (losingSupport ? 6 : 0)
          // A crested wave is the point of this signal, so it carries most of
          // the weight; merely being above trend is a mild nudge.
          + (clearsTrend ? (fading ? 4 : 1) : 0)
          + (exit.met ? 5 : 0)
          + (sectorOverCap ? 3 : 0),
    });
  }

  all.sort((a, b) => b.urgency - a.urgency);

  // Order matters: being under water is the more fundamental block, so a
  // position that is both recently trimmed and at a loss reads as the latter.
  const blocked = all.filter(c => c.blockedByLoss);
  const candidates = all.filter(c => !c.blockedByLoss && !c.suppressed);
  const suppressed = all.filter(c => !c.blockedByLoss && c.suppressed);
  const totalTrimCAD = candidates.reduce((s, c) => s + c.trimCAD, 0);

  return {
    sleeveValue,
    // Single pass by design. Trimming shrinks the sleeve, which lifts every
    // remaining position's percentage — re-solving against the new denominator
    // just chases its own tail, so show the shifted sleeve instead of hiding it.
    postTrimSleeveValue: sleeveValue - totalTrimCAD,
    totalTrimCAD,
    candidates,
    suppressed,
    blocked,
    watch,
    overBand,
    armed,
    policy,
  };
}

// ── entry candidates ────────────────────────────────────────────────────────

export interface EntryInput {
  /** The watchlist and everything tracked by sector — never current holdings. */
  symbols: string[];
  resolved: Record<string, ResolvedPosition>;
  indicators?: Record<string, TrimIndicators>;
  /** Sized against the same sleeve as everything else on the board. */
  sleeveValue: number;
  /** Excluded outright: a position you hold belongs in the other four columns. */
  heldSymbols?: string[];
  /** Sector for names the framework has never classified, from the market data. */
  sectors?: Record<string, string>;
  /** The market's and each sector's state, as the risk exit reads them. */
  market?: MarketContext | null;
  policy?: Partial<TrimPolicy>;
}

/** Points for the state of a sector fund or the index. */
const STATE_POINTS: Record<string, number> = {
  'Bullish': 14, 'Leaning bullish': 10, 'Neutral': 5, 'Leaning bearish': 0, 'Bearish': -8,
};

/**
 * Ways into something you do not own yet — the few worth acting on.
 *
 * The universe is several hundred names, so this cannot be a list of everything
 * showing a signal; that is a screener, and nobody reads a screener. It is the
 * same analysis the holdings go through, run as a filter and then a score:
 *
 *  Ruled out, whatever else is true:
 *    - not actually rising, or in a correction with no confirmed low yet
 *    - in a downtrend rather than a correction
 *    - two or more risk factors agreeing
 *    - buying its dips under the 200-day has mostly lost money
 *    - something you marked for exit — that decision outlives the position
 *
 *  Scored, out of 100, on what is left:
 *    - the setup: which signal, and how far through a correction it is
 *    - evidence: this symbol's own record of recovering from here
 *    - where its sector and the market stand
 *    - room: how far it has pulled back, and whether the turn is confirmed
 *    - less for any single risk factor, and for being stretched above trend
 *
 * Every point is named on the row. A score with no reasons attached is a
 * number to trust or ignore; one with reasons is something to disagree with.
 */
export function computeEntryCandidates(input: EntryInput): PositionAction[] {
  const policy = mergePolicy(input.policy);
  if (!policy.entry.enabled) return [];
  const held = new Set((input.heldSymbols ?? []).map(s => s.toUpperCase()));
  const out: PositionAction[] = [];

  for (const symbol of input.symbols) {
    if (held.has(symbol.toUpperCase())) continue;

    const fw: ResolvedPosition | null = input.resolved[symbol] ?? null;
    // An exit verdict is a decision not to own this, and it outlives the
    // position — re-entering something you deliberately left needs a new
    // decision, not a chart pattern.
    if (fw?.verdict === 'sell') continue;

    const sector = fw?.sector ?? input.sectors?.[symbol] ?? 'Unknown';
    const ind = policy.technicalsExemptSectors.includes(sector)
      ? undefined
      : input.indicators?.[symbol];
    if (!ind) continue;

    // Opening a position into something still falling is a different bet from
    // topping up a holding into the same tape, so this gate is entry-only.
    if (policy.entry.requirePositiveMomentum5 && !((ind.momentum5 ?? 0) > 0)) continue;

    const isAnchor = fw?.role === 'Anchor';
    // The same rule as for adds: inside a correction the wave plan decides, and
    // a first bounce is not an entry. A downtrend is never actionable.
    const wave = !policy.correction.anchorsOnly || isAnchor ? wavePlan(policy, ind) : null;
    if (wave && (wave.earned === 0 || !wave.actionable)) continue;

    const rev = reversalSignals(policy, ind);
    const rec = reclaimSignals(policy, ind);
    const mrv = meanReversionSignals(policy, ind);
    const bas = basingSignals(policy, ind);
    const dip = dipSignals(policy, ind);

    let trigger: AddCandidate['trigger'];
    let signals: string[];
    let setup: number;
    if (wave) {
      trigger = 'correction'; signals = wave.state; setup = 28 + 6 * (wave.earned - 1);
    } else if (mrv.length > 0 && (!policy.meanReversion.anchorsOnly || isAnchor)) {
      trigger = 'meanReversion'; signals = mrv; setup = 32;
    } else if (bas.length > 0 && (!policy.basing.anchorsOnly || isAnchor)) {
      trigger = 'basing'; signals = bas; setup = 30;
    } else if (rev.length > 0 && (!policy.reversal.anchorsOnly || isAnchor)) {
      trigger = 'reversal'; signals = rev; setup = 24;
    } else if (rec.length > 0 && (!policy.reclaim.anchorsOnly || isAnchor)) {
      trigger = 'reclaim'; signals = rec; setup = 24;
    } else if (dip.length >= policy.dip.minSignals && (!policy.dip.anchorsOnly || isAnchor)) {
      trigger = 'dip'; signals = dip; setup = 14;
    } else {
      continue;
    }

    // ── ruled out on risk ───────────────────────────────────────────────
    const risk = riskSignals(policy, ind, undefined, input.market, sector);
    if (risk.length >= 2) continue;
    const dipRecord = dipHistoryVerdict(policy, ind);
    if (dipRecord?.verdict === 'failed') continue;

    // ── the score, every point named ────────────────────────────────────
    const pros: string[] = [];
    const cons: string[] = [];
    let score = setup;
    pros.push(`${TRIGGER_NAME[trigger].toLowerCase()}${wave ? `, tranche ${wave.earned} of ${wave.of}` : ''} (+${setup})`);

    if (dipRecord?.verdict === 'proven') { score += 18; pros.push(`its dips have recovered — ${dipRecord.note} (+18)`); }
    else if (dipRecord?.verdict === 'mixed') { score += 4; pros.push('a mixed record of recovering from here (+4)'); }
    else if (!dipRecord && (ind.aboveEma200Pct ?? -1) >= 0) { score += 10; pros.push('long trend intact — above its 200-day (+10)'); }
    if (wave && !wave.skipFirstLow) { score += 8; pros.push('its first lows have usually held (+8)'); }

    const sc = input.market?.bySector?.[sector] ?? null;
    if (sc?.label != null && sc.label in STATE_POINTS) {
      const pts = STATE_POINTS[sc.label];
      score += pts;
      // Worth no points either way is not a reason for or against
      if (pts !== 0) (pts > 0 ? pros : cons).push(`${sector} (${sc.etf}) is ${sc.label.toLowerCase()} (${pts >= 0 ? '+' : ''}${pts})`);
    }
    if (input.market?.label != null && input.market.label in STATE_POINTS) {
      const pts = Math.round(STATE_POINTS[input.market.label] / 2);
      score += pts;
      if (pts !== 0) (pts > 0 ? pros : cons).push(`market is ${input.market.label.toLowerCase()} (${pts >= 0 ? '+' : ''}${pts})`);
    }

    const off = ind.correction?.eligible ? ind.correction.now?.drawdownPct ?? null : null;
    if (off != null && off >= 10) { score += 8; pros.push(`${off.toFixed(0)}% off its high — room to recover (+8)`); }
    if ((ind.momentum5 ?? 0) > 0 && ind.macdBullish === true) { score += 6; pros.push('turn confirmed by momentum (+6)'); }

    // Half the fall already recovered: the correction is still open, but the
    // good part of the entry has gone
    const retraced = wave && ind.correction?.now?.retracedPct != null ? ind.correction.now.retracedPct : null;
    if (retraced != null && retraced >= 50) {
      score -= 10;
      cons.push(`${retraced.toFixed(0)}% of the fall already recovered — late in the move (-10)`);
    }
    for (const r of risk) { score -= 12; cons.push(`${r} (-12)`); }
    const x = ind.extension;
    if (x?.eligible && x.percentile != null && x.percentile >= policy.aboveTrend.minPercentile) {
      score -= 15;
      cons.push(`stretched — further above its 200-day than on ${Math.round(x.percentile)}% of days (-15)`);
    }
    score = Math.max(0, Math.min(100, Math.round(score)));
    if (score < policy.entry.minScore) continue;

    /**
     * A starter position, not a target weight. Sized to the bottom of the band
     * the framework declares for the name, or to the default starter where it
     * has never been classified — then cut to the share a correction has
     * released, and halved while its sector is weak, as an add would be.
     */
    const startPct = fw?.buildTarget ?? fw?.floorPct ?? policy.entry.starterPct;
    const weak = !!sc && (sc.inCorrection || sc.label === 'Bearish');
    const scale = (wave ? wave.earnedPct / 100 : 1) * (weak ? policy.portfolio.weakSectorAddScale : 1);
    const amountCAD = startPct > 0 ? (startPct / 100) * input.sleeveValue * scale : 0;
    const sizeBasis = fw?.buildTarget != null ? `its ${startPct}% target`
      : fw?.floorPct != null ? `its ${startPct}% floor`
      : `a ${startPct}% starter (unclassified — give it a role for a real band)`;

    out.push({
      symbol,
      sector,
      currentPct: 0,
      currentValueCAD: 0,
      unrealizedPnLPct: undefined,
      direction: 'enter',
      amountCAD,
      shares: 0,
      score,
      label: `${TRIGGER_NAME[trigger]}: ${signals.join(', ')} — scores ${score} of 100`
        + (amountCAD > 0 ? ` — ${money(amountCAD)} toward ${sizeBasis}` : ''),
      reasonTag: wave ? wave.tag : addTag({ trigger, addCAD: amountCAD, addShares: 0, signals }),
      points: [
        { k: 'Signal', v: `${TRIGGER_NAME[trigger]}: ${signals.join(', ')}` },
        ...pros.map(v => ({ k: 'For', v })),
        ...cons.map(v => ({ k: 'Against', v })),
        ...contextPoints(ind),
        ...(wave ? [{ k: 'Track record', v: wave.evidence }] : []),
        { k: 'Score', v: `${score} of 100 — the bar to be listed is ${policy.entry.minScore}` },
        amountCAD > 0
          ? {
              k: 'Enter now',
              v: `${money(amountCAD)} — ` + (wave ? `tranche ${wave.earned} of ${wave.of} of ` : '') + sizeBasis
                + (weak ? `, halved while ${sector} is weak` : '')
                + (amountCAD < policy.minTradeCAD ? ` (under the ${money(policy.minTradeCAD)} minimum trade)` : ''),
              key: true,
            }
          : { k: 'No size', v: 'starter size is set to zero', key: true },
        ...(wave?.next ? [{ k: 'Next tranche when', v: wave.addWhen }] : []),
      ],
      add: { trigger, addCAD: amountCAD, addShares: 0, signals },
      suppressed: false,
      urgency: score,
      lastBuyDaysAgo: null,
    });
  }

  const momentum = (a: PositionAction) => input.indicators?.[a.symbol]?.momentum5 ?? 0;
  return out
    .sort((a, b) => (b.score ?? 0) - (a.score ?? 0) || momentum(b) - momentum(a))
    .slice(0, policy.entry.maxRows);
}
