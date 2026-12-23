#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
test "$(uname -s)-$(uname -m)" = Linux-x86_64
mkdir -p .tools/downloads .tools/bin
curl --fail --silent --show-error --location --proto '=https' --tlsv1.2 https://github.com/restic/restic/releases/download/v0.20.0/restic_0.20.0_linux_amd64.bz2 -o .tools/downloads/restic.bz2
printf '%s\n' '0ccd9fa7885074a24603b051e01bf9bd8b5e45d6a1791e9d9887e9e9372107f7  .tools/downloads/restic.bz2' | sha256sum --check --status
bzip2 --decompress --stdout .tools/downloads/restic.bz2 > .tools/bin/restic
chmod 0755 .tools/bin/restic
curl --fail --silent --show-error --location --proto '=https' --tlsv1.2 https://github.com/gitleaks/gitleaks/releases/download/v8.30.1/gitleaks_8.30.1_linux_x64.tar.gz -o .tools/downloads/gitleaks.tar.gz
printf '%s\n' '551f6fc83ea457d62a0d98237cbad105af8d557003051f41f3e7ca7b3f2470eb  .tools/downloads/gitleaks.tar.gz' | sha256sum --check --status
tar -xzf .tools/downloads/gitleaks.tar.gz -C .tools/bin gitleaks
echo 'Pinned verification tools installed.'
