#!/usr/bin/env bash
# Install / upgrade the investment dashboard on a Raspberry Pi 5 (Pi OS Bookworm 64-bit).
#
# Run from inside an extracted bundle made by pack.ps1:
#   mkdir -p ~/dash-bundle && tar -xzf investment-dashboard-pi-*.tar.gz -C ~/dash-bundle
#   sudo bash ~/dash-bundle/deploy/raspberry-pi/pi/install.sh [options]
#
# Options:
#   --code-only        upgrade code only; keep the Pi's .env, caches, tokens,
#                      settings, uploads and personal data (use after cut-over)
#   --rebuild-client   build the React client on the Pi even if the bundle has one
#   --no-research      skip the Python research service (port 5001)
#   --firewall         enable ufw: allow SSH + HTTP, block direct 5000/5001
#   --app-dir DIR      install location (default /opt/investment-dashboard)
#   --user NAME        account that runs the services (default: the sudo caller)
#   --tz ZONE          system timezone (default America/Toronto - the server's
#                      market-hours logic and crons assume US/Eastern local time)
set -euo pipefail

APP_DIR=/opt/investment-dashboard
RUN_USER="${SUDO_USER:-$(id -un)}"
TZ_NAME=America/Toronto
CODE_ONLY=0 REBUILD_CLIENT=0 RESEARCH=1 FIREWALL=0
NODE_MAJOR_MIN=20

while [[ $# -gt 0 ]]; do
  case "$1" in
    --code-only) CODE_ONLY=1 ;;
    --rebuild-client) REBUILD_CLIENT=1 ;;
    --no-research) RESEARCH=0 ;;
    --firewall) FIREWALL=1 ;;
    --app-dir) APP_DIR="$2"; shift ;;
    --user) RUN_USER="$2"; shift ;;
    --tz) TZ_NAME="$2"; shift ;;
    -h|--help) sed -n 2,22p "$0"; exit 0 ;;
    *) echo "Unknown option: $1" >&2; exit 2 ;;
  esac
  shift
done

say()  { printf '\n\033[1;36m==> %s\033[0m\n' "$*"; }
warn() { printf '\033[1;33m  WARN  %s\033[0m\n' "$*"; }
die()  { printf '\033[1;31m  ERROR %s\033[0m\n' "$*" >&2; exit 1; }
as_user() { sudo -u "$RUN_USER" -H env "PATH=$PATH" "$@"; }

[[ $EUID -eq 0 ]] || die "Run with sudo."
id "$RUN_USER" >/dev/null 2>&1 || die "User $RUN_USER does not exist."
[[ "$(uname -m)" == "aarch64" ]] || warn "Expected aarch64 (64-bit Pi OS), got $(uname -m)."

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SRC="$(cd "$SCRIPT_DIR/../../.." && pwd)"
[[ -f "$SRC/MANIFEST.sha256" ]] || die "No MANIFEST.sha256 in $SRC - run this from an extracted pack.ps1 bundle."

# --------------------------------------------------------------- integrity
say "Verifying bundle against MANIFEST.sha256"
( cd "$SRC" && sha256sum --quiet -c MANIFEST.sha256 ) || die "Bundle is incomplete or corrupted."
echo "  $(wc -l < "$SRC/MANIFEST.sha256") files verified"
[[ -f "$SRC/MANIFEST-SUMMARY.txt" ]] && sed 's/^/  /' "$SRC/MANIFEST-SUMMARY.txt"

# ------------------------------------------------------------ system deps
say "System packages"
apt-get update -qq
apt-get install -y -qq curl ca-certificates rsync nginx python3-venv python3-pip >/dev/null

node_major() { command -v node >/dev/null && node -p 'process.versions.node.split(".")[0]' || echo 0; }
if (( $(node_major) < NODE_MAJOR_MIN )); then
  say "Installing Node.js 22 LTS (NodeSource)"
  curl -fsSL https://deb.nodesource.com/setup_22.x | bash -
  apt-get install -y -qq nodejs >/dev/null
fi
echo "  node $(node -v), npm $(npm -v), $(python3 --version)"

say "Timezone -> $TZ_NAME"
timedatectl set-timezone "$TZ_NAME"
timedatectl show -p Timezone --value | sed 's/^/  /'

# ---------------------------------------------------------- stop services
systemctl stop investment-dashboard.service investment-research.service 2>/dev/null || true

# Paths that hold the user's state rather than code
PRIVATE=(
  server/.env
  server/data/cache/
  server/data/questrade/
  server/data/icons/
  server/uploads/
  'server/data/user-settings*'
  server/data/recurring-investments.json
  client/src/data/tfsa-personal.ts
  client/src/data/rrsp-personal.ts
  client/src/data/position-seeds.ts
)
# Paths the Pi generates and rsync --delete must leave alone
GENERATED=(node_modules/ research/.venv/ logs/)

# ------------------------------------------------------------- backup first
if [[ -d "$APP_DIR/server/data" ]]; then
  BK_DIR="/home/$RUN_USER/dashboard-backups"
  BK="$BK_DIR/pre-install-$(date +%Y%m%d-%H%M%S).tar.gz"
  say "Backing up current Pi state -> $BK"
  mkdir -p "$BK_DIR"
  tar -czf "$BK" -C "$APP_DIR" --ignore-failed-read \
      server/.env server/data server/uploads client/src/data 2>/dev/null || true
  chown -R "$RUN_USER": "$BK_DIR"
fi

