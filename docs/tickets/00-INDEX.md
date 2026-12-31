# Sprint — task index

One task per file, numbered in execution order. Every implementation task is followed
by an **interactive QA** task (a human runs the app and confirms behavior — not just
automated tests). Tasks marked **Blocked** must not be started until their
dependencies are **Done**.

## Conventions

- **Status:** `Ready` (can start now) · `Blocked` (waiting on a dependency) · `Done`.
- **Type:** `Implementation` · `QA (interactive)`.
- **Blocked by / Blocks:** task numbers. Keep these honest — flip a Blocked task to
  Ready only when everything it's blocked by is Done.
- A QA task failing **blocks** the next task; loop back and fix before proceeding.

## Order

### Phase 1 — Core skeleton
1. Project scaffold (Tauri v2 + React + TS) — **Ready**
2. QA: project scaffold — Blocked by 1
3. Design system & theming (tokens, dark/light/system) — Blocked by 1
4. QA: theming — Blocked by 3
5. SQLite storage layer + migrations — Blocked by 1
6. QA: storage layer — Blocked by 5
7. Active-time tracking (active window + idle, active-only) — Blocked by 5
8. QA: active-time tracking — Blocked by 7
9. Dashboard UI (stat cards, timeline, app breakdown) — Blocked by 3, 7
10. QA: dashboard — Blocked by 9
11. CSV export — Blocked by 5
12. QA: CSV export — Blocked by 11

### Phase 2 — Keyboard + screenshots
13. Permission status checks + Tauri commands — Blocked by 1
14. QA: permission checks — Blocked by 13
15. Permissions screen UI — Blocked by 3, 13
16. QA: permissions screen — Blocked by 15
17. Keyboard counter (counts only) — Blocked by 5, 13
18. QA: keyboard counter — Blocked by 17
19. Screenshot capture — Blocked by 5, 13
20. QA: screenshots — Blocked by 19
21. Activity & gallery UI (keyboard chart + screenshot gallery) — Blocked by 3, 17, 19
22. QA: activity & gallery UI — Blocked by 21

### Phase 3 — Browser extension
23. Local ingest server + port fallback (axum /whoami /ingest) — Blocked by 5
24. QA: ingest server — Blocked by 23
25. Browser extension (tab tracking + port auto-discovery) — Blocked by 23
26. QA: browser extension end-to-end — Blocked by 25
27. Browser activity UI — Blocked by 3, 23, 25
28. QA: browser activity UI — Blocked by 27

### Phase 4 — Polish
29. Screenshot retention / cleanup — Blocked by 19
30. Settings screen (theme, intervals, idle threshold, privacy, export) — Blocked by 3, 11, 19, 23
31. QA: settings — Blocked by 30
32. JSON export + date-range filters — Blocked by 11
33. Final full QA regression pass — Blocked by all above

### Phase 5 — Backend, sync & web admin
See [docs/11-backend-and-sync.md](../11-backend-and-sync.md).

35. Backend scaffold (Go + Gin + pgx + goose, config, health) — **Done**
36. QA: backend scaffold — Blocked by 35
37. Auth + tenant model (users/businesses/memberships, argon2, JWT, public picker, login/refresh) — **Done**
38. QA: auth & tenant model — **Ready**
39. Owner endpoints (create business, create employee + auto-business, lists, settings) — **Done**
40. QA: owner endpoints — **Ready**
41. Sync ingest endpoints (activity/keystrokes/browser batch, idempotent upsert by client_uuid) — **Done**
42. QA: sync ingest — **Ready**
43. Screenshot upload endpoint (multipart, filestore, ≤50KB guard) — **Done**
44. QA: screenshot upload — **Ready**
45. Reporting read APIs (roster, activity, keystrokes, browser, screenshots, auth-gated image serving) — **Ready**
46. QA: reporting APIs — Blocked by 45
47. Screenshot retention cleanup (per-business setting, manual + scheduled sweep) — **Done**
48. QA: retention cleanup — **Ready**
49. Desktop: local schema migration v2 (client_uuid, synced, updated_at + partial index) — **Done**
50. QA: local migration v2 — **Ready**
51. Desktop: auth/session (login call + keychain token storage) — **Done**
52. QA: desktop auth — **Ready**
53. Desktop: sync worker (batched, network-aware, mark synced, backoff) — **Done**
54. QA: sync worker end-to-end — Blocked by 53
55. Desktop: WebP screenshot compression ≤50KB at capture — **Done**
56. QA: screenshot compression — **Ready**
57. Desktop: employee login picker UI — **Done**
58. QA: login picker — **Ready**
59. Web admin scaffold (apps/web-admin React + Vite, design tokens, auth) — **Done**
60. QA: web admin scaffold — Blocked by 59
61. Web admin: business & employee management UI — **Done**
62. QA: business/employee management — Blocked by 61
63. Web admin: reporting dashboards (timeline, breakdown, keystrokes, screenshot gallery) — **Done**
64. QA: reporting dashboards — Blocked by 63
65. Web admin: screenshot retention controls (set days + clean up now) — **Done**
66. QA: retention controls — **Ready**
67. Final Phase 5 QA regression — Blocked by all above

