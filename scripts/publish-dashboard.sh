#!/usr/bin/env bash
# Publish the static dashboard (index.html + status.json) to the public Pages repo. Read-only against trading state.
set -euo pipefail

DASHBOARD_DIR="${DASHBOARD_DIR:-/opt/dex-arb/shared/dashboard-pages}"
DASHBOARD_REPO="${DASHBOARD_REPO:-}"
DASHBOARD_SSH_KEY="${DASHBOARD_SSH_KEY:-/opt/dex-arb/shared/dashboard_deploy_key}"
APP_DIR="${APP_DIR:-/opt/dex-arb/current}"
LEDGER_DIR="${LEDGER_DIR:-/opt/dex-arb/shared/ledger}"

mkdir -p "$DASHBOARD_DIR"
exec 9>"$DASHBOARD_DIR/.publish.lock"
flock -n 9 || { echo "dashboard_busy" >&2; exit 1; }
# Claim before reading inputs. Events arriving during export or push create a new pending file.
rm -f -- "$LEDGER_DIR/dashboard.pending"
[[ -n "$DASHBOARD_REPO" ]] || { echo "dashboard_repo_missing" >&2; exit 1; }
[[ -r "$DASHBOARD_SSH_KEY" ]] || { echo "dashboard_deploy_key_missing" >&2; exit 1; }
export GIT_SSH_COMMAND="ssh -o BatchMode=yes -o ConnectTimeout=8 -i $DASHBOARD_SSH_KEY -o IdentitiesOnly=yes -o StrictHostKeyChecking=accept-new"

started=$SECONDS
delivery=$(timeout -k 3 40 node "$APP_DIR/scripts/export-dashboard.ts" --publication --out "$DASHBOARD_DIR/status.json" --ledger-dir "$LEDGER_DIR" \
  --watch-snapshot --service dex-arb-watch.service --include-closed-loops)
echo "dashboard_export_seconds=$((SECONDS-started))"
DASHBOARD_DIR=$(cd "$DASHBOARD_DIR" && pwd)
# Only a confirmed remote result may suppress retries. Bind the receipt to the destination and both files.
receipt="$DASHBOARD_DIR/.published"
fingerprint=$( { printf '%s\n' "$DASHBOARD_REPO"; sha256sum "$DASHBOARD_DIR/status.json" "$APP_DIR/dashboard/index.html" | cut -d' ' -f1; } | sha256sum )
if [[ -f "$receipt" && "$(<"$receipt")" == "$fingerprint" ]]; then
  echo "dashboard_unchanged"
  exit 0
fi
if [[ -z "$delivery" ]]; then echo "dashboard_plan_missing" >&2; exit 1; fi
if [[ "$delivery" == defer ]]; then
  echo "dashboard_deferred"
  exit 0
fi
acknowledge() {
  printf '%s\n' "$delivery" > "$DASHBOARD_DIR/.delivery.tmp"
  mv -f -- "$DASHBOARD_DIR/.delivery.tmp" "$DASHBOARD_DIR/.delivery.json"
  printf '%s\n' "$fingerprint" > "$receipt.tmp"
  mv -f -- "$receipt.tmp" "$receipt"
}
cp "$APP_DIR/dashboard/index.html" "$DASHBOARD_DIR/index.html"
: > "$DASHBOARD_DIR/.nojekyll"

# Independent fail-closed secret scan before anything is staged.
SECRET_RE='sui''privkey[1][a-z0-9]+|BEGIN [A-Z ]*PRIVATE KEY|gh[pousr]_[A-Za-z0-9_]{20,}|sk-[A-Za-z0-9_-]{20,}|KC-API-'
SECRET_RE="$SECRET_RE"'|(API_KEY|API_SECRET|PASSPHRASE|PRIVATE_KEY)[[:space:]]*[:=]|PRIVATE_KEY|API_SECRET'
if grep -Eq "$SECRET_RE" "$DASHBOARD_DIR/status.json" "$DASHBOARD_DIR/index.html"; then
  echo "dashboard_secret_leak_blocked" >&2; exit 1
