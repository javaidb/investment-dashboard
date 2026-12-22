# Raspberry Pi 5 deployment

Moves the whole dashboard (every route, page, cache, setting and token) from
this Windows PC to a Raspberry Pi 5 (8 GB), where it runs 24/7 as systemd
services behind nginx on port 80.

```
deploy/raspberry-pi/
├── pack.ps1        Windows: pre-flight, build client, bundle code + private state
├── preflight.js    Windows: Linux-compat checks (import case, Windows paths, missing state)
├── dist/           packed bundles (gitignored: they contain keys, tokens, trades)
└── pi/
    ├── install.sh       Pi: install or upgrade (verifies the bundle's SHA-256 manifest)
    ├── verify.sh        Pi: health, environment, private state, components vs manifest
    ├── backup.sh        Pi: nightly snapshot of all state, keeps 14
    ├── graceful-exit.js preloaded so caches flush on systemctl stop / reboot
    ├── systemd/         API server, research engine, backup timer
    └── nginx/           port 80: client build + /api proxy
```

## What runs on the Pi

| Piece | Windows today | Pi |
|---|---|---|
| Express API (all 22 route modules, crons) | `start.ps1` → port 5000 | `investment-dashboard.service`, port 5000 (localhost only behind nginx) |
| React client | CRA dev server, port 3000 | production build served by nginx, port 80 |
| Research engine (Flask) | `python api.py`, port 5001 | `investment-research.service` in a venv |
| Boot sync (Questrade + prices + P&L) | logon task, `boot-sync.ps1` | not needed: the server runs always; its startup preload, a Questrade sync 5 minutes after start, the hourly price cron and the daily 18:00 Questrade cron do the same work |
| Backups | none | `investment-dashboard-backup.timer`, 02:30 nightly → `~/dashboard-backups` |
| `start/stop/check-ports/restart.ps1` | process management | `systemctl start/stop/restart investment-dashboard` |

## What the bundle carries that `git clone` would not

`pack.ps1` takes every tracked, untracked **and gitignored** file except
`node_modules`, logs, `__pycache__`, `.claude/settings.local.json` and the
130 MB `historical-cache.json.migrated-backup` (superseded by the per-symbol
`historical/` folder; add `-IncludeLegacyBackup` to ship it anyway). That
includes `server/.env`, `server/data/cache/**`, `server/data/questrade/`
tokens, `user-settings*.json`, `recurring-investments.json`, icons, every
uploaded CSV, and `client/src/data/*-personal.ts`. Each file is hashed into
`MANIFEST.sha256`; `install.sh` refuses a bundle that does not match.

## Pi decisions baked in (and why)

- **Timezone America/Toronto.** `server/utils/market-hours.js` and the crons
  (`0 * * * *` prices, `0 18 * * *` Questrade) read local time as US/Eastern.
  A Pi left on UTC would treat 14:30–21:00 ET as the session.
- **`NODE_ENV=development` in the service.** In production mode
  `routes/portfolio.js` sends batch-history calls to `https://yourdomain.com`
  and CORS pins to it. nginx serves the client instead, so nothing is lost.
- **Port 5000 is fixed.** `pnl.js`, `search.js` and `portfolio.js` call
  `http://localhost:5000` internally; `install.sh` forces `PORT=5000`.
- **Graceful stop.** The holdings and P&L caches flush in `process.on('exit')`,
  which a plain SIGTERM skips; `graceful-exit.js` converts the signal.
- **Client built on Windows** by default (faster); `--rebuild-client` builds on
  the Pi (~3–5 min on a Pi 5) and then deletes the 400 MB of build tooling.

## Steps

### 0. Prepare the Pi (once)

1. Flash **Raspberry Pi OS Lite (64-bit, Bookworm)** with Raspberry Pi Imager.
   In its settings: hostname (e.g. `dashboard`), user, Wi-Fi, **enable SSH**.
2. Use the official active cooler. An NVMe or USB SSD is better than an SD card
   for the constantly rewritten caches; an A2 SD card works.
3. Give it a DHCP reservation on your router so the address stays fixed.

### 1. Pack on Windows

Stop the dashboard first for a consistent cache snapshot:

```powershell
.\stop.ps1
```

```powershell
.\deploy\raspberry-pi\pack.ps1
```

It runs `preflight.js`, builds the client, and writes
`deploy\raspberry-pi\dist\investment-dashboard-pi-<stamp>.tar.gz`.

### 2. Copy and install on the Pi