### Phase 6 — Windows support
See [docs/12-windows-support-plan.md](../12-windows-support-plan.md) (port plan + build
machine) and [docs/13-windows-support-ticket.md](../13-windows-support-ticket.md) (tracker).
Milestone mapping: M1=68 · M2=69–70 · M3=71–73 · M4=74–76 · M5=77–78 · M6=79.

68. M1: Windows platform abstraction + skeleton (cfg split, getrandom, idle) — **Done**
69. M2: Windows keyboard counter (WH_KEYBOARD_LL, counts only) — **Done** (compiles on Win; QA 70)
70. QA: Windows keyboard counter — **Ready** (needs interactive run)
71. M3a: Data-driven permissions/consent model (Rust) — **Done**
72. M3b: First-run consent + Settings opt-outs (React) — **Done** (typechecks; QA 73)
73. QA: Windows consent + opt-outs — **Ready** (needs interactive run)
74. M4a: Windows build + NSIS installer (build-desktop-exe skill) — **Done (unsigned)** (employeetrack_1.0.1_x64-setup.exe, 4.1 MB; skill written)
75. M4b: Authenticode code signing — Blocked by 74 · **needs decision** (Azure/OV/EV §7.2)
76. QA: Windows installer + SmartScreen — Blocked by 75
77. M5: Windows download + marketing/SEO + deploy — Blocked by 74
78. QA: Windows download page — Blocked by 77
79. M6: Windows QA matrix & alpha — Blocked by 70, 73, 76, 78

### Phase 7 — Signup, personas & onboarding
See [docs/14-signup-and-onboarding.md](../14-signup-and-onboarding.md). Three personas
(personal = local-only/no account · manager = team · parent = family), revamped
signup/signin with logo + light gradient + wizard, desktop first-run onboarding, and
a Chrome-extension install guide.

80. Persona data model (backend: users.account_type, businesses.kind) — **Done**
81. Register + business setup by persona — **Done**
82. QA: persona model + register — **Ready** (needs DB run)
83. Welcome-surface foundation (logo, gradient token, StepDots/SuccessBurst) — **Done**
84. Web auth shell + sign-in revamp — **Done**
85. Web signup wizard (persona) — **Done**
86. QA: web signup + signin — **Ready** (needs interactive run)
87. Desktop login revamp + signup link + personal branch — **Done**
88. Desktop first-run onboarding flow — **Done**
89. QA: desktop onboarding (macOS + Windows) — **Ready** (needs interactive run)
90. Browser extension install guide — **Done**
91. QA: extension install guide — **Ready** (needs interactive run)
92. Phase 7 regression QA — Blocked by 86, 89, 91

### Phase 8 — Low-cost production deployment
Ship production on a cheap single VPS (Go backend + Postgres + Cloudflare Tunnel),
keeping disk bounded so the box holds many machines on the small SSD.

93. Hard screenshot retention cap (backend, 3-day ceiling) — **Ready**

### Phase 7 (cont.) — Persona onboarding UX v2
See [docs/14-signup-and-onboarding.md](../14-signup-and-onboarding.md) (UX v2).
Two-column progress-rail layout (per reference image) for the web wizard + desktop
onboarding, an add-employees/add-kids step during web signup, and persona wording
("Kids" vs "Employees") across the dashboard.

94. UX v2 foundation: member-terms helper + ProgressRail component — **Done**
95. Web: persona terminology across the dashboard — **Done**
96. QA: web persona terminology — **Ready** (needs interactive run)
97. Web signup wizard: rail layout + add-members step — **Done**
98. QA: web wizard rail + add-members — **Ready** (needs interactive run)
99. Desktop onboarding: rail redesign — **Done**
100. QA: desktop onboarding rail — **Ready** (needs interactive run)
101. App-wide signature background + translucent surfaces (web + desktop) — **Done**
102. QA: signature background — **Ready** (needs interactive run)
103. Onboarding & auth polish ("Set up again", drop GIF placeholder, unified nav) — **Done**
104. Member login by username (not only email) — **Done**
105. Owner self-tracking (owner shows in own dashboard) — **Done**

