# ADR 0005 — Enterprise Managed Mode with vendor-neutral LDAP

- Status: Accepted (behind `ENTERPRISE_MODE_ENABLED`, default **off**)
- Date: 2026-12-01
- Scope: backend (Go), web-admin (React), desktop (Tauri/Rust), Windows installer

## Context

Employees currently onboard themselves: install the agent, pick a company from the
public picker, type the join code, create a separate BiBo account and password, and
sign in. That flow (tickets 104/`00027_business_join_codes.sql`) is fine for small
teams and must keep working for them, but it cannot be used for a centrally managed
fleet where IT owns identity and installs software for people.

### Audit findings (Phase Zero)

| Area | Finding | Consequence for this design |
|---|---|---|
| Identity | `users` has globally-unique `email`/`username`; `password_hash` is NOT NULL; check `users_identifier_chk` requires an email or username. | Directory users cannot be keyed by email (two tenants may share an address, addresses change). Add `users.auth_source`; relax the check only for non-local users; directory identity lives in a new `external_identities` table keyed by `(business_id, provider, external_id)`. |
| Tenancy / RBAC | The only administrator is `businesses.owner_user_id`; `memberships.role ∈ {owner, employee}`. Every owner endpoint checks ownership in SQL. | Enterprise endpoints reuse the same owner predicate. Group mappings are schema-restricted to `role='employee'` so a directory group can never mint an administrator. |
| Sessions | JWT access (15 min) + refresh (30 days) are stateless HS256; refresh does not rotate server-side and cannot be revoked. | Introduce `authentication_sessions` with refresh-token rotation + reuse detection, and an optional `sid` claim checked (with a 30 s cache) by the auth middleware. Legacy tokens without `sid` keep working and are upgraded on their next refresh. |
| Devices | `devices.id` is client-generated, `devices.user_id` NOT NULL, registered as a side effect of sync. No enrollment, no device credential, no revocation. | Device identity is added in a separate registry (`managed_device_enrollments`) holding a hashed device secret. Existing `devices` stays the per-user telemetry inventory. |
| Desktop sessions | `session.json` in the per-OS-user app-data dir, plaintext (0600 on Unix, inherits profile ACL on Windows). | Windows: DPAPI (user scope) envelope `session.dat` with transparent migration from `session.json`. Session records `user_id`, `auth_method` and the OS account it was established under. |
| Windows sessions | The supervisor service launches the tray agent in the active console session with the user's token (`WTSQueryUserToken` + `CreateProcessAsUserW`), so data dir, SQLite queue and session file are already per Windows account. | Reuse as-is. Add attribution guards: never upload rows recorded under a different verified identity, pause collection when no verified identity is present in managed mode. |
| Installer | Per-machine NSIS, installs the supervisor service, no enrollment. | Add an optional `managed.json` + `--enroll-device` post-install step. |
| Join codes | Public picker lists every business; `/auth/register-employee` accepts a join code. | `organization_auth_settings.join_code_enabled=false` blocks the code path; picker hides managed orgs. |

## Decision

### 1. Provider abstraction
`internal/enterprise` defines `AuthProvider` (`Name()`, `Authenticate(ctx, org, username, password)`).
`LocalAuthProvider` wraps the existing argon2id path; `LDAPAuthProvider` implements the
directory flow. Each organization picks `auth_mode ∈ {local, ldap, mixed}` in
`organization_auth_settings`. New providers (SAML/OIDC) plug in by implementing the
same interface and adding an `auth_mode` value; the token issuance path is shared.

**Emergency recovery:** the business owner always signs in with the local provider
(argon2id, rate-limited, audited) regardless of `auth_mode`. That is the explicitly
authorized break-glass path; employees in `ldap` mode cannot use local passwords.
An unreachable directory returns `DIRECTORY_UNAVAILABLE` (503) — it never falls back
to local authentication for an LDAP-mode employee.

### 2. LDAP transport and safety
- Library: `github.com/go-ldap/ldap/v3` (maintained, pure Go, no CGO — matches the
  existing pgx/no-CGO build).
- Transport is **LDAPS or StartTLS only**; plaintext LDAP is not a selectable mode.
  Certificates are always verified (system roots + optional tenant CA PEM),
  `ServerName` = configured host, TLS ≥ 1.2. `InsecureSkipVerify` is never set.
- All user input is escaped with `ldap.EscapeFilter` and substituted into the admin's
  template (`{username}` placeholder). Templates are parsed by `ldap.CompileFilter`
  at save time. Usernames are length-limited and rejected if they contain NUL/control
  characters.
- Empty passwords are rejected **before** any network I/O (an empty simple bind is an
  unauthenticated bind and would “succeed” on many servers).
- User search must return **exactly one** entry; 0 → generic invalid credentials,
  >1 → `DIRECTORY_AMBIGUOUS` (logged, generic to the client).
- The user’s bind runs on a **separate connection** from the service-account search
  so the service bind identity is never mutated.
- SSRF: hosts are resolved at connect time by a custom dialer which refuses loopback,
  link-local (incl. 169.254.169.254), unspecified, multicast and — unless
  `LDAP_ALLOW_PRIVATE_TARGETS=true` (self-hosted) — RFC1918/ULA/CGNAT targets.
  Ports are restricted to `LDAP_ALLOWED_PORTS` (default `389,636,3268,3269`).
  Dial-time checking defeats DNS rebinding.
