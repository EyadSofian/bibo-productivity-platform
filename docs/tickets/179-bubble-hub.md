# 179 — The bubble shows attendance, leave and messages both ways, and no longer waits for the setup

**Status:** `web` and `ai` deployed, and the 1.8.0 installers published, on 31 December 2026. `latest.json` is unchanged, so nobody updates by themselves yet. Windows needs a hands-on check. Fingerprints come from Qodo since the same day.

## Why people did not see it

| Cause | Now |
| --- | --- |
| 1.6.19 and 1.6.20 opened the widget behind the other windows | fixed in 1.7.0, included here |
| It stayed closed until the person finished the setup screens | it opens with the sign-in; its screen offers to finish the setup |
| The window failed to open, or its screen was unplugged | checked every minute: opened again, or moved back to the main screen |
| The employee hid it | their choice; the Devices page now says so |

Nothing else about the setup changes: the consent recorded at its end still decides what is captured.

The desktop sends the bubble's state with its heartbeat (`capture_health.widget`): `shown`, `shown_setup`, `hidden`, `company_off`, `failed`, `opening`. The Devices page shows it per device. An older version shows "Needs 1.8.0".

## What the screen holds

- **My day:** active and idle time, the hours, today's punches, the current task, open tasks, the work summary.
- **Attendance:** the last 4 weeks day by day, the punches of the chosen day, leave balances and leave requests.
- **Leads:** as in [178](178-desktop-bubble.md).
- **Messages:** the "are you ready?" question, management's messages, and the employee's own to management. Management reads those under Settings → Bubble & messages, and the employee sees when they were read.

## Attendance and leave

`apps/ai/bibo_ai/hr.py` reads Odoo (read-only) every 5 minutes into `ai.employee_hr`: `hr.attendance`, `hr.leave`, working days, public holidays, and balances once an hour. Fingerprint punches show only if the fingerprint devices write to `hr.attendance`.

- A part Odoo refuses is logged and left out. The rest still shows, with the time it was read.
- **First read of the live Odoo (31 December 2026):** 9 punches for 74 people in 28 days, so nearly all fingerprint punches are not in `hr.attendance`. Until their source is connected, most people see that their attendance did not arrive.
- **Fingerprints come from Qodo** (`apps/backend/internal/qodo/attendance.go`), which reads the ZKTeco devices and lays approved leave over the days. The feed asks op `attendance` of the signed app bridge for the caller's own e-mail and puts the last 28 days in place of Odoo's. It uses the variables of [176](176-widget-control-notifications-qodo.md): `QODO_URL`, `QODO_BRIDGE_SECRET`, `QODO_BUSINESS_ID`.
  - An answer is served for 5 minutes and refreshed in the background. A feed waits 3 seconds at most, once. In an outage the last good answer stays for 12 hours.
  - The time shown is the newest punch that reached the devices' service, so a stopped sync does not read as fresh.
  - Someone Qodo has no HR file or fingerprint record for keeps Odoo's attendance.
  - The log line `qodo attendance` says how each read went, without a name.
- From Odoo alone, "No punch" is said only for a past working day on which at least a quarter of the people have a punch, and only when the working days, holidays and leave were all read. It is not called an absence: the person may have worked elsewhere.
- `GET /v1/me/widget` returns the caller's own record only. The owner can hide it (`attendance` in `widget_sections`, on by default).

## API

| Request | Answer |
| --- | --- |
| `POST /v1/me/messages` `{body}` | 201; 400 outside 1-1000 characters, 429 `too_many` (20 an hour) |
| `POST /v1/businesses/:id/replies/:reply_id/read` | owner only |
| `GET /v1/businesses/:id/widget` | now also `replies`, unread first |
