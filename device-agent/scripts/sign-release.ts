/**
 * 生成 `dist/release-manifest.json`：文件哈希 + 大小 + 构建时间 + 版本 + HMAC-SHA256 签名。
 *
 * 用法（`bun run build` 末尾会自动调用）：
 *   bun scripts/sign-release.ts
 *   DEVICE_AGENT_RELEASE_KEY=<secret> bun scripts/sign-release.ts    # 可验证签名
 *
 * 密钥策略（指南 LU-13 / FR-16）：
 *   - 设置了 `DEVICE_AGENT_RELEASE_KEY`：用它签，manifest.signed = true，
 *     `bun run verify:release` 能用同一把密钥复算并比对。
 *   - 没设置：随机生成 32 字节临时密钥，manifest.signed = false，日志明确打
 *     "unsigned release"，verify 只能校验哈希、跳过验签。
 *
 * 为什么未签名也要写 manifest：哈希与体积是发布基线的一部分，
 * 不是"有密钥了才需要"；签名只是再加一层来源可信。
 */
import { existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";

import {
  collectArtifacts,
  manifestPath,
  RELEASE_KEY_ENV,
  RELEASE_SIGNATURE_ALGORITHM,
  type ReleaseManifest,
  readGitCommit,
  readPackageInfo,
  releasePlatform,
  resolveDistDir,
  resolveReleaseKey,
  signManifest,
} from "./release-manifest";

const root = join(import.meta.dir, "..");

function fail(message: string): never {
  process.stderr.write(`[release] ${message}\n`);
  process.exit(1);
}

const distDir = resolveDistDir(root);
if (!existsSync(distDir)) {
  fail(`dist directory not found: ${distDir} (run bun run build first)`);
}

const artifacts = await collectArtifacts(distDir);
if (artifacts.length === 0) {
  fail(`no files to sign under ${distDir}`);
}

const { name, version } = await readPackageInfo(root);
const { platform, target } = releasePlatform();
const key = resolveReleaseKey();
const signed = key.source === "env";

const manifest: ReleaseManifest = {
  name,
  version,
  commit: readGitCommit(root),
  builtAt: new Date().toISOString(),
  platform,
  target,
  artifacts,
  signed,
  signature: null,
};

// 先算签名再赋值：canonicalPayload 只覆盖数据字段，不含 signature 自身
manifest.signature = {
  algorithm: RELEASE_SIGNATURE_ALGORITHM,
  value: signManifest(manifest, key.key),
  keySource: key.source,
};

mkdirSync(distDir, { recursive: true });
await Bun.write(manifestPath(distDir), `${JSON.stringify(manifest, null, 2)}\n`);

process.stdout.write(`[release] manifest  : ${manifestPath(distDir)}\n`);
process.stdout.write(`[release] version   : ${version}\n`);
process.stdout.write(`[release] target    : ${target}\n`);
process.stdout.write(`[release] commit    : ${manifest.commit ?? "<not a git checkout>"}\n`);
process.stdout.write(`[release] artifacts : ${artifacts.length}\n`);
for (const artifact of artifacts) {
  process.stdout.write(`[release]   - ${artifact.path} (${artifact.size} B)\n`);
}

if (signed) {
  process.stdout.write(`[release] signature : HMAC-SHA256 (${RELEASE_KEY_ENV})\n`);
} else {
  process.stdout.write(
    `[release] WARNING: unsigned release — ${RELEASE_KEY_ENV} is not set, using an ephemeral key.\n`,
  );
  process.stdout.write(
    "[release] the manifest is hash-checkable but its signature cannot be verified; set the env var for a verifiable release.\n",
  );
}
