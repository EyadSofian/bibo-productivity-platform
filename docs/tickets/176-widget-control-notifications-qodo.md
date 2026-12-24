# 176 — Widget: owner control, alerts, Qodo tasks and day summary

**Status:** In 1.6.19. Qodo tasks appear once the variables below are set. Not tried against a live Qodo or on a real Windows computer.

## Owner (Settings → Widget & messages)

- Turn the widget on or off for the company, and choose its parts: active time, idle time, current task, open tasks, day summary, messages.
- Alerts: new task (on by default) and idle after N minutes (10 by default, 0 = never).
- Send a message to everyone or to chosen employees, and see how many read it.

Changes reach running computers through the `widget_changed` push command; polling once a minute is the fallback. The employee can still hide the widget for themselves. Older desktop versions ignore all of this.

## Employee

- `GET /v1/me/widget` returns everything the widget shows. The native worker (`src-tauri/src/notices.rs`) reads it, so alerts work with the widget off.
- There is one widget. An alert appears at its top and raises it above other windows, without taking the keyboard, until it is answered; with the widget off, it opens for the alert alone. A message stays until **I've read it**; the confirmation is retried until the server has it. The idle alert closes when the person returns.
- Tasks that already exist when a source (BiBo or Qodo) is first read are not announced. Announced tasks are kept in `notices.json`.

**Look.** A coloured tile (blue tracking, amber idle, grey paused) with the active time and one bar for each hour of the day, tasks beside it, the day's work and the last message below. Without tasks, work or a message it is just the tile. The page measures itself and the window follows. On macOS the window has the round corners; on Windows it is transparent and the page draws them.

**Day summary.** Only the list of what the person worked on, with times. The AI's score, verdict, remarks and its summary text are written for the manager and are never sent to the employee.

## Qodo

No change in Qodo: it uses its existing `POST /api/app-bridge` (`op: tasks`). Read-only. Set on the backend:

| Variable | Value |
| --- | --- |
| `QODO_URL` | Qodo's https address |
| `QODO_BRIDGE_SECRET` | the same value as Qodo's `SSO_SECRET` |
| `QODO_BUSINESS_ID` | the one BiBo company allowed to use it |

People are matched by work e-mail (Odoo first, then the BiBo login). If Qodo is down, the widget says so and still shows BiBo tasks.

**Known risk.** BiBo does not verify an employee's e-mail at sign-up. Someone with the company join code could register with a colleague's e-mail, if that colleague has no BiBo account yet, and see the titles of their Qodo tasks. Verify e-mails, or stop open registration by join code, before relying on this for confidential titles.

## To check on Windows

In addition to 175: an alert raises the widget above other windows without taking focus and it goes back behind them afterwards, the widget grows and shrinks with its content, and nothing shows behind its round corners.
