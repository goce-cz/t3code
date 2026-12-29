#!/bin/bash
# Builds the fork's Linux server archive. Runs inside a container of the target architecture:
#   docker run --rm -v "$PWD":/src:ro -v <out>:/out ubuntu:22.04 bash /src/scripts/build-fork-linux-cli.sh <version>
# It clones the checked-out commit of /src, so uncommitted changes are not built.
set -euo pipefail
VERSION="$1"
case "$(uname -m)" in
  aarch64 | arm64) ARCH=arm64 ;;
  x86_64) ARCH=x64 ;;
  *) echo "unsupported architecture $(uname -m)" >&2; exit 1 ;;
esac

export DEBIAN_FRONTEND=noninteractive
apt-get update -qq
apt-get install -y -qq curl git ca-certificates build-essential xz-utils patchelf python3 pkg-config >/dev/null

git config --global --add safe.directory '*'
git clone -q --no-hardlinks /src /work
cd /work
git checkout -q --detach "$(git -C /src rev-parse HEAD)"

NODE_VERSION=$(sed -n 's/.*"node": "\([0-9.]*\)".*/\1/p' package.json | head -1)
PNPM_VERSION=$(sed -n 's/.*"packageManager": "pnpm@\([0-9.]*\).*/\1/p' package.json | head -1)
curl -fsSL --retry 5 "https://nodejs.org/dist/v$NODE_VERSION/node-v$NODE_VERSION-linux-$ARCH.tar.xz" | tar -xJ -C /opt
export PATH="/opt/node-v$NODE_VERSION-linux-$ARCH/bin:$PATH"
npm install -g --silent "pnpm@$PNPM_VERSION"
curl -fsSL --retry 5 https://sh.rustup.rs | sh -s -- -y -q --profile minimal
. "$HOME/.cargo/env"

pnpm install --frozen-lockfile
export PATH="$PWD/node_modules/.bin:$PATH"
node scripts/update-release-package-versions.ts "$VERSION"
pnpm exec vp run --filter t3 build
node apps/server/scripts/cli.ts build-exe --verbose
cargo build --locked --release --manifest-path native/resource-monitor/Cargo.toml
mkdir -p "/tmp/resource-monitor/linux-$ARCH"
cp native/resource-monitor/target/release/t3-resource-monitor "/tmp/resource-monitor/linux-$ARCH/"
node scripts/build-cli-archive.ts --platform linux --arch "$ARCH" --version "$VERSION" \
  --resource-monitor-dir /tmp/resource-monitor --output-dir /out
node scripts/smoke-cli-archive.ts --archive /out/*.tar.gz --expect-version "$VERSION"
