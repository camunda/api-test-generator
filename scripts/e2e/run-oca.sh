#!/usr/bin/env bash
# End-to-end driver for the camunda-oca generated suites:
#   1. generate   — positive (lifecycle) + request-validation (negatives)
#   2. run         — Playwright: positive suite + each request-validation profile
#   3. curl-compare — independent curl oracle over the request-validation profiles
#                     (compares expected vs Playwright vs curl STATUS; prints the
#                      curl response body on mismatch)
#   4. end-of-run   — the operations in configs/<config>/end-of-run.json, whose
#                     tests change the shared cluster (#843): exporting
#                     pause/resume, then a runtime backup, RECOVERING mode, and
#                     the cluster-mode and restore tests. They are left out of
#                     steps 2–3 whatever STEPS says, and run only here, last,
#                     even when an earlier step failed (not after an interrupt).
#                     Nothing talks to the cluster after this step, and it
#                     leaves the cluster in recovery mode: recreate the stack
#                     before another run. Not in the default STEPS; CI sets it.
#
# OCA (Camunda 8 REST API) uses HTTP Basic auth by default (demo/demo) for the
# request-validation suite. The positive suite's vendored support module only
# attaches auth when BEARER_TOKEN is set (and only as a Bearer header — it does
# not do Basic), so the positive run is unauthenticated unless you export
# BEARER_TOKEN and your cluster accepts it.
#
# Prereqs: a Camunda 8 cluster reachable at CORE_URL (default http://localhost:8080).
#
# Env overrides (all optional):
#   CORE_URL=http://localhost:8080   CONFIG=camunda-oca
#   OCA_USER=demo  OCA_PASS=demo      (Basic auth; empty → unauthenticated)
#   BEARER_TOKEN=…                    (used by the positive suite if set)
#   CLUSTER_ADMIN_BASIC_AUTH_USER=cluster-operator  CLUSTER_ADMIN_BASIC_AUTH_PASSWORD=cluster-secret
#                                     (cluster-admin chain for /cluster/v2/*; empty → none)
#   RV_PROFILES="unsecured"           STEPS="generate run curl"  SKIP_POSITIVE=1
#   (add end-of-run to STEPS to test the end-of-run operations; CI does. It leaves
#    the cluster in recovery mode, so recreate the stack before the next run.)
#   E2E_SOFT=1  (don't exit non-zero when the curl oracle finds mismatches)
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
cd "$REPO_ROOT"

CONFIG="${CONFIG:-camunda-oca}"
CORE_URL="${CORE_URL:-http://localhost:8080}"
OCA_USER="${OCA_USER:-demo}"
OCA_PASS="${OCA_PASS:-demo}"
RV_PROFILES="${RV_PROFILES:-unsecured}"
STEPS="${STEPS:-generate run curl}"
RV_DIR="generated/${CONFIG}/request-validation"
OUT="test-results/e2e-${CONFIG}"; mkdir -p "$OUT"
# Reporter env vars (PLAYWRIGHT_*_OUTPUT_FILE/_DIR) are resolved by Playwright
# relative to the config's own directory, not cwd — so every path handed to
# them below must be absolute or the reports land outside $OUT and dodge the
# artifact upload + summarize step.
ABS_OUT="$(cd "$OUT" && pwd)"

step() { case " $STEPS " in *" $1 "*) return 0;; *) return 1;; esac; }

# End-of-run operations (#843): their tests change the cluster every other
# test shares, so they are kept out of the normal runs below and run in
# end_of_run() instead. scripts/e2e/end-of-run-ops.ts turns the list into
# Playwright --grep patterns (the regression invariants check the same
# patterns). Positive suite: both groups are held back. Negative suite: only
# the `recovering` group (the pause/resume exporting checks only send invalid
# requests, so they stay in the normal run).
EOR_OPS="scripts/e2e/end-of-run-ops.ts"
EOR_CONFIG_DIR="configs/$CONFIG"
POS_EXCLUDE=""; RV_EXCLUDE=""; RECOVERING_OPS_CSV=""
if [ -f "$EOR_CONFIG_DIR/end-of-run.json" ]; then
  POS_EXCLUDE="$(node "$EOR_OPS" "$EOR_CONFIG_DIR" pattern processing recovering)"
  RV_EXCLUDE="$(node "$EOR_OPS" "$EOR_CONFIG_DIR" pattern recovering)"
  RECOVERING_OPS_CSV="$(node "$EOR_OPS" "$EOR_CONFIG_DIR" list recovering | paste -sd, -)"
