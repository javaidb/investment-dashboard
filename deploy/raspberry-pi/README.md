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

### 4. Upgrading code later

On Windows: commit, then `.\deploy\raspberry-pi\pack.ps1`. On the Pi, install
with `--code-only` so the Pi's caches, settings and tokens are kept:

```bash
rm -rf ~/dash-bundle && mkdir ~/dash-bundle && tar -xzf ~/investment-dashboard-pi-<stamp>.tar.gz -C ~/dash-bundle
sudo bash ~/dash-bundle/deploy/raspberry-pi/pi/install.sh --code-only
```

Every install first snapshots the Pi's current state to
`~/dashboard-backups/pre-install-*.tar.gz`.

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
