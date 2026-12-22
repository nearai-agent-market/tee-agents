#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
mkdir -p .tools/runtime
archive=.tools/runtime/opencode-2.6.7.tgz
curl --fail --silent --show-error --location --proto '=https' --tlsv1.2 \
  https://registry.npmjs.org/@opencode/cli-linux-x64/-/cli-linux-x64-2.6.7.tgz -o "$archive"
node --input-type=module - "$archive" <<'NODE'
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
const actual = createHash('sha512').update(readFileSync(process.argv[2])).digest('base64');
if (actual !== '4pfpm0qmYurFPWJe30ev/hw6BTub0mgdLkBgqukTsQxwOh/DIF0erJsB0mSbT6VSMJS8i/ZyHlMOQVAvSfbvRA==') throw new Error('OpenCode archive integrity mismatch');
NODE
tar -xzf "$archive" -C .tools/runtime package/bin/opencode
install -m 0755 .tools/runtime/package/bin/opencode .tools/runtime/opencode
printf '%s\n' 'e92f7128630d206bd32ae5a8e9adfed106b1c97082ffdc591e742ae6a396d34f  .tools/runtime/opencode' | sha256sum --check --status
echo 'OpenCode 2.6.7 archive and binary verified.'
