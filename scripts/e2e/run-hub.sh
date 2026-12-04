#!/usr/bin/env bash
# End-to-end driver for the camunda-hub generated suites:
#   1. generate   — positive (lifecycle) + request-validation (negatives)
#   2. run         — Playwright: positive suite + each request-validation profile
#   3. curl-compare — independent curl oracle over the request-validation profiles
#                     (compares expected vs Playwright vs curl STATUS; prints the
#                      curl response body on mismatch)
#
# Hub is Bearer-authenticated, so this mints tokens from Keycloak:
#   - admin: c8-client       → BEARER_TOKEN (admin auth for 400/401 + positive)
#   - deny:  c8-client-deny   → the reduced-permission 403 probe.
#
# The deny token is consumed both by curl-compare (--deny-header) and by the
# request-validation `rbac` Playwright suite: denyProbeHeaders() emits a Bearer
# header when RBAC_DENY_PROBE_BEARER_TOKEN is set (Hub's all-secured deny mode),
# else falls back to the Basic-auth zero-grant probe user (the OCA model). Hub
# provisions no such Basic user, so the rbac Playwright run is skipped here when
# no deny token is available.
#
# Prereqs: Hub running (./docker/start-hub.sh) on HUB_UI_PORT, Keycloak on KEYCLOAK_PORT.
#
# Env overrides (all optional):
#   HUB_UI_PORT=8088  KEYCLOAK_PORT=18080  CONFIG=camunda-hub
#   RV_PROFILES="secured rbac"   STEPS="generate run curl"
#   SKIP_POSITIVE=1   (skip the positive suite)
#   E2E_SOFT=1        (don't exit non-zero when Playwright tests fail — monitoring-only)
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
cd "$REPO_ROOT"

CONFIG="${CONFIG:-camunda-hub}"
HUB_UI_PORT="${HUB_UI_PORT:-8088}"
KEYCLOAK_PORT="${KEYCLOAK_PORT:-18080}"
RV_PROFILES="${RV_PROFILES:-secured rbac}"
STEPS="${STEPS:-generate run curl}"
SKIP_POSITIVE="${SKIP_POSITIVE:-}"
KC="http://localhost:${KEYCLOAK_PORT}/auth/realms/camunda-platform/protocol/openid-connect/token"
CORE_URL="http://localhost:${HUB_UI_PORT}/api"        # request-validation base (buildUrl adds /v2)
POS_URL="http://localhost:${HUB_UI_PORT}/api/v2"       # positive suite base
RV_DIR="generated/${CONFIG}/request-validation"
OUT="test-results/e2e-${CONFIG}"; mkdir -p "$OUT"

step() { case " $STEPS " in *" $1 "*) return 0;; *) return 1;; esac; }
mint() { # client_id client_secret
  # --data-urlencode each field so a client_id/secret with reserved chars
  # (& = +) can't corrupt the form body.
  curl -s -X POST "$KC" \
    --data-urlencode "client_id=$1" \
    --data-urlencode "client_secret=$2" \
    --data-urlencode "grant_type=client_credentials" \
    | python3 -c "import json,sys; d=json.load(sys.stdin); print(d.get('access_token',''))"; }

echo "▶ config=$CONFIG  hub=$POS_URL  steps='$STEPS'  rv-profiles='$RV_PROFILES'"

# --- tokens ---
# Only minted when a step that actually needs a live Hub/Keycloak is
# requested (`run` mints for the Playwright run + resource fixtures, `curl`
# mints for the curl oracle). A `STEPS=generate` (offline codegen only, no
# live broker) run must not require Keycloak to be up — minting unconditionally
# here previously hard-failed generate-only invocations against a Hub that was
# never started.
ADMIN_TOK=""
DENY_TOK=""
DENY_HEADER=""
if step run || step curl; then
  # `|| true`: under set -euo pipefail a mint failure (Keycloak down / non-JSON
  # response) would abort the assignment before the friendly check below runs.
  ADMIN_TOK="$(mint c8-client c8-secret || true)"
  [ -n "$ADMIN_TOK" ] || { echo "✗ could not mint c8-client token — is Hub/Keycloak up?"; exit 1; }
  DENY_TOK="$(mint c8-client-deny c8-deny-secret || true)"
  # Empty header (not `Bearer `) when the token is missing, so the oracle skips
  # deny scenarios instead of re-issuing them with an invalid Authorization header.
  [ -n "$DENY_TOK" ] && DENY_HEADER="Authorization: Bearer $DENY_TOK"
  [ -n "$DENY_TOK" ] || echo "⚠ no c8-client-deny token (rbac/403 deny scenarios will be skipped by the oracle)"
