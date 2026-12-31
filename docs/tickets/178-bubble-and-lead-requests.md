# 178 — The desktop bubble, and asking for leads from it

**Status:** Built. Backend needs a deploy (migration 00038); the bubble ships with desktop 1.7.0. Windows needs a hands-on check.

The desktop widget is now a round bubble at the side of the screen, over the other windows. It shows today's active time, turns red with a count when something waits, and opens into a 400×640 screen when pressed. Drag it anywhere; it stays there.

## Tabs

| Tab | What it holds | Who sees it |
| --- | --- | --- |
| My day | active and idle time, the day by the hour, the current task, open tasks | everyone |
| Leads | ask for fresh leads, or for an auto dialer campaign on old leads | people the distribution system hands leads to |
| Calls | the "are you ready?" question ([177](177-ready-calls.md)) | the same people |
| Messages | the owner's messages | everyone |

- A new alert shows a small card beside the bubble. It never takes the keyboard; the open screen does, because the person opened it.
- "Above other windows" is no longer a setting: a bubble under a window is no bubble.
- `apps/desktop/demo` runs the real component on a made-up desktop with made-up data: `vite build --config demo/vite.config.ts`.

## Asking for leads

1. The distribution system reports who may ask, their courses, and whether undistributed leads wait there.
2. Asking for fresh leads when none wait is refused on the spot and offers the auto dialer instead. The admin never hears of it. A report older than 10 minutes refuses nobody.
3. Any other request reaches the admin's dashboard. Their answer turns the bubble red.

A request hands out nothing and dials nobody. The employee is told "none", never a number.

### Distribution system, Bearer `READY_CALL_KEY`

| Request | Answer |
| --- | --- |
| `PUT /v1/agent/lead-requests/people` `{people: [{odoo_id, courses, fresh}]}` | replaces the list |
| `GET /v1/agent/lead-requests` | open requests and those of the last day, newest first |
| `POST /v1/agent/lead-requests/:id` `{state: "done" \| "declined"}` | 409 when it was answered or taken back first |

### Employee, signed in

| Request | Answer |
| --- | --- |
| `POST /v1/me/lead-requests` `{kind: "fresh" \| "old"}` | 201; 403 `not_listed`, 409 `no_fresh`, 429 `too_many` (20 an hour). Asking again while one is open changes nothing |
| `DELETE /v1/me/lead-requests/:id` | takes back an open one |
| `GET /v1/me/widget` | `leads`: courses and requests, or `null` |

Desktops before 1.7.0 ignore `leads` and keep the old widget.
