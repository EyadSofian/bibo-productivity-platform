# Company directory (LDAP) sign-in — setup guide

Employees sign in to the BiBo desktop app with their **existing company username and
password** (checked against your LDAP server). They no longer pick a join code or
create a separate BiBo account. Works with any standard LDAP server (OpenLDAP,
389 Directory Server, FreeIPA, …). No Microsoft services are needed.

> **ملخص بالعربي:** فعّل الخاصية على السيرفر (متغيرين على Railway)، وبعدين من الداشبورد
> افتح **دليل الشركة**، اكتب بيانات سيرفر LDAP وحساب خدمة للقراءة فقط، اعمل اختبار،
> اختار "حسابات الشركة فقط"، واعمل مزامنة. الموظف بيفتح البرنامج ويختار "حساب الشركة"
> ويدخل بنفس يوزر وباسورد الشركة. أنت كمالك تقدر دايمًا تدخل بباسورد BiBo بتاعك.

---

## 1. Turn it on (server, once)

On Railway → the web service → **Variables**:

| Variable | Value |
|---|---|
| `ENTERPRISE_MODE_ENABLED` | `true` |
| `ENTERPRISE_SECRET_KEY` | output of `openssl rand -base64 32` (keep it secret; don't change it later) |
| `PUBLIC_BASE_URL` | your public URL, e.g. `https://web-production-25e92.up.railway.app` (only used for connector instructions) |

Redeploy. The migration (`00028`) runs automatically and only **adds** tables and columns.
Existing companies keep working exactly as before until you change their sign-in mode.

## 2. Prepare LDAP (your IT, once)

1. Create a **read-only service account**, e.g. `cn=bibo-reader,ou=service,dc=company,dc=local`,
   that can search users and groups. It never needs write access.
2. (Recommended) Create a group for people who should use BiBo, e.g.
   `cn=bibo-users,ou=groups,dc=company,dc=local`, and add employees to it.
3. The server must offer **LDAPS (636)** or **StartTLS (389)**. Plain, unencrypted LDAP is not supported.
   If the certificate comes from your own CA, have the CA certificate (PEM) ready.

**Is your LDAP reachable from the internet?**
- **Yes** (e.g. `ldaps://ldap.company.com:636`, firewall allows it): use **Direct**.
- **No** (only inside the office): use the **connector** (section 5). You don't open any port.

## 3. Configure it in the dashboard (owner)

Dashboard → **Company directory**:

1. **Directory connection**: LDAP server, port, LDAPS or StartTLS, service account DN and password,
   Base DN. Under *Groups allowed to sign in*, put `cn=bibo-users,…` (one per line).
   Open **Show advanced settings** if your directory isn't OpenLDAP-style:
   - *Permanent ID attribute*: `entryUUID` (OpenLDAP), `nsUniqueId` (389 DS), `ipaUniqueID` (FreeIPA).
   - *User filter*: default `(&(objectClass=inetOrgPerson)(uid={username}))`.
   - *Disabled-user filter* (optional): e.g. `(pwdAccountLockedTime=*)` or `(nsAccountLock=TRUE)`.
   - *Custom CA certificate*: paste the PEM if needed.
2. Click **Save**.
3. **Test the connection**: run *Connection & certificate*, *Service account*, *Find users*,
   *Check attributes*. All should say **Passed**. Type a username to test one person.
4. **How employees sign in**: choose **Company accounts only** (or **Both** during the switch-over).
   With *Company accounts only*, join codes are off and employees' old BiBo passwords stop working.
5. **Directory employees → Sync now**. This creates accounts for everyone in the allowed groups.
   Accounts are also created automatically the first time an employee signs in.

### Employees who already had a BiBo account
If a directory person's email matches an existing employee, BiBo **does not merge them
automatically**. The row shows **Needs review**: click **Link to (name)** to keep their old
history under the company login, or **Separate account** if it's a different person.

### Leaving / disabled employees
If someone is disabled in LDAP, removed, or taken out of the allowed group, the next sync
deactivates their BiBo access and signs them out (their history is kept). You can also click
**Suspend** at any time. If the directory is unreachable during a sync, **nothing changes**, and a
sync that would deactivate an unusually large number of people stops and asks for confirmation.

## 4. Employees (desktop app)

Install the app as usual. On the sign-in screen choose **Company account**, pick the company,
enter the company username and password. The app stays signed in across restarts.

**Optional — skip the company picker:** IT can place this file on each PC:

`C:\ProgramData\BiBoTracking\managed.json` (macOS: `/Library/Application Support/BiBoTracking/managed.json`)

```json
{ "organization_id": "<your business id>" }
```

The company ID is shown at the bottom of *How employees sign in* on the Company directory page. The file contains no secrets.
With it, the app opens straight to the company sign-in for that company.

### Automatic sign-in (no password, domain-joined machines)

On IT-managed, domain-joined computers the app can sign the **current Windows user**
in automatically, with no password and no screen — the employee sees nothing.

1. Dashboard → **Company directory** → **How employees sign in** → turn on
   **Automatic sign-in on managed devices (no password)**. (Needs a working directory
   connection; it is off by default.)
2. Enroll each machine so it carries a trusted device credential. Add a one-time
   **enrollment token** to `managed.json` (Dashboard → Company directory → enrollment
   tokens — a `bet_…` value). The app enrolls itself on first run and stores a
   per-device secret; the token is consumed once:

   ```json
   { "organization_id": "<business id>", "enrollment_token": "bet_...", "auth_provider": "ldap" }
   ```

   Use a token with enough uses for your fleet, or a short-lived token per batch.

How it stays safe: identity rests on the enrolled device plus the Windows login, so
only turn this on for company-controlled machines. Every directory rule still applies —
a user who is disabled, removed, or outside the allowed group cannot sign in, and if the
directory is unreachable the attempt is refused. If a machine is lost, revoke its device
in the dashboard. Owners keep BiBo-password break-glass access.

## 5. Internal LDAP: the directory connector

The connector is a small program you run on any machine **inside** the office network.
It connects **out** to BiBo over HTTPS; nothing connects in, and the LDAP password stays on
that machine.

1. Dashboard → Company directory → Connection type **Through connector** → **Create connector**.
   Copy the two lines shown (the token is shown once).
2. Build it once (any machine with Go): `cd apps/backend && go build -o bibo-connector ./cmd/directory-connector`
   (Windows: add `GOOS=windows` and name it `bibo-connector.exe`).
3. On the office machine, set these environment variables (or `*_FILE` variants pointing to files):

```bash
BIBO_BACKEND_URL=https://your-bibo-url
BIBO_CONNECTOR_TOKEN=bdc_...
LDAP_HOST=ldap.company.local
LDAP_PORT=636
LDAP_SECURITY=ldaps          # or starttls
LDAP_BASE_DN=dc=company,dc=local
LDAP_BIND_DN=cn=bibo-reader,ou=service,dc=company,dc=local
LDAP_BIND_PASSWORD=...
LDAP_CA_FILE=/path/to/company-ca.pem   # only if your own CA
```

4. Check it: `./bibo-connector --check` (tests TLS and the service account locally). Then run
   `./bibo-connector` as a service (Windows: NSSM or Task Scheduler "at startup"; Linux: systemd).
5. In the dashboard select the connector, Save, and run the tests.

If the token leaks, use **Create connector** again and revoke the old one.

## 6. Rollback

- **Instant:** set `ENTERPRISE_MODE_ENABLED=false` and redeploy. Directory sign-in stops;
  BiBo-account sign-in keeps working. (Employees created from LDAP have no BiBo password, so
  switch their company back to *BiBo accounts only* and give them accounts if you roll back
  for good.)
- **Per company:** set the sign-in mode back to **BiBo accounts only** and re-enable join codes.
- **Schema:** the migration is additive; you don't need to roll it back. If you must,
  `goose down` to version 27 refuses to run while LDAP-created users exist, so no
  data is silently deleted.

## 7. Troubleshooting

| Message | Meaning / fix |
|---|---|
| *Invalid username or password* | Wrong credentials, or the user filter doesn't find exactly one person. Test with *Find users* + username. |
| *Your directory account is not authorized* | Not in an allowed group. |
| *Directory cannot be reached* | Network/TLS problem. Run *Connection & certificate*. Untrusted certificate? Paste your CA. Internal server? Use the connector. |
| *Awaiting administrator review* | Email matched an existing account; resolve it in Directory employees. |
| *Too many failed attempts* | 10 failures in 15 minutes for that username; wait. |
| Save says *ENTERPRISE_SECRET_KEY is not configured* | Set the variable on Railway (section 1). |
| Can't switch to *Company accounts only* | Save with *Directory sign-in enabled* on and get a passing *Service account* test first. |

## 8. Local test environment (developers)

```bash
cd apps/backend/testdata/enterprise && ./gen-certs.sh && docker compose -p bibo-ldap-test up -d
cd ../.. && TEST_DATABASE_URL='postgres://ctracking:ctracking@127.0.0.1:55439/ctracking_test?sslmode=disable' \
  LDAP_TEST_HOST=127.0.0.1 go test ./internal/enterprise/ -count=1
```

Synthetic users (password pattern `Name-Passw0rd!`): alice, bob, frank, erin (allowed),
carol (not in group), dave (disabled), dupuser (two entries → refused).
Service account: `cn=bibo-reader,dc=example,dc=org` / `reader-test-only`.

Design and security details: [ADR 0005](../adr/0005-enterprise-managed-ldap.md).