fi

# ===== resource fixtures (#352) =====================================
# Create REAL resources so a malformed-field negative test rides on an otherwise
# valid envelope (the path key / referenced project|folder exists) and reaches
# body validation (400) instead of being short-circuited by a resource lookup
# (404) or access check (403) on a filler placeholder ('x' or '1'). The generator
# emits `process.env.RV_FIXTURE_* || '<filler>'` for these (`||` so an unset OR
# empty env var falls back; see configs/.../request-validation.json
# resourceFixtures + pathResourceFixtures). v2 createFile/createFolder/updateFile/
# updateFolder resolve the projectKey as a ProcessApplication, so the folder/file
# fixtures AND the body `projectKey` all use RV_FIXTURE_V2_PROJECT_KEY (a valid
# body 403s against a V1 projects-table id).
# Always exits 0 (prints '' on non-JSON / missing field) so a bad response can't
# abort make_fixtures under `set -euo pipefail` before the empty-key warnings run.
_jget() { python3 -c "
import json,sys
try: print(json.load(sys.stdin).get('$1',''))
except Exception: pass
" 2>/dev/null || true; }
# Ingest a catalog-asset fixture and print its assetKey ('' on any failure).
# Every op on /catalog/assets/{assetKey} (deleteCatalogAsset,
# searchCatalogAssetProjectUsages) binds the path variable to a CatalogAsset via
# findById, so assetKey is the asset's SERVER-minted UUID (openapi keys.yaml →
# CatalogAssetKey) — NOT the element template's `id`, which the API exposes
# separately as `resourceId`. Ingestion (a multipart upload with named parts
# `readme` + `template`) answers 204 with no body, so searchCatalogAssets —
# which returns `assetKey` alongside `resourceId` — is the only way to learn the
# key. Ingestion dedupes on resourceId per organization, so calling this twice
# with the SAME template is a no-op on the second pass. Progress goes to
# stderr: stdout is the key.
#
# Optional $1/$2 override the template/readme filenames (default:
# test-catalog-asset.json / readme.md, the shared read-only fixture used by
# search ops). deleteCatalogAsset's positive test genuinely deletes whatever
# asset it's pointed at, so it must NOT share that fixture with
# searchCatalogAssetProjectUsages/searchCatalogAssetFileUsages, which expect
# it to keep existing — it gets its own (test-catalog-asset-deletable.json /
# readme-deletable.md, a different resourceId so ingestion dedup doesn't
# collide with the shared one) — see run_positive's isolated second pass.
CATALOG_FIX_DIR="configs/${CONFIG}/fixtures/catalog"
ingest_catalog_asset() {
  local template="${1:-test-catalog-asset.json}" readme="${2:-readme.md}"
  local rid key
  rid="$(python3 -c "import json;print(json.load(open('$CATALOG_FIX_DIR/$template'))['id'])" 2>/dev/null || true)"
  if [ -z "$rid" ]; then
    echo "  ⚠ catalog fixture template unreadable — ops on /catalog/assets/{assetKey} will 404" >&2
    return 0
  fi
  if ! curl -sf -X PUT "$POS_URL/catalog/assets/ingestion" -H "Authorization: Bearer $ADMIN_TOK" \
    -F "readme=@${CATALOG_FIX_DIR}/${readme};type=text/markdown" \
    -F "template=@${CATALOG_FIX_DIR}/${template};type=application/json" >/dev/null 2>&1; then
    echo "  ⚠ catalog asset ingest failed — ops on /catalog/assets/{assetKey} may 404" >&2
    return 0
  fi
  # Match resourceId client-side too: a build whose search ignores the filter
  # would otherwise hand back an unrelated asset's key.
  key="$(curl -sf -X POST "$POS_URL/catalog/assets/search" \
    -H "Authorization: Bearer $ADMIN_TOK" -H "Content-Type: application/json" \
    -d "{\"filter\":{\"resourceId\":\"${rid}\"}}" 2>/dev/null \
    | python3 -c "import json,sys; rid=sys.argv[1]; items=json.load(sys.stdin).get('items',[]); print(next((i['assetKey'] for i in items if i.get('resourceId')==rid and i.get('assetKey')), ''))" \
      "$rid" 2>/dev/null || true)"
  if [ -n "$key" ]; then
    echo "  ✓ catalog asset ingested ($rid → assetKey $key)" >&2
  else
    echo "  ⚠ catalog asset ingested but its assetKey could not be read back from searchCatalogAssets — ops on /catalog/assets/{assetKey} will 404" >&2
  fi
  printf '%s' "$key"
}
make_fixtures() {
  local h=(-H "Authorization: Bearer $ADMIN_TOK" -H "Content-Type: application/json")
  # content must be valid BPMN XML — createFile rejects a non-parseable body (400).
  local bpmn='<?xml version="1.0" encoding="UTF-8"?><bpmn:definitions xmlns:bpmn="http://www.omg.org/spec/BPMN/20100524/MODEL" id="Definitions_1" targetNamespace="http://bpmn.io/schema/bpmn"><bpmn:process id="Process_1" isExecutable="false"/></bpmn:definitions>'
  export RV_FIXTURE_WORKSPACE_KEY; RV_FIXTURE_WORKSPACE_KEY="$(curl -s -X POST "$POS_URL/workspaces" "${h[@]}" -d '{"name":"rv-fixture-ws"}' | _jget workspaceKey)"
  # removeClusterRegistration 403 auth-deny: clusterId is a plain path string that @PreAuthorize reads before any cluster lookup or feature-flag gate (see HubV2ClusterController.deleteCluster), so a made-up id reaches the 403. No cluster is created and the denied delete removes nothing.
  export RV_FIXTURE_CLUSTER_ID; RV_FIXTURE_CLUSTER_ID="rv-fixture-nonexistent-cluster"
  # deploy/undeploy/getCredentialDeployment 403 auth-deny: @PreAuthorize checks the authority on the credential (RV_FIXTURE_CREDENTIAL_KEY below) before the environmentKey is looked up, so a made-up id reaches the 403. No environment is created, and the denied request deploys nothing.
  export RV_FIXTURE_ENVIRONMENT_KEY; RV_FIXTURE_ENVIRONMENT_KEY="rv-fixture-nonexistent-environment"
  # removeMember 403 auth-deny: the email path key must resolve to an existing member so the deny request does not 404 before the authority check. Add the seeded camunda user to the fixture workspace and export the address; the denied delete keeps the member.
  curl -s -X POST "$POS_URL/workspaces/$RV_FIXTURE_WORKSPACE_KEY/members" "${h[@]}" -d '{"email":"camunda@example.com","role":"viewer"}' >/dev/null
  export RV_FIXTURE_MEMBER_EMAIL; RV_FIXTURE_MEMBER_EMAIL="camunda@example.com"
  export RV_FIXTURE_V2_PROJECT_KEY; RV_FIXTURE_V2_PROJECT_KEY="$(curl -s -X POST "$POS_URL/projects" "${h[@]}" -d "$(printf '{"name":"rv-fixture-proj-v2","workspaceKey":"%s"}' "$RV_FIXTURE_WORKSPACE_KEY")" | _jget projectKey)"
  export RV_FIXTURE_FOLDER_KEY;    RV_FIXTURE_FOLDER_KEY="$(curl -s -X POST "$POS_URL/folders" "${h[@]}" -d "$(printf '{"name":"rv-fixture-folder","projectKey":"%s"}' "$RV_FIXTURE_V2_PROJECT_KEY")" | _jget folderKey)"
  local file_body; file_body="$(BPMN="$bpmn" PK="$RV_FIXTURE_V2_PROJECT_KEY" python3 -c 'import json,os; print(json.dumps({"name":"rv-fixture-file","projectKey":os.environ["PK"],"content":os.environ["BPMN"],"type":"BPMN"}))')"
  export RV_FIXTURE_FILE_KEY;      RV_FIXTURE_FILE_KEY="$(curl -s -X POST "$POS_URL/files" "${h[@]}" -d "$file_body" | _jget fileKey)"
  # camunda-hub#25801 (createVersion rejecting every v2-creatable file as
  # "located inside a process application") was closed as a duplicate of
  # #27382, fixed by PR #27610 — createVersion now succeeds against a v2
  # file, so this mints a real version key here.
  export RV_FIXTURE_VERSION_KEY;   RV_FIXTURE_VERSION_KEY="$(curl -s -X POST "$POS_URL/versions" "${h[@]}" -d "$(printf '{"fileKey":"%s","name":"rv-fixture-version"}' "$RV_FIXTURE_FILE_KEY")" | _jget versionKey)"
  export RV_FIXTURE_PROJECT_SNAPSHOT_KEY; RV_FIXTURE_PROJECT_SNAPSHOT_KEY="$(curl -s -X POST "$POS_URL/project-snapshots" "${h[@]}" -d "$(printf '{"projectKey":"%s","name":"rv-fixture-project-snapshot"}' "$RV_FIXTURE_V2_PROJECT_KEY")" | _jget projectSnapshotKey)"
  # submitProjectSnapshotReview 403s a snapshot with no review request at
  # all (see runtime-states.json's ProjectSnapshotReviewRequested state),
  # so its negative-validation tests need this fixture snapshot to already
  # have one — otherwise every malformed-body test would see 403 instead
  # of the expected 400. Check the actual HTTP status: `curl -s` alone
  # returns 0 on a 4xx/5xx response too, so a failed request would
  # otherwise be silently treated as success and leave the snapshot
  # without a review request.
  if [ -n "$RV_FIXTURE_PROJECT_SNAPSHOT_KEY" ]; then
    local review_request_status
    review_request_status="$(curl -s -o /dev/null -w '%{http_code}' -X POST \
      "$POS_URL/project-snapshots/$RV_FIXTURE_PROJECT_SNAPSHOT_KEY/review-requests" "${h[@]}")"
    case "$review_request_status" in
      2??) ;;
      *)
        echo "  ⚠ review-request for RV_FIXTURE_PROJECT_SNAPSHOT_KEY failed (HTTP $review_request_status) — submitProjectSnapshotReview's negative-validation tests will see 403 instead of 400"
        ;;
    esac
  fi
  # Catalog assets have no create op in the v2 API (ingestion is a multipart PUT
  # that returns no key), so this one comes from the shared ingest helper rather
  # than a POST + _jget like the others.
  export RV_FIXTURE_CATALOG_ASSET_KEY; RV_FIXTURE_CATALOG_ASSET_KEY="$(ingest_catalog_asset)"
  # Every op on /credentials/{credentialKey} binds the path variable to a Credential
  # before it reads the body or the query, so a filler key 404s before validation
  # (#757). The name must match ^[a-z_][a-z0-9_]*$ and be unique in the organization,
  # so it carries a per-run suffix: a second run against the same Hub would otherwise
  # get 400 and leave the key empty. credentialTemplateId 'x' version 1 matches the
  # updateCredential baseline body, so a malformed-field test does not change the
  # template; a changed template Hub cannot look up would answer 400
  # "credentialTemplateSchema is required" whatever field the test broke.
  # credentialTemplateSchema is required here for the same reason. No target, so
  # nothing is deployed to a cluster.
  local credential_body; credential_body="$(printf '{"name":"rv_fixture_credential_%s","displayName":"rv-fixture-credential","credentialTemplateId":"x","credentialTemplateVersion":1,"credentialTemplateSchema":[{"id":"region","label":"Region"}],"sameConfigForAllTargets":true,"config":{"region":"eu-west-1"}}' "$(date +%s)${RANDOM}")"
  export RV_FIXTURE_CREDENTIAL_KEY; RV_FIXTURE_CREDENTIAL_KEY="$(curl -s -X POST "$POS_URL/credentials" "${h[@]}" -d "$credential_body" | _jget credentialKey)"
  echo "  fixtures: ws=$RV_FIXTURE_WORKSPACE_KEY v2proj=$RV_FIXTURE_V2_PROJECT_KEY folder=$RV_FIXTURE_FOLDER_KEY file=$RV_FIXTURE_FILE_KEY version=$RV_FIXTURE_VERSION_KEY projectSnapshot=$RV_FIXTURE_PROJECT_SNAPSHOT_KEY catalogAsset=$RV_FIXTURE_CATALOG_ASSET_KEY credential=$RV_FIXTURE_CREDENTIAL_KEY"
  # Surface any failed create: an empty key means the tests fall back to the 'x'
  # filler for that resource (via `|| 'x'`) and will 404/403 as if unfixtured.
  # CATALOG_ASSET_KEY is absent here on purpose: ingest_catalog_asset already
  # warns, and distinguishes ingest failure from an unreadable key.
  local k var
  for k in WORKSPACE_KEY V2_PROJECT_KEY FOLDER_KEY FILE_KEY VERSION_KEY PROJECT_SNAPSHOT_KEY CREDENTIAL_KEY; do
    var="RV_FIXTURE_${k}"
    [ -n "${!var-}" ] || echo "  ⚠ RV_FIXTURE_${k} is empty — its create call failed; affected tests will see 404/403"
  done
}
if step run || step curl; then
  echo "── resource fixtures (#352) ──────────────"
  make_fixtures || echo "  ⚠ fixture creation failed — affected tests may see 404/403 instead of 400"
