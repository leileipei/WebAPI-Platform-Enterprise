#!/usr/bin/env bash
# These jobs own the entire disposable hosted runner, including its Docker daemon.
set -euo pipefail
cd "$(dirname "$0")/.."
[[ $# == 1 && "${RUNNER_ENVIRONMENT:-}" == github-hosted && "${GITHUB_ACTIONS:-}" == true ]] || {
  echo "Use a fresh GitHub-hosted runner for this workflow." >&2
  exit 2
}
[[ "$GITHUB_SHA" == "$(git rev-parse HEAD)" && -z "$(git status --porcelain)" ]]
export WEBAPI_NODE
WEBAPI_NODE="$(command -v node)"
case "$1" in
  installation)
    mkdir -p .runtime/tests
    node --input-type=module <<'JS'
import images from './deploy/images.lock.json' with {type:'json'};
import {execFileSync} from 'node:child_process';
for (const image of Object.values(images)) {
  execFileSync('docker', ['pull', image], {stdio:'inherit'});
}
JS
    export WEBAPI_RUNTIME_TEST_NETWORK_POOL=10.248
    "$WEBAPI_NODE" --input-type=module <<'JS'
import {buildRelease} from './scripts/runtime/build.mjs';
import {resolve} from 'node:path';
import assert from 'node:assert/strict';
const revision = process.env.GITHUB_SHA;
const result = await buildRelease({
  revision, directory: resolve('.runtime/local-build'),
  buildUser: process.getuid() ? process.getuid() + ':' + process.getgid() : undefined,
});
assert.equal(result.sourceRevision, revision);
JS
    exec bash scripts/check-local-runtime.sh integration
    ;;
  core|observability)
    pnpm --dir console build
    if [[ "$1" == core ]]; then exec bash scripts/e2e.sh; fi
    exec bash scripts/check-observability-loop.sh faults
    ;;
  policies|settings|sso)
    # The specialized suites consume a pre-filled, read-only NuGet seed.
    seed=webapi-enterprise-core-test_nuget-test
    if docker volume inspect "$seed" >/dev/null 2>&1; then
      echo "Refusing to reuse an existing NuGet volume" >&2
      exit 1
    fi
    sdk=$(node -p 'require("./deploy/images.lock.json").sdk')
    [[ "$sdk" =~ ^mcr.microsoft.com/dotnet/sdk@sha256:[a-f0-9]{64}$ ]]
    docker volume create "$seed" >/dev/null
    trap 'docker volume rm "$seed" >/dev/null' EXIT
    git archive "$GITHUB_SHA" | docker run -i --rm -v "$seed:/root/.nuget/packages" "$sdk" bash -ec '
      mkdir /work && cd /work
      tar -xf -
      dotnet restore WebApi.Enterprise.sln --locked-mode'
    bash "scripts/check-$1.sh" e2e
    ;;
  network-receipt)
    exec node scripts/check-network-receipt.mjs
    ;;
  *) echo "Unexpected suite" >&2; exit 2 ;;
esac
