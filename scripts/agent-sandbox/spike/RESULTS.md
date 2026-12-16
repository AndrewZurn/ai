# Plan 01 decision: no-go pending live validation

Neither runtime is selected for Plan 02. The Mac now has a running
Microsandbox guest with a successful offline basic and browser workload.
Independent browser review, connected network policy, other Mac workloads and
the Arch/Omarchy handoff remain pending. Try Matchlock after a material
Microsandbox failure; do not infer a hypervisor failure from missing evidence.

## Original host preflight (2026-12-14, before provisioning)

Apple Silicon: macOS 27.2.1, Darwin 27.2.0, `arm64`, `kern.hv_support=1`,
12 online CPUs, 36 GiB total RAM, about 202 GiB free on the checkout filesystem.
Node 22.20.0. The HV flag is a capability hint, not proof of VM access.

| Command from repo root | Exit | Observable result |
|---|---:|---|
| `node scripts/agent-sandbox/spike/preflight.mjs microsandbox` | 1 | `msb --version`: `ENOENT`. No installed version observed. |
| `node scripts/agent-sandbox/spike/preflight.mjs matchlock` | 1 | `matchlock --version`: `ENOENT`. No installed version observed. |
| `node --test scripts/agent-sandbox/spike/*.test.mjs` | 0 | Five local checks passed. Synthetic baseline was rejected; the edited copy passed Node/Python/shell and detected the deliberate assertion exit `1`. No dependency downloads. |

## Live Mac follow-up (2026-12-14, after operator provisioning)

`msb --version` returned `msb 0.8.5`. `msb ls` and `msb inspect --format json`
showed `spike-microvm-spike.63cM6GCU` running with the native `linux/arm64`
image `localhost/spike-toolchain@sha256:fd91fa269df6509f4b770999f8389f128f84485418a0803bb7779a100d580894`.
The active config showed 4 vCPUs, 8192 MiB memory, a flat 32768 MiB root
disk, zero mounts, no secret injection or published ports, and default deny
for ingress and egress with no rules. Those are configuration observations,
not a substitute for negative isolation tests.

After provisioning, `node scripts/agent-sandbox/spike/preflight.mjs microsandbox`
exited `0` (`preflight-only`). All six current local spike checks passed.

`msb exec` (exit `0`) reported Linux 6.12.118 aarch64, four CPUs, 8,140,040 kB
`MemTotal` and a 32 GiB `/dev/vda` root. Tool versions in the guest: Bash 5.2.37,
Git 2.47.3, Node 22.24.0, Python 3.13.5, OpenJDK 21.0.13.1, Docker CLI 26.1.5,
Compose 2.26.1, Chromium 156.0.8078.129 and Playwright MCP 0.0.68. CLI presence
does not prove the guest Docker daemon works.

| Check | Evidence and provenance |
|---|---|
| Guest basic | Builder ran `PYTHONDONTWRITEBYTECODE=1 bash basic.sh` via `msb exec` as guest UID/GID 1000:1000 in `/workspace/input`. Exit `0`; the compound shell, Node and Python assertions passed on the edited fixture and the deliberate assertion exited `1`. No dependency cache needed. |
| Served candidate | Builder used guest `curl`, `cmp` and `sha256sum`: HTTP body, guest file and candidate HTML matched (`d33852a1af872a3bba5ae57b0ee8b9f1b234d84ca06d12b51c111a14a5d5a9a3`). `/proc/net/tcp` showed a listener on `127.0.0.1:8765`, and the app owned by guest UID 1000 responded across commands. |
| Offline browser workload | Operator reports the pinned MCP client passed the click/state/screenshot check with prepared offline dependencies. Builder verified `/opt/spike-npm-cache` exists and both `browser-evidence/confirmed.png` in the guest and the operator's copy in `$TMPDIR/microvm-spike.63cM6GCU/confirmed.png` hash to `c5dd891a05f2d2808691383248c6900cd25d720c9bfbb46b3800a8e46b6b34ac`. Builder also verified the guest browser script and lockfile match the candidate. |
| Independent reviewer transport | Builder got MCP initialization and the needed tools from the guest server over `msb exec --stream` as guest UID/GID 1000:1000. Neither reviewer-scoped MCP binding is verified. No independent browser interaction or review artifact is claimed. See the [live handoff](README.md#live-mac-browser-review-handoff). |

## Connected policy research (not acceptance evidence)

Documentation review: Microsandbox documents host-controlled destination and
port rules, strict hostname matching and TLS inspection. A hostname match
alone is not a request method/path test. No configuration enforcing the
required artifact and method boundary was demonstrated. Matchlock documents
host-side HTTP(S) method/path hooks through its SDK or wire API; its CLI hostname
list alone does not provide that boundary, and its docs say an empty host
allowlist matches all hosts. Neither is approved for connected execution based
on documentation alone.

Read-only public metadata checks (not guest traffic): `HEAD` of the npm MCP
tarball returned `200`; `HEAD` of the Gradle ZIP at `downloads.gradle.org`
returned `307` to `github.com`, then `302` to `release-assets.githubusercontent.com`.
`HEAD` of the Docker Hub Redis 7.4 manifest reference returned `401` with the
`auth.docker.io/token` bearer challenge and `repository:library/redis:pull`
scope. No token was fetched and no blob CDN redirects were observed. The live
guest's configured registry list is **empty** (offline). The runbook's endpoint
table is a proposed flow inventory, not an enforced connected policy.

## Acceptance matrix

| Check | macOS/arm64 (Microsandbox, then Matchlock) | Arch/Omarchy + KVM |
|---|---|---|
| Node, Python, shell | Guest tests passed; host-file preservation unverified | Pending operator handoff |
| Gradle and private Docker | Not run | Pending operator handoff |
| Playwright MCP and retrieved screenshot | Operator offline check passed; guest and host screenshot hashes match; independent reviewer interaction pending | Pending operator handoff |
| Network reads, publish/path/redirect denials, and host/private/public isolation | Not run; no verified connected policy | Pending operator handoff |
| Files, identity and uncommitted workspace isolation | Not run | Pending operator handoff |
| Lifecycle, limits, cancellation and clean second run | App responds across commands and configured sizing observed; deadline, cancellation, teardown and second run not exercised | Pending operator handoff |

Matchlock live trials have not run. The live Mac guest stays up for review.
No comparable timing measurements were collected. Sample count is zero for cold
image preparation, warm VM startup, workspace transfer, exec overhead, cold
and warm Gradle, Docker readiness, browser readiness, peak VM memory and
teardown. Do not compare runtimes on these data.

## Handoff

1. Operator/controller: bind each reviewer's own MCP to the existing guest over
   stdio. Collect independent screenshots and snapshots before teardown.
2. Run remaining workloads with no host mounts, credentials, host sockets or
   published ports. Separately enforce and validate the connected policy;
   do not claim a cold network pass from preloaded dependencies.
3. Publish the Linux handoff with the same matrix, workloads and measurement
   units. Select a runtime only after both hosts pass the isolation, workload
   and lifecycle gates.
