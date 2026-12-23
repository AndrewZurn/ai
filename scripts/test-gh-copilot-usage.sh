#!/usr/bin/env bash
set -euo pipefail

repo_root=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
script_under_test="${repo_root}/home/.local/bin/gh-copilot-usage"

test_root=$(mktemp -d "${TMPDIR:-/tmp}/gh-copilot-usage-test-XXXXXX")
trap 'rm -rf "${test_root}"' EXIT

mock_bin="${test_root}/bin"
mkdir -p "${mock_bin}"

assert_equal() {
  if [[ "$1" != "$2" ]]; then
    printf 'FAIL [%s]\n  expected: <%s>\n  got:      <%s>\n' "$3" "$2" "$1" >&2
    exit 1
  fi
}

assert_contains() {
  if [[ "$1" != *"$2"* ]]; then
    printf 'FAIL [%s]\n  expected output to contain: <%s>\n  got: <%s>\n' "$3" "$2" "$1" >&2
    exit 1
  fi
}

cat > "${mock_bin}/gh" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail

if [[ "${1:-}" != "api" || "${2:-}" != "/copilot_internal/user" ]]; then
  printf 'unexpected gh invocation: %s\n' "$*" >&2
  exit 2
fi

if [[ -n "${MOCK_GH_LOG:-}" ]]; then
  printf 'GH_TOKEN=%s GITHUB_TOKEN=%s\n' "${GH_TOKEN:-}" "${GITHUB_TOKEN:-}" >> "${MOCK_GH_LOG}"
fi

if [[ -n "${MOCK_GH_REQUIRE_TOKEN:-}" && "${GH_TOKEN:-}" != "${MOCK_GH_REQUIRE_TOKEN}" ]]; then
  printf 'gh: HTTP 401: Bad credentials\n' >&2
  exit 1
fi

if [[ -n "${MOCK_GH_EXIT_CODE:-}" && "${MOCK_GH_EXIT_CODE}" != "0" ]]; then
  printf '%s\n' "${MOCK_GH_STDERR:-gh: request failed}" >&2
  exit "${MOCK_GH_EXIT_CODE}"
fi

cat "${MOCK_GH_FIXTURE}"
EOF
chmod +x "${mock_bin}/gh"

run_cmd() {
  PATH="${mock_bin}:${PATH}" "${script_under_test}" "$@"
}

assert_fails_with_stderr() {
  local label="$1"
  local expected_stderr="$2"
  shift 2

  local stdout_file="${test_root}/last-stdout.txt"
  local stderr_file="${test_root}/last-stderr.txt"
  local exit_code=0

  if PATH="${mock_bin}:${PATH}" "${script_under_test}" "$@" >"${stdout_file}" 2>"${stderr_file}"; then
    printf 'FAIL [%s] expected non-zero exit\n' "${label}" >&2
    exit 1
  else
    exit_code=$?
  fi

  if [[ "${exit_code}" -eq 0 ]]; then
    printf 'FAIL [%s] expected non-zero exit\n' "${label}" >&2
    exit 1
  fi

  local out_content err_content
  out_content=$(cat "${stdout_file}")
  err_content=$(cat "${stderr_file}")

  assert_equal "${out_content}" "" "${label} empty stdout"
  assert_contains "${err_content}" "${expected_stderr}" "${label} stderr"
}

# 1. Token-based billing (credits) - pretty, oneline, json, raw
cat > "${test_root}/token-billing.json" <<'EOF'
{
  "login": "AndrewZurn",
  "copilot_plan": "business",
  "organization_login_list": ["dexcom-inc"],
  "token_based_billing": true,
  "quota_reset_date": "2027-01-01",
  "quota_reset_date_utc": "2027-01-01T00:00:00.000Z",
  "quota_snapshots": {
    "premium_interactions": {
      "entitlement": 300000,
      "remaining": 265147,
      "quota_remaining": 265147.0,
      "credits_used": 34927,
      "percent_remaining": 88.3,
      "overage_count": 0,
      "overage_permitted": true,
      "unlimited": false,
      "token_based_billing": true,
      "timestamp_utc": "2026-12-23T10:40:42.500-08:00"
    }
  }
}
EOF

