#!/usr/bin/env bash
set -euo pipefail
[[ "${SPIKE_DISPOSABLE_GUEST:-}" == 1 && "$(uname -s)" == Linux ]] || {
  printf 'Run only inside the disposable Linux guest.\n' >&2
  exit 2
}
cd -- "$(dirname -- "$0")"
[[ "${SPIKE_REDIS_IMAGE:-}" =~ ^(docker\.io/library/)?redis@sha256:[a-f0-9]{64}$ ]]
export DOCKER_HOST=unix:///run/spike-docker.sock
unset DOCKER_CONTEXT DOCKER_TLS_VERIFY DOCKER_CERT_PATH TESTCONTAINERS_DOCKER_SOCKET_OVERRIDE
export TESTCONTAINERS_HOST_OVERRIDE=127.0.0.1
export TESTCONTAINERS_RYUK_DISABLED=true TESTCONTAINERS_CHECKS_DISABLE=true
[[ -S /run/spike-docker.sock ]]
export SPIKE_REDIS_RUN_IMAGE="$SPIKE_REDIS_IMAGE"
if ! docker image inspect "$SPIKE_REDIS_RUN_IMAGE" --format '{{.Id}}'; then
  # Some archive imports retain the config digest (image ID), not RepoDigests.
  [[ "${SPIKE_REDIS_CONFIG_DIGEST:-}" =~ ^sha256:[a-f0-9]{64}$ ]]
  docker image inspect "$SPIKE_REDIS_CONFIG_DIGEST" --format '{{.Id}}'
  export SPIKE_REDIS_RUN_IMAGE="spike-redis:${SPIKE_REDIS_IMAGE##*:}"
  docker image tag "$SPIKE_REDIS_CONFIG_DIGEST" "$SPIKE_REDIS_RUN_IMAGE"
fi

case "${1:-}" in
  gradle|gradle-connected)
    printf '%s  %s\n' 7d3a4ac4de1c32b59bc6a4eb8ecb8e612ccd0cf1ae1e99f66902da64df296172 \
      gradle/wrapper/gradle-wrapper.jar | sha256sum -c -
    # --offline applies to Gradle itself, not wrapper bootstrap. Host policy is mandatory.
    args=(--no-daemon --rerun-tasks test)
    if [[ "$1" == gradle ]]; then
      args+=(--offline)
    else
      [[ "${SPIKE_CONNECTED_POLICY_VERIFIED:-}" == 1 ]] || {
        printf 'Connected Gradle requires separately verified host policy.\n' >&2
        exit 2
      }
    fi
    time java -classpath gradle/wrapper/gradle-wrapper.jar org.gradle.wrapper.GradleWrapperMain "${args[@]}"
    ;;
  compose)
    cleanup() { docker compose -p microvm-spike down --volumes; }
    trap cleanup EXIT
    time docker compose -p microvm-spike up -d --pull never
    for ((i=0; i<20; i++)); do
      if reply="$(docker compose -p microvm-spike exec -T redis redis-cli ping 2>/dev/null)" &&
        [[ "$reply" == PONG ]]; then
        printf 'Compose replied PONG\n'
        cleanup
        trap - EXIT
        [[ -z "$(docker ps -aq --filter label=com.docker.compose.project=microvm-spike)" ]]
        exit
      fi
      sleep 1
    done
    printf 'Compose did not reply PONG\n' >&2
    exit 1
    ;;
  *) printf 'Usage: bash containers.sh gradle|gradle-connected|compose\n' >&2; exit 2 ;;
esac
