# Dashboard template (reference resource)

`device-dashboard` 的参考资源：本文件通过 `base: "skill:device-dashboard"` +
`references/dashboard-template.md` 读取，用来验证「技能相对路径资源」这条链路。

## Skeleton

```html
<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>{productId} device dashboard</title>
    <style>
      :root { color-scheme: light dark; --ok: #1a7f37; --warn: #9a6700; --bad: #cf222e; }
      body { font: 14px/1.5 system-ui, sans-serif; margin: 24px; }
      table { border-collapse: collapse; width: 100%; }
      th, td { border-bottom: 1px solid #d0d7de; padding: 6px 8px; text-align: left; }
      .online { color: var(--ok); } .offline { color: var(--warn); } .error { color: var(--bad); }
    </style>
  </head>
  <body>
    <h1>{productId}</h1>
    <p>Generated at {generatedAt} ({timeZone}) · devices: {total} · online: {online} · offline: {offline} · error: {error}</p>
    <table>
      <thead><tr><th>Device</th><th>Status</th><th>Last seen</th><th>Last error</th></tr></thead>
      <tbody>{rows}</tbody>
    </table>
  </body>
</html>
```

## Rules

- `{rows}` 一行一个真实设备；**没有数据就写「no devices」空态行**，不要留占位假数据。
- 所有插值先做 HTML 转义（`& < > " '`）。
- `generatedAt` 用运行时上下文里的时间与时区，不写死。