pretty_out=$(MOCK_GH_FIXTURE="${test_root}/token-billing.json" run_cmd)
expected_pretty=$'GitHub Copilot Monthly Usage (AndrewZurn · business · dexcom-inc)\n  Used:       34,927 / 300,000 credits (11.6%)\n  Remaining:  265,147 / 300,000 credits (88.4%)\n  Resets:     2027-01-01'
assert_equal "${pretty_out}" "${expected_pretty}" "token-billing pretty"

oneline_out=$(MOCK_GH_FIXTURE="${test_root}/token-billing.json" run_cmd --oneline)
assert_equal "${oneline_out}" \
  "Copilot: 34,927 / 300,000 credits used (11.6%) | 265,147 left (88.4%) | resets 2027-01-01" \
  "token-billing oneline"

json_out=$(MOCK_GH_FIXTURE="${test_root}/token-billing.json" run_cmd --json)
assert_equal "$(printf '%s' "${json_out}" | jq -r '.used')" "34927" "json used"
assert_equal "$(printf '%s' "${json_out}" | jq -r '.remaining')" "265147" "json remaining"
assert_equal "$(printf '%s' "${json_out}" | jq -r '.entitlement')" "300000" "json entitlement"
assert_equal "$(printf '%s' "${json_out}" | jq -r '.percent_used')" "11.6" "json percent_used"
assert_equal "$(printf '%s' "${json_out}" | jq -r '.percent_remaining')" "88.4" "json percent_remaining"
assert_equal "$(printf '%s' "${json_out}" | jq -r '.api_percent_remaining')" "88.3" "json api_percent_remaining"
assert_equal "$(printf '%s' "${json_out}" | jq -r '.unit')" "credits" "json unit"

raw_out=$(MOCK_GH_FIXTURE="${test_root}/token-billing.json" run_cmd --raw)
assert_equal "$(printf '%s' "${raw_out}" | jq -r '.quota_snapshots.premium_interactions.credits_used')" "34927" "raw output"

# 2. Request-based billing preserves fractional quota_remaining when remaining is integer-truncated
cat > "${test_root}/request-billing.json" <<'EOF'
{
  "login": "octocat",
  "copilot_plan": "individual_pro",
  "organization_login_list": [],
  "quota_reset_date": "2027-01-01",
  "quota_snapshots": {
    "premium_interactions": {
      "entitlement": 300,
      "remaining": 250,
      "quota_remaining": 250.5,
      "percent_remaining": 83.5,
      "overage_count": 0,
      "overage_permitted": false,
      "unlimited": false
    }
  }
}
EOF

req_out=$(MOCK_GH_FIXTURE="${test_root}/request-billing.json" run_cmd --oneline)
assert_equal "${req_out}" \
  "Copilot: 49.5 / 300 requests used (16.5%) | 250.5 left (83.5%) | resets 2027-01-01" \
  "request-billing prefers fractional quota_remaining"

# 3. Conflicting root vs snapshot token_based_billing booleans
cat > "${test_root}/snapshot-false-root-true.json" <<'EOF'
{
  "login": "octocat",
  "copilot_plan": "business",
  "token_based_billing": true,
  "quota_snapshots": {
    "premium_interactions": {
      "entitlement": 300,
      "remaining": 250,
      "quota_remaining": 250.5,
      "credits_used": 0,
      "token_based_billing": false,
      "unlimited": false
    }
  }
}
EOF

sf_json=$(MOCK_GH_FIXTURE="${test_root}/snapshot-false-root-true.json" run_cmd --json)
assert_equal "$(printf '%s' "${sf_json}" | jq -r '.token_based_billing')" "false" "snapshot false overrides root true"
assert_equal "$(printf '%s' "${sf_json}" | jq -r '.unit')" "requests" "snapshot false uses requests unit"
assert_equal "$(printf '%s' "${sf_json}" | jq -r '.used')" "49.5" "snapshot false computes used from quota_remaining"

cat > "${test_root}/snapshot-true-root-false.json" <<'EOF'
{
  "login": "octocat",
  "copilot_plan": "business",
  "token_based_billing": false,
  "quota_snapshots": {
    "premium_interactions": {
      "entitlement": 100000,
      "remaining": 80000,
      "credits_used": 19500,
      "token_based_billing": true,
      "unlimited": false
    }
  }
}
EOF