fi

# Admin header for curl, mirroring the suite's authHeaders() precedence: Basic
# when both creds are set, else Bearer when BEARER_TOKEN is set, else none. This
# keeps curl-compare's requests identical to what Playwright sends (otherwise a
# BEARER_TOKEN-only run would have Playwright authenticate while curl doesn't →
# false mismatches). `tr -d '\n'`: base64 wraps at 76 cols on macOS/BSD.
b64() { printf '%s:%s' "$1" "$2" | base64 | tr -d '\n'; }
ADMIN_HEADER=""
if [ -n "$OCA_USER" ] && [ -n "$OCA_PASS" ]; then
  ADMIN_HEADER="Authorization: Basic $(b64 "$OCA_USER" "$OCA_PASS")"
elif [ -n "${BEARER_TOKEN:-}" ]; then
  ADMIN_HEADER="Authorization: Bearer ${BEARER_TOKEN}"
fi
# Deny-probe Basic header for rbac (403) scenarios. Defaults match the suite's
# env.ts denyProbeCredentials so curl-compare re-issues deny tests as the probe
# user; without it those tests would be re-issued unauthenticated (false 401s).
# `-` (not `:-`): default only when UNSET, so an explicit empty override stays
# empty → no header → curl_compare cleanly skips deny scenarios. Build the header
# only when both are non-empty (mirrors the admin Basic-auth handling above).
DENY_USER="${RBAC_DENY_PROBE_USER-rbac-deny-probe}"
DENY_PASS="${RBAC_DENY_PROBE_PASSWORD-rbac-deny-probe-pw}"
DENY_HEADER=""
if [ -n "$DENY_USER" ] && [ -n "$DENY_PASS" ]; then
  DENY_HEADER="Authorization: Basic $(b64 "$DENY_USER" "$DENY_PASS")"
fi
# Cluster-admin credentials for the /cluster/v2/* operations (#544): a separate
# Basic chain that rejects the regular demo user. Defaults match the user
# docker/docker-compose.yml provisions (CAMUNDA_SECURITY_CLUSTERADMIN_BASIC_USERS_0_*);
# keep the two in sync. `-` (not `:-`): an explicit empty override stays empty,
# so the suites send no cluster-admin header and curl-compare skips those
# scenarios. Both suites read the pair (positive: authHeaders({ clusterAdmin:
# true }); request-validation: clusterAdminAuthHeaders()), and the header below
# mirrors their precedence for curl-compare.
CLUSTER_ADMIN_USER="${CLUSTER_ADMIN_BASIC_AUTH_USER-cluster-operator}"
CLUSTER_ADMIN_PASS="${CLUSTER_ADMIN_BASIC_AUTH_PASSWORD-cluster-secret}"
CLUSTER_ADMIN_HEADER=""
CLUSTER_ADMIN_ENV=()
if [ -n "$CLUSTER_ADMIN_USER" ] && [ -n "$CLUSTER_ADMIN_PASS" ]; then
  CLUSTER_ADMIN_HEADER="Authorization: Basic $(b64 "$CLUSTER_ADMIN_USER" "$CLUSTER_ADMIN_PASS")"
  CLUSTER_ADMIN_ENV=(CLUSTER_ADMIN_BASIC_AUTH_USER="$CLUSTER_ADMIN_USER" CLUSTER_ADMIN_BASIC_AUTH_PASSWORD="$CLUSTER_ADMIN_PASS")
fi

