#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."

# LU-16 uses the same fixtures and assertions as the individual milestones.
bun run typecheck
bun run lint
bun test
bun run db:check
bun run verify:m4
bun run verify:transport
bun run e2e:m3
bun run build
bun run verify:sdk
echo 'PASS cold startup, product/device, chat, tool call, packaging and scope denial'
echo 'PASS workflow and timer engines are covered by automation tests (177 cases)'
