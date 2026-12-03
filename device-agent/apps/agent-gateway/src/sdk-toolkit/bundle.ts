import { strToU8, zipSync } from "fflate";
import { ToolError } from "../agent/capability-policy";

const js = `const base = process.env.DEVICE_AGENT_URL || "http://127.0.0.1:3000";
const token = process.env.DEVICE_AGENT_API_TOKEN;
const headers = token ? { Authorization: "Bearer " + token } : {};
const response = await fetch(new URL("/api/products", base), {headers});
if (!response.ok) throw new Error("HTTP " + response.status);
process.stdout.write(await response.text() + "\\n");
`;
const python = `import os
import urllib.request

url = os.getenv("DEVICE_AGENT_URL", "http://127.0.0.1:3000").rstrip("/") + "/api/products"
request = urllib.request.Request(url)
token = os.getenv("DEVICE_AGENT_API_TOKEN")
if token:
    request.add_header("Authorization", "Bearer " + token)
with urllib.request.urlopen(request, timeout=10) as response:
    print(response.read().decode("utf-8"))
`;
const c = `#include <curl/curl.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

int main(void) {
    const char *base = getenv("DEVICE_AGENT_URL");
    const char *token = getenv("DEVICE_AGENT_API_TOKEN");
    char url[4096], auth[4096];
    if (!base || !*base) base = "http://127.0.0.1:3000";
    size_t len = strlen(base);
    while (len > 0 && base[len-1] == '/') len--;
    if (len == 0 || len >= sizeof url) return 2;
    int n = snprintf(url, sizeof url, "%.*s/api/products", (int)len, base);
    if (n < 0 || (size_t)n >= sizeof url) return 2;
    struct curl_slist *headers = NULL;
    if (token && *token) {
        n = snprintf(auth, sizeof auth, "Authorization: Bearer %s", token);
        if (n < 0 || (size_t)n >= sizeof auth) return 2;
        headers = curl_slist_append(NULL, auth);
        if (!headers) return 2;
    }
    CURL *client = curl_easy_init();
    if (!client) { curl_slist_free_all(headers); return 2; }
    curl_easy_setopt(client, CURLOPT_URL, url);
    curl_easy_setopt(client, CURLOPT_HTTPHEADER, headers);
    curl_easy_setopt(client, CURLOPT_FAILONERROR, 1L);
    curl_easy_setopt(client, CURLOPT_TIMEOUT, 10L);
    CURLcode result = curl_easy_perform(client);
    curl_easy_cleanup(client);
    curl_slist_free_all(headers);
    return result == CURLE_OK ? 0 : 1;
}
`;
const templates = new Map([
  ["nodejs", ["main.mjs", js, "node main.mjs"]],
  ["bun", ["main.ts", js, "bun main.ts"]],
  ["python", ["main.py", python, "python main.py"]],
  ["c", ["main.c", c, "cc main.c -lcurl -o toolkit && ./toolkit"]],
]);
const cache = new Map<string, { bytes: Uint8Array; expires: number }>();

export function toolkitBundle(request: Request) {
  const lang = new URL(request.url).searchParams.get("lang") ?? "";
  const template = templates.get(lang);
  if (!template) throw new ToolError("SDK_LANGUAGE_INVALID", "Select nodejs, bun, python or c.");
  let entry = cache.get(lang);
  if (!entry || entry.expires <= Date.now()) {
    const [file, source, command] = template;
    const readme = `# Device Agent toolkit\n\nStart the gateway, then run \`${command}\` to list products.\nSet DEVICE_AGENT_URL to override the loopback URL. Set DEVICE_AGENT_API_TOKEN when authentication is enabled.\n`;
    entry = {
      bytes: new Uint8Array(zipSync({ "README.md": strToU8(readme), [file]: strToU8(source) })),
      expires: Date.now() + 86400000,
    };
    cache.set(lang, entry);
  }
  return new Response(entry.bytes, {
    headers: {
      "content-type": "application/zip",
      "content-disposition": `attachment; filename="device-agent-${lang}.zip"`,
    },
  });
}
