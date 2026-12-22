# 172 — Owner can reset an employee's password

**Status:** Deployed 2026-12-22.

There was no way to change a password after an employee was created. The employee page now has **Reset password**.

- `POST /v1/businesses/:id/employees/:employee_id/password-reset`. The server generates the password, stores only its hash and returns it once (`no-store`).
- Every session of that person ends, including tokens from before server-side sessions (`users.password_reset_at`, migration 00035).
- Written to the audit log as `employee.password_reset` in the same transaction, without the password.
- Refused for accounts that sign in through the company directory, inactive accounts, and accounts that own or belong to a business the caller does not own: a new password would open those too.

Not covered: employees still cannot change their own password.
