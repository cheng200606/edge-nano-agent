import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { strFromU8, unzipSync } from "fflate";

function run(cmd: string[], cwd: string, env: Record<string, string | undefined>) {
  const child = Bun.spawnSync(cmd, { cwd, env, stdout: "pipe", stderr: "pipe", timeout: 15000 });
  assert.equal(child.exitCode, 0, `SDK command failed (${cmd[0]}): ${child.stderr.toString()}`);
  return child.stdout.toString();
}

/**
 * 工具链是否**真的可用**。
 *
 * 不能只用 Bun.which：Windows 上 `python` 常指向 Microsoft Store 的占位桩，
 * 路径查得到但一跑就退出非零（还会弹商店）。所以必须真执行一次探针命令。
 */
function toolchainUsable(command: string, probe: string[], cwd?: string): boolean {
  try {
    const child = Bun.spawnSync([command, ...probe], {
      cwd,
      stdout: "pipe",
      stderr: "pipe",
      timeout: 5000,
    });
    return child.exitCode === 0;
  } catch {
    return false;
  }
}

function cBuildArgs(file: string, output: string): string[] {
  const include = process.env.DEVICE_AGENT_SDK_CURL_INCLUDE;
  const library = process.env.DEVICE_AGENT_SDK_CURL_LIBRARY ?? "-lcurl";
  return [
    "-Wall",
    "-Wextra",
    "-Werror",
    ...(include ? ["-I", include] : []),
    file,
    library,
    "-o",
    output,
  ];
}

function cToolchainUsable(cc: string, root: string): boolean {
  // A compiler version probe misses absent libcurl headers, link libraries and runtime DLLs.
  const cwd = join(root, "sdk-c-toolchain");
  const file = "probe.c";
  const output = join(cwd, process.platform === "win32" ? "probe.exe" : "probe");
  mkdirSync(cwd, { recursive: true });
  writeFileSync(
    join(cwd, file),
    "#include <curl/curl.h>\nint main(void) { return curl_version() == 0; }\n",
  );
  return toolchainUsable(cc, cBuildArgs(file, output), cwd) && toolchainUsable(output, [], cwd);
}

export async function verifySdkAgainstPackage(base: string, token: string, root: string) {
  const headers = { authorization: `Bearer ${token}` };
  const productId = "sdk-test-product";
  const registered = await fetch(new URL("/api/products", base), {
    method: "POST",
    headers: { ...headers, "content-type": "application/json" },
    body: JSON.stringify({ id: productId, name: "SDK test product" }),
    signal: AbortSignal.timeout(5000),
  });
  assert.equal(registered.status, 201);
  await registered.body?.cancel();
  const cases = [
    ["nodejs", "main.mjs", ["node", "main.mjs"]],
    ["bun", "main.ts", [process.execPath, "main.ts"]],
    ["python", "main.py", [process.env.DEVICE_AGENT_SDK_PYTHON ?? "python", "main.py"]],
    ["c", "main.c", []],
  ] as const;
  const env = { ...process.env, DEVICE_AGENT_URL: `${base}/`, DEVICE_AGENT_API_TOKEN: token };
  const ccBin = process.env.DEVICE_AGENT_SDK_CC ?? "cc";
  const pythonBin = process.env.DEVICE_AGENT_SDK_PYTHON ?? "python";
  const skipped: string[] = [];

  for (const [lang, file, command] of cases) {
    // 缺工具链的语言**跳过**而不是失败：python 与 C 客户端是分发环节的附加校验，
    // 不阻塞主干验收（nodejs / bun 两个客户端已覆盖协议契约）。
    // 用真探针判定，避免被 Windows 的 Store 占位桩骗过（路径查得到但跑不了）。
    if (lang === "python" && !toolchainUsable(pythonBin, ["-c", "print(1)"])) {
      skipped.push("python");
      process.stdout.write(`SKIP packaged SDK python: ${pythonBin} is not a usable interpreter\n`);
      continue;
    }
    if (lang === "c" && !cToolchainUsable(ccBin, root)) {
      skipped.push("c");
      process.stdout.write(
        `SKIP packaged SDK c: ${ccBin} and libcurl could not compile, link and run a probe\n`,
      );
      continue;
    }
    const url = new URL(`/api/sdk-bundles/toolkit?lang=${lang}`, base);
    const opts = { headers, signal: AbortSignal.timeout(5000) };
    const res = await fetch(url, opts);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("content-type"), "application/zip");
    const bytes = new Uint8Array(await res.arrayBuffer());
    const cached = await fetch(url, opts);
    assert.equal(cached.status, 200);
    assert.deepEqual(new Uint8Array(await cached.arrayBuffer()), bytes);
    const zip = unzipSync(bytes);
    assert.deepEqual(Object.keys(zip).sort(), ["README.md", file].sort());
    const cwd = join(root, `sdk-${lang}`);
    mkdirSync(cwd);
    for (const name of ["README.md", file]) {
      const content = strFromU8(zip[name]);
      assert.doesNotMatch(content, /\{\{[^}]+\}\}/);
      assert.ok(!content.includes(token), "ZIP must not embed API credentials");
      writeFileSync(join(cwd, name), content);
    }
    let cmd: string[] = [...command];
    if (lang === "c") {
      const out = join(cwd, process.platform === "win32" ? "toolkit.exe" : "toolkit");
      run([ccBin, ...cBuildArgs(file, out)], cwd, env);
      cmd = [out];
    }
    const stdout = run(cmd, cwd, env);
    const products: { products: Array<{ id: string }> } = JSON.parse(stdout);
    assert.ok(
      products.products.some(({ id }) => id === productId),
      `SDK ${lang} did not list the fixture product`,
    );
    process.stdout.write(
      `PASS packaged SDK ${lang} ZIP, cache, credential isolation and live request\n`,
    );
  }

  if (skipped.length > 0) {
    process.stdout.write(
      `SKIP packaged SDK clients without toolchain: ${skipped.join(", ")} ` +
        "(set DEVICE_AGENT_SDK_PYTHON / DEVICE_AGENT_SDK_CC to a working binary to enable)\n",
    );
  }
}
