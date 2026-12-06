/**
 * release manifest 的共享实现：文件哈希、规范化负载、HMAC-SHA256 签名/校验。
 *
 * 为什么单独抽出来：`sign-release.ts`（写）与 `verify-release.ts`（读）必须是
 * **同一套口径**。签名只覆盖"规范化负载"，不覆盖整个 JSON——否则加一个展示字段
 * 就会让所有历史签名失效。
 *
 * 规范化负载（canonical payload）显式挑字段、固定顺序：
 *   name / version / commit / builtAt / platform / target / artifacts[]
 * 每个 artifact 只签 path / size / sha256 三个字段。
 */
import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { createReadStream } from "node:fs";
import { readdir, stat } from "node:fs/promises";
import { join, relative, sep } from "node:path";

export const RELEASE_MANIFEST_FILENAME = "release-manifest.json";
export const RELEASE_SIGNATURE_ALGORITHM = "HMAC-SHA256";
export const RELEASE_KEY_ENV = "DEVICE_AGENT_RELEASE_KEY";

export interface ReleaseArtifact {
  /** 相对 dist/ 的 POSIX 路径（统一 `/`，跨平台签名可比） */
  path: string;
  size: number;
  sha256: string;
}

export type ReleaseKeySource = "env" | "ephemeral";

export interface ReleaseSignature {
  algorithm: typeof RELEASE_SIGNATURE_ALGORITHM;
  /** HMAC-SHA256 十六进制摘要 */
  value: string;
  /** env = 来自 DEVICE_AGENT_RELEASE_KEY；ephemeral = 随机生成的临时密钥 */
  keySource: ReleaseKeySource;
}

export interface ReleaseManifest {
  name: string;
  version: string;
  commit: string | null;
  /** 构建时间（ISO 8601） */
  builtAt: string;
  /** 例如 windows-x64 */
  platform: string;
  /** 与 platform 同值，保留指南 11.3 的 target 字段 */
  target: string;
  artifacts: ReleaseArtifact[];
  /**
   * true = 用 DEVICE_AGENT_RELEASE_KEY 签的，可被 verify 复算；
   * false = 未配置密钥，用随机临时密钥签的"未签名版本"，验签只能跳过。
   */
  signed: boolean;
  signature: ReleaseSignature | null;
}

export interface PlatformInfo {
  platform: string;
  target: string;
}

/** 规范化 JSON：字段顺序固定，读回来时不受原始文件 key 顺序影响。 */
export function canonicalPayload(manifest: ReleaseManifest): string {
  return JSON.stringify({
    name: manifest.name,
    version: manifest.version,
    commit: manifest.commit,
    builtAt: manifest.builtAt,
    platform: manifest.platform,
    target: manifest.target,
    artifacts: manifest.artifacts.map((artifact) => ({
      path: artifact.path,
      size: artifact.size,
      sha256: artifact.sha256,
    })),
  });
}

export function signManifest(manifest: ReleaseManifest, key: string): string {
  return createHmac("sha256", key).update(canonicalPayload(manifest), "utf8").digest("hex");
}

export function verifyManifestSignature(manifest: ReleaseManifest, key: string): boolean {
  if (!manifest.signature || typeof manifest.signature.value !== "string") return false;
  const expected = signManifest(manifest, key);
  const actual = manifest.signature.value;
  const left = Buffer.from(expected, "utf8");
  const right = Buffer.from(actual, "utf8");
  if (left.length !== right.length) return false;
  return timingSafeEqual(left, right);
}

/** 流式计算 sha256：exe 有上百 MB，不整份读进内存。 */
export function sha256File(path: string): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    const hash = createHash("sha256");
    const stream = createReadStream(path);
    stream.on("data", (chunk) => hash.update(chunk));
    stream.on("error", reject);
    stream.on("end", () => resolve(hash.digest("hex")));
  });
}

/** 递归列出 dist/ 下的全部文件（跳过 manifest 自身），按相对路径排序。 */
export async function collectArtifacts(distDir: string): Promise<ReleaseArtifact[]> {
  const artifacts: ReleaseArtifact[] = [];

  async function walk(dir: string): Promise<void> {
    const entries = await readdir(dir, { withFileTypes: true });
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      if (entry.name === RELEASE_MANIFEST_FILENAME) continue;
      const absolute = join(dir, entry.name);
      if (entry.isDirectory()) {
        await walk(absolute);
        continue;
      }
      if (!entry.isFile()) continue;
      const info = await stat(absolute);
      artifacts.push({
        path: relative(distDir, absolute).split(sep).join("/"),
        size: info.size,
        sha256: await sha256File(absolute),
      });
    }
  }

  await walk(distDir);
  return artifacts.sort((a, b) => a.path.localeCompare(b.path));
}

export function releasePlatform(): PlatformInfo {
  const os =
    process.platform === "win32" ? "windows" : process.platform === "darwin" ? "darwin" : "linux";
  const arch = process.arch === "x64" ? "x64" : process.arch === "arm64" ? "arm64" : process.arch;
  return { platform: `${os}-${arch}`, target: `${os}-${arch}` };
}

/** package.json 里的 name/version：manifest 的 version 必须与 `--version` 输出一致。 */
export async function readPackageInfo(root: string): Promise<{ name: string; version: string }> {
  const raw = await Bun.file(join(root, "package.json")).text();
  const parsed: unknown = JSON.parse(raw);
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error("package.json is not a JSON object");
  }
  const record = parsed as Record<string, unknown>;
  const version = record.version;
  if (typeof version !== "string" || version.length === 0) {
    throw new Error("package.json has no version string");
  }
  const name =
    typeof record.name === "string" && record.name.length > 0 ? record.name : "device-agent";
  return { name, version };
}

/** `git rev-parse HEAD`；不在 git 仓库里返回 null（不阻断构建）。 */
export function readGitCommit(root: string): string | null {
  try {
    const result = Bun.spawnSync(["git", "rev-parse", "HEAD"], {
      cwd: root,
      stdout: "pipe",
      stderr: "pipe",
    });
    if (result.exitCode !== 0) return null;
    const text = new TextDecoder().decode(result.stdout).trim();
    return /^[0-9a-f]{40}$/.test(text) ? text : null;
  } catch {
    return null;
  }
}

export type ReleaseKeyResolution =
  | { key: string; source: "env" }
  | { key: string; source: "ephemeral" };

/**
 * 读取签名密钥。未设置时随机生成 32 字节——产物仍然带签名结构，
 * 但密钥随进程丢弃，所以只能标记"未签名版本"（verify 无法复算）。
 */
export function resolveReleaseKey(
  env: Record<string, string | undefined> = process.env,
): ReleaseKeyResolution {
  const fromEnv = env[RELEASE_KEY_ENV];
  if (fromEnv !== undefined && fromEnv.trim().length > 0) {
    return { key: fromEnv.trim(), source: "env" };
  }
  return { key: randomBytes(32).toString("hex"), source: "ephemeral" };
}

/** dist 目录：默认 `<repo>/dist`，测试可用 DEVICE_AGENT_DIST_DIR 指到临时目录。 */
export function resolveDistDir(
  root: string,
  env: Record<string, string | undefined> = process.env,
): string {
  const override = env.DEVICE_AGENT_DIST_DIR;
  if (override !== undefined && override.trim().length > 0) return override.trim();
  return join(root, "dist");
}

export function manifestPath(distDir: string): string {
  return join(distDir, RELEASE_MANIFEST_FILENAME);
}
