---
name: device-control
description: Inspect, query history, and control devices through the current Product and Device scope. Use for device status, telemetry/event history, state writes, command dispatch, and service-log requests.
metadata: {"requires.tools":["list_product_devices","inspect_device","query_metric_page","query_event_page","update_device_state","log_event","query_service_logs","use_command"]}
---

# Device Control

Use this skill when a request is about **one device or a device fleet** inside the current
product scope: status, recent telemetry, event history, state changes, commands, service logs.

Do not use it for billing, workspace files, or scheduled-task management.

## Tool Map

Read-only first:

- List devices in the current product: `list_product_devices`
- Inspect one device (status + last seen + recent commands): `inspect_device`
- Recent telemetry window: `query_metric_page`
- Recent events: `query_event_page`
- Aggregated history for "why did it fail" questions: `aggregate_device_history`
- Device-side or gateway-side service logs: `query_service_logs`

Writes (each needs a reason from the user):

- Update desired/reported state: `update_device_state`
- Record an operator note or incident: `log_event`
- Send an action command declared by the product spec: `use_command`

## Order of operations

1. Resolve the device first (`list_product_devices` when the id is unclear).
2. `inspect_device` before any write: never act on a stale picture.
3. For history questions, page backwards with the tool's cursor instead of pulling everything.
4. For commands, pass only the input fields declared by the product's DeviceSpec.
5. Report the command id and ledger status. A successful dispatch is `pending`, not `completed`;
   completion is decided by the device response or the timeout sweep.

## Failure handling

- Device `offline`: do not retry the command; tell the user the device is offline and show
  `lastSeenAt`. A retry will fill the ledger with commands that can never complete.
- `Device ... is not registered for product ...`: the id belongs to another product or is a typo.
  Re-list devices instead of guessing.
- Command timeout: report the ledger status `timeout` with the command id; do not silently resend.
- Empty telemetry page: say "no data in this window" instead of inventing values.

## Never

- Invent device ids, metric names, event types, or command ids.
- Write product ids or device ids into memory as constants; the scope changes per installation.
- Retry a rejected command with a different argument set to "make it go through".
