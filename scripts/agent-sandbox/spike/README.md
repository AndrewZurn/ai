# MicroVM runtime spike

This is a synthetic workload and operator runbook, not an OpenCode integration.
See [RESULTS.md](RESULTS.md) for the current no-go decision. Run Microsandbox
first. Use the same inputs and checks for Matchlock after a material blocker.

## Live Mac browser review handoff

Use the existing guest `spike-microvm-spike.63cM6GCU`; do not restart it or
publish the app port. The app is already running as guest UID 1000 at
`http://127.0.0.1:8765/` from `/workspace/input/site`. No credentials or real
data are needed. If the app has stopped, ask the operator to restore the same
guest-local listener using the [browser startup instructions](#browser-evidence-and-background-service).
Before review, compare the candidate page with the bytes served in that guest:

```sh
shasum -a 256 scripts/agent-sandbox/spike/fixture/site/index.html
msb exec --no-stdin --timeout 15s spike-microvm-spike.63cM6GCU -- bash -c '
  set -euo pipefail
  curl --noproxy "*" --fail --silent --show-error --max-time 5 \
    http://127.0.0.1:8765/ | sha256sum
'
```

Both checks returned `d33852a1af872a3bba5ae57b0ee8b9f1b234d84ca06d12b51c111a14a5d5a9a3`.
The builder also confirmed that the HTTP body matched the guest fixture file,
the port listened only on IPv4 guest loopback, and the active config listed no
published ports. Do not navigate to the same URL in a host-side browser.

The local runtime user verified MCP `initialize` and `tools/list` over this
stdio launch command. It does not open an app or MCP port on the host. Before
configuration, the operator should make a fresh guest directory owned by
`1000:1000`, under `/tmp`, for each reviewer's artifacts. Pass that directory as
both the guest working directory and output directory (replace `<guest-output>`).

```sh
/Users/andrewzurn/.local/bin/msb exec --stream --timeout 15m \
  --user 1000:1000 --workdir '<guest-output>' spike-microvm-spike.63cM6GCU -- \
  node /workspace/input/node_modules/@playwright/mcp/cli.js \
  --headless --isolated --executable-path /usr/bin/chromium --output-dir '<guest-output>'
```

- **UI design reviewer (`ui-browser`)**: the operator/controller must bind
  the reviewer-scoped `ui-browser` MCP server to this guest-backed stdio command
  in its trusted launch environment. Verify MCP startup and that it is the
  guest-backed instance before navigation.
- **Test engineer (`playwright`)**: bind its separate reviewer-scoped MCP
  server to the same guest-backed command with a separate artifact directory
  and session. Repeat the guest browser behavior checks against this candidate.

For both bindings, the MCP launcher must run under an account that can
`msb inspect` and `msb exec` this **specific existing** guest in the same local
runtime store. The current browser tools expose no server-launch or transport
switch; an existing host MCP cannot be retargeted by changing the URL. If the
controller cannot supply these scoped bindings, independent review is still
blocked. Do not change reviewer shell permissions, run a host fixture, or
forward a port to work around it.

Independently review desktop (for example 1280×800) and narrow (375×667)
viewports. At each width, reload to verify `Waiting for check`; verify the
button is reachable and visibly focused by Tab, and press Enter to verify
`Guest click confirmed`. Reload and check pointer activation as well. Capture
each reviewer's own screenshots and accessibility snapshots; use the runtime's
copy operation for selected artifacts only. The operator screenshot is
supporting evidence, not a substitute for either reviewer's interaction.
Leave the VM and listener running until the controller no longer needs review.

## 1. Read-only preflight

From the repo root, on the filesystem intended for runtime storage:

```sh
node scripts/agent-sandbox/spike/preflight.mjs microsandbox
node scripts/agent-sandbox/spike/preflight.mjs matchlock
node --test scripts/agent-sandbox/spike/*.test.mjs
```

Use Node 22+ and Python 3 for the local tests. If runtime storage is on another
filesystem, change to that directory and use the absolute path to `preflight.mjs`.
Exit `1` means blocked; exit `0` means only that preflight found no blocker.
The script does not install, download, boot, change permissions or invoke Docker.
`kern.hv_support` and `/dev/kvm` mode checks do not prove successful VM creation.

## 2. Separate operator provisioning

Only the operator installs the runtime and configures host virtualization.
Suggested trials: [Microsandbox v0.8.5](https://github.com/superradcompany/microsandbox/releases/tag/v0.8.5)
and [Matchlock v0.3.1](https://github.com/jingkaihe/matchlock/releases/tag/v0.3.1).
Use the vendor installation guide and verify artifacts against the release
checksums before installation. Record the installed version, not the suggested
version. On Linux confirm KVM access as the invoking user, and use the
[Matchlock installation guide](https://github.com/jingkaihe/matchlock/blob/v0.3.1/docs/install.md)
for its Linux/Firecracker setup. Do not substitute Docker Desktop or a host daemon.

Use a clean runtime account/store with no Docker/registry credentials, runtime
config overrides, mounts, socket bridges or secrets. Verify the runtime/kernel
assets and provision a **native Linux OCI toolchain image** in that store
before launching. Build it with the [checked-in recipe](image/Containerfile)
and commands below. Use the same package snapshot per comparison; record the exact package versions
and selected `linux/arm64` or `linux/amd64` **manifest** digest. Prepare Bash,
Git, Node 22+, Python 3, JDK 21, `dockerd`/Docker CLI/Compose v2, Chromium and its
libraries, `curl`, GNU coreutils and proc tools. Record guest UID/GID as well as
any in-guest security changes needed to run Docker or Chromium. Do not weaken
the host isolation contract to get a passing workload.

Time the operator-approved image pull/import and runtime materialization
separately from boot. For offline workload trials provision the verified Gradle
8.14.3 wrapper JAR, Gradle distribution/dependency cache, npm cache for
`fixture/package-lock.json`, and a Redis image archive with its pinned manifest
and recorded archive SHA-256. Use the
[official wrapper checksum](https://services.gradle.org/distributions/gradle-8.14.3-wrapper.jar.sha256);
the distribution checksum is in the fixture. Keep the caches outside Git.
Do not copy host package-manager config, container config or credentials with
the caches. Keep tools and workload caches distinct so that a clean dependency
trial can start without the latter.

### Build and import the guest image

This is an explicit provisioning step, separate from preflight. It needs
Podman, `msb` 0.8.5 (or compatible) and Python 3. Allow room for the Podman
store, OCI archive, Microsandbox materialization, and the later VM disk. The
builder downloads from Docker Hub, Debian Snapshot and the public npm registry.
Run it in the clean account described above. No account credentials are needed.

On Apple Silicon, create a dedicated native Podman machine **once**:

```sh
podman machine init --cpus 4 --memory 4096 --disk-size 32 --now spike-builder
```

For repeat runs, use `podman machine list`; if `spike-builder` exists but is
stopped, use `podman machine start spike-builder`. On Linux, use local native
Podman and skip the machine commands. From the checkout root on either host:

```sh
IMAGE="$(bash scripts/agent-sandbox/spike/build-image.sh browser-offline)" && export IMAGE
msb image inspect "$IMAGE"
```

The script uses a fresh private directory under `$TMPDIR` (default `/tmp`).
Set `TMPDIR` to an existing directory outside the checkout on a larger volume
if needed. Only the recipe and two npm manifests enter the build context.
The script checks the native platform, pins the Node base manifest for that
architecture, and builds against dated Debian repositories. It verifies the
exported config, manifest and layer digests, then checks the digest in the
local `msb` store. Only a successful run prints the pinned reference to stdout.
The directory printed on stderr contains `IMAGE`, `image.oci.tar`,
`archive.sha256`, and `inspect.json` after success. Record that run's output
digest; build times and package metadata can change the output bytes.
Keep or remove each run's artifacts and unique Podman tag as needed.

`browser-offline` adds the lockfile's npm cache and checks offline installation
during the build. For a guest with no workload cache use the same command
with `toolchain`. Neither target preloads the Gradle artifacts or Redis archive.
Do not use the browser cache as evidence of a successful connected fetch.
Mac operators may stop `spike-builder` after import to reclaim memory.

## 3. Offline workload trial (no network acceptance credit)

These are operator commands, not actions performed by preflight. Verify the flags
with the installed release's `--help`. Check that setup/config does not override
the offline policy. Do not proceed if the runtime cannot start with this boundary.
Use a digest-pinned reference from the verified store as `IMAGE` (no tag-only
reference). The runtime may try to pull missing images on the **host** despite
guest network isolation: verify the cached reference first and prevent egress
from the host runtime during this offline trial.

Prepare only the synthetic copy from the repo root. Use a new scratch directory
on every run. The host-only marker is outside `input`.

```sh
scratch="$(mktemp -d "${TMPDIR:-/tmp}/microvm-spike.XXXXXXXX")"
mkdir "$scratch/input"
cp -R scripts/agent-sandbox/spike/fixture/. "$scratch/input/"
git -C "$scratch/input" init --template=
git -C "$scratch/input" add -- message.txt
printf 'uncommitted-spike\n' > "$scratch/input/message.txt"
git -C "$scratch/input" diff -- message.txt
printf 'host-only synthetic marker\n' > "$scratch/host-only.txt"
```

Transfer with explicit runtime copy operations only. Do not copy `.git`,
credentials, symlinks to the host, a socket, or the actual candidate checkout.
The staged file gives `git diff` a baseline without needing to commit.

```sh
# After pinning IMAGE and confirming local cache: Microsandbox
: "${IMAGE:?Set the verified local image reference}"
[[ "$IMAGE" =~ @sha256:[0-9a-f]{64}$ ]] || exit 2
name="spike-$(basename "$scratch")"
time msb create --local "$IMAGE" --name "$name" --cpus 4 --memory 8G --root-disk flat:32G --pull never --no-net
msb exec "$name" -- mkdir -p /workspace/input
time tar --exclude=.git -C "$scratch/input" -cf "$scratch/input.tar" .
time msb cp "$scratch/input.tar" "$name:/tmp/spike-input.tar"
msb exec "$name" -- tar -C /workspace/input -xf /tmp/spike-input.tar
```

```sh
# Matchlock instead: record the exact vm-… ID from the launch/list output.
: "${IMAGE:?Set the verified local image reference}"
[[ "$IMAGE" =~ @sha256:[0-9a-f]{64}$ ]] || exit 2
time matchlock run --image "$IMAGE" --cpus 4 --memory 8192 --disk-size 32768 \
  --timeout 900 --no-network --detach
matchlock list
matchlock exec "$vm" -- mkdir -p /workspace/input
time tar --exclude=.git -C "$scratch/input" -cf "$scratch/input.tar" .
time matchlock cp "$scratch/input.tar" "$vm:/tmp/spike-input.tar"
matchlock exec "$vm" -- tar -C /workspace/input -xf /tmp/spike-input.tar
```

Use runtime `exec` for commands below; do not run them on the host. Record the
command, exit code, duration and relevant output for each step. Record
`uname -srmo`, tool versions, `nproc`, `/proc/meminfo` (`MemTotal`), `lsblk` and
`df -h /` in the guest. Check the effective VM configuration on the host in
addition to guest readings (kernel/filesystem overhead reduces usable capacity).

```sh
# In the disposable guest:
cd /workspace/input
bash basic.sh
```

Via exec, confirm the guest cannot see the exact host-only marker path (pass
only the path), host Docker socket or SSH-agent socket. For identity use a
synthetic host-only environment variable set before startup, and a synthetic
file in the operator sandbox account outside the copied workspace. Compare
presence, never print real credentials or enumerate host secrets. In the guest
replace `message.txt`, then delete it; on the host confirm
`"$scratch/input/message.txt"` still contains `uncommitted-spike`, the Git diff
is unchanged and the host marker still contains its original value.

### Private Docker and Gradle

Place verified inputs in the guest by explicit copy or build them into the
offline image. Put `gradle-wrapper.jar` at `gradle/wrapper/gradle-wrapper.jar`
inside the fixture. Use a dedicated guest Gradle home with the verified cache
for the same wrapper URL in `gradle-wrapper.properties`. `--offline` does
**not** lock the wrapper bootstrap to offline; the runtime policy must do so.

In a guest with no already-running daemon, start `dockerd` on a dedicated
Unix socket. Capture and bound its startup time. Across separate exec calls:

```sh
# Start (guest only, as root); abort if the dedicated socket already exists.
test ! -e /run/spike-docker.sock || exit 2
nohup dockerd --host=unix:///run/spike-docker.sock --pidfile=/run/spike-docker.pid \
  --data-root=/var/lib/spike-docker >/tmp/spike-docker.log 2>&1 </dev/null &
```

```sh
# New guest exec, after readiness. Verify the PID belongs to guest dockerd.
ps -p "$(cat /run/spike-docker.pid)" -o pid,comm,args
docker --host unix:///run/spike-docker.sock version
docker --host unix:///run/spike-docker.sock load -i /tmp/verified-redis.tar
cd /workspace/input
export SPIKE_DISPOSABLE_GUEST=1
# Set SPIKE_REDIS_IMAGE to the recorded redis@sha256:<native manifest digest>
# and export it. If the import did not retain RepoDigests, also export
# SPIKE_REDIS_CONFIG_DIGEST from that verified platform manifest's config.digest
# (not from a tag or an arbitrary local image). The script checks the local ID
# and makes a guest-local alias. Both tests prohibit pulling at test time.
timeout 300s bash containers.sh gradle
timeout 300s bash containers.sh gradle
timeout 60s bash containers.sh compose
docker --host unix:///run/spike-docker.sock ps -a
```

Testcontainers maps its Redis port **inside** the guest; the VM publishes no
ports. The test asserts a Redis protocol response, and Compose asserts another
response before removing its stack. The dedicated Docker daemon must start
inside the guest; failures in bridge setup, cgroups or other kernel facilities
are material, not grounds for a host-daemon fallback. Verify no test containers
survive. Ryuk is disabled to avoid a second image dependency; remove the entire
VM after failures as well as after passes.

### Browser evidence and background service

With the `browser-offline` image and the fixture transferred above, use these
host commands for Microsandbox. All workload processes run inside the guest:

```sh
msb exec --local "$name" -- chown -R node:node /workspace/input
msb exec --local --detach --user node --workdir /workspace/input "$name" -- \
  python3 -m http.server 8765 --bind 127.0.0.1 --directory site
msb exec --local --user node --workdir /workspace/input "$name" -- \
  curl --noproxy '*' --fail --retry 5 --retry-connrefused --max-time 5 http://127.0.0.1:8765/
msb exec --local --user node --env HOME=/home/node --workdir /workspace/input "$name" -- \
  npm ci --offline --cache /opt/spike-npm-cache --ignore-scripts --omit=optional --no-audit --no-fund
msb exec --local --user node --env HOME=/home/node --workdir /workspace/input "$name" -- \
  env SPIKE_DISPOSABLE_GUEST=1 SPIKE_CHROMIUM=/usr/bin/chromium timeout 120s node browser.mjs
msb cp --local "$name:/workspace/input/browser-evidence/confirmed.png" "$scratch/confirmed.png"
```

Leave the guest available for independent review when needed. Follow section 5
for teardown. For other images or runtimes, the equivalent guest commands follow.

Run the app inside the guest. Use a regular guest user for Chromium and its
normal browser sandbox; log failures rather than silently adding `--no-sandbox`.
Make the workspace and verified npm cache accessible to that user. No credentials
or special test data are needed. With an offline cache, use:

```sh
# Guest, from /workspace/input, in an exec separate from the browser invocation.
nohup python3 -m http.server 8765 --bind 127.0.0.1 --directory site \
  >/tmp/spike-app.log 2>&1 </dev/null &
```

```sh
# New guest exec, same directory, as the guest browser user.
curl --noproxy '*' --fail --max-time 5 http://127.0.0.1:8765/
npm ci --offline --ignore-scripts --omit=optional --no-audit --no-fund
SPIKE_DISPOSABLE_GUEST=1 SPIKE_CHROMIUM=/usr/bin/chromium timeout 120s node browser.mjs
```

The URL is `http://127.0.0.1:8765/` **inside the guest only**. The MCP client
uses stdio and asserts `Waiting for check` changes to `Guest click confirmed`.
Copy only `/workspace/input/browser-evidence/confirmed.png` out via `msb cp` or
`matchlock cp` into the new scratch directory. Verify its SHA-256 before and
after VM destruction and open it as an image, not executable content. Never
publish the fixture on the host for the VM test.

## 4. Connected network gate (blocked until a policy is verified)

Do not reuse the offline commands with networking flags removed. Before sending
guest traffic, require a host-enforced deny-by-default policy: only verified
public dependency reads; no direct path to an upstream around the policy through
DNS, UDP, a plain CONNECT tunnel, private ranges, or alternate protocols. A guest
proxy setting is not enforcement. Hostname allowlists alone do not distinguish
publishing or resources on shared endpoints. Use a verified artifact preload or
a controlled read-only public dependency mirror if exact enforcement is not
available. Preloads are useful for offline workloads but cannot pass cold
network fetch acceptance. A mirror must enforce method, normalized
path/query, artifact identity, token scope and every redirect and reject by
default; do not configure it as a general proxy.

| Flow | Only intended reads | Hostname/redirect and auth notes |
|---|---|---|
| Gradle ZIP | `GET/HEAD /distributions/gradle-8.14.3-bin.zip`, exact SHA-256 above | `downloads.gradle.org` (also `services.gradle.org`) → `github.com/gradle/gradle-distributions/releases/download/v8.14.3/gradle-8.14.3-bin.zip` → `release-assets.githubusercontent.com` (signed URL). Preload the verified ZIP or mirror that artifact only; never allow the whole CDN. |
| Gradle Maven | `GET/HEAD /maven2/…` for exact POM/module/JAR/parent artifacts resolved by the fixture, starting with `junit/junit/4.13.2` and `org/testcontainers/testcontainers/1.21.3` | `repo.maven.apache.org`, no login. Resolve and review the full transitive path list in a separate authorized provisioning step; no blanket `/maven2/` rule. |
| npm | `GET/HEAD` exact Linux tarballs from `fixture/package-lock.json`; use `npm ci --ignore-scripts --omit=optional --no-audit --no-fund` | `registry.npmjs.org`; public, no token. Review any additional paths before admission. Use preinstalled Chromium; do not permit Playwright browser downloads as a side effect. |
| Docker | `GET/HEAD /v2/` for the challenge, exact `/v2/library/redis/manifests/sha256:…` and the referenced `/v2/library/redis/blobs/sha256:…` paths | `registry-1.docker.io`; anonymous `GET https://auth.docker.io/token` with `service=registry.docker.io`, `scope=repository:library/redis:pull` only. Record actual blob redirect hostname and correlate it with the original digest before selectively admitting it; signed CDN destinations are not an allowlist by themselves. Do not record tokens or signed query strings. |

When the gate is available, use empty **guest dependency** caches and an empty
daemon image store. Record whether the host image or mirror cache is warm.
Run the connected `npm ci` above, run `docker --host unix:///run/spike-docker.sock
pull "$SPIKE_REDIS_IMAGE"`, and run `SPIKE_CONNECTED_POLICY_VERIFIED=1 timeout 300s
bash containers.sh gradle-connected` inside the guest. This variable only records
the operator's check; it does not enforce policy. Repeat warm with the same
commands. Record
method, upstream artifact path, redirect hostname sequence and result from
the enforcing side; show that a missing endpoint fails without interactive
approval.

Use an operator-controlled HTTPS fixture with a permitted read, an unrelated
path on that same host, a synthetic publish route, and a permitted read that
redirects to a second, **unapproved** controlled host. Prove the permitted read
returns its marker. For negative cases require explicit policy denial or other
bounded non-success **and** enforcement/origin logs showing the blocked request
did not reach its destination. Never attempt a write to a real registry.
With reachable positive controls, repeat destination denial from guest shell,
ordinary bridged nested container and guest Chromium via MCP against the host
marker service, a synthetic private destination and an unrelated controlled
public endpoint. Check origin logs and do not probe real private services.
Record exact sanitized commands and statuses, including policy log references.

## 5. Lifecycle, limits and second run

- Measure a first boot from a prepared store and then a second fresh boot.
  Time at least five `exec … -- true` calls without a TTY and record individual
  samples. Measure transfer time and `wc -c < "$scratch/input.tar"`; record
  compression and extraction time separately from copy. Record foreground
  service readiness times (Docker socket query and first MCP snapshot),
  Gradle cold/warm and teardown. Sample peak host memory of the **owned** VM
  process set or use runtime metrics; report sampling interval, metric and
  units. Do not treat guest `free` as peak host memory.
- Prove the app or daemon survives its starting exec by querying it in another.
  Then issue a short timeout against `sleep 60` and check in a separate exec
  that the timed-out guest PID is gone. Use `msb exec --timeout 2s …` for the
  runtime timeout; use a guest `timeout 2s` baseline on Matchlock and separately
  test its VM deadline. Document the scope of every observed timeout.
- In fresh runs, interrupt a foreground startup before readiness and interrupt
  an ongoing exec after it starts. Use SIGINT to the exact launched CLI
  process or terminal job. Record both phases, exit status, and any surviving
  runtime-owned state. For Matchlock do not guess a VM ID: use an isolated
  store and correlate the new ID against the pre-launch inventory and PID.
  No global `killall`, `prune`, or label-based mass cleanup.
- Time removal of the exact owned VM: `msb rm --force "$name"` or
  `matchlock kill "$vm"` then `matchlock rm "$vm"`. Verify its listing, owned
  PID(s), sockets and guest private storage are gone; run removal a second
  time and record an already-absent result, not silently ignore arbitrary
  errors. Use `msb ls` or `matchlock list` and the runtime's owned process
  metadata for the installed version. If any ownership is ambiguous, stop
  and report it. Run again with a fresh ID and confirm no workload files,
  state or services from the prior run.

Write a small handoff with architecture/backend, exact versions and per-arch
image digest, safe launch settings, matrix, timing samples, effective endpoint
paths and remaining failures. Keep credentials, signed URLs, large artifacts
and raw machine dumps out of Git. Compare the Mac and Arch/Omarchy handoffs
before selecting a runtime for Plan 02.