fi

# ============================ 1. GENERATE ============================
if step generate; then
  echo "── generate ─────────────────────────────"
  # Re-bundle the spec from the ../camunda-hub sibling so generation reflects the
  # sibling's CURRENT checkout — never a stale on-disk bundle (the "forgot to
  # fetch-spec and used yesterday's spec" footgun). The prebuilt Hub runs the
  # camunda/hub:${HUB_IMAGE_TAG:-SNAPSHOT} image (SNAPSHOT = latest published
  # build), so the sibling must match that image for spec<->runtime parity —
  # surfaced below. SKIP_BUNDLE=1 opts out (the nightly bundles in its own step
  # from a fresh clone; or a dev deliberately running the current on-disk bundle).
  if [ -z "${SKIP_BUNDLE:-}" ]; then
    # >/dev/null drops only the noisy success stdout; fetch-spec + the bundler
    # write errors to stderr (visible), and set -e aborts on failure. Add an
    # actionable hint for the common local cause (sibling unreadable / wrong ref).
    if ! CONFIG="$CONFIG" npm run fetch-spec >/dev/null; then
      echo "::error:: re-bundle failed — is ../camunda-hub readable and checked out at the intended ref? (see the error above; or set SKIP_BUNDLE=1 to use the current on-disk bundle)"
      exit 1
    fi
    sib="$(git -C ../camunda-hub rev-parse --short HEAD 2>/dev/null || echo '?')"
    echo "  ✓ spec re-bundled from ../camunda-hub @ ${sib}"
    echo "    ↳ prebuilt Hub runs camunda/hub:\${HUB_IMAGE_TAG:-SNAPSHOT} (SNAPSHOT = latest"
    echo "      published build); if ${sib} lags that image, run 'git -C ../camunda-hub"
    echo "      checkout main && git -C ../camunda-hub pull' then re-run."
  fi
  if [ -z "${SKIP_POSITIVE:-}" ]; then
    CONFIG="$CONFIG" npm run extract-graph >/dev/null
    CONFIG="$CONFIG" npm run generate:scenarios >/dev/null
    CONFIG="$CONFIG" npm run codegen:playwright:all >/dev/null
    echo "  ✓ positive suite generated"
  fi
  CONFIG="$CONFIG" npm run generate:request-validation >/dev/null
  # find (not a glob+ls) so an empty/missing dir can't trip pipefail on this
  # purely-informational count.
  profile_count="$( { find "$RV_DIR" -mindepth 1 -maxdepth 1 -type d 2>/dev/null || true; } | wc -l | tr -d ' ')"
  echo "  ✓ request-validation generated (${profile_count} profiles)"
