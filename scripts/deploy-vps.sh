#!/usr/bin/env bash
set -euo pipefail

host=${VPS_SSH_HOST:-lightsail-kucoin-tokyo}
root=${VPS_APP_ROOT:-/opt/dex-arb}
service=${VPS_SERVICE:-dex-arb-watch.service}
timeout=${HEARTBEAT_TIMEOUT_SEC:-45}
mode=deploy
dry=false
ref=
die() { echo "$*" >&2; exit 1; }
[[ $host =~ ^[a-zA-Z0-9._@-]+$ && $host != -* ]] || die "Invalid VPS_SSH_HOST"
case ${1:-} in
    --status) mode=status; shift ;;
    --rollback) mode=rollback; shift ;;
esac
for arg in "$@"; do
    if [[ $mode == deploy && $arg == --dry-run ]]; then dry=true
    elif [[ $mode != status && ! $ref && $arg != -* && $arg ]]; then ref=$arg
    else die "Invalid arguments"; fi
done
[[ $root =~ ^/[a-zA-Z0-9_/.-]+$ && $root != *..* && $service =~ ^[a-zA-Z0-9_.@-]+\.service$ ]] || die "Invalid destination"
[[ $timeout =~ ^[1-9][0-9]*$ ]] || die "Invalid timeout"
if [[ $mode == rollback && $ref ]]; then
    [[ $ref =~ ^[0-9a-f]{4,64}$ ]] || die "Invalid release"
fi

check_revision() (
    if [[ $FULL_SHA != "$(git rev-parse HEAD)" ]]; then
        tmp=$(mktemp -d) || exit 1
        git worktree add --detach "$tmp" "$FULL_SHA" || { rmdir "$tmp"; exit 1; }
        trap 'git worktree remove --force "$tmp"' EXIT
        cd "$tmp" || exit 1
        npm ci || exit 1
    fi
    npm run check
)

if [[ $mode == deploy ]]; then
    git diff --quiet && git diff --cached --quiet || die "Dirty tracked tree. Commit or restore changes first."
    FULL_SHA=$(git rev-parse --verify "${ref:-HEAD}^{commit}")
    ref=$(git rev-parse --short "$FULL_SHA")
    check_revision || die "npm run check failed"
    if $dry; then
        cat <<PLAN
git archive --format=tar.gz $FULL_SHA | ssh $host
Extract into $root/releases/$ref and run npm ci --omit=dev
Link $root/shared/config/{wallets.json,rules.json,bot.config.json}, $root/shared/ledger and $root/shared/.env into release
Sync $service and atomically swap $root/current
systemctl restart $service
Check active status and fresh watch_tick within ${timeout}s, automatic rollback on failure
PLAN
        exit 0
    fi
fi

