import React, { useState } from 'react';
import { LIMITS, LimitOverrides, PortfolioLimits } from '../data/portfolio-framework';
import { saveLimits, resetLimits } from '../utils/framework';
import { TrimPolicy, LADDER_PRESETS, DEFAULT_TRIM_POLICY, withLongTermApproach, isLongTermApproach } from '../utils/trimEngine';

const mono = "'IBM Plex Mono', 'Courier New', monospace";
const C = {
  card: '#10141c', inner: '#141820', border: '#1e2535',
  text: '#e2e8f0', sub: '#94a3b8', dim: '#4a5568', dimmer: '#334155',
  accent: '#00d4aa', down: '#ef4444',
};

/**
 * The rules, as sentences.
 *
 * The old editor showed every threshold of every rule at once — about a hundred
 * inputs in 8px type — so nothing could be found and nothing could be read. The
 * shape here is deliberate:
 *
 *  - One tab at a time. Five groups, by what you are deciding about.
 *  - One line per rule: a switch, a name, and a sentence that says what the
 *    rule does with the one or two numbers that matter written into it.
 *  - Everything else behind "More". Those settings still exist; they are the
 *    ones you set once, if ever.
 *
 * Nothing was removed from the policy — only from the first screen.
 */

// ── inputs ───────────────────────────────────────────────────────────────────

const N: React.FC<{
  value: number; onChange: (n: number) => void; step?: number; width?: number; min?: number; max?: number;
}> = ({ value, onChange, step = 1, width = 54, min = 0, max }) => (
  <input
    type="number" step={step} min={min} max={max} value={value}
    onChange={e => {
      const n = parseFloat(e.target.value);
      const v = Number.isFinite(n) ? Math.max(min, n) : min;
      onChange(max != null ? Math.min(max, v) : v);
    }}
    style={{
      width, background: C.card, border: `1px solid ${C.border}`, borderRadius: 4,
      color: C.text, fontFamily: mono, fontSize: 12, fontWeight: 700, padding: '3px 6px', textAlign: 'center',
    }}
  />
);

const Switch: React.FC<{ on: boolean; onClick: () => void; label?: string }> = ({ on, onClick, label }) => (
  <button
    onClick={onClick} role="switch" aria-checked={on} aria-label={label}
    style={{
      position: 'relative', width: 34, height: 18, borderRadius: 9, border: 'none', cursor: 'pointer', flexShrink: 0,
      background: on ? C.accent : C.dimmer, transition: 'background 0.15s', padding: 0,
    }}
  >
    <span style={{
      position: 'absolute', top: 2, left: on ? 18 : 2, width: 14, height: 14, borderRadius: '50%',
      background: '#fff', transition: 'left 0.15s',
    }} />
  </button>
);

function Seg<T extends string | number>({ value, options, onChange }: {
  value: T; options: { value: T; label: string }[]; onChange: (v: T) => void;
}) {
  return (
    <span style={{ display: 'inline-flex', border: `1px solid ${C.border}`, borderRadius: 4, overflow: 'hidden' }}>
      {options.map(o => (
        <button
          key={String(o.value)} onClick={() => onChange(o.value)}
          style={{
            fontFamily: mono, fontSize: 11, fontWeight: value === o.value ? 700 : 400, padding: '3px 9px',
            border: 'none', cursor: 'pointer', whiteSpace: 'nowrap',
            color: value === o.value ? C.text : C.dim,
            background: value === o.value ? 'rgba(0,212,170,0.14)' : 'transparent',
          }}
        >
          {o.label}
        </button>
      ))}
    </span>
  );
}

/** A sentence with inputs in it: wraps, and keeps every input on the text baseline. */
const Line: React.FC<{ children: React.ReactNode; dim?: boolean }> = ({ children, dim }) => (
  <span style={{
    display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: '4px 6px',
    fontFamily: mono, fontSize: 12, lineHeight: 1.5, color: dim ? C.dim : C.sub,
  }}>
    {children}
  </span>
);

/**
 * One rule. `on` undefined means it has no switch — a setting rather than a
 * rule. Switched off, the sentence dims: the numbers are still editable, but
 * it is plain they are not in force.
 */
const Rule: React.FC<{
  name: string; on?: boolean; onToggle?: () => void;
  children: React.ReactNode; more?: React.ReactNode;
}> = ({ name, on, onToggle, children, more }) => {
  const [open, setOpen] = useState(false);
  const off = on === false;
  return (
    <div style={{ padding: '10px 0', borderTop: `1px solid ${C.border}` }}>
      <div style={{ display: 'grid', gridTemplateColumns: '34px 170px minmax(0, 1fr) auto', columnGap: 12, alignItems: 'start' }}>
        <span style={{ paddingTop: 2 }}>
          {onToggle ? <Switch on={!!on} onClick={onToggle} label={name} /> : null}
        </span>
        <span style={{ fontFamily: mono, fontSize: 12, fontWeight: 700, color: off ? C.dim : C.text, paddingTop: 2 }}>
          {name}
        </span>
        <span style={{ opacity: off ? 0.5 : 1 }}>{children}</span>
        {more ? (
          <button
            onClick={() => setOpen(o => !o)}
            style={{
              fontFamily: mono, fontSize: 11, color: open ? C.accent : C.dim, background: 'transparent',
              border: 'none', cursor: 'pointer', padding: '2px 0', whiteSpace: 'nowrap',
            }}
          >
            {open ? 'Less ▴' : 'More ▾'}
          </button>
        ) : <span />}
      </div>
      {open && more && (
        <div style={{
          margin: '8px 0 0 216px', padding: '8px 12px', borderLeft: `2px solid ${C.border}`,
          display: 'flex', flexDirection: 'column', gap: 6, opacity: off ? 0.5 : 1,
        }}>
          {more}
        </div>
      )}
    </div>
  );
};

