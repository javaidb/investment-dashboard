#!/usr/bin/env bash
# Health + completeness check for the dashboard on the Pi. Safe to run anytime.
#   bash /opt/investment-dashboard/deploy/raspberry-pi/pi/verify.sh [--app-dir DIR]
set -uo pipefail

APP_DIR=/opt/investment-dashboard
[[ "${1:-}" == "--app-dir" ]] && APP_DIR="$2"

PASS=0 FAIL=0 WARNS=0
ok()   { printf '  \033[32mOK\033[0m    %s\n' "$*"; PASS=$((PASS+1)); }
bad()  { printf '  \033[31mFAIL\033[0m  %s\n' "$*"; FAIL=$((FAIL+1)); }
meh()  { printf '  \033[33mWARN\033[0m  %s\n' "$*"; WARNS=$((WARNS+1)); }
check_file() { [[ -e "$APP_DIR/$1" ]] && ok "$1" || ${3:-bad} "$1 missing - $2"; }

echo "== Services"
for svc in investment-dashboard nginx; do
  systemctl is-active --quiet "$svc" && ok "$svc active" || bad "$svc not active (journalctl -u $svc -n 50)"
done
if systemctl list-unit-files investment-research.service >/dev/null 2>&1 \
   && systemctl is-enabled --quiet investment-research 2>/dev/null; then
  systemctl is-active --quiet investment-research && ok "investment-research active" || bad "investment-research not active"
fi
systemctl is-active --quiet investment-dashboard-backup.timer && ok "nightly backup timer" || meh "backup timer not active"

echo "== Endpoints"
probe() {  # url, label, [grep-pattern]
  local body
  if body=$(curl -fsS --max-time 15 "$1" 2>/dev/null); then
    if [[ -z "${3:-}" ]] || grep -q "$3" <<<"$body"; then ok "$2"; else bad "$2 (unexpected response)"; fi
  else bad "$2 ($1 unreachable)"; fi
}
# Retry the API for up to a minute - first boot warms caches before listening
for _ in $(seq 1 12); do curl -fs --max-time 3 http://127.0.0.1:5000/api/health >/dev/null && break; sleep 5; done
probe http://127.0.0.1:5000/api/health           "Express /api/health"            '"OK"'
probe http://127.0.0.1/                           "nginx serves client"            '<div id="root">'
probe http://127.0.0.1/api/health                 "nginx -> /api proxy"            '"OK"'
probe http://127.0.0.1/icons/QS.png               "client public assets"
probe http://127.0.0.1/portfolio                  "SPA route fallback"             '<div id="root">'
probe http://127.0.0.1/api/watchlist              "watchlist API"
probe http://127.0.0.1/api/settings               "settings API"
if systemctl is-active --quiet investment-research 2>/dev/null; then
  probe http://127.0.0.1:5001/health              "research engine /health"
fi

echo "== Environment"
tz=$(timedatectl show -p Timezone --value 2>/dev/null)
[[ "$tz" == America/Toronto || "$tz" == America/New_York ]] && ok "timezone $tz" \
  || bad "timezone is $tz - market hours/crons assume US/Eastern (sudo timedatectl set-timezone America/Toronto)"
timedatectl show -p NTPSynchronized --value 2>/dev/null | grep -q yes && ok "clock NTP-synced" || meh "clock not NTP-synced yet"
node_major=$(node -p 'process.versions.node.split(".")[0]' 2>/dev/null || echo 0)
(( node_major >= 20 )) && ok "node $(node -v)" || bad "node >= 20 required"
mem_avail=$(awk '/MemAvailable/ {print int($2/1024)}' /proc/meminfo)
(( mem_avail > 1024 )) && ok "${mem_avail} MB RAM available" || meh "only ${mem_avail} MB RAM available"
disk_avail=$(df -Pm "$APP_DIR" | awk 'NR==2 {print $4}')
(( disk_avail > 2048 )) && ok "${disk_avail} MB disk free" || meh "only ${disk_avail} MB disk free"
temp=$(vcgencmd measure_temp 2>/dev/null | grep -oE '[0-9.]+' || true)
[[ -n "$temp" ]] && { (( ${temp%.*} < 75 )) && ok "SoC ${temp}C" || meh "SoC ${temp}C - add the active cooler"; }

echo "== Private state (what a git clone would lose)"
check_file server/.env                                "API keys"
grep -qE '^FINNHUB_API_KEY=.+' "$APP_DIR/server/.env" 2>/dev/null && ok "FINNHUB_API_KEY set" || bad "FINNHUB_API_KEY empty"
grep -qE '^COINGECKO_API_KEY=.+' "$APP_DIR/server/.env" 2>/dev/null && ok "COINGECKO_API_KEY set" || meh "COINGECKO_API_KEY empty"
check_file server/data/cache/portfolios.json          "portfolio/trades - re-upload CSVs"
check_file server/data/cache/pnl-cache.json           "P&L history - recalculate in the P&L tab"   meh
check_file server/data/cache/portfolio-value-cache.json "portfolio value history"                  meh
check_file server/data/user-settings.json             "framework settings/targets/rules"           meh
check_file server/data/recurring-investments.json     "recurring contributions"                    meh
check_file server/data/questrade/tokens.json          "Questrade sync - re-authorise in Admin"     meh
check_file client/src/data/tfsa-personal.ts           "TFSA room data"                             meh
check_file client/src/data/rrsp-personal.ts           "RRSP room data"                             meh
hist=$(ls "$APP_DIR/server/data/cache/historical" 2>/dev/null | wc -l)
(( hist > 0 )) && ok "historical price cache: $hist symbols" || meh "historical cache empty - will refetch"
uploads=$(find "$APP_DIR/server/uploads" -type f 2>/dev/null | wc -l)
(( uploads > 0 )) && ok "uploaded CSVs: $uploads" || meh "no uploaded CSVs"

echo "== Components (installed tree vs. packed manifest)"
MAN="$APP_DIR/.installed-manifest.sha256"
if [[ -f "$MAN" ]]; then
  # Code must be byte-identical; data files legitimately change after install
  missing=0 changed=0
  while IFS= read -r line; do
    f="${line:66}"; h="${line:0:64}"
    [[ "$f" =~ ^server/(data|uploads)/|^server/\.env$|^client/src/data/.*-personal\.ts$ ]] && data=1 || data=0
    if [[ ! -e "$APP_DIR/$f" ]]; then
      [[ $data == 1 ]] && continue   # data files may be rotated by the app
      missing=$((missing+1)); (( missing <= 10 )) && bad "missing: $f"
    elif [[ $data == 0 ]] && [[ "$(sha256sum "$APP_DIR/$f" | cut -c1-64)" != "$h" ]]; then
      changed=$((changed+1)); (( changed <= 10 )) && meh "modified since install: $f"
    fi
  done < "$MAN"
  total=$(wc -l < "$MAN")
  (( missing == 0 )) && ok "all $total packed code/asset files present" || bad "$missing packed file(s) missing"
  (( changed == 0 )) && ok "code unchanged since install" || meh "$changed code file(s) modified since install"
  routes=$(ls "$APP_DIR"/server/routes/*.js | wc -l)
  mounted=$(grep -c "app.use('/api/" "$APP_DIR/server/index.js")
  ok "$routes route modules, $mounted /api mounts"
else
  meh "no install manifest at $MAN"
fi

echo
echo "Result: $PASS ok, $WARNS warning(s), $FAIL failure(s)"
(( FAIL == 0 ))
