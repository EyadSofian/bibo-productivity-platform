# 175 — Desktop widget: today's time and current task

**Status:** In 1.6.19 (with 176). Window behaviour checked on macOS; Windows is type-checked only and needs a hands-on pass.

A small card on the employee's desktop with active time today, idle time, the tracking state and the task in progress. Clicking the task opens the app. No backend change.

- A second window of the desktop app (`src-tauri/src/widget.rs`, `src/components/DesktopWidget.tsx`), not an OS widget: Windows 11 shows those only in the Win+W board, and macOS needs a separate Swift extension with a refresh budget.
- On by default once setup is finished. The person can move it, pin it above other windows (default: behind them) or hide it; the tray item **Show desktop widget** brings it back. Choices live under `widget` in `settings.json`.
- It never takes keyboard focus, and it is closed rather than hidden when off.

**Numbers.** Device-state intervals reach the database up to five minutes late, so the totals now add the interval still open (`TrackerControl.open_state`). My day uses the same total, so the two agree. Silence that has not yet reached the idle threshold is counted only once it is known to be active or idle, so the time never runs backwards. The owner's employee page uses the same source and catches up after the next sync. The owner's lists (Overview, Employees, departments, Live) use app-focus time instead and can differ slightly, as before.

**To check on Windows:** the card stays behind other windows, does not take focus when it opens or is clicked, drags, keeps its place across restarts and on a second monitor with another scale, and what Show Desktop (Win+D) does to it.

Continued in 176: owner controls, alerts, Qodo tasks and the day summary.