fi

# ====================== 2. RUN (Playwright) ==========================
unset CAMUNDA_BASIC_AUTH_USER CAMUNDA_BASIC_AUTH_PASSWORD 2>/dev/null || true
if step run && [ -z "${SKIP_POSITIVE:-}" ]; then
  echo "── run: positive lifecycle suite ────────"
  # POS_FIXTURE_MEMBER_EMAIL: the member email for addMember/removeMember is
  # client-minted and must be an EXISTING Hub user, so the emitted suite reads
  # `process.env.POS_FIXTURE_MEMBER_EMAIL || <seed>` (configs/camunda-hub/codegen/
  # playwright/config.json → clientMintedFixtures). Default to the seeded
  # `camunda@example.com` user Identity provisions; override for other setups.
  POS_FIXTURE_MEMBER_EMAIL="${POS_FIXTURE_MEMBER_EMAIL:-camunda@example.com}"
  # POS_FIXTURE_CATALOG_ASSET_KEY: the positive suite reads it for the
  # client-minted assetKey binding (configs/camunda-hub/codegen/playwright/
  # config.json → clientMintedFixtures). make_fixtures resolved the same key
  # into RV_FIXTURE_CATALOG_ASSET_KEY a few steps earlier, so reuse it; only
  # fall back to a fresh ingest if that failed or make_fixtures never ran.
  # See ingest_catalog_asset for why the key is a UUID rather than the
  # template's own id.
  POS_FIXTURE_CATALOG_ASSET_KEY="${POS_FIXTURE_CATALOG_ASSET_KEY:-${RV_FIXTURE_CATALOG_ASSET_KEY:-$(ingest_catalog_asset)}}"
  # POS_FIXTURE_FILE_CONTENT: createFile validates that `content` is parseable
  # for its `type` (bpmn) — the seeded placeholder is rejected 400
  # (SAXException: Content is not allowed in prolog). Provide a minimal valid
  # BPMN document; the emitted suite reads `process.env.POS_FIXTURE_FILE_CONTENT
  # || <seed>` for contentVar (configs/.../config.json → clientMintedFixtures).
  if [ -z "${POS_FIXTURE_FILE_CONTENT:-}" ]; then
    POS_FIXTURE_FILE_CONTENT='<?xml version="1.0" encoding="UTF-8"?><bpmn:definitions xmlns:bpmn="http://www.omg.org/spec/BPMN/20100524/MODEL" id="Definitions_1" targetNamespace="http://bpmn.io/schema/bpmn"><bpmn:process id="Process_1" isExecutable="false"/></bpmn:definitions>'
  fi
  # Absolute output paths (mirrors run_rv): Playwright can resolve relative
  # reporter paths against the config dir rather than cwd, which would land the
  # report outside $OUT and dodge the artifact upload + Slack/summary aggregation.
  pos_abs_out="$(cd "$OUT" && pwd)"
  # Playwright is the GATE (same as run_rv): a non-zero exit (any spec failed)
  # sets PW_FAIL, which fails the run at the end unless E2E_SOFT=1. The html/json
  # reporters still write their output on failure, so the report is captured
  # either way.
  # deleteCatalogAsset (#598) is excluded from this main pass and run
  # separately below, against its own disposable asset — it genuinely
  # deletes whatever asset it's pointed at, so it can't share the fixture
  # searchCatalogAssetProjectUsages/searchCatalogAssetFileUsages expect to
  # keep existing throughout the run.
  if BEARER_TOKEN="$ADMIN_TOK" API_BASE_URL="$POS_URL" CONFIG="$CONFIG" \
    POS_FIXTURE_MEMBER_EMAIL="$POS_FIXTURE_MEMBER_EMAIL" \
    POS_FIXTURE_CATALOG_ASSET_KEY="$POS_FIXTURE_CATALOG_ASSET_KEY" \
    POS_FIXTURE_FILE_CONTENT="$POS_FIXTURE_FILE_CONTENT" \
    PLAYWRIGHT_HTML_REPORT="$pos_abs_out/pw-positive" \
    PLAYWRIGHT_JSON_OUTPUT_FILE="$pos_abs_out/pw-positive.json" \
    PLAYWRIGHT_JUNIT_OUTPUT_FILE="$pos_abs_out/pw-positive.junit.xml" \
    npx playwright test -c path-analyser/playwright.config.ts --grep-invert deleteCatalogAsset; then
    echo "  ✓ Playwright passed: positive"
  else
    PW_FAIL=1
    echo "  ✗ Playwright reported test failures in the positive suite"
  fi

  # deleteCatalogAsset, isolated (#598): its own disposable asset (a
  # different resourceId from the shared fixture, so ingestion dedup doesn't
  # collide), run alone, then merged into pw-positive.json so downstream
  # nightly/PR-check triage — which expects exactly one positive-suite
  # report — sees it as part of the same suite.
  pos_delete_asset_key="$(ingest_catalog_asset test-catalog-asset-deletable.json readme-deletable.md)"
  if [ -n "$pos_delete_asset_key" ]; then
    # Clear any leftovers from a previous, possibly-crashed invocation
    # FIRST: if Playwright is interrupted before its reporters write, a
    # stale file here would otherwise get merged into this run below,
    # publishing a result for a test that never actually executed this
    # time.
    rm -rf \
      "$pos_abs_out/pw-positive-deleteCatalogAsset.json" \
      "$pos_abs_out/pw-positive-deleteCatalogAsset.junit.xml" \
      "$pos_abs_out/pw-positive-deleteCatalogAsset-html"
    # Redirect the HTML reporter too — its config-relative default path is a
    # TRACKED baseline file (path-analyser/playwright-report/index.html);
    # without this override this isolated run overwrites it on every local
    # run. Deleted below only on a pass — on a failure it's kept under $OUT
    # (same tree as pw-positive/, so it's captured by whatever already
    # uploads that): the positive suite has no request/response attachment
    # mechanism at all, so this HTML report is the ONLY failure diagnostic
    # for this test, same as pw-positive/ is for the main pass.
    pos_delete_html_report="$pos_abs_out/pw-positive-deleteCatalogAsset-html"
    pos_delete_passed=1
    if BEARER_TOKEN="$ADMIN_TOK" API_BASE_URL="$POS_URL" CONFIG="$CONFIG" \
      POS_FIXTURE_CATALOG_ASSET_KEY="$pos_delete_asset_key" \
      PLAYWRIGHT_HTML_REPORT="$pos_delete_html_report" \
      PLAYWRIGHT_JSON_OUTPUT_FILE="$pos_abs_out/pw-positive-deleteCatalogAsset.json" \
      PLAYWRIGHT_JUNIT_OUTPUT_FILE="$pos_abs_out/pw-positive-deleteCatalogAsset.junit.xml" \
      npx playwright test -c path-analyser/playwright.config.ts --grep deleteCatalogAsset; then
      echo "  ✓ Playwright passed: deleteCatalogAsset (isolated)"
    else
      PW_FAIL=1
      pos_delete_passed=0
      echo "  ✗ Playwright reported test failures for deleteCatalogAsset (isolated)"
      if [ -f "$pos_delete_html_report/index.html" ]; then
        echo "  ⚠ deleteCatalogAsset (isolated) failure report kept: $pos_delete_html_report/index.html"
      fi
    fi
    # Merge both reporter outputs — the JSON (consumed by triage tooling)
    # AND the JUnit XML, which the nightly publishes directly to TestRail
    # (nightly-camunda-hub.yml's TestRail step) as "the" positive suite
    # result; without merging it too, deleteCatalogAsset would be silently
    # absent from that published record even though it's present in the
    # merged JSON. Each merge call is independent — a missing/unmergeable
    # base report degrades to a clear warning (already covered by the
    # PW_FAIL the failing main pass set) rather than crashing the rest of
    # this script under `set -euo pipefail`.
    merge_script="$(dirname "${BASH_SOURCE[0]}")/merge-playwright-report.py"
    for base_name in pw-positive.json pw-positive.junit.xml; do
      delta="$pos_abs_out/pw-positive-deleteCatalogAsset.${base_name#pw-positive.}"
      base="$pos_abs_out/$base_name"
      if [ -f "$delta" ]; then
        python3 "$merge_script" "$base" "$delta" || {
          echo "  ⚠ could not merge $delta into $base — see the error above" >&2
          PW_FAIL=1
        }
        rm -f "$delta"
      else
        echo "  ⚠ deleteCatalogAsset's isolated run produced no $(basename "$delta") — it will be missing from $base_name" >&2
        PW_FAIL=1
      fi
    done
    [ "$pos_delete_passed" = 1 ] && rm -rf "$pos_delete_html_report"
  else
    echo "  ⚠ deleteCatalogAsset's dedicated asset could not be ingested — its positive test will be missing from pw-positive.json/pw-positive.junit.xml" >&2
    PW_FAIL=1
  fi

  if [ -f "$OUT/pw-positive/index.html" ]; then
    echo "  ✓ positive suite report: $OUT/pw-positive/index.html"
  else
    echo "  ⚠ positive suite report not generated (Playwright run may have failed)"
  fi
