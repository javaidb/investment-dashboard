/**
 * Same-day trade ordering for cost-basis calculations.
 *
 * Trade sources (CSV exports, Questrade activities API) carry only dates,
 * not execution times, so buys and sells on the same day have no reliable
 * order. The order matters when a position is closed and reopened the same
 * day: processing the sells first lets the position hit zero so the average
 * cost resets to the rebuy price, while processing buys first would smear
 * the old average into the new position.
 *
 * Rule: process the day's sells first whenever they fit the shares held at
 * the start of the day (reads as close-then-reopen); otherwise process buys
 * first (the sells must include same-day bought shares, i.e. a day trade).
 */

const QUANTITY_EPSILON = 1e-9;

// Orders one symbol's transactions for a single day given the shares held
// at the start of that day. Objects only need `action` and `quantity`;
// relative order within the same action is preserved.
function orderDayTrades(dayTrades, sharesAtDayStart) {
  if (dayTrades.length < 2) return [...dayTrades];
  const sells = dayTrades.filter(t => t.action === 'sell');
  const rest = dayTrades.filter(t => t.action !== 'sell');
  const soldQuantity = sells.reduce((sum, t) => sum + (t.quantity || 0), 0);
  const sellsFirst = soldQuantity <= sharesAtDayStart + QUANTITY_EPSILON;
  return sellsFirst ? [...sells, ...rest] : [...rest, ...sells];
}

// Returns a new array of all trades ordered chronologically with the
// same-day rule applied per symbol. Cross-symbol order within a day is
// arbitrary (cost-basis math is independent per symbol).
function orderTradesForCosting(trades) {
  const decorated = trades.map((trade, index) => {
    const time = new Date(trade.date).getTime();
    return {
      trade,
      index,
      time,
      day: new Date(time).toISOString().split('T')[0],
      rank: 0
    };
  });
  decorated.sort((a, b) => a.time - b.time || a.index - b.index);

  const bySymbol = new Map();
  for (const item of decorated) {
    const key = item.trade.symbol;
    if (!bySymbol.has(key)) bySymbol.set(key, []);
    bySymbol.get(key).push(item);
  }

  for (const items of bySymbol.values()) {
    let shares = 0;
    let rank = 0;
    let start = 0;
    while (start < items.length) {
      let end = start;
      while (end < items.length && items[end].day === items[start].day) end++;
      const group = items.slice(start, end);

      const itemByTrade = new Map(group.map(g => [g.trade, g]));
      for (const trade of orderDayTrades(group.map(g => g.trade), shares)) {
        itemByTrade.get(trade).rank = rank++;
        if (trade.action === 'buy') {
          shares += trade.quantity || 0;
        } else if (trade.action === 'sell') {
          shares = Math.max(0, shares - (trade.quantity || 0));
        }
      }
      start = end;
    }
  }

  // Ranks increase with time within each symbol, so day-then-rank yields
  // chronological order globally and the decided order within a day.
  decorated.sort((a, b) => {
    if (a.day !== b.day) return a.day < b.day ? -1 : 1;
    return (a.rank - b.rank) || (a.index - b.index);
  });
  return decorated.map(d => d.trade);
}

module.exports = {
  orderDayTrades,
  orderTradesForCosting,
  QUANTITY_EPSILON
};