- Bind credentials are encrypted at rest with AES-256-GCM (`ENTERPRISE_SECRET_KEY`,
  32 bytes base64), AAD = `business_id|ldap-bind`. Without the key the enterprise
  feature refuses to store secrets (fail closed). Secrets are write-only via the API.

### 3. Identity model
- Immutable key = admin-configured attribute (`entryUUID`, `nsUniqueId`,
  `ipaUniqueID`, `objectGUID`, …). Email, cn and uid are **profile** data only.
- `external_identities(business_id, provider, external_id)` is unique; a user may hold
  at most one identity per provider per business.
- **No automatic merge on email.** If JIT provisioning finds an existing member of
  the same business with the same email that is not linked, the identity is stored
  as `link_pending` and login is refused with `ACCOUNT_PENDING_REVIEW`. The owner
  reviews it in *Directory Users* and either links it or provisions a fresh account.
- Directory-provisioned users get `auth_source='ldap'`, no email/username (so local
  login can never reach them) and an unusable password sentinel.
- Lifecycle lives on `memberships.status ∈ {pending, active, suspended,
  directory_disabled, deprovisioned}`. Only `active` may sign in or refresh.
  Deactivation revokes all sessions; history is never deleted.

### 4. Synchronization
- Manual + scheduled (per-org interval, minimum 15 min) via `directory_sync_jobs`.
  A partial unique index (`status='running'`) is the concurrency lock; jobs are
  idempotent upserts keyed by immutable id.
- **Outage safety:** a sync that fails to bind/search aborts without touching any
  account. A sync that succeeds but would deactivate more than
  `max(5, 20%)` of active directory members aborts with `MASS_DEACTIVATION_GUARD`
  and requires a manual, explicitly-confirmed run.
- Disabled detection is vendor-neutral: an optional admin filter
  (e.g. `(pwdAccountLockedTime=*)` for OpenLDAP ppolicy, `(nsAccountLock=TRUE)` for
  389 DS). Missing-from-directory and not-in-allowed-group are distinguished.

### 5. Private directories — Enterprise Directory Connector
`cmd/directory-connector` runs inside the customer network and makes **outbound**
HTTPS long-poll requests to `/v1/connector/*` with a tenant-scoped bearer token
(`bdc_…`, SHA-256 hashed at rest, rotatable, revocable). The connector holds the LDAP
host and bind credentials **locally**; the backend sends only typed operations
(`test`, `authenticate`, `search_users`, `search_groups`) plus non-secret mapping.
It cannot be asked to contact any other host, and job results are matched to the
connector’s own tenant. User passwords for `authenticate` exist only in memory on the
backend and connector for the duration of the request and are never logged.
Jobs are in-process on the backend (Railway runs a single replica; documented).

### 6. Device enrollment
- Owners mint enrollment tokens (`bet_…`, ≤ 30 days, `max_uses` 1–1000, revocable,
  SHA-256 hashed). The managed configuration contains only non-secret fields plus the
  short-lived token.
- `POST /v1/enrollment/enroll` consumes a token atomically (`use_count < max_uses`)
  and returns a per-device secret (`bds_…`) once; the hash is stored.
- An enrolled device does **not** identify an employee. LDAP sign-in from a managed
  device presents `device_id` + device secret; sessions are bound to that device and
  revoked with it.
- Mode B v1 — **device-attested passwordless** (`managed_passwordless`, per-org,
  off by default). On a domain-joined, IT-managed machine the OS login *is* the
  directory account, so the enrolled device asserts the current OS username and the
  server signs that directory user in with **no password**: it confirms, via the
  read-only service account (`LookupUser`), that the user exists, is enabled and is
  group-eligible — every rule a password sign-in enforces, minus the bind. The
  per-device secret is the proof of trust; without a verified, non-revoked device the
  attempt is refused regardless of enrollment policy, and an empty password without
  device credentials is rejected as malformed. Trust model: a managed device's secret
  plus the asserted OS user, appropriate for company-controlled, domain-joined estates
  and documented as such. The agent reads the OS user from the OS, never from input;
  the session is device-bound and revoked with the device.
- Mode B v2 — **cryptographically signed assertion** (Kerberos/SSPI or an OIDC/SAML
  IdP) remains future work for estates that have a token issuer. The
  `identity_assertion` field stays reserved and rejected until such a verifier is
  configured; pure-LDAP estates use the device-attested path above. This is
  documented, not faked.

### 7. Rollout
`ENTERPRISE_MODE_ENABLED=false` hides every new route except none (they 404) and the
UI section. Migrations are additive (new tables, nullable/defaulted columns, one
relaxed CHECK); existing standalone tenants behave identically with the flag on
because `organization_auth_settings` rows are created lazily with `auth_mode='local'`
and `join_code_enabled=true`.

## Consequences
- Revocation latency for access tokens drops from 15 min to ≤ 30 s for sid-bearing
  tokens; one indexed PK lookup per session per 30 s.
- Connector jobs are per-process: horizontal scaling of the backend needs a shared
  queue (future work; documented in limitations).
- Windows DPAPI user-scope protection ties the stored session to the Windows account;
  roaming the profile to another machine invalidates it (desired: forces re-auth).

## Rollback
Set `ENTERPRISE_MODE_ENABLED=false` (instant, no deploy). Schema rollback is
`goose down` to 27; the Down migration drops only the new tables/columns, and refuses
to restore `users_identifier_chk` while directory-only users exist (it deprovisions
nothing silently). See the rollback section of `docs/enterprise/LDAP_SETUP.md`.