fi

# Playwright JSON (consumed by curl-compare) + HTML report per profile.
# The generated playwright.config.ts already declares both `json` and `html`
# reporters; we redirect their outputs via env vars instead of `--reporter=json`
# (which would override the config's list and suppress the HTML report).
# Paths must be ABSOLUTE: Playwright resolves these reporter env vars relative to
# the config dir (the generated profile dir), not cwd, so a relative path would
# land the reports under generated/<config>/... instead of $OUT.
run_rv() { # profile
  local p="$1" cfg="$RV_DIR/$1/playwright.config.ts"
  [ -f "$cfg" ] || { echo "  ⚠ profile '$p' not generated — skipping"; return; }
  local abs_out; abs_out="$(cd "$OUT" && pwd)"
  # Playwright is the GATE: a non-zero exit (any spec assertion failed) sets
  # PW_FAIL, which fails the run at the end. (curl-compare below is diagnostic
  # only — it never affects pass/fail.)
  # Capture stderr to a per-profile log (kept in the uploaded artifact) rather
  # than discarding it — per-test failures go to stdout via the `list` reporter,
  # but a crash before reporting (config/runtime error) only surfaces on stderr.
  local pw_err="$abs_out/pw-$p.stderr.log"
  if BEARER_TOKEN="$ADMIN_TOK" RBAC_DENY_PROBE_BEARER_TOKEN="$DENY_TOK" \
    CORE_APPLICATION_URL="$CORE_URL" RV_PROFILE="$p" CONFIG="$CONFIG" \
    PLAYWRIGHT_JSON_OUTPUT_FILE="$abs_out/pw-$p.json" \
    PLAYWRIGHT_HTML_OUTPUT_DIR="$abs_out/pw-$p" \
    PLAYWRIGHT_JUNIT_OUTPUT_FILE="$abs_out/pw-$p.junit.xml" \
    npx playwright test -c "$cfg" 2>"$pw_err"; then
    echo "  ✓ Playwright passed: $p"
  else
    PW_FAIL=1
    echo "  ✗ Playwright reported test failures in profile '$p'"
    if [ -s "$pw_err" ]; then
      echo "  ── playwright stderr (tail) ──────────────"
      tail -n 30 "$pw_err" | sed 's/^/    /'
    fi
  fi
  if [ -f "$OUT/pw-$p/index.html" ]; then
    echo "  ✓ Playwright report: $OUT/pw-$p/index.html (json: $OUT/pw-$p.json)"
  else
    echo "  ⚠ Playwright HTML report not generated for '$p' (run may have failed)"
  fi
}