fi
# Credential variable names come from the registry naming rule, plus the other secrets.
while IFS= read -r name; do
  [[ "$name" =~ ^[A-Z]+_API_(KEY|SECRET|PASSPHRASE)$ || "$name" == SUI_ARB_TEST_01_PRIVATE_KEY || "$name" == GH_TOKEN || "$name" == GITHUB_TOKEN ]] || continue
  value="${!name:-}"
  if [[ ${#value} -ge 6 ]] && grep -Fq -- "$value" "$DASHBOARD_DIR/status.json" "$DASHBOARD_DIR/index.html"; then
    echo "dashboard_secret_leak_blocked" >&2; exit 1
  fi
done < <(compgen -e)

# A killed push can leave both stale tracking refs and lockfiles. Use a disposable index and
# create a single parentless commit containing exactly the approved public files.
cd "$DASHBOARD_DIR"
repo=$(mktemp -d)
trap 'rm -rf -- "$repo"' EXIT
export GIT_DIR="$repo" GIT_WORK_TREE="$PWD"
git init -q -b main
git remote add origin "$DASHBOARD_REPO"
git add -f -- index.html status.json .nojekyll
tree=$(git write-tree)
export GIT_AUTHOR_NAME=dex-arb-dashboard GIT_AUTHOR_EMAIL=dashboard@localhost
export GIT_COMMITTER_NAME=dex-arb-dashboard GIT_COMMITTER_EMAIL=dashboard@localhost

# Refresh even if a previous push timed out after the remote accepted it. Empty origin is valid.
timeout -k 3 20 git fetch -q --no-tags origin
echo "dashboard_fetch_finished_seconds=$((SECONDS-started))"
tracking=refs/remotes/origin/main
remote=$(git rev-parse --verify -q "$tracking" || true)
legacy="$DASHBOARD_DIR/.git"
record="$DASHBOARD_DIR/.published-commits"
legacy_git() { git --git-dir="$legacy" "$@"; }
known_commit() {
  grep -Fxq -- "$remote" "$record" 2>/dev/null && return 0
  [[ -d "$legacy" ]] || return 1
  local ref
  for ref in "$tracking" refs/heads/main HEAD; do
    legacy_git reflog show --format=%H "$ref" 2>/dev/null | grep -Fx "$remote" >/dev/null && return 0
  done
  return 1
}
sync_legacy() {
  [[ -d "$legacy" ]] || return 0
  # Fetch objects first so a concurrent, unconfirmed push cannot become trusted tracking.
  if timeout -k 3 20 git --git-dir="$legacy" fetch -q --no-tags --refmap= origin main &&
     [[ "$(legacy_git rev-parse FETCH_HEAD)" == "$1" ]] &&
     legacy_git update-ref "$tracking" "$1"; then
    return 0
  fi
  echo "WARNING dashboard_legacy_tracking_sync_failed" >&2
}
if [[ -n "$remote" ]]; then
  tracked=''
  if [[ -d "$legacy" ]]; then tracked=$(legacy_git rev-parse --verify -q "$tracking" || true); fi
  if [[ "$remote" != "$tracked" ]]; then
    if [[ ! -d "$legacy" && ! -e "$record" ]] || known_commit; then
      echo "dashboard_tracking_adopted $remote"
    else
      echo "dashboard_remote_unknown $remote" >&2
      exit 1
    fi
  fi
  grep -Fxq -- "$remote" "$record" 2>/dev/null || echo "$remote" >> "$record"
  if [[ "$(git rev-parse "$remote^{tree}")" == "$tree" ]]; then
    sync_legacy "$remote"
    acknowledge
    echo "dashboard_unchanged"
    exit 0
  fi
fi
rm -f -- "$receipt"
commit=$(git commit-tree "$tree" -m dashboard)
echo "$commit" >> "$record"
timeout -k 3 25 git push -q --force-with-lease="refs/heads/main:$remote" origin "$commit:refs/heads/main"
sync_legacy "$commit"
acknowledge
echo "dashboard_published $(git rev-parse --short "$commit") total_seconds=$((SECONDS-started))"