st_json=$(MOCK_GH_FIXTURE="${test_root}/snapshot-true-root-false.json" run_cmd --json)
assert_equal "$(printf '%s' "${st_json}" | jq -r '.token_based_billing')" "true" "snapshot true overrides root false"
assert_equal "$(printf '%s' "${st_json}" | jq -r '.unit')" "credits" "snapshot true uses credits unit"
assert_equal "$(printf '%s' "${st_json}" | jq -r '.used')" "19500" "snapshot true uses credits_used"

# 4. Exhausted quota with overage
cat > "${test_root}/overage.json" <<'EOF'
{
  "login": "AndrewZurn",
  "copilot_plan": "business",
  "organization_login_list": ["dexcom-inc"],
  "token_based_billing": true,
  "quota_reset_date": "2027-01-01",
  "quota_snapshots": {
    "premium_interactions": {
      "entitlement": 300000,
      "remaining": 0,
      "credits_used": 305000,
      "percent_remaining": 0.0,
      "overage_count": 5000,
      "overage_permitted": true,
      "unlimited": false,
      "token_based_billing": true
    }
  }
}
EOF

overage_out=$(MOCK_GH_FIXTURE="${test_root}/overage.json" run_cmd)
assert_contains "${overage_out}" "  Used:       305,000 / 300,000 credits (101.7%)" "overage used"
assert_contains "${overage_out}" "  Remaining:  0 / 300,000 credits (0.0%)" "overage remaining"
assert_contains "${overage_out}" "  Overage:    5,000 credits" "overage line"

# 5. Negative remaining (legacy overage representation)
cat > "${test_root}/negative-remaining.json" <<'EOF'
{
  "login": "octocat",
  "copilot_plan": "business",
  "quota_reset_date": "2027-01-01",
  "quota_snapshots": {
    "premium_interactions": {
      "entitlement": 300,
      "remaining": -15,
      "percent_remaining": 0,
      "overage_count": 0,
      "overage_permitted": true,
      "unlimited": false
    }
  }
}
EOF

neg_json=$(MOCK_GH_FIXTURE="${test_root}/negative-remaining.json" run_cmd --json)
assert_equal "$(printf '%s' "${neg_json}" | jq -r '.used')" "315" "negative remaining used"
assert_equal "$(printf '%s' "${neg_json}" | jq -r '.remaining')" "0" "negative remaining clamped"
assert_equal "$(printf '%s' "${neg_json}" | jq -r '.percent_used')" "105" "negative remaining percent_used"

# 6. Unlimited quota
cat > "${test_root}/unlimited.json" <<'EOF'
{
  "login": "octocat",
  "copilot_plan": "enterprise",
  "quota_reset_date": "2027-01-01",
  "quota_snapshots": {
    "premium_interactions": {
      "unlimited": true,
      "entitlement": 0,
      "remaining": 0,
      "percent_remaining": 100.0
    }
  }
}
EOF

unlim_out=$(MOCK_GH_FIXTURE="${test_root}/unlimited.json" run_cmd --oneline)
assert_equal "${unlim_out}" "Copilot: unlimited | resets 2027-01-01" "unlimited oneline"

# 7. Zero entitlement does not divide by zero
cat > "${test_root}/zero-entitlement.json" <<'EOF'
{
  "login": "octocat",
  "copilot_plan": "free",
  "quota_snapshots": {
    "premium_interactions": {
      "unlimited": false,
      "entitlement": 0,
      "remaining": 0,
      "percent_remaining": 40.0
    }
  }
}
EOF

zero_json=$(MOCK_GH_FIXTURE="${test_root}/zero-entitlement.json" run_cmd --json)
assert_equal "$(printf '%s' "${zero_json}" | jq -r '.percent_used')" "60" "zero entitlement percent_used fallback"
assert_equal "$(printf '%s' "${zero_json}" | jq -r '.percent_remaining')" "40" "zero entitlement percent_remaining fallback"

# 8. Incomplete quota snapshots fail cleanly on stderr without fabricating counts
cat > "${test_root}/incomplete-empty.json" <<'EOF'
{
  "login": "octocat",
  "quota_snapshots": {
    "premium_interactions": {}
  }
}
EOF
MOCK_GH_FIXTURE="${test_root}/incomplete-empty.json" \
  assert_fails_with_stderr "empty quota object" "Incomplete Copilot quota data"

cat > "${test_root}/incomplete-missing-balance.json" <<'EOF'
{
  "login": "octocat",
  "quota_snapshots": {
    "premium_interactions": {
      "entitlement": 300,
      "percent_remaining": 75
    }
  }
}
EOF
MOCK_GH_FIXTURE="${test_root}/incomplete-missing-balance.json" \
  assert_fails_with_stderr "missing remaining balance" "Incomplete Copilot quota data"