echo "▶ config=$CONFIG  api=$CORE_URL  steps='$STEPS'  rv-profiles='$RV_PROFILES'  auth=$([ -n "$ADMIN_HEADER" ] && echo yes || echo no)"

# request-validation Playwright run, per profile. The generated config
# already declares list+json+html+junit reporters (see
# request-validation/templates/playwright.config.ts) — redirect their outputs
# via env vars instead of `--reporter=json`, which would override that whole
# list and silently drop the html/junit reports.
run_rv() { # profile [report-suffix]   (suffix set → the end-of-run pass, see end_of_run)
  local p="$1" sfx="${2:-}" cfg="$RV_DIR/$1/playwright.config.ts"
  [ -f "$cfg" ] || { echo "  ⚠ profile '$p' not generated — skipping"; return; }
  # The normal pass leaves out the end-of-run operations; the end-of-run pass
  # (suffix set) runs only them, with one worker and no fixture provisioning
  # (the cluster is in RECOVERING mode there, where deploying fixtures fails).
  local sel=() extra=()
  if [ -n "$sfx" ]; then
    sel=(--grep "$RV_EXCLUDE" --workers=1)
    extra=(RV_SKIP_FIXTURE_PROVISIONING=1)
  elif [ -n "$RV_EXCLUDE" ]; then
    sel=(--grep-invert "$RV_EXCLUDE")
  fi
  # Set the Basic-auth env only when BOTH user and password are present — the
  # suite's authHeaders() ignores a partial credential (and warns), so exporting
  # just one would silently run unauthenticated. (`${arr[@]+…}` keeps this safe
  # under `set -u` with an empty array on bash 3.2.)
  local basic=()
  if [ -n "$OCA_USER" ] && [ -n "$OCA_PASS" ]; then
    basic=(CAMUNDA_BASIC_AUTH_USER="$OCA_USER" CAMUNDA_BASIC_AUTH_PASSWORD="$OCA_PASS")
  fi
  # Playwright is the GATE: a non-zero exit (any spec assertion failed) sets
  # PW_FAIL, which fails the script at the end (see bottom) unless E2E_SOFT=1.
  # Capture stderr to a per-profile log (kept alongside the reports) rather
  # than discarding it — per-test failures go to stdout via the `list`
  # reporter, but a crash before reporting (config/runtime error) only
  # surfaces on stderr.
  local pw_err="$ABS_OUT/pw-$p$sfx.stderr.log"
  # RV_FIXTURE_ENV_FILE: global-setup.ts's runtime-key provisioning sets
  # RV_FIXTURE_* env vars only inside this Playwright/Node process — that
  # never propagates to curl_compare.py, spawned as a separate child process
  # of THIS script after Playwright exits. Have global-setup.ts write what it
  # discovered here; load_rv_fixture_env (called from the main loop, for
  # every invocation that touches this profile — not just this one) sources
  # it back so curl_compare.py inherits the same real values.
  local rv_fixture_env_file="$ABS_OUT/rv-fixtures-$p.env"
  # The end-of-run pass provisions nothing, so it keeps the normal pass's file.
  [ -n "$sfx" ] || rm -f "$rv_fixture_env_file"
  if env CORE_APPLICATION_URL="$CORE_URL" RV_PROFILE="$p" CONFIG="$CONFIG" \
    RV_FIXTURE_ENV_FILE="$rv_fixture_env_file" \
    ${basic[@]+"${basic[@]}"} \
    ${CLUSTER_ADMIN_ENV[@]+"${CLUSTER_ADMIN_ENV[@]}"} \
    ${extra[@]+"${extra[@]}"} \
    PLAYWRIGHT_JSON_OUTPUT_FILE="$ABS_OUT/pw-$p$sfx.json" \
    PLAYWRIGHT_HTML_OUTPUT_DIR="$ABS_OUT/pw-$p$sfx" \
    PLAYWRIGHT_JUNIT_OUTPUT_FILE="$ABS_OUT/pw-$p$sfx.junit.xml" \
    npx playwright test -c "$cfg" ${sel[@]+"${sel[@]}"} 2>"$pw_err"; then
    echo "  ✓ Playwright passed: $p$sfx"
  else
    PW_FAIL=1
    echo "  ✗ Playwright reported test failures in profile '$p$sfx'"
    if [ -s "$pw_err" ]; then
      echo "  ── playwright stderr (tail) ──────────────"
      tail -n 30 "$pw_err" | sed 's/^/    /'
    fi
  fi
}

