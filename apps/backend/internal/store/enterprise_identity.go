package store

import (
	"context"
	"encoding/json"
	"errors"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
)

// Errors for directory identity operations.
var (
	ErrSyncRunning       = errors.New("a directory sync is already running")
	ErrMassDeactivation  = errors.New("sync would deactivate too many accounts")
	ErrIdentityLinked    = errors.New("identity is already linked")
	ErrUserAlreadyLinked = errors.New("account is already linked to another directory identity")
	ErrOwnerProtected    = errors.New("the organization owner cannot be changed this way")
)

// directoryPasswordSentinel is stored in users.password_hash for directory
// accounts. It is not a valid argon2id encoding, so VerifyPassword rejects it,
// and such users have no email/username, so local login cannot even find them.
const directoryPasswordSentinel = "!directory-account"

// DirectoryProfile is the mapped view of a directory user.
type DirectoryProfile struct {
	ExternalID     string
	DN             string
	Username       string
	Email          string
	DisplayName    string
	EmployeeNumber string
	Department     string
	Manager        string
	Groups         []string
	// present | disabled | ineligible (as evaluated against allowed groups).
	State string
}

// GroupAssignment is the organizational placement derived from group mappings.
type GroupAssignment struct {
	DepartmentID *string
	JobRoleID    *string
}

// Login outcomes.
const (
	LoginOK             = "ok"
	LoginPendingReview  = "pending_review"
	LoginNotProvisioned = "not_provisioned"
	LoginSuspended      = "suspended"
	LoginDeprovisioned  = "deprovisioned"
)

// LoginOutcome is the result of resolving a verified directory login.
type LoginOutcome struct {
	Outcome     string
	UserID      string
	IdentityID  string
	DisplayName string
	Provisioned bool
	Reactivated bool
}

func profileGroups(p DirectoryProfile) []string {
	if p.Groups == nil {
		return []string{}
	}
	return p.Groups
}

// upsertIdentityTx creates or refreshes the identity row from the directory.
// It returns the identity id, its link state and linked user.
func upsertIdentityTx(ctx context.Context, tx pgx.Tx, businessID string, p DirectoryProfile, touchAuth bool) (id, linkState string, userID *string, err error) {
	err = tx.QueryRow(ctx, `
		INSERT INTO external_identities (business_id, provider, external_id, dn, username, email, display_name,
		    employee_number, department, manager_dn, groups, directory_state, last_synced_at, last_auth_at)
		VALUES ($1, 'ldap', $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, now(), CASE WHEN $12 THEN now() END)
		ON CONFLICT (business_id, provider, external_id) DO UPDATE SET
		    dn = EXCLUDED.dn, username = EXCLUDED.username, email = EXCLUDED.email,
		    display_name = EXCLUDED.display_name, employee_number = EXCLUDED.employee_number,
		    department = EXCLUDED.department, manager_dn = EXCLUDED.manager_dn, groups = EXCLUDED.groups,
		    directory_state = EXCLUDED.directory_state, last_synced_at = now(),
		    last_auth_at = CASE WHEN $12 THEN now() ELSE external_identities.last_auth_at END,
		    updated_at = now()
		RETURNING id, link_state, user_id`,
		businessID, p.ExternalID, truncate(p.DN, 1024), truncate(p.Username, 256), truncate(strings.ToLower(p.Email), 320),
		truncate(p.DisplayName, 256), truncate(p.EmployeeNumber, 128), truncate(p.Department, 256),
		truncate(p.Manager, 1024), profileGroups(p), p.State, touchAuth).Scan(&id, &linkState, &userID)
	return
}

// emailCollisionTx finds an existing, unlinked member of this business whose
// email equals the directory email. Never merged automatically.
func emailCollisionTx(ctx context.Context, tx pgx.Tx, businessID, email string) (string, error) {
	email = strings.ToLower(strings.TrimSpace(email))
	if email == "" {
		return "", nil
	}
	var uid string
	err := tx.QueryRow(ctx, `
		SELECT u.id FROM users u
		  JOIN memberships m ON m.user_id = u.id AND m.business_id = $1
		 WHERE u.email = $2
		   AND NOT EXISTS (SELECT 1 FROM external_identities x
		                    WHERE x.business_id = $1 AND x.provider = 'ldap' AND x.user_id = u.id)
		 LIMIT 1`, businessID, email).Scan(&uid)
	if errors.Is(err, pgx.ErrNoRows) {
		return "", nil
	}
	return uid, err
}