### Phase 9 — Internationalization (multi-language)
Localize the product into 6 high-population markets (English base + Simplified
Chinese, Japanese, Vietnamese, Bahasa Indonesia, French, Spanish) across the web
admin, desktop app, and marketing home page — with native-quality, reviewed
translations and a shared glossary. See [106](106-i18n-foundation.md) for the locale
list, framework, and translation quality bar.

106. i18n foundation & locale framework (web + desktop) — **Done**
107. Web admin: externalize strings + translate — **Done**
108. Desktop app: externalize strings + translate (incl. native/Rust) — **Done**
109. Marketing home page: localized variants + SEO — **Done**
110. QA: i18n across web/desktop/marketing (native review) — **Ready** (107–109 done)
111. Rebrand display name → "BiBoTracking" (display only) — **Done**
112. Three environments (local/staging/production) for admin + desktop — **Done**
113. Per-env Postgres DB + distinct desktop identity (id/ribbon) + launch scripts — **Done**
114. Production provisioned on bibotracker.com (Ubuntu VPS, Cloudflare Tunnel; domain corrected) — **Done**
115. Marketing home page: per-env build (prod SEO/GA + i18n switcher/asset fixes) — **Done**
116. Marketing: persona content (solo/team/family) + flag language switcher — **Done**
117. Flag language switcher in web admin + desktop (onboarding & dashboard) — **Done**
118. Release 1.1.0: desktop builds (mac DMG + Windows MSI) + Windows download on marketing — **Done**
119. Marketing: cross-platform messaging (macOS + Windows) in SEO + visible copy, all 7 locales — **Done**

### Phase 10 — Extension upgrade + observability (Sentry & logging)
Rebrand the browser extension to "BiBo Tracker" (display only), surface the on/off
toggle as marker browser-page events through the desktop → backend, route extension
errors to Sentry via the desktop app, wire Sentry into all four runtimes (Go backend,
web admin, desktop Rust + UI), and add a shared log util with network-call logging. All
Sentry DSNs are env-driven — empty DSN ⇒ disabled, so local dev stays quiet.

120. Extension rebrand → "BiBo Tracker" (display only) — **Done**
121. Extension on/off → marker browser-page events (`user_turn_off/on_in_browser`) — **Done**
122. Sentry: Go backend (sentry-go + sentrygin, env DSN) — **Done**
123. Sentry: web-admin (@sentry/react, VITE_SENTRY_DSN) — **Done**
124. Sentry: desktop (Rust core + React UI, separate projects) — **Done**
125. Extension error reporting → desktop `/report-error` → Sentry — **Done**
126. Logging strategy: shared log util (console + Sentry) + network-call logging — **Done**

### Phase 11 — Observability ops, analytics, auto-update + releases
Make the desktop product operable + self-updating in production: Sentry restricted to
prod, installer download counter, crash-free app-open analytics (Aptabase direct API),
signed self-hosted **auto-update** (MSI download / NSIS silent updates), extension
packaged for the Web Store, and three production releases (1.2.0 → 1.3.0 → 1.3.1).