# Clears any RV_FIXTURE_* this shell has (inherited from a prior profile's
# iteration, or a stale export left in the environment) and sources this
# profile's persisted fixture env file, if one exists — regardless of
# whether run_rv() just regenerated it in THIS invocation or it's left over
# from an earlier one. Called unconditionally per profile, not from inside
# run_rv(): `STEPS=curl` alone (the documented re-curl-only flow, see
# README.md) never calls run_rv at all, so without this living outside that
# function, curl_compare.py would never see the real discovered keys and
# would replay every fixture-substituted request with the filler instead,
# reintroducing the false 404s this whole mechanism exists to fix (#614's
# review discussion).
load_rv_fixture_env() { # profile
  local p="$1" rv_fixture_env_file="$ABS_OUT/rv-fixtures-$1.env"
  while IFS= read -r v; do unset "$v"; done < <(compgen -v RV_FIXTURE_ || true)
  if [ -f "$rv_fixture_env_file" ]; then
    # shellcheck disable=SC1090
    source "$rv_fixture_env_file"
  elif step curl && ! step run; then
    echo "  ⚠ no persisted fixture env for profile '$p' (run with STEPS including 'run' first) — curl-compare will use filler values for fixture-substituted requests"
  fi
}

# ============ 4. END OF RUN (#843) — runs from the EXIT trap ============
# The operations in configs/<config>/end-of-run.json change the cluster the
# whole suite shares, so they run here, after every other suite, and nothing
# talks to the cluster after this step. In order:
#   a. `processing` group (exporting pause/resume): positive tests one
#      operation at a time, in list order, so a pause is always followed by
#      its resume;
#   b. a runtime backup, then RECOVERING mode, waiting until every partition
#      reports `recovering`;
#   c. the `recovering` group's negative tests (one worker, no fixtures);
#   d. its positive tests one operation at a time, in list order. A
#      `restore: true` operation restores the backup (POS_FIXTURE_RESTORE_BACKUP_ID),
#      which returns the cluster to PROCESSING; the next one first waits for
#      that, takes a fresh backup and enters RECOVERING again. Only the first
#      restore on a cluster completes (the second is accepted but leaves the
#      cluster in recovery), so the list puts the last restore last of all.
# Each pass writes its own reports, merged into pw-positive.* / pw-<profile>.*
# so the CI summary and the artifact see one report per suite.
# Runs from the EXIT trap, so an earlier failure (set -e) still gets here.
END_OF_RUN_DONE=""
MERGE_REPORT="scripts/e2e/merge-playwright-report.py"

admin_curl() { # curl args… — the admin credentials the suites use
  # Bound each request: a server that accepts the connection but never
  # answers would otherwise block the polling loops below (their deadlines
  # are only checked between requests) and the EXIT trap, until the CI job
  # times out. The per-phase deadlines stay the overall limit.
  local bound=(--connect-timeout 5 --max-time 30)
  if [ -n "$ADMIN_HEADER" ]; then curl -sS "${bound[@]}" -H "$ADMIN_HEADER" "$@"; else curl -sS "${bound[@]}" "$@"; fi
}

partition_states() { # sorted distinct partition states, e.g. "recovering"
  admin_curl "$CORE_URL/v2/topology" 2>/dev/null | python3 -I -c '
import json, sys
try:
    d = json.load(sys.stdin)
    print(",".join(sorted({p["state"] for b in d.get("brokers", []) for p in b.get("partitions", [])})))
except Exception:
    print("")'
}

