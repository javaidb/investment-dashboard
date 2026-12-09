#!/usr/bin/env bash
# Update the investment dashboard on the Pi from git, with automatic rollback.
#
#   sudo bash deploy/raspberry-pi/pi/update.sh                  # latest origin/main
#   sudo bash deploy/raspberry-pi/pi/update.sh v1.4.0           # a tag, branch or commit
#   sudo bash deploy/raspberry-pi/pi/update.sh --rollback       # back to the version before the last update
#   sudo bash deploy/raspberry-pi/pi/update.sh --convert        # one time: turn a bundle install into a git checkout
#   options: --skip-tests  --rebuild-client
#
# Your private state (server/.env, caches, Questrade tokens, settings, uploads, icons,
# client/src/data/*-personal.ts, position-seeds.ts) is gitignored, so git never touches
# it; a backup is taken before every update anyway.
#
# Each update: back up state -> check out the ref -> reinstall server / research packages
# only if they changed -> rebuild the client only if client/ changed (keeping the previous
# build until the new one succeeds) -> refresh systemd units and nginx if they changed ->
# restart -> check the API and nginx. Any failure restores the previous commit and build.
set -euo pipefail

APP_DIR=/opt/investment-dashboard
REPO_URL="${INV_REPO_URL:-https://github.com/javaidb/investment-dashboard.git}"
TZ_NAME=America/Toronto
PI=deploy/raspberry-pi/pi
SERVICES=(investment-dashboard.service investment-research.service)

REF=""; CONVERT=0; ROLLBACK=0; RUN_TESTS=1; FORCE_CLIENT=0
for arg in "$@"; do
  case "$arg" in
    --convert) CONVERT=1 ;;
    --rollback) ROLLBACK=1 ;;
    --skip-tests) RUN_TESTS=0 ;;
    --rebuild-client) FORCE_CLIENT=1 ;;
    -h|--help) sed -n '2,17p' "$0"; exit 0 ;;
    -*) echo "Unknown option: $arg" >&2; exit 2 ;;
    *) REF="$arg" ;;
  esac
done

say()  { printf '\033[36m== %s\033[0m\n' "$*"; }
ok()   { printf '\033[32m%s\033[0m\n' "$*"; }
warn() { printf '\033[33m%s\033[0m\n' "$*"; }
die()  { printf '\033[31mERROR: %s\033[0m\n' "$*" >&2; exit 1; }

[[ $EUID -eq 0 ]] || die "run with sudo: sudo bash $0 $*"
[[ -d "$APP_DIR" ]] || die "$APP_DIR not found"
RUN_USER="${RUN_USER:-$(stat -c %U "$APP_DIR")}"
[[ "$RUN_USER" != root ]] || die "$APP_DIR is owned by root; expected the dashboard's user"
command -v git >/dev/null || { apt-get update -qq && apt-get install -y -qq git >/dev/null; }
command -v rsync >/dev/null || { apt-get update -qq && apt-get install -y -qq rsync >/dev/null; }

D="$APP_DIR"                                       # the tree being worked on
as_user() { sudo -u "$RUN_USER" -H env "PATH=$PATH" TZ="$TZ_NAME" "$@"; }
G() { as_user git -C "$D" "$@"; }
marker() { echo "$D/.git/client-built-from"; }     # commit the current client build came from
prevbuild() { echo "$D/.git/client-build-prev"; }  # last good build, kept outside the work tree
# true if any of the given paths differ between two commits
changed() { local a="$1" b="$2"; shift 2; [[ -z "$a" || -z "$b" ]] && return 0; ! G diff --quiet "$a" "$b" -- "$@"; }

backup_state() {
  say "Backing up private state"
  as_user bash "$APP_DIR/$PI/backup.sh" --app-dir "$APP_DIR" | sed 's/^/   /' || warn "backup failed; continuing"
}