# ================== 2+3. RUN + CURL-COMPARE (per profile) ============
for p in $RV_PROFILES; do
  echo "── request-validation: $p ───────────────"
  if step run; then
    # Without a deny token the rbac Playwright suite has nothing to authenticate
    # with — skip it. curl-compare still covers rbac deny scenarios when
    # DENY_HEADER is set (else it skips them too).
    if [ "$p" = "rbac" ] && [ -z "$DENY_TOK" ]; then
      echo "  ⏭  skipping rbac Playwright run (no c8-client-deny token)"
    else
      run_rv "$p"
    fi
  fi
  if step curl; then
    # DIAGNOSTIC ONLY — the independent curl oracle (an "is the generator
    # faithful?" cross-check + response-body dump on mismatch). It never gates
    # the run: `|| true` so a mismatch is reported but does not change pass/fail.
    # Tee to a file as well as the terminal.
    python3 scripts/e2e/curl_compare.py \
      --spec-dir "$RV_DIR/$p" --base-url "$CORE_URL" --api-version v2 \
      --admin-header "Authorization: Bearer $ADMIN_TOK" \
      --deny-header "$DENY_HEADER" \
      --pw-json "$OUT/pw-$p.json" --show-body --html "$OUT/curl-compare-$p.html" \
      2>&1 | tee "$OUT/curl-compare-$p.txt" || true
  fi
done
echo "▶ done. Playwright reports + curl-compare output under $OUT/"
# Gate on Playwright (the test suite), not curl-compare. E2E_SOFT=1 keeps the
# run green even on Playwright failures (monitoring-only mode).
if [ -n "${PW_FAIL:-}" ] && [ -z "${E2E_SOFT:-}" ]; then
  echo "✗ Playwright test failures detected (set E2E_SOFT=1 to treat as non-fatal)"; exit 1
fi