func provisionUserTx(ctx context.Context, tx pgx.Tx, businessID, identityID string, p DirectoryProfile) (string, error) {
	name := strings.TrimSpace(p.DisplayName)
	if name == "" {
		name = p.Username
	}
	if name == "" {
		name = "Directory user"
	}
	var uid string
	if err := tx.QueryRow(ctx, `
		INSERT INTO users (email, username, password_hash, display_name, auth_source)
		VALUES (NULL, NULL, $1, $2, 'ldap') RETURNING id`, directoryPasswordSentinel, truncate(name, 256)).Scan(&uid); err != nil {
		return "", err
	}
	if _, err := tx.Exec(ctx, `
		INSERT INTO memberships (user_id, business_id, role, status, status_changed_at, status_reason)
		VALUES ($1, $2, 'employee', 'active', now(), 'directory_provisioned')`, uid, businessID); err != nil {
		return "", err
	}
	if _, err := tx.Exec(ctx, `
		UPDATE external_identities SET user_id = $2, link_state = 'linked', link_candidate_user_id = NULL, updated_at = now()
		 WHERE id = $1`, identityID, uid); err != nil {
		return "", err
	}
	return uid, nil
}

func applyAssignmentTx(ctx context.Context, tx pgx.Tx, businessID, userID string, a *GroupAssignment) error {
	if a == nil || (a.DepartmentID == nil && a.JobRoleID == nil) {
		return nil
	}
	_, err := tx.Exec(ctx, `
		UPDATE memberships SET department_id = COALESCE($3, department_id), job_role_id = COALESCE($4, job_role_id)
		 WHERE user_id = $1 AND business_id = $2 AND role = 'employee'`, userID, businessID, a.DepartmentID, a.JobRoleID)
	return err
}

func syncDisplayNameTx(ctx context.Context, tx pgx.Tx, userID, name string) error {
	name = strings.TrimSpace(name)
	if name == "" {
		return nil
	}
	_, err := tx.Exec(ctx, `UPDATE users SET display_name = $2 WHERE id = $1 AND auth_source = 'ldap' AND display_name <> $2`, userID, truncate(name, 256))
	return err
}

// ResolveDirectoryLogin maps a password-verified, eligible directory user to an
// application account, provisioning it just in time when allowed.
func (s *Store) ResolveDirectoryLogin(ctx context.Context, businessID string, p DirectoryProfile, autoProvision bool, assign *GroupAssignment) (LoginOutcome, error) {
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return LoginOutcome{}, err
	}
	defer tx.Rollback(ctx)
	p.State = "present"
	idID, link, uid, err := upsertIdentityTx(ctx, tx, businessID, p, true)
	if err != nil {
		return LoginOutcome{}, err
	}
	out := LoginOutcome{IdentityID: idID, DisplayName: p.DisplayName}
	switch link {
	case "link_pending":
		out.Outcome = LoginPendingReview
		return out, tx.Commit(ctx)
	case "linked":
		out.UserID = *uid
		var role, status string
		err := tx.QueryRow(ctx, `SELECT role, status FROM memberships WHERE user_id = $1 AND business_id = $2 FOR UPDATE`, *uid, businessID).Scan(&role, &status)
		if errors.Is(err, pgx.ErrNoRows) {
			// Linked identity whose membership was removed: recreate it only
			// when provisioning is allowed, otherwise treat as unprovisioned.
			if !autoProvision {
				out.Outcome = LoginNotProvisioned
				return out, tx.Commit(ctx)
			}
			if _, err := tx.Exec(ctx, `INSERT INTO memberships (user_id, business_id, role, status, status_changed_at, status_reason)
				VALUES ($1, $2, 'employee', 'active', now(), 'directory_relinked')`, *uid, businessID); err != nil {
				return LoginOutcome{}, err
			}
			status = "active"
		} else if err != nil {
			return LoginOutcome{}, err
		}
		switch status {
		case "suspended":
			out.Outcome = LoginSuspended
			return out, tx.Commit(ctx)
		case "deprovisioned":
			out.Outcome = LoginDeprovisioned
			return out, tx.Commit(ctx)
		case "directory_disabled", "pending":
			// The directory now vouches for this person (password verified,
			// present, eligible): restore directory-driven deactivation only.
			if _, err := tx.Exec(ctx, `UPDATE memberships SET status = 'active', status_changed_at = now(), status_reason = 'directory_reactivated'
				WHERE user_id = $1 AND business_id = $2`, *uid, businessID); err != nil {
				return LoginOutcome{}, err
			}
			out.Reactivated = true
		}
		if err := syncDisplayNameTx(ctx, tx, *uid, p.DisplayName); err != nil {
			return LoginOutcome{}, err
		}
		if role == "employee" {
			if err := applyAssignmentTx(ctx, tx, businessID, *uid, assign); err != nil {
				return LoginOutcome{}, err
			}
		}
		out.Outcome = LoginOK
		return out, tx.Commit(ctx)
	}
	// Unlinked.
	candidate, err := emailCollisionTx(ctx, tx, businessID, p.Email)
	if err != nil {
		return LoginOutcome{}, err
	}
	if candidate != "" {
		if _, err := tx.Exec(ctx, `UPDATE external_identities SET link_state = 'link_pending', link_candidate_user_id = $2, updated_at = now() WHERE id = $1`, idID, candidate); err != nil {
			return LoginOutcome{}, err
		}
		out.Outcome = LoginPendingReview
		return out, tx.Commit(ctx)
	}
	if !autoProvision {
		out.Outcome = LoginNotProvisioned
		return out, tx.Commit(ctx)
	}
	newUID, err := provisionUserTx(ctx, tx, businessID, idID, p)
	if err != nil {
		return LoginOutcome{}, err
	}
	if err := applyAssignmentTx(ctx, tx, businessID, newUID, assign); err != nil {
		return LoginOutcome{}, err
	}
	out.UserID, out.Outcome, out.Provisioned = newUID, LoginOK, true
	return out, tx.Commit(ctx)
}