```powershell
scp .\deploy\raspberry-pi\dist\investment-dashboard-pi-<stamp>.tar.gz <user>@dashboard.local:~/
```

Then on the Pi (`ssh <user>@dashboard.local`):

```bash
mkdir -p ~/dash-bundle && tar -xzf ~/investment-dashboard-pi-*.tar.gz -C ~/dash-bundle
sudo bash ~/dash-bundle/deploy/raspberry-pi/pi/install.sh --firewall
```

`install.sh` installs Node 22, nginx and Python venv support, sets the
timezone, verifies the manifest, copies to `/opt/investment-dashboard`,
installs dependencies, enables the services and nginx, then runs `verify.sh`.
Open `http://dashboard.local/`. The first start warms prices, history and P&L,
so give it a few minutes.

### 3. Cut over

- **Questrade refresh tokens are single-use.** Once the Pi has synced, stop
  syncing from Windows or the two will invalidate each other:
  ```powershell
  .\install-boot-sync.ps1 -Uninstall
  ```
  If the token was consumed in the gap, re-authorise in the Admin panel on the Pi.
- From now on the Pi is the source of truth for data. Upload new CSVs there.

### 4. Upgrading code later (from git)

After the first install the Pi updates straight from GitHub; no bundle needed.
Push from Windows as usual, then on the Pi:

```bash
sudo bash /opt/investment-dashboard/deploy/raspberry-pi/pi/update.sh             # latest origin/main
sudo bash /opt/investment-dashboard/deploy/raspberry-pi/pi/update.sh v1.4.0      # or a tag, branch or commit
sudo bash /opt/investment-dashboard/deploy/raspberry-pi/pi/update.sh --rollback  # back to the previous version
```

Each update backs up the private state to `~/dashboard-backups`, checks out the
ref, reinstalls server or research packages only if their manifests changed,
rebuilds the client only if `client/` changed (after running its tests; the
last good build stays in place until the new one succeeds), refreshes the
systemd units and nginx site if they changed, restarts, and checks the API and
nginx. Any failure puts the previous commit and build back. Options:
`--skip-tests`, `--rebuild-client`.

Private state is gitignored, so updates never touch it. A new gitignored file
the client imports (like `position-seeds.ts`) has to be copied to the Pi by
hand; the update stops and names it if one is missing.

**Switching an existing bundle install to git (once):**

```bash
curl -fsSLo /tmp/update.sh https://raw.githubusercontent.com/javaidb/investment-dashboard/main/deploy/raspberry-pi/pi/update.sh
sudo bash /tmp/update.sh --convert
```

It clones next to the live install, copies all private state across, installs
and builds there while the dashboard keeps running, then stops the services
(so the caches flush), copies the state again and swaps the folders. The old
install is kept as `/opt/investment-dashboard.pre-git-<time>` and put back
automatically if the new one does not come up.

The bundle route (`pack.ps1` + `install.sh`) is still how to set up a new Pi
with your data.

## Board alerts (Add / Trim / Sell to your phone)

The server computes the Add / Trim / Sell board itself, with the client's own
engine (`client/src/utils/trimEngine.ts`, loaded through sucrase) and the same
API calls the Allocation page makes, so it no longer depends on someone opening
that page. `server/services/headless-board.js` is the port; if the page's inputs
change, change it too.

| When (Toronto time) | What |
|---|---|
| Weekdays 18:20 | Board computed and logged (after the 18:00 Questrade sync). Alert listing what **started or stopped asking** since the last logged day. Nothing sent if nothing changed. |
| Every 15 min, 09:30–16:00 weekdays | Board re-run on the latest prices. Alert the moment a row **starts asking** that was not asking at last night's board; each one once a day. |
| Weekdays 09:00 | Digest: what is asking, then what is one step from a trigger. |

Each alert leads with one line per trade, the trade first
(`🟠 TRIM CVX · 3 sh ≈ C$925 @ 302.64`), so the lines a lock screen shows are
the ones to act on, and attaches a picture of the board: what to act on with
shares, C$, price, weight, P&L and the reason, then what is one step from a
trigger, then the cash the trims free and the adds need. Earnings within
`BOARD_EARNINGS_DAYS` are flagged (on an add, as a warning: buying just before
earnings is a bet on the report). SELL alerts are high priority, TRIM normal,
ADD low. Tapping an alert opens the board (`BOARD_LINK`, by default this Pi's
`/allocation` page, which works on your home network). The ntfy iOS app shows
pictures from version 1.7; set `BOARD_IMAGES=off` for text only.

