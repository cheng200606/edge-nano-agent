---
name: device-dashboard
description: Generate a self-contained HTML dashboard for the devices of the current product. Use when the user asks for an overview page, a status board, or a shareable device report.
metadata: {"requires.tools":["list_product_devices","inspect_device","write_file"],"requires.skills":["device-control"]}
---

# Device Dashboard

Use this skill when the user wants **one page they can open and share**: fleet status, counts by
state, last-seen table, and recent alarms. Not for single-device debugging (use `device-control`).

## Steps

1. `list_product_devices` for the current product. Note the real device ids and statuses.
2. `inspect_device` for the devices that carry `error` or `offline`; keep `lastSeenAt`.
3. `write_file` the dashboard to `dashboards/<productId>-<YYYYMMDD-HHmm>.html`.
   - Start from `references/dashboard-template.md` (fetch it with `base: "skill:device-dashboard"`).
   - Inline CSS, no external CDN: the gateway may run on an isolated edge network.
   - Escape every device-reported string. Device names are untrusted input.
4. Reply with the file path, the device counts, and the generation time.

## Data rules

- Only render devices returned by the tools. **Never fabricate a device, a metric, or an alarm.**
- If a device is offline, show `offline` and `lastSeenAt`; do not back-fill last values as current.
- State the sampling window for telemetry values, e.g. "last 30 minutes (2026-12-05 08:00-08:30)".
- Counts must add up to the rows you rendered.

## Output checks

- Opens without network access (open the file path only).
- No `<script src="http...">`, no external fonts.
- Timezone matches the runtime context (never assume UTC).