127. Observability hardening + analytics + auto-update + 1.2.0→1.3.1 releases — **Done**
128. Aptabase analytics: plugin crash (raw tokio::spawn) + direct-API workaround — **Done**
129. Analytics accuracy: device-id session (true DAU) + shared client + offline queue — **Done**
130. Desktop Settings: show installed app version (getVersion) — **Done**
131. Update UX: silent Windows install + check-on-focus + restart-on-confirm — **Done**
132. Show app version under the sidebar brand (BiBoTracking vX.Y.Z) — **Done**
133. Analytics: app_active (focus) + ui_click (menu/button) events to Aptabase — **Done**
134. Fix: app_active never fired — move to native Rust WindowEvent::Focused — **Done**
135. Aptabase: 1.3.x direct-API events not landing — **Fixed 1.3.8** (per-launch sessionId, not daily key)
136. Fix: Windows auto-update restarts immediately, no restart prompt — **Fixed 1.3.8** (download/install split)
137. web-admin Dashboard (Overview) redesign — stat cards + sparklines + roster table (UI-only; real metrics placeholder pending backend) — **Done (UI)**
137. Keep-alive endpoint (`POST /v1/keepalive`, token-gated) to stop Oracle Always Free idle reclamation
138. Infra monitoring: Grafana (mac VPS) + Alloy push over SSH reverse tunnel + Telegram alerts — **Done**
139. Block crawlers on staging: Disallow-all robots.txt + noindex meta — **Done**
140. bibomon: custom single-binary monitoring replaces the 138 Grafana stack (agent on Oracle → mac server, dashboard + Telegram alerts) — **Done**
141. Screenshot modes: active-window capture + app skip-list (e.g. Zalo), org-controlled via capture policy — **Implemented (QA pending)**
142. BiBoTracker rename: Windows installer duplicate-install risk — **Open** (blocks the next Windows release)
143. Video-first media plane (Engosoft): V01 media audit + ADR 0002 + V02–V14 backlog — **V01 done (docs only; no code changed)**
144. V02: stop all new still-screenshot capture (kill switch, agent gate, video-first CI guard, read-only inventory) — **Implemented (Windows QA pending)**
145. V03: media control plane — MediaProvider/RecordingStore contracts, media_* schema, session state machine, 7-permission RBAC, typed errors + request id, audit trail — **Implemented (no SFU yet)**
146. V05 (partial): agent-state callback + LivePlayer (MediaStream → <video>) + synthetic publisher harness; agent/SFU half still open — **Implemented (agent-free parts)**
148. Production-readiness hardening: boot-time JWT secret check, HTTP server timeouts (no `WriteTimeout` — it would cut SSE), Go deps + toolchain floor pinned to go1.27.2 (govulncheck 11 → 0, floor now self-enforcing), Rust deps (cargo audit 10 → 3), `source-map-js` 1.2.2 (pnpm audit high → 0), CI `security` job made **blocking** — **Done** (`zip` 9 blocked upstream by `tauri-plugin-updater`, waived in `.cargo/audit.toml`)
149. Native URL capture without an extension (Windows UIA reader rewrite + capture health), media poll storm fix, typed video failure reasons, local agent log, recording-retention backoff — **Implemented (1.6.7)**
150. Native auto-update in Rust (works with a hidden window / locked screen) + update state in the device health log — **Implemented (1.6.8)**
151. Live view on Windows 10 22H2: stop forcing WGC settings the OS lacks (`BorderConfigUnsupported`), software frame cap, `unsupported_setting` reason, command-channel backoff reset after Railway 15-min cuts, atomic supervisor log lines — **Released (1.6.9)**
152. Daily screenshot video per employee: server-side MP4 from the day's screenshots (cross-fades, time stamps, gap cards), `daily_timelapses` metadata, Railway volume storage behind a `VideoStore` interface for Bunny later, dashboard Day video player — **Implemented**
153. macOS: Universal DMG (optional Developer ID notarization), live view via ScreenCaptureKit sidecar over a private Unix socket, website URLs via Accessibility `AXURL` without an extension, `screen_permission_denied` reason — **Released (1.6.10)**
154. AI productivity layer: LangGraph daily analysis per employee against the Odoo job/department (labels per job, deterministic score, written assessment), MCP server with per-business keys and audit — **Deployed**
155. macOS keep running: App Nap opt-out, LaunchAgent supervisor that relaunches the agent, DMG/translocation install warning — **Built 1.6.11 (manual Mac distribution)**
156. Page screenshot per opened URL (click URL → its screenshot), day video timeline (clock + hour jumps, 1.5 s/shot, interval shots only), macOS Quit guarded by org lock — **Built 1.6.12**
157. AI daily work inference (tasks from window/page titles vs job, AI-assistant use), 14-day employee profile, today/profile precompute, REST `/api/v1` beside MCP — **Implemented**
159. Departments from Odoo: `hr.department` synced hourly into `ai.odoo_departments`, `/v1/reports/departments` (+ `/:id`), roster `idle_today_s`, Departments list/detail pages with live figures — **Implemented**
160. AI daily analysis on the small model: per-role skills (`skills.py`, matched from Odoo job/department), compact context (~70% fewer data tokens) and step-ordered prompt, `AI_ANALYSE_MODEL`/`AI_ANALYSE_EFFORT` (default `gpt-5.4-mini`/`medium`), read-only eval harness `python -m bibo_ai.evaluate` vs stored gpt-5.5 reports, per-call token log — **Implemented**
161. AI behavior layers: role-aware day behavior computed in code (focus blocks, deep work, switches/hour, communication vs production vs non-work share, longest idle, peak hour, a pattern by rhythm-aware rules) against same-role peer and own 14-day medians, `behavior_insights` from the same single model call, enriched task evidence (kind, minutes, first/last, longest-visit `url`), title/detail sanitizer, profile `behavior_baseline` — **Implemented**
162. macOS Chrome URLs: address-bar fallback when Chrome exposes no page tree, re-ask accessibility every 30 s, prune tab controls from the search — **Built 1.6.13 (Mac, manual distribution)**
163. Agent screenshots: `GET /v1/agent/screenshots` (BiBo AI agent key from `ai.mcp_keys`, one business, one person, a window) with signed 72 h image links `GET /v1/agent/shots/:id`; the AI service's role still has no screenshot access — **Implemented**
164. Heartbeat never stalls: foreground/resources sampled off the loop with a 10 s deadline, network volumes skipped, watchdog restarts a stalled agent after 4 min — **Built 1.6.14 (manual distribution)**
165. AI attended idle by role: idle stretches classified attended (low input in the job's own tools — AI agents/terminals/IDEs for developers, lessons for e-learning, live sessions for instructors, calls for ops/sales, meetings for all — within a per-role limit, with a return to work) or away; `idle_pct`/`idle_hours` = unexplained idle, new `raw_idle_*`, `attended_idle_hours`, `away_idle_hours`, `engaged_hours`; score/behavior/model words use away idle — **Implemented**
166. Multi-monitor awareness: the agent records the topmost window of every monitor each minute and when input stops (`display_sample`, synced as `display_samples`, migration 00032, `GET /v1/reports/employees/:id/displays`); the AI counts idle as attended when a second screen showed the job's passive tools for most of it ("(screen 2)"), report `screens` — **Implemented**
167. AI tools are work: AI assistants never labelled non-work/neutral, concerns/watch readings that blame AI tools dropped, prompt rules R10–R12 (evidence-based concerns, work-tool loop is one workflow); new `interruptions_per_hour` (breaks out of work) drives `fragmented`, the model's words and the dashboard tile instead of raw switching — **Implemented**
168. Background work is work (no caps): the agent samples known work processes every 30 s (sysinfo CPU time: AI agents Claude Code/Codex/OpenCode…, builds/tests, renders, calls, voice control; `background_sample`, synced as `background_samples`, migration 00033, `GET /v1/reports/employees/:id/background`); the AI counts every idle second they overlap as work in full (`background_work_hours`, `background_contexts`, engaged = active + background + attended), per-role caps only for the weak evidence — **Implemented**
169. Live view shows all screens: every monitor (up to 3) captured separately (one WGC session / SCStream each, OS border/indicator kept) and composed side by side into one ≤1920-px frame on the same single track, letterboxed, rebuilt on monitor hot-plug; `monitor_count` metric; dashboard stage widens to the picture and shows a "2 screens" badge (needs a one-line backend metrics field) — **Implemented**
170. Employee-day recap and idle evidence — **Implemented** (manual video, per-device recording previews, business-scoped MCP evidence)
171. Lost refresh response no longer signs a working device out; the desktop asks for sign-in when the server ends a session — **Backend deployed 2026-12-22; desktop part waits for the next release**
172. Owner can reset an employee's password from the employee page (shown once, ends all sessions, audited) — **Deployed 2026-12-22**
173. Employees see their own day in the desktop app (active, idle, what they worked on, finished tasks); Settings, Permissions and Browser tabs removed — **Backend deployed; Windows 1.6.17 published (manual); Mac with 1.6.18**
174. Live view on Intel Macs: the publisher could not find the system Swift libraries and exited at launch — **Fixed in 1.6.18 (Mac)**
175. Desktop widget: active time, idle time, tracking state and current task in a small desktop window (Mac + Windows), live totals include the interval still open — **1.6.19 (Windows needs a hands-on check)**
176. Widget: owner control from Settings, messages and alerts (new task, idle), Qodo tasks and the AI's list of the day's work — **1.6.19 (Qodo tasks need their variables on the server)**
177. Ready calls: the lead distribution system asks employees in the widget whether they are ready, and sees who is active or idle — **Backend ready, off until its variables are set; button label with the next desktop version**
178. The widget becomes a bubble that opens into a screen of tabs (my day, leads, calls, messages); employees ask for fresh leads or an auto dialer campaign on old ones, and hear at once when no fresh leads wait — **Backend needs a deploy (migration 00038); desktop 1.7.0, Windows needs a hands-on check**
179. The bubble opens at sign-in without finishing the setup, shows attendance and leave from Odoo and messages both ways in a new design, and the Devices page says whether each device shows it — **Deployed; desktop 1.8.0 published without auto-update, Windows needs a hands-on check, fingerprints read from Qodo**
180. Reports survive an AI provider outage (numbers plus a warning), and a NUL byte in a window title no longer blocks a device's sync — **Ready, not deployed**