A new alert replaces the last one of its kind on the phone, so old ones do not
pile up: one digest, one evening board, one end-of-day summary, and one intraday
alert per position and direction. An alert stays until the next of its kind
arrives or you swipe it away.

**Turn alerts on** in `/opt/investment-dashboard/server/.env` (see `env.example`):

```bash
NTFY_URL=https://ntfy.sh/<your-topic>
BOARD_ALERTS=evening,intraday,digest
```

then `sudo systemctl restart investment-dashboard`. The alerts name your
holdings and amounts: on ntfy.sh anyone who knows the topic can read them, so
use a long random topic name, or a protected topic with `NTFY_TOKEN`.

**Try it without waiting for the schedule:**

```bash
curl -s "http://localhost:5000/api/board/preview?kind=digest" | python3 -m json.tool   # what would be sent
curl -s -X POST "http://localhost:5000/api/board/run?kind=evening&notify=0"             # compute + log, send nothing
curl -s -X POST "http://localhost:5000/api/board/run?kind=digest"                       # send the digest now
```

To see the picture in a browser on your network: `http://dashpi.local/api/board/preview.png?kind=digest`
(or `kind=evening`, `kind=intraday`).

If `dashpi-board` (the older 18:30 board alert) is also running, you will get
two evening alerts; turn it off with `sudo systemctl disable --now dashpi-board.timer`.
`journalctl -u investment-dashboard | grep '\[board\]'` shows each run and how long it took.

## End-of-day summary

One tall picture, sent to the same ntfy topic (`NTFY_URL`) on weekdays at 16:45 Toronto time,
after the 16:30 history rebuild:

- total balance and the day's change, next to the S&P 500, then what it is made of: stocks, ETFs,
  index funds, crypto and cash
- market state: the bearish-to-bullish slider (S&P 500 and your sectors) and the VIX bands
- total P&L over six months, with the change week by week
- growth by sector over 1D, 1W, 1M, 3M, 6M and YTD, with the whole portfolio and the S&P 500 (SPY in C$)
- the five largest positions against your limits, and any sector over its own
- each account: value, today and this year
- the day's biggest gains and losses, with a headline for up to two of them
- money in: what you put in over 7 and 30 days, beside what the market did
- what the board is asking, and earnings in the next two weeks

Send one now, or look at it first:

```bash
curl -s -X POST http://localhost:5000/api/summary/run              # latest prices, build, send
curl -s -X POST "http://localhost:5000/api/summary/run?notify=0"   # the same, without sending
```

In a browser on your network: `http://dashpi.local/api/summary/preview.png` (prices already on the Pi).

If the day's closing prices are not in at 16:45 it tries again every ten minutes; at 17:45 it sends
what there is and says so on the card. Holdings whose latest price is from an earlier day are named under the header. It stays quiet on US market holidays.
Trades you make that day appear in the next day's card: the Questrade sync runs at 18:00.

The balance is your trades plus the recurring index funds, as in the dashboard's Total Portfolio, plus
the cash you entered under Rules on the Allocation page (with the date you entered it; nothing is read
from the broker). Index funds are priced in the evening, so at the close they are at the previous day's
price, dated on the card, and their 1D cell is blank.

Positions are measured as on the Targets page: a share of the sleeve, without crypto, the recurring
index funds and the ETFs marked as outside it. The line on each bar is the limit in Rules. Amber is over
the position's own limit, red is over the ceiling for any one stock.

Accounts come from your uploads, as on the Allocation page: crypto from an exchange counts as Non-Reg, and
an index fund in several accounts is shared evenly between them. Cash is left out, since it is typed in
as one number. Money in is buys less sales, so buying with cash already in the account counts.

Headlines come from Yahoo Finance (it is asked by ticker only), and are shown only when they open with
the company's name and came out since the previous close. They are what was written, not necessarily why it moved.

In the sector table, % is the return on prices (time-weighted, so money you add is not growth) and $
is what you made. They can differ in sign when you added money before a fall. Adds the board's rules
hold back (C$0) are not listed as something to do.

`SUMMARY_CARD=off` in `server/.env` stops the scheduled one; the command still works. Like the board
alerts it shows your amounts to anyone who can read the topic.
`journalctl -u investment-dashboard | grep '\[summary\]'` shows each run.
Code: `server/services/summary.js` (when and what), `summary-numbers.js` (the maths), `summary-card.js` (the picture).

## Holdings for other programs on the Pi