# --------------------------------------------------------------- copy tree
say "Copying to $APP_DIR ($([[ $CODE_ONLY == 1 ]] && echo 'code only, keeping Pi data' || echo 'code + data from Windows'))"
mkdir -p "$APP_DIR"
RSYNC_EXCLUDES=(--exclude=MANIFEST.sha256 --exclude=MANIFEST-SUMMARY.txt)
for p in "${GENERATED[@]}"; do RSYNC_EXCLUDES+=(--exclude="/$p"); done
RSYNC_EXCLUDES+=(--exclude=node_modules/)
if [[ $CODE_ONLY == 1 ]]; then
  for p in "${PRIVATE[@]}"; do RSYNC_EXCLUDES+=(--exclude="/$p"); done
fi
rsync -a --delete "${RSYNC_EXCLUDES[@]}" "$SRC/" "$APP_DIR/"
cp "$SRC/MANIFEST.sha256" "$APP_DIR/.installed-manifest.sha256"
mkdir -p "$APP_DIR/logs" "$APP_DIR/server/data/cache/historical" "$APP_DIR/server/uploads"
chown -R "$RUN_USER": "$APP_DIR"
chmod 600 "$APP_DIR/server/.env" 2>/dev/null || true
chmod 700 "$APP_DIR/server/data/questrade" 2>/dev/null || true

[[ -f "$APP_DIR/server/.env" ]] || die "server/.env missing - copy it from the Windows machine."
# Internal calls hard-code http://localhost:5000
if grep -qE '^PORT=' "$APP_DIR/server/.env"; then
  sed -i 's/^PORT=.*/PORT=5000/' "$APP_DIR/server/.env"
fi
sed -i 's/\r$//' "$APP_DIR/server/.env"

# ------------------------------------------------------------ node deps
say "Server dependencies (npm ci --omit=dev)"
as_user bash -c "cd '$APP_DIR/server' && npm ci --omit=dev --no-audit --no-fund"

if [[ $REBUILD_CLIENT == 1 || ! -f "$APP_DIR/client/build/index.html" ]]; then
  say "Building client on the Pi (a few minutes)"
  as_user bash -c "cd '$APP_DIR/client' && npm ci --no-audit --no-fund && \
    GENERATE_SOURCEMAP=false NODE_OPTIONS=--max-old-space-size=3072 npm run build"
  rm -rf "$APP_DIR/client/node_modules"   # ~400 MB only needed for building
fi
[[ -f "$APP_DIR/client/build/index.html" ]] || die "Client build missing."

# ------------------------------------------------------------ research
if [[ $RESEARCH == 1 ]]; then
  say "Research service (Python venv)"
  as_user python3 -m venv "$APP_DIR/research/.venv"
  as_user "$APP_DIR/research/.venv/bin/pip" install -q --upgrade pip
  as_user "$APP_DIR/research/.venv/bin/pip" install -q -r "$APP_DIR/research/requirements.txt"
fi

# ------------------------------------------------------------ systemd
say "systemd units"
render() {  # template -> destination with __APP_DIR__/__USER__ substituted
  sed -e "s|__APP_DIR__|$APP_DIR|g" -e "s|__USER__|$RUN_USER|g" -e "s|__TZ__|$TZ_NAME|g" "$1" > "$2"
}
UNITS="$SCRIPT_DIR/systemd"
render "$UNITS/investment-dashboard.service"         /etc/systemd/system/investment-dashboard.service
render "$UNITS/investment-dashboard-backup.service"  /etc/systemd/system/investment-dashboard-backup.service
cp     "$UNITS/investment-dashboard-backup.timer"    /etc/systemd/system/investment-dashboard-backup.timer
if [[ $RESEARCH == 1 ]]; then
  render "$UNITS/investment-research.service" /etc/systemd/system/investment-research.service
fi
chmod +x "$APP_DIR/deploy/raspberry-pi/pi/"*.sh
systemctl daemon-reload
systemctl enable --now investment-dashboard.service
systemctl enable --now investment-dashboard-backup.timer
[[ $RESEARCH == 1 ]] && systemctl enable --now investment-research.service

# ------------------------------------------------------------ nginx
say "nginx (port 80 -> client build + /api proxy)"
render "$SCRIPT_DIR/nginx/investment-dashboard.conf" /etc/nginx/sites-available/investment-dashboard
ln -sf /etc/nginx/sites-available/investment-dashboard /etc/nginx/sites-enabled/investment-dashboard
rm -f /etc/nginx/sites-enabled/default
nginx -t
systemctl enable nginx >/dev/null 2>&1
systemctl reload nginx || systemctl restart nginx

# ------------------------------------------------------------ firewall
if [[ $FIREWALL == 1 ]]; then
  say "Firewall (ufw)"
  apt-get install -y -qq ufw >/dev/null
  ufw allow OpenSSH >/dev/null
  ufw allow 80/tcp >/dev/null
  ufw deny 5000/tcp >/dev/null
  ufw deny 5001/tcp >/dev/null
  ufw --force enable
fi

# ------------------------------------------------------------ verify
say "Verifying"
sleep 5
as_user bash "$APP_DIR/deploy/raspberry-pi/pi/verify.sh" --app-dir "$APP_DIR" || true

IP=$(hostname -I | awk '{print $1}')
cat <<EOF

Dashboard:  http://$(hostname).local/   or   http://$IP/
Logs:       journalctl -u investment-dashboard -f
Re-check:   bash $APP_DIR/deploy/raspberry-pi/pi/verify.sh

The first start warms caches (prices, history, P&L); give it a few minutes.
If Questrade sync runs here, stop syncing from the Windows PC - refresh
tokens are single-use and the two machines would invalidate each other.
EOF
