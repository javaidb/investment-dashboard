#!/usr/bin/env bash
# Snapshot the dashboard's state (everything git does not hold) and keep the
# newest $KEEP. Run nightly by investment-dashboard-backup.timer, or by hand:
#   bash /opt/investment-dashboard/deploy/raspberry-pi/pi/backup.sh
#
# Restore:  sudo systemctl stop investment-dashboard
#           tar -xzf ~/dashboard-backups/<file>.tar.gz -C /opt/investment-dashboard
#           sudo systemctl start investment-dashboard
set -euo pipefail

APP_DIR=/opt/investment-dashboard
[[ "${1:-}" == "--app-dir" ]] && APP_DIR="$2"
DEST="${BACKUP_DIR:-$HOME/dashboard-backups}"
KEEP="${BACKUP_KEEP:-14}"

mkdir -p "$DEST"
OUT="$DEST/dashboard-$(date +%Y%m%d-%H%M%S).tar.gz"

# The legacy migrated-backup is ~130 MB of history the per-symbol folder already holds
tar -czf "$OUT" -C "$APP_DIR" --ignore-failed-read \
    --exclude='server/data/cache/historical-cache.json.migrated-backup' \
    server/.env server/data server/uploads \
    client/src/data/tfsa-personal.ts client/src/data/rrsp-personal.ts
chmod 600 "$OUT"

ls -1t "$DEST"/dashboard-*.tar.gz | tail -n +$((KEEP + 1)) | xargs -r rm -f
echo "Backup: $OUT ($(du -h "$OUT" | cut -f1)); keeping newest $KEEP"
