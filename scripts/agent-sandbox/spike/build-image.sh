#!/usr/bin/env bash
set -euo pipefail
umask 077

usage() {
  printf 'Usage: bash build-image.sh {browser-offline|toolchain}\n'
  printf 'Build on native Podman, verify the archive, and import into local Microsandbox.\n'
  printf 'stdout: verified IMAGE reference. stderr: progress and artifact directory.\n'
}

case "${1:-}" in
  -h|--help) usage; exit 0 ;;
  browser-offline|toolchain) target=$1 ;;
  *) usage >&2; exit 2 ;;
esac
[[ $# == 1 ]] || { usage >&2; exit 2; }

for tool in podman msb python3; do
  command -v "$tool" >/dev/null || { printf 'Missing %s\n' "$tool" >&2; exit 1; }
done
# Official node:22-trixie-slim, pinned to each native child manifest.
case "$(uname -m)" in
  arm64|aarch64)
    arch=arm64
    base=8a8effa30b0818522374f64c510654e543c79592485580d4b8633bbda46e4513 ;;
  x86_64)
    arch=amd64
    base=da924ad3f63821db0b36c849e9bef925fed4201f7d6172944e6c9a2a95f84db2 ;;
  *) printf 'Unsupported architecture\n' >&2; exit 1 ;;
esac
builder=(podman)
if [[ "$(uname -s)" == Darwin ]]; then
  builder+=(--connection spike-builder)
fi
builder_platform="$("${builder[@]}" info --format '{{.Host.OS}}/{{.Host.Arch}}')"
if [[ "$builder_platform" != "linux/$arch" ]]; then
  printf 'Expected a native linux/%s builder; found %s\n' "$arch" "$builder_platform" >&2
  exit 1
fi

spike_dir="$(cd -- "$(dirname -- "$0")" && pwd)"
work="$(mktemp -d "${TMPDIR:-/tmp}/spike-image.XXXXXXXX")"
printf 'Build artifacts: %s\n' "$work" >&2
mkdir "$work/context"
cp "$spike_dir/image/Containerfile" "$spike_dir/fixture/package.json" \
  "$spike_dir/fixture/package-lock.json" "$work/context/"

# A unique tag prevents concurrent builds from exporting each other's image.
repo=localhost/spike-toolchain
tag="$repo:$target-$arch-${work##*.}"
archive="$work/image.oci.tar"
time "${builder[@]}" build --platform "linux/$arch" --format oci --target "$target" \
  --build-arg "BASE=docker.io/library/node@sha256:$base" \
  --tag "$tag" "$work/context" >&2
"${builder[@]}" save --format oci-archive --output "$archive" "$tag" >&2
digest="$(python3 "$spike_dir/image/verify-oci.py" "$archive" "$arch")"
image="$repo@$digest"
if command -v sha256sum >/dev/null; then
  (cd "$work" && sha256sum image.oci.tar) > "$work/archive.sha256"
else
  (cd "$work" && shasum -a 256 image.oci.tar) > "$work/archive.sha256"
fi

# In msb 0.8.5 image commands use the local store and reject --local.
# Archive import registers explicit references; a named tag alone does not
# make repo@digest resolvable by `image inspect` or an offline launch.
time msb image load --materialize flat --input "$archive" --tag "$image" >&2
msb image inspect --format json "$image" > "$work/inspect.json"
python3 -c '
import json, sys
if json.load(sys.stdin)["digest"] != sys.argv[1]:
    sys.exit("Imported manifest digest does not match the archive")
' "$digest" < "$work/inspect.json"

printf '%s\n' "$image" > "$work/IMAGE"
printf '%s\n' "$image"