// SyncJob is one directory synchronization run.
type SyncJob struct {
	ID           string         `json:"id"`
	BusinessID   string         `json:"business_id"`
	Trigger      string         `json:"trigger"`
	Status       string         `json:"status"`
	RequestedBy  *string        `json:"requested_by"`
	StartedAt    time.Time      `json:"started_at"`
	FinishedAt   *time.Time     `json:"finished_at"`
	Stats        map[string]any `json:"stats"`
	ErrorCode    *string        `json:"error_code"`
	ErrorMessage *string        `json:"error_message"`
}

// StartSyncJob claims the per-organization sync lock. Stale running jobs
// (no heartbeat for 30 minutes — a crashed process) are aborted first so a
// crash can never wedge synchronization forever.
func (s *Store) StartSyncJob(ctx context.Context, businessID, trigger string, requestedBy *string) (string, error) {
	if _, err := s.pool.Exec(ctx, `
		UPDATE directory_sync_jobs SET status = 'aborted', finished_at = now(), error_code = 'STALE_JOB',
		       error_message = 'no heartbeat; presumed crashed'
		 WHERE business_id = $1 AND status = 'running' AND heartbeat_at < now() - interval '30 minutes'`, businessID); err != nil {
		return "", err
	}
	var id string
	err := s.pool.QueryRow(ctx, `INSERT INTO directory_sync_jobs (business_id, trigger, requested_by) VALUES ($1,$2,$3) RETURNING id`,
		businessID, trigger, requestedBy).Scan(&id)
	if isUniqueViolation(err) {
		return "", ErrSyncRunning
	}
	return id, err
}

// HeartbeatSyncJob marks progress.
func (s *Store) HeartbeatSyncJob(ctx context.Context, jobID string, checkpoint map[string]any) error {
	cp, _ := json.Marshal(checkpoint)
	_, err := s.pool.Exec(ctx, `UPDATE directory_sync_jobs SET heartbeat_at = now(), checkpoint = $2 WHERE id = $1 AND status = 'running'`, jobID, cp)
	return err
}

// FinishSyncJob records the terminal state.
func (s *Store) FinishSyncJob(ctx context.Context, jobID, status string, stats map[string]any, code, msg string) error {
	st, _ := json.Marshal(stats)
	_, err := s.pool.Exec(ctx, `
		UPDATE directory_sync_jobs SET status = $2, finished_at = now(), stats = $3,
		       error_code = NULLIF($4, ''), error_message = NULLIF($5, '')
		 WHERE id = $1`, jobID, status, st, code, truncate(msg, 500))
	return err
}

// ListSyncJobs returns recent jobs.
func (s *Store) ListSyncJobs(ctx context.Context, businessID string, limit int) ([]SyncJob, error) {
	if limit <= 0 || limit > 100 {
		limit = 20
	}
	rows, err := s.pool.Query(ctx, `
		SELECT id, business_id, trigger, status, requested_by, started_at, finished_at, stats, error_code, error_message
		  FROM directory_sync_jobs WHERE business_id = $1 ORDER BY started_at DESC LIMIT $2`, businessID, limit)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []SyncJob{}
	for rows.Next() {
		var j SyncJob
		var stats []byte
		if err := rows.Scan(&j.ID, &j.BusinessID, &j.Trigger, &j.Status, &j.RequestedBy, &j.StartedAt,
			&j.FinishedAt, &stats, &j.ErrorCode, &j.ErrorMessage); err != nil {
			return nil, err
		}
		_ = json.Unmarshal(stats, &j.Stats)
		out = append(out, j)
	}
	return out, rows.Err()
}

