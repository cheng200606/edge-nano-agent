/**
 * 校验 `dist/release-manifest.json`：哈希 + 大小 + 签名（`bun run verify:release`）。
 *
 * 校验顺序（任何一步失败立即非零退出，CI 直接阻断发布）：
 *   1. manifest 存在且形状完整
 *   2. dist/ 里的文件集合与 manifest 完全一致（缺文件 / 多文件都算失败）
 *   3. 每个文件的 size 与 sha256 与 manifest 一致
 *   4. 有签名（signed = true）时用 `DEVICE_AGENT_RELEASE_KEY` 复算 HMAC 并比对
 *
 * `signed = false` 的"未签名版本"：哈希仍严格校验，验签跳过并打 WARNING；
 * 加 `--strict` 则拒绝未签名清单（正式发布应当用这个模式）。
 */
import { existsSync } from "node:fs";
import { join } from "node:path";

import {
  collectArtifacts,
  manifestPath,
  RELEASE_KEY_ENV,
  RELEASE_SIGNATURE_ALGORITHM,
  type ReleaseManifest,
  readPackageInfo,
  releasePlatform,
  resolveDistDir,
  resolveReleaseKey,
  sha256File,
  verifyManifestSignature,
} from "./release-manifest";

const root = join(import.meta.dirname, "..");
const strict = Bun.argv.includes("--strict");

function fail(message: string): never {
  process.stderr.write(`[verify] FAIL: ${message}\n`);
  process.exit(1);
}

function warn(message: string): void {
  process.stderr.write(`[verify] WARNING: ${message}\n`);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseManifest(raw: unknown): ReleaseManifest {
  if (!isRecord(raw)) fail("manifest is not a JSON object");
  for (const field of ["name", "version", "builtAt", "platform", "target"]) {
    if (typeof raw[field] !== "string" || (raw[field] as string).length === 0) {
      fail(`manifest field "${field}" must be a non-empty string`);
    }
  }
  if (raw.commit !== null && typeof raw.commit !== "string") {
    fail('manifest field "commit" must be a string or null');
  }
  if (!Array.isArray(raw.artifacts) || raw.artifacts.length === 0) {
    fail('manifest field "artifacts" must be a non-empty array');
  }
  const artifacts = raw.artifacts.map((entry, index) => {
    if (!isRecord(entry)) fail(`artifact #${index} is not an object`);
    const path = entry.path;
    const size = entry.size;
    const hash = entry.sha256;
    if (typeof path !== "string" || path.length === 0) {
      fail(`artifact #${index} path must be a non-empty string`);
    }
    if (typeof size !== "number" || !Number.isSafeInteger(size) || size < 0) {
      fail(`artifact ${path} size must be a non-negative integer`);
    }
    if (typeof hash !== "string" || !/^[0-9a-f]{64}$/.test(hash)) {
      fail(`artifact ${path} sha256 must be 64 lowercase hex chars`);
    }
    return { path, size, sha256: hash };
  });
  if (typeof raw.signed !== "boolean") fail('manifest field "signed" must be a boolean');
  const signatureRaw = raw.signature;
  if (signatureRaw !== null && signatureRaw !== undefined) {
    if (!isRecord(signatureRaw)) fail('manifest field "signature" must be an object or null');
    if (signatureRaw.algorithm !== RELEASE_SIGNATURE_ALGORITHM) {
      fail(`unsupported signature algorithm: ${String(signatureRaw.algorithm)}`);
    }
    if (typeof signatureRaw.value !== "string" || !/^[0-9a-f]{64}$/.test(signatureRaw.value)) {
      fail("signature value must be 64 lowercase hex chars");
    }
    if (signatureRaw.keySource !== "env" && signatureRaw.keySource !== "ephemeral") {
      fail("signature keySource must be env or ephemeral");
    }
  }
  return {
    name: raw.name as string,
    version: raw.version as string,
    commit: raw.commit as string | null,
    builtAt: raw.builtAt as string,
    platform: raw.platform as string,
    target: raw.target as string,
    artifacts,
    signed: raw.signed as boolean,
    signature: signatureRaw ? (signatureRaw as ReleaseManifest["signature"]) : null,
  };
}

const distDir = resolveDistDir(root);
const path = manifestPath(distDir);
if (!existsSync(path)) {
  fail(`release manifest not found: ${path} (run bun run build first)`);
}

const raw: unknown = await Bun.file(path).json();
const manifest = parseManifest(raw);

process.stdout.write(`[verify] manifest : ${path}\n`);
process.stdout.write(
  `[verify] product  : ${manifest.name} ${manifest.version} (${manifest.target})\n`,
);
process.stdout.write(`[verify] builtAt  : ${manifest.builtAt}\n`);

// ---- 1) 文件集合一致：缺文件意味着清单在撒谎；多文件意味着有产物没被签 ----
const actual = await collectArtifacts(distDir);
const declaredPaths = new Set(manifest.artifacts.map((artifact) => artifact.path));
const actualPaths = new Set(actual.map((artifact) => artifact.path));
const missing = [...declaredPaths].filter((entry) => !actualPaths.has(entry));
const extra = [...actualPaths].filter((entry) => !declaredPaths.has(entry));
if (missing.length > 0) fail(`artifact(s) listed in manifest are missing: ${missing.join(", ")}`);
if (extra.length > 0) fail(`artifact(s) not covered by manifest: ${extra.join(", ")}`);

// ---- 2) 大小 + 哈希 ----
const actualByPath = new Map(actual.map((artifact) => [artifact.path, artifact]));
for (const artifact of manifest.artifacts) {
  const found = actualByPath.get(artifact.path);
  if (!found) fail(`artifact disappeared during verification: ${artifact.path}`);
  if (found.size !== artifact.size) {
    fail(`size mismatch for ${artifact.path}: manifest=${artifact.size} actual=${found.size}`);
  }
  const digest = await sha256File(join(distDir, ...artifact.path.split("/")));
  if (digest !== artifact.sha256) {
    fail(`sha256 mismatch for ${artifact.path}: manifest=${artifact.sha256} actual=${digest}`);
  }
  process.stdout.write(`[verify]   ok ${artifact.path} (${artifact.size} B, ${artifact.sha256})\n`);
}

// ---- 3) 签名 ----
if (manifest.signed) {
  if (!manifest.signature) fail("manifest is marked signed but carries no signature");
  const key = resolveReleaseKey();
  if (key.source !== "env") {
    fail(`manifest is signed but ${RELEASE_KEY_ENV} is not set; cannot verify the HMAC signature`);
  }
  if (!verifyManifestSignature(manifest, key.key)) {
    fail("signature mismatch: manifest was modified or signed with a different key");
  }
  process.stdout.write(
    `[verify] signature : HMAC-SHA256 verified (${RELEASE_KEY_ENV}, ${key.source})\n`,
  );
} else {
  if (strict) {
    fail(
      `manifest is unsigned (ephemeral key); set ${RELEASE_KEY_ENV} and rebuild for a signed release`,
    );
  }
  warn(
    `manifest is unsigned (ephemeral key): ${RELEASE_KEY_ENV} was not set at build time; hash checks passed, signature skipped`,
  );
}

// ---- 4) 版本/平台自检：防止"忘了改 package.json 就发布" ----
const pkg = await readPackageInfo(root);
if (pkg.version !== manifest.version) {
  fail(`manifest version ${manifest.version} does not match package.json ${pkg.version}`);
}
const platform = releasePlatform();
if (platform.target !== manifest.target) {
  warn(`manifest target ${manifest.target} differs from current platform ${platform.target}`);
}

process.stdout.write("[verify] OK\n");