/** A switch inside a "More" block, with its label beside it. */
const Opt: React.FC<{ on: boolean; onClick: () => void; children: React.ReactNode }> = ({ on, onClick, children }) => (
  <Line><Switch on={on} onClick={onClick} /> {children}</Line>
);

// ── the panel ────────────────────────────────────────────────────────────────

type Tab = 'general' | 'trim' | 'add' | 'risk' | 'sizing';

const RulesPanel: React.FC<{ policy: TrimPolicy; onChange: (p: TrimPolicy) => void }> = ({ policy, onChange }) => {
  const [tab, setTab] = useState<Tab>('general');
  // The limits live beside the rules, not in them: other views read them too
  const [lim, setLim] = useState<PortfolioLimits>(() => ({ ...LIMITS }));
  const limits = (patch: LimitOverrides) => setLim({ ...saveLimits(patch) });
  const today = () => new Date().toLocaleDateString('en-CA');
  const [confirmReset, setConfirmReset] = useState(false);

  const set = (patch: Partial<TrimPolicy>) => onChange({ ...policy, ...patch });
  const sub = <K extends keyof TrimPolicy>(key: K) =>
    (patch: Partial<TrimPolicy[K]>) => set({ [key]: { ...(policy[key] as object), ...patch } } as Partial<TrimPolicy>);
  const ladder = sub('ladder'), spike = sub('spike'), ls = sub('losingSupport'), trend = sub('aboveTrend');
  const rt = sub('riskTrim'), corr = sub('correction'), rev = sub('reversal'), rec = sub('reclaim');
  const dip = sub('dip'), mr = sub('meanReversion'), bas = sub('basing'), entry = sub('entry');
  const rx = sub('riskExit'), pf = sub('portfolio'), fnd = sub('fundamentals');
  const odds = sub('odds'), vol = sub('volume'), dial = sub('marketDial'), aud = sub('audit'), bands = sub('bands');
  const p = policy;

  // How many rules are switched on in each group, for the tab labels
  const count = (flags: boolean[]) => `${flags.filter(Boolean).length}/${flags.length}`;
  const tabs: { key: Tab; label: string; on: string }[] = [
    { key: 'general', label: 'General', on: count([p.audit.enabled, p.neverSellAtALoss, p.protectSubscaleAnchors]) },
    { key: 'trim', label: 'Trimming', on: count([p.ladder.enabled, p.spike.enabled, p.losingSupport.enabled, p.aboveTrend.enabled, p.riskTrim.enabled]) },
    { key: 'add', label: 'Adding', on: count([p.odds.enabled, p.volume.enabled, p.correction.enabled, p.reversal.enabled, p.reclaim.enabled, p.dip.enabled, p.meanReversion.enabled, p.basing.enabled, p.entry.enabled]) },
    { key: 'risk', label: 'Risk', on: count([p.fundamentals.enabled, p.riskExit.enabled, p.riskExit.requireRecord]) },
    { key: 'sizing', label: 'Sizing', on: count([p.bands.decide, p.portfolio.volSizing.enabled, p.portfolio.weakSectorAddScale < 1, p.portfolio.cluster.enabled, p.portfolio.crowding.enabled, p.marketDial.enabled]) },
  ];

  return (
    <div style={{ padding: '12px 16px 6px', background: C.inner, border: `1px solid ${C.border}`, borderRadius: 6, marginBottom: 12 }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap', marginBottom: 4 }}>
        {tabs.map(t => (
          <button
            key={t.key} onClick={() => setTab(t.key)}
            style={{
              fontFamily: mono, fontSize: 12, fontWeight: 700, padding: '6px 12px', borderRadius: 5, cursor: 'pointer',
              color: tab === t.key ? C.text : C.dim,
              background: tab === t.key ? 'rgba(0,212,170,0.12)' : 'transparent',
              border: `1px solid ${tab === t.key ? `${C.accent}55` : C.border}`,
            }}
          >
            {t.label} <span style={{ fontWeight: 400, color: tab === t.key ? C.sub : C.dimmer }}>{t.on}</span>
          </button>
        ))}
        <span style={{ marginLeft: 'auto' }}>
          {confirmReset ? (
            <Line>
              Reset every rule?
              <button onClick={() => { onChange(DEFAULT_TRIM_POLICY); setConfirmReset(false); }} style={{ fontFamily: mono, fontSize: 11, fontWeight: 700, color: C.down, background: 'transparent', border: `1px solid ${C.down}66`, borderRadius: 4, padding: '3px 8px', cursor: 'pointer' }}>Yes, reset</button>
              <button onClick={() => setConfirmReset(false)} style={{ fontFamily: mono, fontSize: 11, color: C.sub, background: 'transparent', border: `1px solid ${C.border}`, borderRadius: 4, padding: '3px 8px', cursor: 'pointer' }}>Cancel</button>
            </Line>
          ) : (
            <button onClick={() => setConfirmReset(true)} style={{ fontFamily: mono, fontSize: 11, color: C.dim, background: 'transparent', border: 'none', cursor: 'pointer' }}>Reset to defaults</button>
          )}
        </span>
      </div>

      {tab === 'general' && (
        <div>
          <Rule
            name="Long-term approach"
            more={<>
              <Line>Stops selling because a price rose: the profit ladder, “ran hot”, “above trend” and “losing support” no longer propose trims. A price the business cannot justify does.</Line>
              <Line>Stops holding because a price fell: “never sell at a loss” goes off. And stops selling because a price fell: a risk sale needs the business among its reasons.</Line>
              <Line>Stops adding to recover a loss: no larger add for being under water, none on positions marked for exit.</Line>
              <Line>Holds every add, in either tier, to the business first: not weak, not getting worse, not stretched.</Line>
              <Line dim>Everything else keeps your own setting. It changes the switches below; you can still change any of them afterwards.</Line>
            </>}
          >
            <Line>
              Decide from the business and its price, and use the chart only as confirmation.
              {isLongTermApproach(p)
                ? <b style={{ color: C.accent }}>In force.</b>
                : (
                  <button
                    onClick={() => onChange(withLongTermApproach(p))}
                    style={{ fontFamily: mono, fontSize: 11, fontWeight: 700, color: C.accent, background: 'transparent', border: `1px solid ${C.accent}66`, borderRadius: 4, padding: '2px 8px', cursor: 'pointer' }}
                  >
                    Apply to my rules
                  </button>
                )}
            </Line>
          </Rule>
          <Rule
            name="Follow the record" on={p.audit.enabled} onToggle={() => aud({ enabled: !p.audit.enabled })}
            more={<>
              <Opt on={p.audit.strict} onClick={() => aud({ strict: !p.audit.strict })}>Strict: propose only what is proven. Everything unproven is held back the same way.</Opt>
              <Line dim>Rules that carry out your own plan — bands, sector caps, ladder rungs, targets you set, exits you marked — are not predictions and are never held back.</Line>
              <Line dim>A rule that is held back is still backtested and logged, so it can earn its way back.</Line>
            </>}
          >
            <Line>A kind of suggestion whose track record is against it is not proposed. The row moves to Hold, marked ✕, and says what it would have asked and what the record is.</Line>
          </Rule>
          <Rule name="Never sell at a loss" on={p.neverSellAtALoss} onToggle={() => set({ neverSellAtALoss: !p.neverSellAtALoss })}>
            <Line>Sells and trims wait until the position is back to breakeven.</Line>
          </Rule>
          <Rule name="Protect small Anchors" on={p.protectSubscaleAnchors} onToggle={() => set({ protectSubscaleAnchors: !p.protectSubscaleAnchors })}>
            <Line>No chart-based trims on an Anchor that is still under its floor.</Line>
          </Rule>
          <Rule name="Trade size">
            <Line>
              Flag trades under $<N value={p.minTradeCAD} step={50} width={66} onChange={v => set({ minTradeCAD: v })} />
              and trim at most <N value={p.maxTrimPctOfPosition} step={5} max={100} onChange={v => set({ maxTrimPctOfPosition: v })} />% of a position at a time.
            </Line>
          </Rule>
          <Rule
            name="Don't ask twice"
            more={<>
              <Line>A band counts as breached <N value={p.overshootTolerancePct} step={0.5} onChange={v => set({ overshootTolerancePct: v })} /> points past it.</Line>
              <Line>A trend line counts as broken <N value={p.noiseBandPct} step={0.5} onChange={v => set({ noiseBandPct: v })} />% through it.</Line>
            </>}
          >
            <Line>
              Stay quiet for <N value={p.cooldownDays} step={15} onChange={v => set({ cooldownDays: v })} /> days after a trim
              and <N value={p.addCooldownDays} step={7} onChange={v => set({ addCooldownDays: v })} /> days after an add.
            </Line>
          </Rule>
        </div>
      )}

      {tab === 'trim' && (
        <div>
          <Rule
            name="Profit ladder" on={p.ladder.enabled} onToggle={() => ladder({ enabled: !p.ladder.enabled })}
            more={<>
              {p.ladder.rungs.map((r, i) => (
                <Line key={i}>
                  At +<N value={r.atGainPct} step={25} onChange={v => ladder({ preset: 'custom', rungs: p.ladder.rungs.map((x, j) => (j === i ? { ...x, atGainPct: v } : x)) })} />%
                  take <N value={r.trimPct} step={5} max={100} onChange={v => ladder({ preset: 'custom', rungs: p.ladder.rungs.map((x, j) => (j === i ? { ...x, trimPct: v } : x)) })} />% of the position.
                </Line>
              ))}
              <Line>Anchors wait <N value={p.ladder.anchorMultiplier} step={0.5} min={1} onChange={v => ladder({ anchorMultiplier: v || 1 })} />× as long.</Line>
              <Line>
                Take it
                <Seg value={p.ladder.fireOn} onChange={v => ladder({ fireOn: v })} options={[
                  { value: 'weakness', label: 'when the run stalls' }, { value: 'level', label: 'the moment it crosses' },
                ]} />
              </Line>
            </>}
          >
            <Line>
              Take profit at set gains:
              <Seg
                value={p.ladder.preset}
                onChange={k => (k === 'custom' ? undefined : ladder({ preset: k, rungs: LADDER_PRESETS[k].rungs, anchorMultiplier: LADDER_PRESETS[k].anchorMultiplier }))}
                options={[
                  ...(Object.keys(LADDER_PRESETS) as (keyof typeof LADDER_PRESETS)[]).map(k => ({ value: k as TrimPolicy['ladder']['preset'], label: LADDER_PRESETS[k].label })),
                  ...(p.ladder.preset === 'custom' ? [{ value: 'custom' as const, label: 'Custom' }] : []),
                ]}
              />
            </Line>
          </Rule>
          <Rule
            name="Ran hot" on={p.spike.enabled} onToggle={() => spike({ enabled: !p.spike.enabled })}
            more={<>
              <Line>
                Overbought means <N value={p.spike.minSignals} min={1} max={4} width={44} onChange={v => spike({ minSignals: v })} /> of these four:
                RSI over <N value={p.spike.rsiAbove} step={5} onChange={v => spike({ rsiAbove: v })} />,
                <N value={p.spike.aboveMA50Pct} step={5} onChange={v => spike({ aboveMA50Pct: v })} />% over its 50-day,
                up <N value={p.spike.momentum5Pct} step={2} onChange={v => spike({ momentum5Pct: v })} />% in 5 days, above its upper band.
              </Line>
              <Opt on={p.spike.requireProfit} onClick={() => spike({ requireProfit: !p.spike.requireProfit })}>Only when the position is in profit.</Opt>
            </>}
          >
            <Line>Take <N value={p.spike.trimPct} step={5} max={100} onChange={v => spike({ trimPct: v })} />% when it is overbought.</Line>
          </Rule>
          <Rule
            name="Losing support" on={p.losingSupport.enabled} onToggle={() => ls({ enabled: !p.losingSupport.enabled })}
            more={<>
              <Line>Needs <N value={p.losingSupport.minSignals} min={1} max={4} width={44} onChange={v => ls({ minSignals: v })} /> of four cracks: lost its 20-day, lost its 50-day, down over 5 days, momentum rolled over.</Line>
              <Line>Only while still <N value={p.losingSupport.minAbove200Pct} onChange={v => ls({ minAbove200Pct: v })} />% or more above its 200-day.</Line>
            </>}
          >
            <Line>
              Take <N value={p.losingSupport.trimPct} step={5} max={100} onChange={v => ls({ trimPct: v })} />% when its short-term trend breaks,
              if it is up at least <N value={p.losingSupport.minProfitPct} step={5} onChange={v => ls({ minProfitPct: v })} />%.
            </Line>
          </Rule>
          <Rule
            name="Stretched above trend" on={p.aboveTrend.enabled} onToggle={() => trend({ enabled: !p.aboveTrend.enabled })}
            more={<>
              <Line>With too little history to rank, use <N value={p.aboveTrend.minAbove200Pct} step={5} onChange={v => trend({ minAbove200Pct: v })} />% above its 200-day instead.</Line>
              <Opt on={p.aboveTrend.requireBoth} onClick={() => trend({ requireBoth: !p.aboveTrend.requireBoth })}>Must be above its 50-day as well as its 200-day.</Opt>
            </>}
          >
            <Line>
              Take <N value={p.aboveTrend.trimPct} step={5} max={100} onChange={v => trend({ trimPct: v })} />% when it is further above its trend than on
              <N value={p.aboveTrend.minPercentile} step={5} max={100} onChange={v => trend({ minPercentile: v })} />% of its days,
              if it is up at least <N value={p.aboveTrend.minProfitPct} step={5} onChange={v => trend({ minProfitPct: v })} />%.
            </Line>
          </Rule>
          <Rule
            name="Caps and targets" on={p.riskTrim.enabled} onToggle={() => rt({ enabled: !p.riskTrim.enabled })}
            more={<>
              <Opt on={p.riskTrim.sectorCap} onClick={() => rt({ sectorCap: !p.riskTrim.sectorCap })}>Trim a sector that is over its cap.</Opt>
              <Line>A price target counts as reached within <N value={p.riskTrim.targetWithinPct} onChange={v => rt({ targetWithinPct: v })} />% of it.</Line>
              <Opt on={p.riskTrim.analystTargets} onClick={() => rt({ analystTargets: !p.riskTrim.analystTargets })}>Use the analyst target where you have not set one.</Opt>
              <Line>
                Add <N value={p.riskTrim.stepPct} step={5} onChange={v => rt({ stepPct: v })} />% to a chart-based trim when earnings are within
                <N value={p.riskTrim.earningsDays} onChange={v => rt({ earningsDays: v })} /> days.
              </Line>
              <Opt on={p.riskTrim.weakSector} onClick={() => rt({ weakSector: !p.riskTrim.weakSector })}>…and the same again when its sector is weak.</Opt>
            </>}
          >
            <Line>
              Trim a sector back to its cap, and take <N value={p.riskTrim.targetTrimPct} step={5} max={100} onChange={v => rt({ targetTrimPct: v })} />% at your price target.
            </Line>
          </Rule>
        </div>
      )}

      {tab === 'add' && (
        <div>
          <Rule
            name="Reward to risk" on={p.odds.enabled} onToggle={() => odds({ enabled: !p.odds.enabled })}
            more={<>
              <Line>The stop is the low of the correction it is in; with no correction, <N value={p.odds.stopVolMult} min={1} max={10} width={44} onChange={v => odds({ stopVolMult: v })} />× its typical daily move below the price.</Line>
              <Line>The target is the price you set; failing that, the nearer of its high before the correction and the analyst target. With no target there is no ratio, and nothing is refused.</Line>
              <Line>No add is larger than would lose <N value={p.odds.riskPct} step={0.25} min={0} max={5} onChange={v => odds({ riskPct: v })} />% of the sleeve if the stop were hit. Zero turns the sizing off.</Line>
            </>}
          >
            <Line>Hold back an add that stands to make less than <N value={p.odds.minRatio} step={0.5} min={0} max={10} onChange={v => odds({ minRatio: v })} /> times what it risks.</Line>
          </Rule>
          <Rule name="Money flow" on={p.volume.enabled} onToggle={() => vol({ enabled: !p.volume.enabled })}>
            <Line>
              “Turning up” and “Reclaiming” only count when money is coming in: twenty-session money flow above
              <N value={p.volume.minMoneyFlow} step={0.05} min={-1} max={1} onChange={v => vol({ minMoneyFlow: v })} /> (−1 to +1).
              Where there is no volume to read, the signal stands.
            </Line>
            <Line dim>Off by default: in the two-year backtest it removed about two thirds of these adds and the rest did worse. Open AUDIT and run it again after switching this on to see for yourself.</Line>
          </Rule>
          <Rule
            name="Correction tranches" on={p.correction.enabled} onToggle={() => corr({ enabled: !p.correction.enabled })}
            more={<>
              <Line>If the position is already in its band, the whole plan is <N value={p.correction.addPct} step={5} onChange={v => corr({ addPct: v })} />% of it.</Line>
              <Line>
                Skip the first low if this stock's first lows failed more than <N value={p.correction.maxFirstLowUndercutPct} step={5} max={100} onChange={v => corr({ maxFirstLowUndercutPct: v })} />% of the time,
                or it has fewer than <N value={p.correction.minEpisodes} width={44} onChange={v => corr({ minEpisodes: v })} /> past corrections.
              </Line>
              <Opt on={p.correction.suspendInDowntrend} onClick={() => corr({ suspendInDowntrend: !p.correction.suspendInDowntrend })}>Stop buying once it is a downtrend rather than a correction.</Opt>
              <Opt on={p.correction.anchorsOnly} onClick={() => corr({ anchorsOnly: !p.correction.anchorsOnly })}>Anchors only.</Opt>
            </>}
          >
            <Line>
              Buy a correction in stages as its lows are confirmed:
              {p.correction.tranches.map((t, i) => (
                <React.Fragment key={i}>
                  <N value={t} step={5} max={100} width={46} onChange={v => corr({ tranches: p.correction.tranches.map((x, j) => (j === i ? v : x)) })} />%
                  {i < p.correction.tranches.length - 1 ? ' then' : '.'}
                </React.Fragment>
              ))}
            </Line>
          </Rule>
          <Rule
            name="Turning up" on={p.reversal.enabled} onToggle={() => rev({ enabled: !p.reversal.enabled })}
            more={<>
              <Line>
                Up at least <N value={p.reversal.rebound5Pct} step={0.5} onChange={v => rev({ rebound5Pct: v })} />% in 5 days while still
                down over 20, with <N value={p.reversal.minConfirmations} max={3} width={44} onChange={v => rev({ minConfirmations: v })} /> of 3 confirmations
                and RSI under <N value={p.reversal.rsiBelow} step={5} onChange={v => rev({ rsiBelow: v })} />.
              </Line>
              <Opt on={p.reversal.anchorsOnly} onClick={() => rev({ anchorsOnly: !p.reversal.anchorsOnly })}>Anchors only.</Opt>
            </>}
          >
            <Line>Add <N value={p.reversal.addPct} step={5} onChange={v => rev({ addPct: v })} />% when it bounces off a low.</Line>
          </Rule>
          <Rule
            name="Reclaiming trend" on={p.reclaim.enabled} onToggle={() => rec({ enabled: !p.reclaim.enabled })}
            more={<>
              <Line>
                From <N value={p.reclaim.withinBelowPct} onChange={v => rec({ withinBelowPct: v })} />% below the line
                to <N value={p.reclaim.maxAbove200Pct} step={0.5} onChange={v => rec({ maxAbove200Pct: v })} />% above its 200-day.
              </Line>
              <Opt on={p.reclaim.requireRising} onClick={() => rec({ requireRising: !p.reclaim.requireRising })}>Only while it is rising.</Opt>
              <Opt on={p.reclaim.includeExits} onClick={() => rec({ includeExits: !p.reclaim.includeExits })}>Also on positions marked for exit, to shorten the way out.</Opt>
              <Opt on={p.reclaim.anchorsOnly} onClick={() => rec({ anchorsOnly: !p.reclaim.anchorsOnly })}>Anchors only.</Opt>
            </>}
          >
            <Line>Add <N value={p.reclaim.addPct} step={5} onChange={v => rec({ addPct: v })} />% as it comes back up to its 50- or 200-day line.</Line>
          </Rule>
          <Rule
            name="Oversold dip" on={p.dip.enabled} onToggle={() => dip({ enabled: !p.dip.enabled })}
            more={<>
              <Line>
                Oversold means <N value={p.dip.minSignals} min={1} max={4} width={44} onChange={v => dip({ minSignals: v })} /> of these four:
                RSI under <N value={p.dip.rsiBelow} step={5} onChange={v => dip({ rsiBelow: v })} />,
                <N value={p.dip.belowMA50Pct} step={5} onChange={v => dip({ belowMA50Pct: v })} />% under its 50-day,
                down <N value={p.dip.momentum5Pct} step={2} onChange={v => dip({ momentum5Pct: v })} />% in 5 days, below its lower band.
              </Line>
              <Opt on={p.dip.anchorsOnly} onClick={() => dip({ anchorsOnly: !p.dip.anchorsOnly })}>Anchors only.</Opt>
            </>}
          >
            <Line>Add <N value={p.dip.addPct} step={5} onChange={v => dip({ addPct: v })} />% when it is oversold.</Line>
          </Rule>
          <Rule
            name="Dip that recovers" on={p.meanReversion.enabled} onToggle={() => mr({ enabled: !p.meanReversion.enabled })}
            more={<>
              <Line>
                At most <N value={p.meanReversion.maxBelowPct} onChange={v => mr({ maxBelowPct: v })} />% under the line,
                for no more than <N value={p.meanReversion.maxDaysBelow} onChange={v => mr({ maxDaysBelow: v })} /> days.
              </Line>
              <Line>
                Needs <N value={p.meanReversion.minEvents} width={44} onChange={v => mr({ minEvents: v })} /> past dips,
                higher 60 days later at least <N value={p.meanReversion.minForward60WinPct} step={5} max={100} onChange={v => mr({ minForward60WinPct: v })} />% of the time.
              </Line>
            </>}
          >
            <Line>Add <N value={p.meanReversion.addPct} step={5} onChange={v => mr({ addPct: v })} />% on a shallow dip under its 200-day, only where its past dips recovered.</Line>
          </Rule>
          <Rule
            name="Basing" on={p.basing.enabled} onToggle={() => bas({ enabled: !p.basing.enabled })}
            more={
              <Line>
                Needs <N value={p.basing.minEpisodes} width={44} onChange={v => bas({ minEpisodes: v })} /> past bases,
                higher 60 days later at least <N value={p.basing.minForward60WinPct} step={5} max={100} onChange={v => bas({ minForward60WinPct: v })} />% of the time.
              </Line>
            }
          >
            <Line>Add <N value={p.basing.addPct} step={5} onChange={v => bas({ addPct: v })} />% when a long decline has flattened out, if its past bases worked.</Line>
          </Rule>
          <Rule
            name="New positions" on={p.entry.enabled} onToggle={() => entry({ enabled: !p.entry.enabled })}
            more={<Opt on={p.entry.requirePositiveMomentum5} onClick={() => entry({ requirePositiveMomentum5: !p.entry.requirePositiveMomentum5 })}>Only names that are up over the last 5 days.</Opt>}
          >
            <Line>
              The Enter column lists up to <N value={p.entry.maxRows} onChange={v => entry({ maxRows: Math.max(1, v) })} /> names scoring
              <N value={p.entry.minScore} step={5} max={100} onChange={v => entry({ minScore: v })} /> or more out of 100,
              sized as a <N value={p.entry.starterPct} step={0.5} onChange={v => entry({ starterPct: v })} />% starter.
            </Line>
          </Rule>
        </div>
      )}

      {tab === 'risk' && (
        <div>
          <Rule
            name="Fundamentals" on={p.fundamentals.enabled} onToggle={() => fnd({ enabled: !p.fundamentals.enabled })}
            more={<>
              <Opt on={p.fundamentals.gateAdds} onClick={() => fnd({ gateAdds: !p.fundamentals.gateAdds })}>Hold back an add to a business the scorecard rates weak. The signal still shows, with no size.</Opt>
              <Opt on={p.fundamentals.anchorsOnly} onClick={() => fnd({ anchorsOnly: !p.fundamentals.anchorsOnly })}>…for Anchors only. A Speculative is held for what the business might become.</Opt>
              <Opt on={p.fundamentals.stretchedTrims} onClick={() => fnd({ stretchedTrims: !p.fundamentals.stretchedTrims })}>Make a chart-based trim one step larger when the price is stretched against the business.</Opt>
              <Opt on={p.fundamentals.gateValuation} onClick={() => fnd({ gateValuation: !p.fundamentals.gateValuation })}>Hold back an add while the price is clearly stretched against the business: at least two price checks, all failing.</Opt>
              <Opt on={p.fundamentals.gateDeteriorating} onClick={() => fnd({ gateDeteriorating: !p.fundamentals.gateDeteriorating })}>Hold back an add while the business is getting worse.</Opt>
              <Opt on={p.fundamentals.trimWhenRich} onClick={() => fnd({ trimWhenRich: !p.fundamentals.trimWhenRich })}>
                Propose taking <N value={p.fundamentals.richTrimPct} step={5} max={100} onChange={v => fnd({ richTrimPct: v })} />% off a position in profit whose price is stretched.
              </Opt>
              <Opt on={p.fundamentals.reduceWhenDeteriorating} onClick={() => fnd({ reduceWhenDeteriorating: !p.fundamentals.reduceWhenDeteriorating })}>
                Propose reducing by <N value={p.fundamentals.deterioratingTrimPct} step={5} max={100} onChange={v => fnd({ deterioratingTrimPct: v })} />% when the business is getting worse.
              </Opt>
              <Opt on={p.riskExit.requireFundamentals} onClick={() => rx({ requireFundamentals: !p.riskExit.requireFundamentals })}>Only propose a risk sale when the business is among its reasons; price alone stays a watch.</Opt>
              <Opt on={p.fundamentals.riskFactor} onClick={() => fnd({ riskFactor: !p.fundamentals.riskFactor })}>Count the business getting worse as a risk factor…</Opt>
              <Line>…once <N value={p.fundamentals.minDeteriorating} min={1} max={4} width={44} onChange={v => fnd({ minDeteriorating: v })} /> separate signs agree: falling profit, falling return on capital, falling revenue, a stretched balance sheet.</Line>
            </>}
          >
            <Line>Let the Quality Scorecard vote: on whether to add, how much to trim, and whether the business is getting worse. Where it has no view, nothing changes.</Line>
          </Rule>
          <Rule
            name="Risk watch" on={p.riskExit.enabled} onToggle={() => rx({ enabled: !p.riskExit.enabled })}
            more={<>
              <Line>
                Trend broken: <N value={p.riskExit.belowEma200Pct} step={5} onChange={v => rx({ belowEma200Pct: v })} />% under its 200-day.
                Loss budget: down <N value={p.riskExit.lossPct} step={5} onChange={v => rx({ lossPct: v })} />% on cost.
                Still falling: <N value={Math.abs(p.riskExit.momentum20Pct)} step={5} onChange={v => rx({ momentum20Pct: -Math.abs(v) })} />% in 20 days.
              </Line>
              <Opt on={p.riskExit.marketAdjust} onClick={() => rx({ marketAdjust: !p.riskExit.marketAdjust })}>Measure falls against the market and its sector, not in isolation.</Opt>
              <Opt on={p.riskExit.requireEvidence} onClick={() => rx({ requireEvidence: !p.riskExit.requireEvidence })}>A sharp drop alone is not enough: one factor must be more than price.</Opt>
              <Opt on={p.riskExit.insiderSelling} onClick={() => rx({ insiderSelling: !p.riskExit.insiderSelling })}>Count insiders being net sellers.</Opt>
            </>}
          >
            <Line>Flag a position when <N value={p.riskExit.minSignals} min={1} max={7} width={44} onChange={v => rx({ minSignals: v })} /> of 7 risk factors agree.</Line>
          </Rule>
          <Rule
            name="Proposing a sale" on={p.riskExit.requireRecord} onToggle={() => rx({ requireRecord: !p.riskExit.requireRecord })}
            more={<>
              <Line>…and by at least <N value={p.riskExit.recordMinEdgePct} step={5} onChange={v => rx({ recordMinEdgePct: v })} /> points more often than on any ordinary day.</Line>
              <Line>When it does propose one, sell <N value={p.riskExit.sellPct} step={25} max={100} onChange={v => rx({ sellPct: v })} />% of the position.</Line>
            </>}
          >
            <Line>
              Only where the stock's own history backs it: at least <N value={p.riskExit.recordMinEvents} min={1} width={44} onChange={v => rx({ recordMinEvents: v })} /> past signals,
              lower <N value={p.riskExit.recordMinLowerPct} step={5} max={100} onChange={v => rx({ recordMinLowerPct: v })} />% of the time after
              <Seg value={p.riskExit.recordHorizonDays} onChange={v => rx({ recordHorizonDays: v })} options={[20, 60, 120].map(h => ({ value: h, label: `${h} days` }))} />
            </Line>
          </Rule>
          <Rule name="Anchors">
            <Line>
              Need <N value={p.riskExit.anchorMinSignals} min={1} max={6} width={44} onChange={v => rx({ anchorMinSignals: v })} /> factors,
              and then only <N value={p.riskExit.anchorSellPct} step={25} max={100} onChange={v => rx({ anchorSellPct: v })} />% is sold.
            </Line>
          </Rule>
        </div>
      )}

      {tab === 'sizing' && (
        <div>
          <Rule
            name="Portfolio limits"
            more={<>
              <Line>
                Core (Anchor): each <N value={lim.core.floor} step={0.5} onChange={v => limits({ core: { floor: v } })} />–<N value={lim.core.cap} step={0.5} onChange={v => limits({ core: { cap: v } })} />% of the sleeve,
                and at least <N value={lim.core.sleeveFloor} step={5} max={100} onChange={v => limits({ core: { sleeveFloor: v } })} />% between them.
              </Line>
              <Line>
                Growth (Speculative): each <N value={lim.growth.floor} step={0.5} onChange={v => limits({ growth: { floor: v } })} />–<N value={lim.growth.cap} step={0.5} onChange={v => limits({ growth: { cap: v } })} />%,
                and at most <N value={lim.growth.sleeveCap} step={5} max={100} onChange={v => limits({ growth: { sleeveCap: v } })} />% between them.
              </Line>
              <Line>
                No single stock past <N value={lim.ceilingPct} step={0.5} onChange={v => limits({ ceilingPct: v })} />%.
                A sector with no cap of its own: <N value={lim.sectorCapPct ?? 0} step={5} max={100} onChange={v => limits({ sectorCapPct: v > 0 ? v : null })} />% (0 for none).
                Hold <N value={lim.minPositions} onChange={v => limits({ minPositions: v })} />–<N value={lim.maxPositions} onChange={v => limits({ maxPositions: v })} /> names.
              </Line>
              <Line dim>A position's own floor, cap or build target, and a sector's own cap, still win over these. They are set in the framework view below.</Line>
              <Line>
                <button
                  onClick={() => setLim({ ...resetLimits() })}
                  style={{ fontFamily: mono, fontSize: 11, color: C.dim, background: 'transparent', border: `1px solid ${C.border}`, borderRadius: 4, padding: '2px 8px', cursor: 'pointer' }}
                >
                  Back to the defaults
                </button>
              </Line>
            </>}
          >
            <Line>About 70% core, 20% growth and the rest in cash; positions of 1–5%, none past 8%, no sector past 25%, 15–25 names. Defaults you can change.</Line>
          </Rule>
          <Rule name="Cash reserve">
            <Line>
              Keep <N value={lim.cash.minPct} onChange={v => limits({ cash: { minPct: v } })} />–<N value={lim.cash.maxPct} onChange={v => limits({ cash: { maxPct: v } })} />% of sleeve plus cash in cash.
              Cash on hand: $<N value={lim.cash.balanceCAD ?? 0} step={100} width={90} onChange={v => limits({ cash: { balanceCAD: v, asOf: today() } })} /> CAD
              {lim.cash.balanceCAD == null ? ' (not entered)' : ` (entered ${lim.cash.asOf ?? '—'})`}.
              Adds are scaled so that together they leave the reserve intact.
            </Line>
          </Rule>
          <Rule
            name="Bands decide trades" on={p.bands.decide} onToggle={() => bands({ decide: !p.bands.decide })}
            more={<>
              <Line>Off: when something else says to trim, the excess over the band is the size. With nothing else, the row is a hold that says it is over.</Line>
              <Line>
                Off: a chart-based trim on a position under its band, and an add on one already at its cap, are multiplied by
                <N value={p.bands.offBandScale} step={0.25} min={0} max={1} onChange={v => bands({ offBandScale: v })} /> instead of being stopped.
              </Line>
              <Line dim>On: the old behaviour. Over a cap, a target or a sector cap is a trim by itself; an Anchor under its floor is protected from chart-based trims; an add at its cap gets no size.</Line>
            </>}
          >
            <Line>Off by default: a floor, a cap or a sector cap sets how much to add or trim, never whether to.</Line>
          </Rule>
          <Rule
            name="Risk-off conditions" on={p.marketDial.enabled} onToggle={() => dial({ enabled: !p.marketDial.enabled })}
            more={<>
              <Line>Risk-off is two or more of: the S&P 500 under its 200-day; long Treasuries down 5% in 60 sessions; the VIX at 25 or credit selling off; fewer than 40% of sector funds above their 200-day.</Line>
              <Line dim>Off until the audit supports it. Open AUDIT: it shows how adds made in risk-off conditions did against the rest. Switch this on only if they did clearly worse.</Line>
            </>}
          >
            <Line>
              In risk-off conditions, multiply an add by <N value={p.marketDial.addScale} step={0.25} min={0} max={1} onChange={v => dial({ addScale: v })} /> and
              require odds of <N value={p.marketDial.minRatio} step={0.5} min={0} max={10} onChange={v => dial({ minRatio: v })} /> to 1.
            </Line>
          </Rule>
          <Rule
            name="Size by volatility" on={p.portfolio.volSizing.enabled}
            onToggle={() => pf({ volSizing: { ...p.portfolio.volSizing, enabled: !p.portfolio.volSizing.enabled } })}
            more={
              <Line>
                Between ×<N value={p.portfolio.volSizing.min} step={0.25} min={0.25} onChange={v => pf({ volSizing: { ...p.portfolio.volSizing, min: v } })} />
                and ×<N value={p.portfolio.volSizing.max} step={0.25} min={1} onChange={v => pf({ volSizing: { ...p.portfolio.volSizing, max: v } })} /> of the usual size.
              </Line>
            }
          >
            <Line>Smaller adds and larger trims on the names that move the most.</Line>
          </Rule>
          <Rule
            name="Weak sector" on={p.portfolio.weakSectorAddScale < 1}
            onToggle={() => pf({ weakSectorAddScale: p.portfolio.weakSectorAddScale < 1 ? 1 : 0.5 })}
          >
            <Line>
              Cut adds to ×<N value={p.portfolio.weakSectorAddScale} step={0.25} max={1} onChange={v => pf({ weakSectorAddScale: v })} /> while the position's sector is falling.
            </Line>
          </Rule>
          <Rule
            name="Correlated holdings" on={p.portfolio.cluster.enabled}
            onToggle={() => pf({ cluster: { ...p.portfolio.cluster, enabled: !p.portfolio.cluster.enabled } })}
            more={<Line>“Moves with” means a correlation of <N value={p.portfolio.cluster.minCorr} step={0.05} max={1} onChange={v => pf({ cluster: { ...p.portfolio.cluster, minCorr: v } })} /> or more over the last 120 days.</Line>}
          >
            <Line>
              Cut adds to ×<N value={p.portfolio.cluster.addScale} step={0.25} max={1} onChange={v => pf({ cluster: { ...p.portfolio.cluster, addScale: v } })} /> when a position and the holdings it moves with
              are over <N value={p.portfolio.cluster.capPct} step={5} max={100} onChange={v => pf({ cluster: { ...p.portfolio.cluster, capPct: v } })} />% of the sleeve.
            </Line>
          </Rule>
          <Rule
            name="Crowding" on={p.portfolio.crowding.enabled}
            onToggle={() => pf({ crowding: { ...p.portfolio.crowding, enabled: !p.portfolio.crowding.enabled } })}
          >
            <Line>
              When <N value={p.portfolio.crowding.minAdds} min={2} width={44} onChange={v => pf({ crowding: { ...p.portfolio.crowding, minAdds: v } })} /> or more adds fire together,
              cap them at <N value={p.portfolio.crowding.maxTotalPct} step={5} max={100} onChange={v => pf({ crowding: { ...p.portfolio.crowding, maxTotalPct: v } })} />% of the sleeve in total.
            </Line>
          </Rule>
        </div>
      )}
    </div>
  );
};

export default RulesPanel;