// SyncInput is a complete, successfully-read directory snapshot.
type SyncInput struct {
	BusinessID         string
	Profiles           []DirectoryProfile
	Assignments        map[string]*GroupAssignment // by external id
	Groups             []DirectoryGroupRow
	AutoProvision      bool
	AutoDeactivate     bool
	DeactivationAction string
	ConfirmMass        bool
}

// DirectoryGroupRow is a synced group.
type DirectoryGroupRow struct {
	DN          string
	Name        string
	MemberCount int
}

// SyncStats summarizes an applied sync.
type SyncStats struct {
	Seen            int `json:"seen"`
	Created         int `json:"identities_created"`
	Updated         int `json:"identities_updated"`
	Provisioned     int `json:"accounts_provisioned"`
	PendingReview   int `json:"pending_review"`
	Missing         int `json:"marked_missing"`
	Deactivated     int `json:"deactivated"`
	Reactivated     int `json:"reactivated"`
	SessionsRevoked int `json:"sessions_revoked"`
	Groups          int `json:"groups"`
	Candidates      int `json:"deactivation_candidates"`
	ActiveLinked    int `json:"active_linked"`
}

// MassDeactivationThreshold is how many deactivations a sync may apply
// without explicit confirmation: max(5, 20% of active linked members).
func MassDeactivationThreshold(activeLinked int) int {
	t := activeLinked / 5
	if t < 5 {
		t = 5
	}
	return t
}