# 9. Auth fallback to GITHUB_OAUTH when neither GH_TOKEN nor GITHUB_TOKEN is set
auth_log="${test_root}/auth.log"
fallback_out=$(
  env -u GH_TOKEN -u GITHUB_TOKEN \
    GITHUB_OAUTH="oauth-fallback-token" \
    MOCK_GH_REQUIRE_TOKEN="oauth-fallback-token" \
    MOCK_GH_LOG="${auth_log}" \
    MOCK_GH_FIXTURE="${test_root}/token-billing.json" \
    PATH="${mock_bin}:${PATH}" \
    "${script_under_test}" --oneline
)
assert_contains "${fallback_out}" "34,927 / 300,000 credits used" "oauth fallback succeeded"
assert_equal "$(wc -l < "${auth_log}" | tr -d ' ')" "2" "oauth fallback attempted default then oauth"

# 10. Explicit GH_TOKEN does not fall back to GITHUB_OAUTH
explicit_gh_log="${test_root}/explicit-gh.log"
if env GH_TOKEN="wrong-explicit-token" \
  GITHUB_OAUTH="oauth-fallback-token" \
  MOCK_GH_REQUIRE_TOKEN="oauth-fallback-token" \
  MOCK_GH_LOG="${explicit_gh_log}" \
  MOCK_GH_FIXTURE="${test_root}/token-billing.json" \
  PATH="${mock_bin}:${PATH}" \
  "${script_under_test}" --oneline >/dev/null 2>&1; then
  printf 'FAIL [explicit GH_TOKEN] expected failure without fallback\n' >&2
  exit 1
fi
assert_equal "$(wc -l < "${explicit_gh_log}" | tr -d ' ')" "1" "explicit GH_TOKEN did not retry with GITHUB_OAUTH"

# 11. Explicit GITHUB_TOKEN does not fall back to GITHUB_OAUTH
explicit_github_log="${test_root}/explicit-github.log"
if env -u GH_TOKEN \
  GITHUB_TOKEN="wrong-github-token" \
  GITHUB_OAUTH="oauth-fallback-token" \
  MOCK_GH_REQUIRE_TOKEN="oauth-fallback-token" \
  MOCK_GH_LOG="${explicit_github_log}" \
  MOCK_GH_FIXTURE="${test_root}/token-billing.json" \
  PATH="${mock_bin}:${PATH}" \
  "${script_under_test}" --oneline >/dev/null 2>&1; then
  printf 'FAIL [explicit GITHUB_TOKEN] expected failure without fallback\n' >&2
  exit 1
fi
assert_equal "$(wc -l < "${explicit_github_log}" | tr -d ' ')" "1" "explicit GITHUB_TOKEN did not retry with GITHUB_OAUTH"

# 12. Missing premium_interactions writes error to stderr with empty stdout
cat > "${test_root}/missing-quota.json" <<'EOF'
{"message": "Not Found"}
EOF
MOCK_GH_FIXTURE="${test_root}/missing-quota.json" \
  assert_fails_with_stderr "missing quota" "Not Found"

# 13. Help and invalid/conflicting flags (never invoke gh)
help_out=$(run_cmd --help)
assert_contains "${help_out}" "Usage: gh-copilot-usage" "help text"

conflict_log="${test_root}/conflict.log"
MOCK_GH_FIXTURE="${test_root}/token-billing.json" \
  MOCK_GH_LOG="${conflict_log}" \
  assert_fails_with_stderr "conflicting flags" "Conflicting output options" --json --oneline
if [[ -e "${conflict_log}" ]]; then
  printf 'FAIL [conflicting flags] mock gh should not have been invoked\n' >&2
  exit 1
fi

bogus_log="${test_root}/bogus.log"
MOCK_GH_FIXTURE="${test_root}/token-billing.json" \
  MOCK_GH_LOG="${bogus_log}" \
  assert_fails_with_stderr "unknown flag" "Unknown option: --bogus" --bogus
if [[ -e "${bogus_log}" ]]; then
  printf 'FAIL [unknown flag] mock gh should not have been invoked\n' >&2
  exit 1
fi

printf 'PASS gh-copilot-usage formatting, billing modes, auth fallback, and error handling\n'
