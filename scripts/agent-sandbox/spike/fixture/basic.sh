#!/usr/bin/env bash
set -euo pipefail
cd -- "$(dirname -- "$0")"

node -e 'require("node:assert/strict").equal(require("node:fs").readFileSync("message.txt", "utf8").trim(), "uncommitted-spike")'
python3 -m unittest discover -s . -p 'test_message.py'
value="$(printf 'ALPHA\nBETA\n' | tr '[:upper:]' '[:lower:]' | grep '^beta$')"
[[ "$value" == beta ]]
printf 'compound shell passed\n'

status=0
node -e 'require("node:assert/strict").equal(1, 2)' || status=$?
printf 'deliberate assertion exit=%s\n' "$status"
[[ "$status" == 1 ]]
