# 171 — A lost refresh response no longer signs a working device out

**Status:** Built, not deployed. The backend part needs no agent update; the desktop part ships with the next desktop release.

## Symptom
An employee's app was open and looked normal, but the dashboard showed them offline for hours (2026-12-22).

## Cause (production logs, 2026-12-22, Cairo time)
1. Database writes stalled several times between 11:52 and 12:30. Requests hung for 30 s and the agents gave up (HTTP 499).
2. A refresh rotated the token on the server but the response never reached the agent.
3. The agent retried with its old token. After the 60 s grace window, or after a second lost response inside it, the server read this as token theft and revoked the session. 8 sessions were revoked that day.
4. The agent cleared its login on the 401 and told nobody. An already open window kept showing the user as signed in.

Ticket 164 (1.6.14) fixed a different cause of the same symptom.

## Change
- **Backend:** retrying with the previous refresh token returns the current one again instead of rotating. It stays valid until the client uses the access token issued with the new pair (`confirmed_refresh_jti`, migration 00034). After that and the 60 s grace, the old token is reuse and revokes the session, as before.
- **Desktop:** when the server ends a session, the window opens on the sign-in form with an explanation and the username filled in, and the tray tooltip says so. The state survives a restart. Recording while the app is running is unchanged; an app restarted while signed out still pauses until sign-in.

## Not covered
- Sessions revoked before the deploy: those people must sign in once.
- Why database writes stalled. The stalls overlapped daily-video builds and one checkpoint took 245 s for 26 s of writing, but the cause is not proven.
- The dashboard still shows "offline" for a device that is signed out.
