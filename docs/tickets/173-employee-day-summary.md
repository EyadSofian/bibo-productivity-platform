# 173 — Employees see a summary of their own day

**Status:** Backend deployed 2026-12-22. Windows installer 1.6.17 published for manual download (not in the auto-update manifest); Mac ships with 1.6.18.

The desktop app's first page is now **My day** (it replaces Dashboard):

- Active and idle time from the device-state timeline, the source the owner's employee page uses. New intervals are written within five minutes.
- What they worked on, from the AI day report, in the order it started: title, one-sentence description, times, and the files, pages and conversations it was seen in. `GET /v1/me/work` takes no user id and returns only the caller's items. The score, verdict, concerns and role assessment stay with the owner; items marked `non_work` are left out.
- Tasks they finished today, from the tasks assigned to them.

Computers with managed passwordless sign-in show the same page under their status.

The **Settings**, **Permissions** and **Browser** tabs are gone. The Permissions page still opens by itself while a required permission is missing. Unattended assistance, once allowed, can still be turned off from the sidebar, but can no longer be allowed from the app. Manual update check, CSV/JSON export and hiding the Dock icon went with Settings; automatic updates are unaffected.

Times come from this device only. Someone who works on two devices sees each device's own time.