// ApplySync applies a directory snapshot in one transaction. Callers must only
// pass a snapshot that was read completely and successfully; a failed read is
// never applied, so a directory outage cannot deactivate anyone.
func (s *Store) ApplySync(ctx context.Context, in SyncInput) (SyncStats, error) {
	var st SyncStats
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return st, err
	}
	defer tx.Rollback(ctx)

	for _, g := range in.Groups {
		if _, err := tx.Exec(ctx, `
			INSERT INTO directory_groups (business_id, dn, name, member_count, last_synced_at)
			VALUES ($1,$2,$3,$4, now())
			ON CONFLICT (business_id, lower(dn)) DO UPDATE SET name = EXCLUDED.name, member_count = EXCLUDED.member_count,
			    dn = EXCLUDED.dn, last_synced_at = now()`, in.BusinessID, truncate(g.DN, 1024), truncate(g.Name, 256), g.MemberCount); err != nil {
			return st, err
		}
		st.Groups++
	}
	if len(in.Groups) > 0 {
		dns := make([]string, 0, len(in.Groups))
		for _, g := range in.Groups {
			dns = append(dns, strings.ToLower(g.DN))
		}
		if _, err := tx.Exec(ctx, `DELETE FROM directory_groups WHERE business_id = $1 AND lower(dn) <> ALL($2::text[])`, in.BusinessID, dns); err != nil {
			return st, err
		}
	}

	seen := make([]string, 0, len(in.Profiles))
	for _, p := range in.Profiles {
		st.Seen++
		seen = append(seen, p.ExternalID)
		var existed bool
		if err := tx.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM external_identities WHERE business_id=$1 AND provider='ldap' AND external_id=$2)`,
			in.BusinessID, p.ExternalID).Scan(&existed); err != nil {
			return st, err
		}
		idID, link, uid, err := upsertIdentityTx(ctx, tx, in.BusinessID, p, false)
		if err != nil {
			return st, err
		}
		if existed {
			st.Updated++
		} else {
			st.Created++
		}
		switch link {
		case "linked":
			if err := syncDisplayNameTx(ctx, tx, *uid, p.DisplayName); err != nil {
				return st, err
			}
			if p.State == "present" {
				tag, err := tx.Exec(ctx, `UPDATE memberships SET status = 'active', status_changed_at = now(), status_reason = 'directory_reactivated'
					WHERE user_id = $1 AND business_id = $2 AND status = 'directory_disabled'`, *uid, in.BusinessID)
				if err != nil {
					return st, err
				}
				st.Reactivated += int(tag.RowsAffected())
				if err := applyAssignmentTx(ctx, tx, in.BusinessID, *uid, in.Assignments[p.ExternalID]); err != nil {
					return st, err
				}
			}
		case "unlinked":
			if p.State != "present" {
				continue
			}
			candidate, err := emailCollisionTx(ctx, tx, in.BusinessID, p.Email)
			if err != nil {
				return st, err
			}
			if candidate != "" {
				if _, err := tx.Exec(ctx, `UPDATE external_identities SET link_state = 'link_pending', link_candidate_user_id = $2 WHERE id = $1`, idID, candidate); err != nil {
					return st, err
				}
				st.PendingReview++
				continue
			}
			if in.AutoProvision {
				newUID, err := provisionUserTx(ctx, tx, in.BusinessID, idID, p)
				if err != nil {
					return st, err
				}
				if err := applyAssignmentTx(ctx, tx, in.BusinessID, newUID, in.Assignments[p.ExternalID]); err != nil {
					return st, err
				}
				st.Provisioned++
			}
		case "link_pending":
			st.PendingReview++
		}
	}

	tag, err := tx.Exec(ctx, `
		UPDATE external_identities SET directory_state = 'missing', updated_at = now()
		 WHERE business_id = $1 AND provider = 'ldap' AND external_id <> ALL($2::text[]) AND directory_state <> 'missing'`,
		in.BusinessID, seen)
	if err != nil {
		return st, err
	}
	st.Missing = int(tag.RowsAffected())

	if err := tx.QueryRow(ctx, `
		SELECT count(*) FROM external_identities x
		  JOIN memberships m ON m.user_id = x.user_id AND m.business_id = x.business_id
		 WHERE x.business_id = $1 AND x.link_state = 'linked' AND m.status = 'active' AND m.role = 'employee'`,
		in.BusinessID).Scan(&st.ActiveLinked); err != nil {
		return st, err
	}

	if in.AutoDeactivate {
		rows, err := tx.Query(ctx, `
			SELECT x.user_id FROM external_identities x
			  JOIN memberships m ON m.user_id = x.user_id AND m.business_id = x.business_id
			 WHERE x.business_id = $1 AND x.link_state = 'linked' AND m.role = 'employee' AND m.status = 'active'
			   AND x.directory_state IN ('disabled','missing','ineligible')`, in.BusinessID)
		if err != nil {
			return st, err
		}
		var ids []string
		for rows.Next() {
			var id string
			if err := rows.Scan(&id); err != nil {
				rows.Close()
				return st, err
			}
			ids = append(ids, id)
		}
		rows.Close()
		if err := rows.Err(); err != nil {
			return st, err
		}
		st.Candidates = len(ids)
		// An empty but "successful" listing is almost always a broken filter
		// or search base, so it never deactivates anyone without confirmation.
		emptySnapshot := len(in.Profiles) == 0 && len(ids) > 0
		if (len(ids) > MassDeactivationThreshold(st.ActiveLinked) || emptySnapshot) && !in.ConfirmMass {
			return st, ErrMassDeactivation
		}
		if len(ids) > 0 {
			if in.DeactivationAction != "revoke_sessions_only" {
				tag, err := tx.Exec(ctx, `
					UPDATE memberships SET status = 'directory_disabled', status_changed_at = now(), status_reason = 'directory_sync'
					 WHERE business_id = $1 AND user_id = ANY($2::uuid[]) AND role = 'employee' AND status = 'active'`,
					in.BusinessID, ids)
				if err != nil {
					return st, err
				}
				st.Deactivated = int(tag.RowsAffected())
			}
			n, err := revokeUserSessionsTx(ctx, tx, in.BusinessID, ids, "directory_sync")
			if err != nil {
				return st, err
			}
			st.SessionsRevoked = int(n)
		}
	}
	return st, tx.Commit(ctx)
}

// DirectoryUser is one row of the Directory Users page.
type DirectoryUser struct {
	IdentityID       string     `json:"identity_id"`
	ExternalID       string     `json:"external_id"`
	DN               string     `json:"dn"`
	Username         string     `json:"username"`
	Email            string     `json:"email"`
	DisplayName      string     `json:"display_name"`
	EmployeeNumber   string     `json:"employee_number"`
	Department       string     `json:"department"`
	Manager          string     `json:"manager"`
	Groups           []string   `json:"groups"`
	DirectoryState   string     `json:"directory_state"`
	LinkState        string     `json:"link_state"`
	UserID           *string    `json:"user_id"`
	AccountName      *string    `json:"account_name"`
	AccountLogin     *string    `json:"account_login"`
	MembershipStatus *string    `json:"membership_status"`
	DepartmentName   *string    `json:"department_name"`
	JobRoleName      *string    `json:"job_role_name"`
	CandidateUserID  *string    `json:"link_candidate_user_id"`
	CandidateName    *string    `json:"link_candidate_name"`
	CandidateEmail   *string    `json:"link_candidate_email"`
	DeviceCount      int        `json:"device_count"`
	LastAuthAt       *time.Time `json:"last_auth_at"`
	LastSyncedAt     *time.Time `json:"last_synced_at"`
}

// DirectoryUserQuery filters the directory listing.
type DirectoryUserQuery struct {
	Search    string
	LinkState string
	State     string
	Limit     int
	Offset    int
}

// ListDirectoryUsers lists identities with their account association.
func (s *Store) ListDirectoryUsers(ctx context.Context, businessID string, q DirectoryUserQuery) ([]DirectoryUser, int, error) {
	if q.Limit <= 0 || q.Limit > 200 {
		q.Limit = 50
	}
	if q.Offset < 0 {
		q.Offset = 0
	}
	const where = `
		 WHERE x.business_id = $1
		   AND ($2 = '' OR x.username ILIKE '%' || $2 || '%' OR x.email ILIKE '%' || $2 || '%'
		        OR x.display_name ILIKE '%' || $2 || '%' OR x.employee_number ILIKE '%' || $2 || '%'
		        OR x.department ILIKE '%' || $2 || '%')
		   AND ($3 = '' OR x.link_state = $3)
		   AND ($4 = '' OR x.directory_state = $4 OR m.status = $4)`
	var total int
	if err := s.pool.QueryRow(ctx, `SELECT count(*) FROM external_identities x
		LEFT JOIN memberships m ON m.user_id = x.user_id AND m.business_id = x.business_id`+where,
		businessID, q.Search, q.LinkState, q.State).Scan(&total); err != nil {
		return nil, 0, err
	}
	rows, err := s.pool.Query(ctx, `
		SELECT x.id, x.external_id, x.dn, x.username, x.email, x.display_name, x.employee_number, x.department,
		       x.manager_dn, x.groups, x.directory_state, x.link_state, x.user_id, u.display_name,
		       COALESCE(u.email, u.username), m.status, d.name, r.name, x.link_candidate_user_id,
		       cu.display_name, cu.email,
		       (SELECT count(*) FROM managed_device_enrollments e WHERE e.business_id = x.business_id
		           AND e.current_user_id = x.user_id AND e.status = 'active')::int,
		       x.last_auth_at, x.last_synced_at
		  FROM external_identities x
		  LEFT JOIN users u ON u.id = x.user_id
		  LEFT JOIN memberships m ON m.user_id = x.user_id AND m.business_id = x.business_id
		  LEFT JOIN departments d ON d.id = m.department_id AND d.business_id = x.business_id
		  LEFT JOIN job_roles r ON r.id = m.job_role_id AND r.business_id = x.business_id
		  LEFT JOIN users cu ON cu.id = x.link_candidate_user_id`+where+`
		 ORDER BY x.link_state = 'link_pending' DESC, lower(x.display_name), x.id
		 LIMIT $5 OFFSET $6`, businessID, q.Search, q.LinkState, q.State, q.Limit, q.Offset)
	if err != nil {
		return nil, 0, err
	}
	defer rows.Close()
	out := []DirectoryUser{}
	for rows.Next() {
		var d DirectoryUser
		if err := rows.Scan(&d.IdentityID, &d.ExternalID, &d.DN, &d.Username, &d.Email, &d.DisplayName,
			&d.EmployeeNumber, &d.Department, &d.Manager, &d.Groups, &d.DirectoryState, &d.LinkState, &d.UserID,
			&d.AccountName, &d.AccountLogin, &d.MembershipStatus, &d.DepartmentName, &d.JobRoleName,
			&d.CandidateUserID, &d.CandidateName, &d.CandidateEmail, &d.DeviceCount, &d.LastAuthAt,
			&d.LastSyncedAt); err != nil {
			return nil, 0, err
		}
		out = append(out, d)
	}
	return out, total, rows.Err()
}

// LinkIdentity associates a directory identity with an existing member of the
// same business, after explicit administrator review. The target must be an
// employee (never the owner) and must not already hold a directory identity.
func (s *Store) LinkIdentity(ctx context.Context, businessID, identityID, userID string) error {
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return err
	}
	defer tx.Rollback(ctx)
	var link string
	err = tx.QueryRow(ctx, `SELECT link_state FROM external_identities WHERE id = $1 AND business_id = $2 FOR UPDATE`, identityID, businessID).Scan(&link)
	if errors.Is(err, pgx.ErrNoRows) || invalidUUID(err) {
		return ErrNotFound
	}
	if err != nil {
		return err
	}
	if link == "linked" {
		return ErrIdentityLinked
	}
	var role string
	err = tx.QueryRow(ctx, `SELECT role FROM memberships WHERE user_id = $1 AND business_id = $2`, userID, businessID).Scan(&role)
	if errors.Is(err, pgx.ErrNoRows) || invalidUUID(err) {
		return ErrNotFound
	}
	if err != nil {
		return err
	}
	if role != "employee" {
		return ErrOwnerProtected
	}
	_, err = tx.Exec(ctx, `UPDATE external_identities SET user_id = $3, link_state = 'linked', link_candidate_user_id = NULL, updated_at = now()
		WHERE id = $1 AND business_id = $2`, identityID, businessID, userID)
	if isUniqueViolation(err) {
		return ErrUserAlreadyLinked
	}
	if err != nil {
		return err
	}
	return tx.Commit(ctx)
}

// ProvisionIdentity creates a fresh account for a pending/unlinked identity
// (the administrator decided the email match is a different person).
func (s *Store) ProvisionIdentity(ctx context.Context, businessID, identityID string) (string, error) {
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return "", err
	}
	defer tx.Rollback(ctx)
	var p DirectoryProfile
	var link string
	err = tx.QueryRow(ctx, `SELECT link_state, username, display_name FROM external_identities WHERE id = $1 AND business_id = $2 FOR UPDATE`,
		identityID, businessID).Scan(&link, &p.Username, &p.DisplayName)
	if errors.Is(err, pgx.ErrNoRows) || invalidUUID(err) {
		return "", ErrNotFound
	}
	if err != nil {
		return "", err
	}
	if link == "linked" {
		return "", ErrIdentityLinked
	}
	uid, err := provisionUserTx(ctx, tx, businessID, identityID, p)
	if err != nil {
		return "", err
	}
	return uid, tx.Commit(ctx)
}

// UnlinkIdentity detaches an identity from its account and revokes the
// account's sessions. The account and its history remain.
func (s *Store) UnlinkIdentity(ctx context.Context, businessID, identityID string) (string, error) {
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return "", err
	}
	defer tx.Rollback(ctx)
	var uid *string
	err = tx.QueryRow(ctx, `SELECT user_id FROM external_identities
		WHERE id = $1 AND business_id = $2 AND link_state = 'linked' FOR UPDATE`, identityID, businessID).Scan(&uid)
	if errors.Is(err, pgx.ErrNoRows) || invalidUUID(err) {
		return "", ErrNotFound
	}
	if err != nil {
		return "", err
	}
	if _, err := tx.Exec(ctx, `UPDATE external_identities SET user_id = NULL, link_state = 'unlinked', updated_at = now()
		WHERE id = $1`, identityID); err != nil {
		return "", err
	}
	if uid != nil {
		if _, err := revokeUserSessionsTx(ctx, tx, businessID, []string{*uid}, "identity_unlinked"); err != nil {
			return "", err
		}
		return *uid, tx.Commit(ctx)
	}
	return "", tx.Commit(ctx)
}

// SetMemberStatus changes an employee's lifecycle state (owner action).
// Non-active states revoke the employee's sessions in the same transaction.
func (s *Store) SetMemberStatus(ctx context.Context, businessID, userID, status, reason string) (int64, error) {
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return 0, err
	}
	defer tx.Rollback(ctx)
	tag, err := tx.Exec(ctx, `UPDATE memberships SET status = $3, status_changed_at = now(), status_reason = $4
		WHERE user_id = $1 AND business_id = $2 AND role = 'employee'`, userID, businessID, status, truncate(reason, 200))
	if invalidUUID(err) {
		return 0, ErrNotFound
	}
	if err != nil {
		return 0, err
	}
	if tag.RowsAffected() == 0 {
		var isOwner bool
		_ = tx.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM memberships WHERE user_id=$1 AND business_id=$2 AND role='owner')`, userID, businessID).Scan(&isOwner)
		if isOwner {
			return 0, ErrOwnerProtected
		}
		return 0, ErrNotFound
	}
	var revoked int64
	if status != "active" {
		revoked, err = revokeUserSessionsTx(ctx, tx, businessID, []string{userID}, "status_"+status)
		if err != nil {
			return 0, err
		}
	}
	return revoked, tx.Commit(ctx)
}

