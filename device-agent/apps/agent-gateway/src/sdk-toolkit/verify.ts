import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { strFromU8, unzipSync } from "fflate";

function run(cmd: string[], cwd: string, env: Record<string, string | undefined>) {
  const child = Bun.spawnSync(cmd, { cwd, env, stdout: "pipe", stderr: "pipe", timeout: 15000 });
  assert.equal(child.exitCode, 0, `SDK command failed (${cmd[0]}): ${child.stderr.toString()}`);
  return child.stdout.toString();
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
  for (const [lang, file, command] of cases) {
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
      const include = process.env.DEVICE_AGENT_SDK_CURL_INCLUDE;
      const library = process.env.DEVICE_AGENT_SDK_CURL_LIBRARY ?? "-lcurl";
      const cc = process.env.DEVICE_AGENT_SDK_CC ?? "cc";
      run(
        [
          cc,
          "-Wall",
          "-Wextra",
          "-Werror",
          ...(include ? ["-I", include] : []),
          file,
          library,
          "-o",
          out,
        ],
        cwd,
        env,
      );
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
}