require_personal_files() {
  local missing=0 ex real
  for ex in "$D"/client/src/data/*.example.ts; do
    [[ -e "$ex" ]] || continue
    real="${ex%.example.ts}.ts"
    [[ -f "$real" ]] || { warn "   missing: ${real#$D/} (copy it from the PC; the client build imports it)"; missing=1; }
  done
  [[ -f "$D/server/.env" ]] || { warn "   missing: server/.env"; missing=1; }
  return $missing
}

server_deps() {   # $1 = previous commit (may be empty)
  if [[ ! -d "$D/server/node_modules" ]] || changed "$1" HEAD server/package.json server/package-lock.json; then
    say "Server packages (npm ci)"
    as_user bash -c "cd '$D/server' && npm ci --omit=dev --no-audit --no-fund --loglevel=error" || return 1
  fi
}

research_deps() {
  if [[ ! -x "$D/research/.venv/bin/python" ]] || changed "$1" HEAD research/requirements.txt; then
    say "Research packages (pip)"
    [[ -x "$D/research/.venv/bin/python" ]] || as_user python3 -m venv "$D/research/.venv" || return 1
    as_user "$D/research/.venv/bin/pip" install -q --upgrade pip || return 1
    as_user "$D/research/.venv/bin/pip" install -q -r "$D/research/requirements.txt" || return 1
  fi
}

REBUILT=0
client_build() {
  local built; built="$(cat "$(marker)" 2>/dev/null || true)"
  if [[ $FORCE_CLIENT -eq 0 && -f "$D/client/build/index.html" && -n "$built" ]] && ! changed "$built" HEAD client/; then
    echo "   client unchanged since its last build ($(G rev-parse --short "$built")); keeping it"
    return 0
  fi
  require_personal_files || return 1
  say "Building the client (a few minutes on a Pi)"
  rm -rf "$(prevbuild)"
  [[ -d "$D/client/build" ]] && cp -a "$D/client/build" "$(prevbuild)"
  REBUILT=1
  as_user bash -c "cd '$D/client' && npm ci --no-audit --no-fund --loglevel=error" || return 1
  if [[ $RUN_TESTS -eq 1 ]]; then
    say "Client tests"
    as_user bash -c "cd '$D/client' && CI=true npx react-scripts test --watchAll=false --silent" || return 1
  fi
  as_user bash -c "cd '$D/client' && GENERATE_SOURCEMAP=false NODE_OPTIONS=--max-old-space-size=3072 npm run build --silent" || return 1
  [[ -f "$D/client/build/index.html" ]] || return 1
  rm -rf "$D/client/node_modules"                  # ~400 MB only needed for building
  G rev-parse HEAD > "$(marker)"
}

restore_client() {   # put back the build from before this run
  if [[ $REBUILT -eq 1 && -d "$(prevbuild)" ]]; then
    rm -rf "$D/client/build" "$D/client/node_modules"
    mv "$(prevbuild)" "$D/client/build"
    echo "$1" > "$(marker)"
  fi
}

render() { sed -e "s|__APP_DIR__|$APP_DIR|g" -e "s|__USER__|$RUN_USER|g" -e "s|__TZ__|$TZ_NAME|g" "$1"; }
install_if_changed() {   # src dest render?
  local tmp; tmp="$(mktemp)"
  if [[ "$3" == 1 ]]; then render "$1" > "$tmp"; else cp "$1" "$tmp"; fi
  if cmp -s "$tmp" "$2"; then rm -f "$tmp"; return 1; fi
  install -m 0644 "$tmp" "$2"; rm -f "$tmp"; return 0
}
system_config() {
  local units=0 u
  for u in investment-dashboard.service investment-research.service investment-dashboard-backup.service; do
    install_if_changed "$D/$PI/systemd/$u" "/etc/systemd/system/$u" 1 && units=1
  done
  install_if_changed "$D/$PI/systemd/investment-dashboard-backup.timer" /etc/systemd/system/investment-dashboard-backup.timer 0 && units=1
  [[ $units -eq 1 ]] && { say "systemd units changed; reloading"; systemctl daemon-reload; }
  if install_if_changed "$D/$PI/nginx/investment-dashboard.conf" /etc/nginx/sites-available/investment-dashboard 1; then
    say "nginx config changed; reloading"
    nginx -t -q && systemctl reload nginx || return 1
  fi
}

healthy() {
  local i
  for i in $(seq 1 90); do
    curl -fsS -o /dev/null http://127.0.0.1:5000/api/health 2>/dev/null && break
    sleep 1
  done
  curl -fsS -o /dev/null http://127.0.0.1:5000/api/health || { warn "   API not answering on :5000"; return 1; }
  curl -fsS -o /dev/null http://127.0.0.1/ || { warn "   nginx not serving the client on :80"; return 1; }
}

restart_and_check() {
  say "Restarting services"
  systemctl restart "${SERVICES[@]}"
  healthy
}

# --- one-time conversion -------------------------------------------------------------
if [[ $CONVERT -eq 1 ]]; then
  [[ -d "$APP_DIR/.git" ]] && die "$APP_DIR is already a git checkout; run without --convert"
  NEW="$APP_DIR.new"; OLD="$APP_DIR.pre-git-$(date +%Y%m%d-%H%M%S)"
  say "Cloning $REPO_URL"
  rm -rf "$NEW"; install -d -o "$RUN_USER" -g "$RUN_USER" "$NEW"
  as_user git clone -q "$REPO_URL" "$NEW"
  D="$NEW"
  [[ -n "$REF" ]] && G checkout -q --detach "$REF"
  # Private state = every path in the live install that the repo does not track and the
  # repo's CURRENT .gitignore ignores. The live install's own .gitignore may be older
  # (e.g. from before position-seeds.ts was made private), so it is not consulted.
  # Build products are rebuilt, never copied; the research venv is kept to save time.
  mapfile -t IGNORED < <(G --work-tree="$APP_DIR" ls-files --others --directory --no-empty-directory \
                         | G check-ignore --no-index --stdin \
                         | grep -vE '(^|/)(node_modules|__pycache__)/$|^client/build/$' || true)
  [[ -d "$APP_DIR/research/.venv" ]] && IGNORED+=("research/.venv/")
  copy_state() { (cd "$APP_DIR" && printf '%s\n' "${IGNORED[@]}" | rsync -a --files-from=- -r ./ "$NEW/"); }

  say "Copying private state and building while the dashboard keeps running"
  copy_state
  echo "   ${#IGNORED[@]} private paths copied"
  require_personal_files || die "add the missing files to $APP_DIR first, then run --convert again (nothing has changed)"
  FORCE_CLIENT=1
  server_deps "" && client_build || die "build failed in $NEW; the running dashboard was not touched"

  say "Stopping the dashboard (caches flush) and copying the latest state"
  systemctl stop "${SERVICES[@]}"
  copy_state
  mv "$APP_DIR" "$OLD"; mv "$NEW" "$APP_DIR"; D="$APP_DIR"
  echo "   old install kept at $OLD"
  if research_deps "" && system_config && restart_and_check; then
    ok "Converted. Running $(G log -1 --format='%h %s')."
    echo "   State backup: run 'bash $APP_DIR/$PI/backup.sh' any time; nightly at 02:30."
    exit 0
  fi
  warn "The git install did not come up; putting the old install back."
  systemctl stop "${SERVICES[@]}" || true
  mv "$APP_DIR" "$APP_DIR.failed-git-$(date +%Y%m%d-%H%M%S)"; mv "$OLD" "$APP_DIR"
  for u in investment-dashboard.service investment-research.service investment-dashboard-backup.service; do
    render "$APP_DIR/$PI/systemd/$u" > "/etc/systemd/system/$u"; done
  render "$APP_DIR/$PI/nginx/investment-dashboard.conf" > /etc/nginx/sites-available/investment-dashboard
  systemctl daemon-reload; systemctl reload nginx || true
  systemctl start "${SERVICES[@]}"
  healthy && die "conversion failed; the old install is back and running" \
          || die "conversion failed and the old install did not come back; see journalctl -u investment-dashboard -n 50"
fi

# --- update / rollback -------------------------------------------------------------------
[[ -d "$APP_DIR/.git" ]] || die "$APP_DIR is not a git checkout yet; run once with --convert"
DIRTY="$(G status --porcelain)"
[[ -z "$DIRTY" ]] || { echo "$DIRTY"; die "tracked files in $APP_DIR were edited on the Pi; commit the change in the repo instead"; }

STATE="$APP_DIR/.git/deploy-previous"
PREV="$(G rev-parse HEAD)"
PREV_BUILT="$(cat "$(marker)" 2>/dev/null || true)"
if [[ $ROLLBACK -eq 1 ]]; then
  [[ -f "$STATE" ]] || die "no previous deployment recorded"
  TARGET="$(cat "$STATE")"
else
  say "Fetching"
  G fetch -q --tags --prune origin
  TARGET="$(G rev-parse --verify "${REF:-origin/main}^{commit}")" || die "unknown ref: ${REF:-origin/main}"
fi
if [[ "$TARGET" == "$PREV" && $FORCE_CLIENT -eq 0 ]]; then
  ok "Already running $(G log -1 --format='%h %s'). Nothing to do."; exit 0
fi
{ G log --oneline "$PREV..$TARGET" 2>/dev/null | head -15 | sed 's/^/   /'; } || true

backup_state
deploy() {
  say "Checking out $(G log -1 --format='%h  %s' "$1")"
  G checkout -q -f --detach "$1" || return 1
  G clean -fdq || return 1                       # untracked only; gitignored state is never touched
  server_deps "$2" && research_deps "$2" && client_build && system_config && restart_and_check
}

if deploy "$TARGET" "$PREV"; then
  echo "$PREV" > "$STATE"
  rm -rf "$(prevbuild)"
  ok "Updated to $(G log -1 --format='%h %s')."
  echo "   Undo with: sudo bash $APP_DIR/$PI/update.sh --rollback"
  exit 0
fi

warn "Update failed; restoring $(G rev-parse --short "$PREV")"
restore_client "$PREV_BUILT"
FORCE_CLIENT=0; RUN_TESTS=0
G checkout -q -f --detach "$PREV" && G clean -fdq \
  && server_deps "$TARGET" && research_deps "$TARGET" && system_config && restart_and_check \
  && die "update failed; rolled back, the previous version is running" \
  || die "update and rollback both failed; see journalctl -u investment-dashboard -n 50"
