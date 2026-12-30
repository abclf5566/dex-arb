#!/usr/bin/env bash
# Publish the static dashboard (index.html + status.json) to the public Pages repo. Read-only against trading state.
set -euo pipefail

DASHBOARD_DIR="${DASHBOARD_DIR:-/opt/dex-arb/shared/dashboard-pages}"
DASHBOARD_REPO="${DASHBOARD_REPO:-}"
DASHBOARD_SSH_KEY="${DASHBOARD_SSH_KEY:-/opt/dex-arb/shared/dashboard_deploy_key}"
APP_DIR="${APP_DIR:-/opt/dex-arb/current}"
LEDGER_DIR="/opt/dex-arb/shared/ledger"

[[ -n "$DASHBOARD_REPO" ]] || { echo "dashboard_repo_missing" >&2; exit 1; }
[[ -r "$DASHBOARD_SSH_KEY" ]] || { echo "dashboard_deploy_key_missing" >&2; exit 1; }
export GIT_SSH_COMMAND="ssh -i $DASHBOARD_SSH_KEY -o IdentitiesOnly=yes -o StrictHostKeyChecking=accept-new"

if [[ ! -d "$DASHBOARD_DIR/.git" ]]; then
  mkdir -p "$DASHBOARD_DIR"
  git -C "$DASHBOARD_DIR" init -q -b main
  git -C "$DASHBOARD_DIR" remote add origin "$DASHBOARD_REPO"
  git -C "$DASHBOARD_DIR" fetch -q origin main && git -C "$DASHBOARD_DIR" reset -q --hard origin/main || true
fi
git -C "$DASHBOARD_DIR" remote set-url origin "$DASHBOARD_REPO"

node "$APP_DIR/scripts/export-dashboard.ts" --out "$DASHBOARD_DIR/status.json" --ledger-dir "$LEDGER_DIR" \
  --live-balances --service dex-arb-watch.service --include-closed-loops
cp "$APP_DIR/dashboard/index.html" "$DASHBOARD_DIR/index.html"
touch "$DASHBOARD_DIR/.nojekyll"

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

cd "$DASHBOARD_DIR"
git add -- index.html status.json .nojekyll
if git diff --cached --quiet; then echo "dashboard_unchanged"; exit 0; fi
export GIT_AUTHOR_NAME=dex-arb-dashboard GIT_AUTHOR_EMAIL=dashboard@localhost
export GIT_COMMITTER_NAME=dex-arb-dashboard GIT_COMMITTER_EMAIL=dashboard@localhost
if git rev-parse -q --verify HEAD >/dev/null; then
  git commit -q --amend --no-edit
  git push -q --force-with-lease origin main
else
  git commit -q -m "dashboard"
  git push -q origin main
fi
echo "dashboard_published $(git rev-parse --short HEAD)"
