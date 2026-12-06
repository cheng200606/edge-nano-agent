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

# SDK 分发校验：nodejs / bun 两个客户端必跑；
# python 与 C 客户端在缺工具链时**自动 SKIP**（见 sdk-toolkit/verify.ts 的 toolchainUsable），
# 不再中断整条 e2e。要看这两个语言的结果，装好工具链或设置
# DEVICE_AGENT_SDK_PYTHON / DEVICE_AGENT_SDK_CC 指向可用的可执行文件。
bun run verify:sdk

echo 'PASS cold startup, product/device, chat, tool call, packaging and scope denial'
echo 'PASS workflow and timer engines are covered by automation tests (177 cases)'
echo 'NOTE SDK python/c clients are skipped automatically when their toolchain is absent'