wait_partitions() { # state timeout-seconds
  local want="$1" deadline=$((SECONDS + $2)) s=""
  while [ "$SECONDS" -lt "$deadline" ]; do
    s="$(partition_states)"
    [ "$s" = "$want" ] && { echo "  ✓ every partition reports $want"; return 0; }
    sleep 2
  done
  echo "  ✗ partitions did not all report '$want' within $2s (last: '${s:-unreadable}')"
  return 1
}

take_backup() { # prints the new backup id; non-zero on failure
  # A backup id must be higher than every existing one (409 otherwise).
  local id
  id="$(admin_curl "$CORE_URL/v2/backups/runtime" 2>/dev/null | python3 -I -c '
import json, sys, time
try:
    ids = [int(b["backupId"]) for b in json.load(sys.stdin)]
except Exception:
    ids = []
print(max(ids) + 1 if ids else int(time.time()))')"
  local code
  code="$(admin_curl -o /dev/null -w '%{http_code}' -X POST -H 'Content-Type: application/json' \
    -d "{\"backupId\": $id}" "$CORE_URL/v2/backups/runtime")"
  [ "$code" = 202 ] || { echo "  ✗ backup $id: POST /v2/backups/runtime returned $code" >&2; return 1; }
  local deadline=$((SECONDS + 120)) state=""
  while [ "$SECONDS" -lt "$deadline" ]; do
    state="$(admin_curl "$CORE_URL/v2/backups/runtime/$id" 2>/dev/null | python3 -I -c '
import json, sys
try:
    print(json.load(sys.stdin).get("state", ""))
except Exception:
    print("")')"
    case "$state" in
      COMPLETED) echo "$id"; return 0 ;;
      FAILED|INCOMPLETE) echo "  ✗ backup $id ended $state" >&2; return 1 ;;
    esac
    sleep 2
  done
  echo "  ✗ backup $id not COMPLETED within 120s (last: '${state:-none}')" >&2
  return 1
}

enter_recovering() {
  # A 409 right after a previous change means it is still settling: retry.
  local deadline=$((SECONDS + 60)) code=""
  while [ "$SECONDS" -lt "$deadline" ]; do
    code="$(admin_curl -o /dev/null -w '%{http_code}' -X PATCH "$CORE_URL/v2/mode?mode=RECOVERING")"
    [ "$code" = 200 ] && break
    [ "$code" = 409 ] || { echo "  ✗ PATCH /v2/mode?mode=RECOVERING returned $code"; return 1; }
    sleep 3
  done
  [ "$code" = 200 ] || { echo "  ✗ PATCH /v2/mode?mode=RECOVERING still 409 after 60s"; return 1; }
  wait_partitions recovering 120
}

merge_into() { # base delta — fold an end-of-run report into the suite's report
  if [ ! -f "$2" ]; then
    echo "  ⚠ $(basename "$2") was not written; its tests are missing from $(basename "$1")" >&2
    PW_FAIL=1
    return
  fi
  # No base report (the normal pass crashed before writing it, the case the
  # EXIT trap exists for): the end-of-run report becomes the suite's report,
  # so its results still reach the summary and the artifact.
  if [ ! -f "$1" ]; then
    mv "$2" "$1"
    echo "  ⚠ $(basename "$1") was missing; it now holds only the end-of-run results" >&2
    return
  fi
  # Delete the end-of-run report only once it is merged; on failure keep it
  # next to the base so its results are still in the artifact.
  if python3 "$MERGE_REPORT" "$1" "$2"; then
    rm -f "$2"
  else
    echo "  ⚠ could not merge $(basename "$2") into $(basename "$1"); kept it as a separate report" >&2
    PW_FAIL=1
  fi
}