`GET /api/holdings` lists what the portfolio holds now: the latest day of the portfolio value
history, positions with shares > 0, largest first. edgar-watcher builds its watchlist from it
(and falls back to the cache file when the dashboard is down).

```bash
curl -s http://localhost:5000/api/holdings | python3 -m json.tool
```

`{"schema": 1, "portfolio": "combined", "asOf": "YYYY-MM-DD", "updatedAt", "holdings": [{"symbol",
"shares", "marketValue", "closePrice", "costBasis"}]}`: values in CAD, `marketValue` 0 when there is
no price yet; 404 before there is any history. `?portfolio=` picks a portfolio other than `combined`.

The cache behind it, `server/data/cache/portfolio-value-cache.json`, is written whole (temp file +
rename), so programs that still read the file never see half of it.

`GET /api/holdings/technicals` adds where each holding stands, for dashpi-ops' holdings card:
weight, P&L, moves (1D, 1W, 1M, 3M, YTD), distance from the 50/200-day EMAs and the 50/200-week
averages, RSI(14), distance from the 52-week high, 3-month return against the S&P 500, and the
broker(s) it's held at. It uses the Add/Trim board's own price series (closes in CAD, the same
EMAs and RSI), so the card and the board agree. Code: `server/services/holdings-technicals.js`.

Each holding also has `shift`: whether its move is a `real` change, `unconfirmed`, a `blip` or
`none`, from four checks (size for its own volatility, held for weeks, trend turned and clean, more
than its sector's move), with the direction, the date it began and the move since. The rules are at
the top of `server/services/trend-shift.js`. It describes what has happened and does not predict:
`cd server && node scripts/replay-trend-shift.js` replays it over the price cache to check.

And `suggestion`: `sell`, `trim` or `add` when the last computed Add/Trim board asks for it (with
its size as a share of the position), otherwise `review`, `ready`, `wait` or `hold`, each with a
reason. Code: `server/services/suggest.js`. `board.stale` is true when the board is over 4.5 days
old; then no trade is suggested.

`range` on each holding is where its price is likely to be 60 sessions on (8 in 10), with a 1 in 10
low on the way. Code: `server/services/risk-range.js`, which says how it was measured.

`watchlistPicks` lists names you don't hold (added to the watchlist, or sold) that are on a roll and
at most 60% above their 200-week average, or 20%+ off their high and improving. Each has its range, a
position size at which its bad case costs the board's risk per trade (0.5% unless you changed it), and
the chance of touching its target. Code: `server/services/watchlist-picks.js`. The 4:30pm rebuild also
refreshes prices for symbols you added.

The server's board holds back suggestions with a poor track record, as the Allocation page does.
It uses the page's last AUDIT results, saved with the other settings: open the page once in the
browser where AUDIT was run to send them. Until then nothing is held back.

```bash
curl -s http://localhost:5000/api/holdings/technicals | python3 -m json.tool | head -40
```

## Freshness in the health check

`GET /api/health` lists whether the data is keeping up, in the format every service on the Pi
shares: the latest daily portfolio record and the latest S&P 500 price, each stale after 4 days
(a weekend plus a holiday). dashpi-watch alerts when one goes stale. Code: `server/services/freshness.js`.

```bash
curl -s http://localhost:5000/api/health | python3 -m json.tool
```

## Day-to-day on the Pi

```bash
bash /opt/investment-dashboard/deploy/raspberry-pi/pi/verify.sh   # full health check
journalctl -u investment-dashboard -f                             # live server log
sudo systemctl restart investment-dashboard                       # restart API
bash /opt/investment-dashboard/deploy/raspberry-pi/pi/backup.sh   # backup now
```

Restore a backup:

```bash
sudo systemctl stop investment-dashboard
tar -xzf ~/dashboard-backups/<file>.tar.gz -C /opt/investment-dashboard
sudo systemctl start investment-dashboard
```

## Security

The dashboard has no login and shows your holdings, broker sync and tax room.

- `--firewall` enables ufw with SSH and HTTP allowed and 5000/5001 blocked, so
  only nginx is reachable.
- For a password prompt, follow the `auth_basic` comment in
  `pi/nginx/investment-dashboard.conf`.
- For access away from home, use **Tailscale** (`curl -fsSL https://tailscale.com/install.sh | sh`)
  rather than forwarding a router port.
- The bundle in `dist/` holds your API keys and broker token. Delete old ones,
  and `~/investment-dashboard-pi-*.tar.gz` and `~/dash-bundle` on the Pi, after installing.
