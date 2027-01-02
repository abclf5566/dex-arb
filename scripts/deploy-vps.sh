#!/usr/bin/env bash
# Thin local driver. Decisions live in src/ops/deployPlan.ts, remote steps in src/ops/deployRemote.ts.
set -euo pipefail
here=$(cd "$(dirname "$0")/.." && pwd)
if [[ ${BASH_SOURCE[0]} == "$0" ]]; then
    node "$here/src/cli/cliInvoked.ts" "$@"
fi

host=${VPS_SSH_HOST:-grok-arb-2gb}
root=${VPS_APP_ROOT:-/opt/dex-arb}
service=${VPS_SERVICE:-dex-arb-watch.service}
mode=deploy
dry=
force=
ref=
die() { echo "$*" >&2; exit 1; }
[[ $host =~ ^[a-zA-Z0-9._@-]+$ && $host != -* ]] || die "Invalid VPS_SSH_HOST"
case ${1:-} in
    --prepare-only) mode=prepare; shift ;;
    --status) mode=status; shift ;;
    --rollback) mode=rollback; shift ;;
esac
for arg in "$@"; do
    if [[ $mode == deploy && ! $dry && ( $arg == --dry-run || $arg == --dry-run-local ) ]]; then dry=$arg
    elif [[ $mode == rollback && $arg == --force ]]; then force=" ROLLBACK_FORCE=1"
    elif [[ $mode != status && ! $ref && $arg != -* && $arg ]]; then ref=$arg
    else die "Invalid arguments"; fi
done
[[ $root =~ ^/[a-zA-Z0-9_/.-]+$ && $root != *..* && $service =~ ^[a-zA-Z0-9_.@-]+\.service$ ]] || die "Invalid destination"
if [[ $ref ]]; then [[ $ref =~ ^[0-9a-f]{7,40}$ ]] || die "Invalid release"; fi
settings="VPS_APP_ROOT=$root VPS_SERVICE=$service$force"
for name in IDLE_TIMEOUT_SEC IDLE_QUIET_SEC IDLE_TICK_MAX_AGE_SEC VERIFY_TIMEOUT_SEC VERIFY_ROUNDS VERIFY_MODE \
    EXPECTED_SCANNED DASHBOARD_TIMEOUT_SEC DEPLOY_ALLOW_PARKED; do
    value=${!name:-}
    [[ $value =~ ^[a-z0-9,:=-]*$ ]] || die "Invalid $name"
    if [[ $value ]]; then settings+=" $name=$value"; fi
done

if [[ $mode == status ]]; then
    exec ssh "$host" "readlink -f '$root/current' || true; ls -1t '$root/releases'; systemctl status --no-pager '$service' || true; journalctl -u '$service' --no-pager -g watch_tick -n 1 || true"
fi

work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
bundle=$work/bundle
mkdir -p "$bundle/helper/scripts" "$bundle/helper/src/ops" "$bundle/helper/src/core"
echo '{"type":"module"}' >"$bundle/helper/package.json"
for file in scripts/deploy-remote.ts src/ops/deployRemote.ts src/ops/deployReuse.ts src/ops/deployHost.ts src/ops/deployPlan.ts src/ops/deployStage.ts src/core/corridors.ts src/core/ledger.ts src/core/dashboardEvent.ts; do
    cp "$here/$file" "$bundle/helper/$file"
done
mkdir -p "$bundle/helper/config/corridors"
cp "$here"/config/corridors/*.json "$bundle/helper/config/corridors/"
(cd "$bundle/helper" && node --input-type=module -e 'import { expectedScanned } from "./src/ops/deployStage.ts"; console.log(JSON.stringify(expectedScanned))') >"$bundle/expected-scanned.json"

if [[ $mode != rollback ]]; then
    git diff --quiet && git diff --cached --quiet || die "Dirty tracked tree. Commit or restore changes first."
    FULL_SHA=$(git rev-parse --verify "${ref:-HEAD}^{commit}")
    [[ $FULL_SHA == "$(git rev-parse HEAD)" ]] || die "Check out the target commit first"
    git fetch -q origin master
    [[ $FULL_SHA == "$(git rev-parse origin/master)" ]] || die "$FULL_SHA is not origin/master"
    ref=$(git rev-parse --short=7 "$FULL_SHA")
    npm run rollout -- local-checks --proof "$bundle/CHECK_PROOF.json" || die "npm run check failed"
    if [[ $dry ]]; then
        cat <<PLAN
git archive --format=tar.gz $FULL_SHA | ssh $host
Extract into $root/releases/$ref, verify every file against its sha256, write RELEASE_SHA and CHECK_PROOF.json
Write REPLAY_HISTORY.json and link shared/node_modules/<package-lock.json sha256>, installing with npm ci --omit=dev on cache miss
Smoke-import entry points (no full check on the VPS)
Link $root/shared/config/{wallets.json,rules.json,bot.config.json}, $root/shared/ledger and $root/shared/.env into release
Wait for idle (no open tradeId, no recent scan_deferred_active_trade, a fresh watch_tick with activeSlots 0 per corridor), abort on timeout
Point $root/previous at the old release, atomically swap $root/current, restart $service
Verify PID, ActiveState, NRestarts, cwd, 3+ healthy watch_tick rounds per corridor and the dashboard service
On failure automatic rollback, leaving $root/previous on the failed release
Keep newest N (config/retained-releases.json), current, previous and dependencies. Report retained count.
Then check the public dashboard commit (warning only)
Default EXPECTED_SCANNED: $(tr -d ' \n' <"$bundle/expected-scanned.json")
Settings: $settings
PLAN
        if [[ $dry == --dry-run ]]; then
            node --no-warnings "$here/scripts/deploy-inspect.ts" >"$work/inspect.mjs"
            ssh "$host" "env $settings node --input-type=module -" <"$work/inspect.mjs"
        fi
        exit 0
    fi
    echo "$FULL_SHA" >"$bundle/sha"
    node --input-type=module - "$here" "$FULL_SHA" "$bundle/REPLAY_HISTORY.json" <<'JS'
import { writeFileSync } from 'node:fs'
import { pathToFileURL } from 'node:url'
const [, , here, sha, out] = process.argv
const { replayHistory } = await import(pathToFileURL(here + '/src/core/replayHistory.ts'))
writeFileSync(out, JSON.stringify(replayHistory(process.cwd()).stamp(sha)))
JS
    git archive --format=tar.gz -o "$bundle/release.tgz" "$FULL_SHA"
    mkdir "$work/tree"
    tar -xzf "$bundle/release.tgz" -C "$work/tree"
    (cd "$work/tree" && find . -type f -print0 | xargs -0 sha256sum) >"$bundle/manifest.sha256"
fi

# Every interpolated value is validated above, so none needs quoting.
remote="set -euo pipefail
exec 9>$root/.deploy.lock
flock -n 9
dir=\$(mktemp -d)
trap \"rm -rf \$dir\" EXIT
tar -xf - -C \$dir
env $settings node \$dir/helper/scripts/deploy-remote.ts $mode ${ref:--} \$dir </dev/null"
tar -cf - -C "$bundle" . | ssh "$host" "bash -c '$remote'"