profile_has_recovering_tests() { # profile — whether its suite has tests of the `recovering` operations
  local ops_re
  ops_re="$(printf '%s' "$RECOVERING_OPS_CSV" | tr ',' '|')"
  grep -qsE "operationId: '(${ops_re})'" "$RV_DIR/$1"/*.spec.ts
}

run_positive_op() { # operationId [extra env…]
  local op="$1"; shift
  local base="$ABS_OUT/pw-positive" sfx="-end-$op"
  local env_list=(
    API_BASE_URL="${CORE_URL}/v2" API_ROOT_URL="$CORE_URL" CONFIG="$CONFIG"
    PLAYWRIGHT_HTML_REPORT="$base$sfx"
    PLAYWRIGHT_JSON_OUTPUT_FILE="$base$sfx.json"
    PLAYWRIGHT_JUNIT_OUTPUT_FILE="$base$sfx.junit.xml"
  )
  if [ -n "${BEARER_TOKEN:-}" ]; then env_list+=(BEARER_TOKEN="$BEARER_TOKEN"); fi
  env_list+=(${CLUSTER_ADMIN_ENV[@]+"${CLUSTER_ADMIN_ENV[@]}"} "$@")
  local pattern
  pattern="$(node "$EOR_OPS" "$EOR_CONFIG_DIR" pattern-op "$op")"
  if env "${env_list[@]}" npx playwright test -c path-analyser/playwright.config.ts \
    --grep "$pattern" --workers=1 2>"$base$sfx.stderr.log"; then
    echo "  ✓ Playwright passed: $op"
    rm -rf "$base$sfx"
  else
    PW_FAIL=1
    echo "  ✗ Playwright reported test failures for $op (report kept: $base$sfx/index.html)"
    tail -n 20 "$base$sfx.stderr.log" 2>/dev/null | sed 's/^/    /'
  fi
  merge_into "$base.json" "$base$sfx.json"
  merge_into "$base.junit.xml" "$base$sfx.junit.xml"
}

end_of_run() {
  [ -n "$END_OF_RUN_DONE" ] && return 0
  END_OF_RUN_DONE=1
  if [ -z "$POS_EXCLUDE" ]; then return 0; fi
  if ! step end-of-run || ! step run; then
    echo "── end of run: not requested — the operations in $EOR_CONFIG_DIR/end-of-run.json were not tested (add 'run end-of-run' to STEPS) ──"
    return 0
  fi
  if [ -z "${GENERATE_OK:-}" ]; then
    echo "── end of run: skipped (generation failed; not running stale tests) ──"
    END_FAIL=1
    return 0
  fi
  local positive=""
  [ -z "${SKIP_POSITIVE:-}" ] && positive=1

  echo "── end of run: exporting pause/resume ───"
  if [ -n "$positive" ]; then
    for op in $(node "$EOR_OPS" "$EOR_CONFIG_DIR" list processing); do run_positive_op "$op"; done
  fi

  echo "── end of run: backup + RECOVERING ──────"
  local backup_id
  if ! backup_id="$(take_backup)"; then
    echo "  ✗ end of run stopped: no backup, so the recovery-mode tests did not run"
    END_FAIL=1
    return 0
  fi
  echo "  ✓ backup $backup_id COMPLETED"
  if ! enter_recovering; then
    echo "  ✗ end of run stopped: the cluster did not enter recovery mode"
    END_FAIL=1
    return 0
  fi

  echo "── end of run: recovery-mode checks ─────"
  for p in $RV_PROFILES; do
    # e.g. OCA's rbac profile holds only read-side deny tests: nothing to run
    # here, and a pass with no matching test would fail on "No tests found".
    if ! profile_has_recovering_tests "$p"; then
      echo "  – $p: no tests of the recovery-mode operations; skipped"
      continue
    fi
    if step run; then
      run_rv "$p" "-end"
      if step curl; then
        python3 scripts/e2e/curl_compare.py \
          --spec-dir "$RV_DIR/$p" --base-url "$CORE_URL" --api-version v2 \
          --admin-header "$ADMIN_HEADER" --deny-header "$DENY_HEADER" \
          --cluster-admin-header "$CLUSTER_ADMIN_HEADER" \
          --only-ops "$RECOVERING_OPS_CSV" \
          --pw-json "$OUT/pw-$p-end.json" --show-body --html "$OUT/curl-compare-$p-end.html" \
          2>&1 | tee "$OUT/curl-compare-$p-end.txt" || RV_FAIL=1
      fi
      merge_into "$ABS_OUT/pw-$p.json" "$ABS_OUT/pw-$p-end.json"
      merge_into "$ABS_OUT/pw-$p.junit.xml" "$ABS_OUT/pw-$p-end.junit.xml"
    fi
  done

  if [ -n "$positive" ]; then
    local restores restored=""
    restores=" $(node "$EOR_OPS" "$EOR_CONFIG_DIR" restores | tr '\n' ' ') "
    for op in $(node "$EOR_OPS" "$EOR_CONFIG_DIR" list recovering); do
      if [ -n "$restored" ]; then
        # The previous restore returned the cluster to PROCESSING; a fresh
        # backup and a new RECOVERING cycle come before the next operation.
        wait_partitions active 180 || { echo "  ✗ end of run stopped before $op"; END_FAIL=1; return 0; }
        backup_id="$(take_backup)" || { echo "  ✗ end of run stopped before $op: no backup"; END_FAIL=1; return 0; }
        echo "  ✓ backup $backup_id COMPLETED"
        enter_recovering || { echo "  ✗ end of run stopped before $op"; END_FAIL=1; return 0; }
        restored=""
      fi
      run_positive_op "$op" POS_FIXTURE_RESTORE_BACKUP_ID="$backup_id"
      case "$restores" in *" $op "*) restored=1 ;; esac
    done
  fi
  # Nothing may talk to the cluster after this point: the last restore can
  # leave it in recovery mode (see the comment above).
  echo "▶ end of run done."
  echo "⚠ the cluster may now be stuck in recovery mode (a second restore never completes); recreate it before another run, e.g.:"
  echo "    docker compose -f docker/docker-compose.yml -f docker/docker-compose.rdbms-unified-config.yml down -v && … up -d --wait"
}

final_gate() {
  # Gate on PW_FAIL (a Playwright test failure), RV_FAIL (a curl/expected
  # mismatch from the independent curl oracle) and END_FAIL (the end-of-run
  # phase could not set up its cluster state). E2E_SOFT=1 keeps the run green
  # (monitoring-only mode).
  if { [ -n "${PW_FAIL:-}" ] || [ -n "${RV_FAIL:-}" ] || [ -n "${END_FAIL:-}" ]; } && [ -z "${E2E_SOFT:-}" ]; then
    echo "✗ failures detected (Playwright: ${PW_FAIL:-0}, curl mismatches: ${RV_FAIL:-0}, end of run: ${END_FAIL:-0}) — set E2E_SOFT=1 to treat as non-fatal"
    return 1
  fi
  return 0
}

# An interrupt (Ctrl-C, a cancelled CI job) must not run the end-of-run phase:
# it would take backups, switch the cluster to recovery mode and restore it.
# The signal traps record it and exit; on_exit then skips the phase.
INTERRUPTED=""
on_signal() { # name exit-code
  INTERRUPTED="$1"
  echo "✗ interrupted ($1): the end-of-run phase is skipped" >&2
  exit "$2"
}
trap 'on_signal INT 130' INT
trap 'on_signal TERM 143' TERM
trap 'on_signal HUP 129' HUP

on_exit() {
  local rc=$?
  trap - EXIT
  set +e
  if [ -n "$INTERRUPTED" ]; then
    exit "$rc"
  fi
  if [ "$rc" -ne 0 ]; then
    echo "✗ the run stopped early (exit $rc); still running the end-of-run phase" >&2
  fi
  end_of_run
  final_gate || [ "$rc" -ne 0 ] || rc=1
  exit "$rc"
}
trap on_exit EXIT

# ============================ 1. GENERATE ============================
if step generate; then
  echo "── generate ─────────────────────────────"
  if [ -z "${SKIP_POSITIVE:-}" ]; then
    CONFIG="$CONFIG" npm run extract-graph >/dev/null
    CONFIG="$CONFIG" npm run generate:scenarios >/dev/null
    CONFIG="$CONFIG" npm run codegen:playwright:all >/dev/null
    echo "  ✓ positive suite generated"
  fi
  CONFIG="$CONFIG" npm run generate:request-validation >/dev/null
  echo "  ✓ request-validation generated"
fi
# Reached only when generation succeeded (set -e) or was not requested: the
# end-of-run phase must not run stale tests after a failed generate.
GENERATE_OK=1

# ====================== 2. RUN: positive =============================
# Playwright is the GATE (same as run_rv below): a non-zero exit (any spec
# failed) sets PW_FAIL, which fails the script at the end unless E2E_SOFT=1.
# The html/json/junit reporters still write their output on failure.
if step run && [ -z "${SKIP_POSITIVE:-}" ]; then
  echo "── run: positive lifecycle suite ────────"
  pos_err="$ABS_OUT/pw-positive.stderr.log"
  # Build the env list as an array and hand it to `env`, mirroring run_rv()
  # below — a bare `${BEARER_TOKEN:+BEARER_TOKEN="$BEARER_TOKEN"}` isn't a
  # literal `name=value` word, so when BEARER_TOKEN is unset it breaks bash's
  # leading-assignment recognition and the next word gets executed as a
  # command instead of applied as an env var (`CONFIG=camunda-oca: command
  # not found`).
  pos_env=(
    API_BASE_URL="${CORE_URL}/v2" API_ROOT_URL="$CORE_URL" CONFIG="$CONFIG"
    PLAYWRIGHT_HTML_REPORT="$ABS_OUT/pw-positive"
    PLAYWRIGHT_JSON_OUTPUT_FILE="$ABS_OUT/pw-positive.json"
    PLAYWRIGHT_JUNIT_OUTPUT_FILE="$ABS_OUT/pw-positive.junit.xml"
  )
  if [ -n "${BEARER_TOKEN:-}" ]; then
    pos_env+=(BEARER_TOKEN="$BEARER_TOKEN")
  fi
  pos_env+=(${CLUSTER_ADMIN_ENV[@]+"${CLUSTER_ADMIN_ENV[@]}"})
  pos_args=()
  [ -n "$POS_EXCLUDE" ] && pos_args=(--grep-invert "$POS_EXCLUDE")
  if env "${pos_env[@]}" npx playwright test -c path-analyser/playwright.config.ts \
    ${pos_args[@]+"${pos_args[@]}"} 2>"$pos_err"; then
    echo "  ✓ Playwright passed: positive"
  else
    PW_FAIL=1
    echo "  ✗ Playwright reported test failures in the positive suite"
    if [ -s "$pos_err" ]; then
      echo "  ── playwright stderr (tail) ──────────────"
      tail -n 30 "$pos_err" | sed 's/^/    /'
    fi
  fi
fi

# ================== 2+3. RUN + CURL-COMPARE (per profile) ============
for p in $RV_PROFILES; do
  echo "── request-validation: $p ───────────────"
  if step run; then run_rv "$p"; fi
  load_rv_fixture_env "$p"
  if step curl; then
    # Tee the report to a file as well as the terminal. pipefail makes the
    # pipeline's status the oracle's (not tee's), so a mismatch still records
    # RV_FAIL; continue the loop, then fail at the end unless E2E_SOFT=1.
    python3 scripts/e2e/curl_compare.py \
      --spec-dir "$RV_DIR/$p" --base-url "$CORE_URL" --api-version v2 \
      --admin-header "$ADMIN_HEADER" --deny-header "$DENY_HEADER" \
      --cluster-admin-header "$CLUSTER_ADMIN_HEADER" \
      --exclude-ops "$RECOVERING_OPS_CSV" \
      --pw-json "$OUT/pw-$p.json" --show-body --html "$OUT/curl-compare-$p.html" \
      2>&1 | tee "$OUT/curl-compare-$p.txt" || RV_FAIL=1
  fi
done
echo "▶ suites done. Playwright reports + curl-compare output under $OUT/"
# The EXIT trap (on_exit) now runs the end-of-run phase and the final gate.