// RevokeMemberSessions revokes all of an employee's sessions in a business.
func (s *Store) RevokeMemberSessions(ctx context.Context, businessID, userID string) (int64, error) {
	var isMember bool
	if err := s.pool.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM memberships WHERE user_id=$1 AND business_id=$2 AND role='employee')`,
		userID, businessID).Scan(&isMember); err != nil {
		if invalidUUID(err) {
			return 0, ErrNotFound
		}
		return 0, err
	}
	if !isMember {
		return 0, ErrNotFound
	}
	return revokeUserSessionsTx(ctx, s.pool, businessID, []string{userID}, "admin_revoked")
}

// DirectoryGroup is a synced group with its mapping, if any.
type DirectoryGroup struct {
	ID           string    `json:"id"`
	DN           string    `json:"dn"`
	Name         string    `json:"name"`
	MemberCount  int       `json:"member_count"`
	LastSyncedAt time.Time `json:"last_synced_at"`
}

// ListDirectoryGroups returns synced groups.
func (s *Store) ListDirectoryGroups(ctx context.Context, businessID string) ([]DirectoryGroup, error) {
	rows, err := s.pool.Query(ctx, `SELECT id, dn, name, member_count, last_synced_at FROM directory_groups WHERE business_id = $1 ORDER BY lower(name)`, businessID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []DirectoryGroup{}
	for rows.Next() {
		var g DirectoryGroup
		if err := rows.Scan(&g.ID, &g.DN, &g.Name, &g.MemberCount, &g.LastSyncedAt); err != nil {
			return nil, err
		}
		out = append(out, g)
	}
	return out, rows.Err()
}

// GroupMapping maps a directory group to organizational placement.
type GroupMapping struct {
	ID             string    `json:"id"`
	GroupDN        string    `json:"group_dn"`
	Role           string    `json:"role"`
	DepartmentID   *string   `json:"department_id"`
	DepartmentName *string   `json:"department_name"`
	JobRoleID      *string   `json:"job_role_id"`
	JobRoleName    *string   `json:"job_role_name"`
	Priority       int       `json:"priority"`
	CreatedAt      time.Time `json:"created_at"`
}

// ListGroupMappings returns mappings, highest priority (lowest number) first.
func (s *Store) ListGroupMappings(ctx context.Context, businessID string) ([]GroupMapping, error) {
	rows, err := s.pool.Query(ctx, `
		SELECT g.id, g.group_dn, g.role, g.department_id, d.name, g.job_role_id, r.name, g.priority, g.created_at
		  FROM directory_group_mappings g
		  LEFT JOIN departments d ON d.id = g.department_id
		  LEFT JOIN job_roles r ON r.id = g.job_role_id
		 WHERE g.business_id = $1 ORDER BY g.priority, g.created_at`, businessID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []GroupMapping{}
	for rows.Next() {
		var m GroupMapping
		if err := rows.Scan(&m.ID, &m.GroupDN, &m.Role, &m.DepartmentID, &m.DepartmentName, &m.JobRoleID,
			&m.JobRoleName, &m.Priority, &m.CreatedAt); err != nil {
			return nil, err
		}
		out = append(out, m)
	}
	return out, rows.Err()
}

// CreateGroupMapping adds a mapping. The FK pairs on (business_id, id) make a
// department or job role from another tenant unreferenceable (ErrNotFound).
func (s *Store) CreateGroupMapping(ctx context.Context, actorID, businessID string, m GroupMapping) (GroupMapping, error) {
	err := s.pool.QueryRow(ctx, `
		INSERT INTO directory_group_mappings (business_id, group_dn, role, department_id, job_role_id, priority, created_by)
		VALUES ($1, $2, 'employee', $3, $4, $5, $6) RETURNING id, created_at`,
		businessID, m.GroupDN, m.DepartmentID, m.JobRoleID, m.Priority, actorID).Scan(&m.ID, &m.CreatedAt)
	if isUniqueViolation(err) {
		return GroupMapping{}, ErrConflict
	}
	if isForeignKeyViolation(err) || invalidUUID(err) {
		return GroupMapping{}, ErrNotFound
	}
	m.Role = "employee"
	return m, err
}

// DeleteGroupMapping removes a mapping.
func (s *Store) DeleteGroupMapping(ctx context.Context, businessID, id string) error {
	tag, err := s.pool.Exec(ctx, `DELETE FROM directory_group_mappings WHERE id = $1 AND business_id = $2`, id, businessID)
	if invalidUUID(err) {
		return ErrNotFound
	}
	if err != nil {
		return err
	}
	if tag.RowsAffected() == 0 {
		return ErrNotFound
	}
	return nil
}

func isForeignKeyViolation(err error) bool {
	var pgErr *pgconn.PgError
	return errors.As(err, &pgErr) && pgErr.Code == "23503"
}