remote_main() {
    set -euo pipefail
    root=$1 service=$2 timeout=$3 mode=$4 ref=${5:-}
    releases=$root/releases
    current=$root/current
    if [[ $mode == status ]]; then
        readlink -f "$current" || true
        ls -1t "$releases"
        systemctl status --no-pager "$service" || true
        journalctl -u "$service" --no-pager -g watch_tick -n 1 || true
        return
    fi
    mkdir -p "$releases"
    exec 9>"$root/.deploy.lock"
    flock -n 9
    shared=$root/shared
    for path in "$shared/.env" "$shared/config/wallets.json"; do
        if [[ ! -f $path || -L $path || $(stat -c %a "$path") != 600 ]]; then
            echo "$path must be a regular non-symlink file with mode 600" >&2
            exit 1
        fi
    done
    for path in "$shared/config/rules.json" "$shared/config/bot.config.json"; do
        [[ -f $path ]] || { echo "Missing shared file: $path" >&2; exit 1; }
    done
    [[ -d $shared/ledger ]] || { echo "Missing directory: $shared/ledger" >&2; exit 1; }
    prev=$(readlink -e "$current" || true)
    stage=$(mktemp -d "$root/.stage.XXXXXXXX")
    trap 'rm -rf "$stage"' EXIT
    if [[ $mode == deploy ]]; then
        target=$releases/$ref
        mkdir "$stage/app"
        tar -xzf - -C "$stage/app"
        [[ ! -e $target ]] || { echo "Release exists. Use --rollback $ref" >&2; exit 1; }
        (cd "$stage/app" && npm ci --omit=dev)
        app=$stage/app
        mkdir -p "$app/src/bots/executor"
        rm -f "$app/config/wallets.json" "$app/config/rules.json" "$app/src/bots/executor/bot.config.json"
        ln -sfn "$shared/config/wallets.json" "$app/config/wallets.json"
        ln -sfn "$shared/config/rules.json" "$app/config/rules.json"
        ln -sfn "$shared/config/bot.config.json" "$app/src/bots/executor/bot.config.json"
        rm -rf "$app/ledger" "$app/.env"
        ln -sfn "$shared/ledger" "$app/ledger"
        ln -sfn "$shared/.env" "$app/.env"
        for path in "$app/config/chains.json" "$app/config/roadmap.json"; do
            [[ -f $path ]] || { echo "Missing release file: $path" >&2; exit 1; }
        done
        mv -T "$stage/app" "$target"
    elif [[ $ref ]]; then
        target=$releases/$ref
        if [[ ! -d $target ]]; then
            matches=()
            for dir in "$releases"/*; do
                sha=${dir##*/}
                if [[ $ref == "$sha"* || $sha == "$ref"* ]]; then matches+=("$dir"); fi
            done
            [[ ${#matches[@]} == 1 ]]
            target=${matches[0]}
        fi
    else
        target=$(readlink -e "$root/previous" || true)
        if [[ ! $target || $target == "$prev" ]]; then
            target=$(ls -1dt "$releases"/* | awk -v skip="$prev" '$0!=skip && !found {print; found=1}')
        fi
    fi
    [[ -d $target && ! -L $target && $target == "$releases/"* && $target != "$prev" ]]
    swap() {
        ln -s "$1" "$stage/link" && mv -Tf "$stage/link" "$2"
    }
    unit=/etc/systemd/system/$service
    sed "s|/opt/dex-arb|$root|g" "$target/deploy/dex-arb-watch.service" >"$stage/unit"
    if ! cmp -s "$stage/unit" "$unit"; then
        if [[ -f $unit ]]; then cp "$unit" "$stage/old"; fi
        sudo install -m 644 "$stage/unit" "$unit"
        sudo systemctl daemon-reload
    fi
    sudo systemctl enable "$service"
    healthy() {
        sudo systemctl restart "$service" || return 1
        local end=$((SECONDS+timeout)) invocation
        while (( SECONDS < end )); do
            invocation=$(systemctl show -p InvocationID --value "$service") || return 1
            if [[ $invocation ]] && systemctl is-active --quiet "$service" &&
                journalctl --no-pager "_SYSTEMD_INVOCATION_ID=$invocation" -g '"event":"watch_tick"' -n 1 -o cat |
                    grep -F '"event":"watch_tick"' | grep -Fv '"ready":false' >/dev/null; then
                return 0
            fi
            sleep 1
        done
        return 1
    }
    swap "$target" "$current"
    if healthy; then
        if [[ $prev ]]; then swap "$prev" "$root/previous"; fi
        echo "Active $target"
    else
        echo "Heartbeat failed, automatic rollback" >&2
        if [[ $prev ]]; then
            swap "$prev" "$current"
            if [[ -f $stage/old ]]; then
                sudo install -m 644 "$stage/old" "$unit"
                sudo systemctl daemon-reload
            fi
            sudo systemctl restart "$service"
        else
            sudo systemctl stop "$service"
            rm -f "$current"
        fi
        exit 1
    fi
}

# Quote the script for the remote login shell, leaving stdin for the archive.
program="$(declare -f remote_main)
remote_main \"\$@\""
quoted=$(printf '%s' "$program" | sed "s/'/'\\\\''/g")
command="bash -c '$quoted' bash '$root' '$service' '$timeout' '$mode' '$ref'"
if [[ $mode == deploy ]]; then
    git archive --format=tar.gz "$FULL_SHA" | ssh "$host" "$command"
else
    ssh "$host" "$command"
fi
