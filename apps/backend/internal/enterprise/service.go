package enterprise

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"sort"
	"strings"
	"sync"
	"time"

	"ctracking/backend/internal/enterprise/directory"
	"ctracking/backend/internal/obs"
	"ctracking/backend/internal/store"
)

// Options configures the service.
type Options struct {
	AllowPrivateTargets bool
	AllowedPorts        []int
}

// Service is the enterprise identity service.
type Service struct {
	store    *store.Store
	box      *SecretBox
	hub      *ConnectorHub
	opts     Options
	failures *failureLimiter
	syncMu   sync.Mutex
	// newDirectory is swappable in tests.
	newDirectory func(directory.Config) (directory.Directory, error)
}

// NewService wires the service. box may be nil (no ENTERPRISE_SECRET_KEY).
func NewService(st *store.Store, box *SecretBox, hub *ConnectorHub, opts Options) *Service {
	return &Service{store: st, box: box, hub: hub, opts: opts, failures: newFailureLimiter(10, 15*time.Minute),
		newDirectory: func(c directory.Config) (directory.Directory, error) { return directory.NewClient(c) }}
}

// Box exposes the secret box to handlers that seal new secrets.
func (s *Service) Box() *SecretBox { return s.box }

// Hub exposes the connector hub.
func (s *Service) Hub() *ConnectorHub { return s.hub }

// MappingOf builds the non-secret mapping for a stored connection.
func MappingOf(c store.LDAPConnection) directory.Mapping {
	return directory.Mapping{
		UserFilter: c.UserFilter, UserListFilter: c.UserListFilter, GroupFilter: c.GroupFilter,
		UserDisabledFilter: c.UserDisabledFilter, AttrUsername: c.AttrUsername, AttrEmail: c.AttrEmail,
		AttrDisplayName: c.AttrDisplayName, AttrEmployeeID: c.AttrEmployeeID, AttrImmutableID: c.AttrImmutableID,
		AttrMemberOf: c.AttrMemberOf, AttrGroupMember: c.AttrGroupMember, AttrGroupName: c.AttrGroupName,
		AttrDepartment: c.AttrDepartment, AttrManager: c.AttrManager, UserSearchBase: c.UserSearchBase,
		GroupSearchBase: c.GroupSearchBase, BaseDN: c.BaseDN,
	}
}

// ConfigOf builds a direct-mode config (secret not yet attached).
func (s *Service) ConfigOf(c store.LDAPConnection) directory.Config {
	return directory.Config{
		Host: c.Host, Port: c.Port, Security: c.Security, CACertPEM: c.CACertPEM, BindDN: c.BindDN,
		BaseDN: c.BaseDN, UserSearchBase: c.UserSearchBase, GroupSearchBase: c.GroupSearchBase,
		Mapping: MappingOf(c), ConnectTimeoutS: c.ConnectTimeoutS, SearchTimeoutS: c.SearchTimeoutS,
		AllowPrivateTargets: s.opts.AllowPrivateTargets, AllowedPorts: s.opts.AllowedPorts,
	}
}

// DirectoryFor returns the Directory for a connection (direct or connector).
func (s *Service) DirectoryFor(c store.LDAPConnection) (directory.Directory, error) {
	if c.Connectivity == "connector" {
		if c.ConnectorID == nil {
			return nil, fmt.Errorf("%w: no connector selected", directory.ErrConfig)
		}
		if err := directory.ValidateMapping(MappingOf(c)); err != nil {
			return nil, err
		}
		timeout := time.Duration(c.SearchTimeoutS+c.ConnectTimeoutS+5) * time.Second
		return NewConnectorDirectory(s.hub, *c.ConnectorID, MappingOf(c), timeout), nil
	}
	cfg := s.ConfigOf(c)
	if len(c.BindPasswordEnc) > 0 {
		pw, err := s.box.Open(c.BindPasswordEnc, BindAAD(c.BusinessID))
		if err != nil {
			// A key change or tampering: refuse, never continue unauthenticated.
			return nil, fmt.Errorf("%w: stored bind credential cannot be decrypted", directory.ErrConfig)
		}
		cfg.BindPassword = string(pw)
	}
	return s.newDirectory(cfg)
}

// SetDirectoryFactory replaces the direct-mode constructor (tests only).
func (s *Service) SetDirectoryFactory(f func(directory.Config) (directory.Directory, error)) {
	s.newDirectory = f
}

// LoginError is a typed, client-safe sign-in failure.
type LoginError struct {
	HTTP      int
	Code      string
	Message   string
	Retryable bool
	// Reason is the precise internal cause, for the audit log only.
	Reason string
}

func (e *LoginError) Error() string { return e.Code }

func loginErr(status int, code, msg, reason string) *LoginError {
	return &LoginError{HTTP: status, Code: code, Message: msg, Reason: reason}
}

var errInvalid = func(reason string) *LoginError {
	return loginErr(http.StatusUnauthorized, "INVALID_CREDENTIALS", "Invalid username or password.", reason)
}

// LoginRequest is an LDAP sign-in attempt.
type LoginRequest struct {
	BusinessID   string
	Username     string
	Password     string
	DeviceID     string
	DeviceSecret string
	OSUser       string
	// Reserved for Mode B (signed identity evidence). Rejected until a
	// verifier exists; see ADR 0005 §6.
	IdentityAssertion string
}

// LoginResult is a successful sign-in.
type LoginResult struct {
	UserID       string
	DisplayName  string
	BusinessID   string
	DeviceID     *string
	EnrollmentID string
	Provisioned  bool
	Reactivated  bool
	Settings     store.AuthSettings
	Username     string
}

// LDAPLogin runs the full directory sign-in flow. It never falls back to local
// authentication and never succeeds when the directory cannot be consulted.
func (s *Service) LDAPLogin(ctx context.Context, req LoginRequest) (LoginResult, error) {
	if req.IdentityAssertion != "" {
		return LoginResult{}, loginErr(http.StatusBadRequest, "IDENTITY_ASSERTION_UNSUPPORTED",
			"Verified managed enrollment is not configured for this organization; sign in with your directory credentials.", "mode_b_unsupported")
	}
	if !directory.ValidUsername(req.Username) {
		return LoginResult{}, errInvalid("empty_or_malformed_input")
	}
	// Managed passwordless (ADR 0005 §6): an empty password is only acceptable
	// when the request carries device credentials. The device secret is the sole
	// proof of identity here, so a missing one is rejected before anything else.
	passwordless := req.Password == ""
	if passwordless && (req.DeviceID == "" || req.DeviceSecret == "") {
		return LoginResult{}, errInvalid("empty_or_malformed_input")
	}
	limiterKey := req.BusinessID + "|" + strings.ToLower(req.Username)
	if !s.failures.allowed(limiterKey) {
		return LoginResult{}, &LoginError{HTTP: http.StatusTooManyRequests, Code: "TOO_MANY_ATTEMPTS",
			Message: "Too many failed attempts. Try again later.", Retryable: true, Reason: "account_throttled"}
	}
	settings, err := s.store.GetAuthSettings(ctx, req.BusinessID)
	if err != nil {
		return LoginResult{}, err
	}
	if settings.AuthMode != "ldap" && settings.AuthMode != "mixed" {
		return LoginResult{}, loginErr(http.StatusForbidden, "LDAP_NOT_ENABLED", "Directory sign-in is not enabled for this organization.", "auth_mode_"+settings.AuthMode)
	}
	if passwordless && !settings.ManagedPasswordless {
		return LoginResult{}, loginErr(http.StatusForbidden, "PASSWORDLESS_NOT_ENABLED",
			"Automatic managed sign-in is not enabled for this organization.", "passwordless_disabled")
	}
	conn, err := s.store.GetLDAPConnection(ctx, req.BusinessID)
	if errors.Is(err, store.ErrNotFound) || (err == nil && !conn.Enabled) {
		return LoginResult{}, loginErr(http.StatusForbidden, "LDAP_NOT_ENABLED", "Directory sign-in is not enabled for this organization.", "ldap_not_configured")
	}
	if err != nil {
		return LoginResult{}, err
	}

	res := LoginResult{BusinessID: req.BusinessID, Settings: settings, Username: req.Username}
	// Device check first: it is cheap, and with a 'required' policy it stops
	// password guessing from unenrolled machines before the directory sees it.
	if req.DeviceID != "" && req.DeviceSecret != "" {
		enrollmentID, err := s.store.VerifyDevice(ctx, req.BusinessID, req.DeviceID, HashToken(req.DeviceSecret))
		switch {
		case errors.Is(err, store.ErrDeviceRevoked):
			return LoginResult{}, loginErr(http.StatusForbidden, "DEVICE_REVOKED", "This computer's enrollment was revoked by your administrator.", "device_revoked")
		case errors.Is(err, store.ErrDeviceUnenrolled):
			if settings.EnrollmentPolicy == "required" {
				return LoginResult{}, loginErr(http.StatusForbidden, "DEVICE_NOT_ENROLLED", "This computer is not enrolled with your organization.", "device_unenrolled")
			}
		case err != nil:
			return LoginResult{}, err
		default:
			id := req.DeviceID
			res.DeviceID, res.EnrollmentID = &id, enrollmentID
		}
	} else if settings.EnrollmentPolicy == "required" {
		return LoginResult{}, loginErr(http.StatusForbidden, "DEVICE_NOT_ENROLLED", "This computer is not enrolled with your organization.", "device_credential_missing")
	}
	// Passwordless identity rests entirely on the device secret, so it must have
	// verified against a live, non-revoked enrollment regardless of the org's
	// enrollment policy. An unenrolled device under an 'optional' policy leaves
	// res.EnrollmentID empty and is refused here.
	if passwordless && res.EnrollmentID == "" {
		return LoginResult{}, loginErr(http.StatusForbidden, "DEVICE_NOT_ENROLLED", "This computer is not enrolled with your organization.", "passwordless_device_unverified")
	}

	dir, err := s.DirectoryFor(conn)
	if err != nil {
		return LoginResult{}, s.directoryFailure(err)
	}
	var entry directory.Entry
	if passwordless {
		// No password is proven; the read-only service account confirms the user
		// exists in the directory. Disabled and group eligibility are still
		// enforced below, exactly as for a password sign-in.
		entry, err = dir.LookupUser(ctx, req.Username)
	} else {
		entry, err = dir.Authenticate(ctx, req.Username, req.Password)
	}
	if err != nil {
		if errors.Is(err, directory.ErrInvalidCredentials) || errors.Is(err, directory.ErrUserNotFound) {
			s.failures.fail(limiterKey)
			return LoginResult{}, errInvalid("directory_rejected")
		}
		if errors.Is(err, directory.ErrAmbiguous) {
			s.failures.fail(limiterKey)
			return LoginResult{}, errInvalid("directory_ambiguous")
		}
		return LoginResult{}, s.directoryFailure(err)
	}
	// From here identity is established (password proven, or directory-confirmed
	// on a verified managed device), so precise answers leak nothing.
	if entry.Disabled {
		return LoginResult{}, loginErr(http.StatusForbidden, "ACCOUNT_DISABLED", "Your directory account is disabled.", "directory_disabled")
	}
	if !Eligible(entry.Groups, conn.AllowedGroups) {
		return LoginResult{}, loginErr(http.StatusForbidden, "NOT_ELIGIBLE", "Your directory account is not authorized for this organization.", "group_ineligible")
	}
	mappings, err := s.store.ListGroupMappings(ctx, req.BusinessID)
	if err != nil {
		return LoginResult{}, err
	}
	out, err := s.store.ResolveDirectoryLogin(ctx, req.BusinessID, ProfileOf(entry, "present"), conn.AutoProvision, AssignmentFor(entry.Groups, mappings))
	if err != nil {
		return LoginResult{}, err
	}
	switch out.Outcome {
	case store.LoginPendingReview:
		return LoginResult{}, loginErr(http.StatusForbidden, "ACCOUNT_PENDING_REVIEW", "Your account is awaiting administrator review.", "link_pending")
	case store.LoginNotProvisioned:
		return LoginResult{}, loginErr(http.StatusForbidden, "ACCOUNT_NOT_PROVISIONED", "Your account has not been provisioned yet. Contact your administrator.", "not_provisioned")
	case store.LoginSuspended:
		return LoginResult{}, loginErr(http.StatusForbidden, "ACCOUNT_SUSPENDED", "Your account is suspended. Contact your administrator.", "suspended")
	case store.LoginDeprovisioned:
		return LoginResult{}, loginErr(http.StatusForbidden, "ACCOUNT_DEPROVISIONED", "Your account has been deprovisioned.", "deprovisioned")
	}
	s.failures.reset(limiterKey)
	if res.EnrollmentID != "" {
		if err := s.store.AttachDeviceUser(ctx, res.EnrollmentID, out.UserID, req.OSUser); err != nil {
			obs.Warn("attach device user failed", "err", err)
		}
	}
	res.UserID, res.DisplayName, res.Provisioned, res.Reactivated = out.UserID, out.DisplayName, out.Provisioned, out.Reactivated
	return res, nil
}

func (s *Service) directoryFailure(err error) *LoginError {
	code := directory.Code(err)
	obs.Warn("directory sign-in unavailable", "code", code)
	return &LoginError{HTTP: http.StatusServiceUnavailable, Code: "DIRECTORY_UNAVAILABLE",
		Message: "Your organization's directory cannot be reached right now. Try again shortly.", Retryable: true, Reason: code}
}

// Eligible reports whether a member of groups may sign in. An empty allow
// list admits everyone the user filter matches.
func Eligible(groups, allowed []string) bool {
	if len(allowed) == 0 {
		return true
	}
	set := map[string]bool{}
	for _, g := range groups {
		set[directory.NormalizeDN(g)] = true
	}
	for _, a := range allowed {
		if set[directory.NormalizeDN(a)] {
			return true
		}
	}
	return false
}

// AssignmentFor picks the highest-priority mapping the user's groups match.
// Mappings are role-restricted to 'employee' in the schema; this only places
// people into departments/job roles (and through them, monitoring policies).
func AssignmentFor(groups []string, mappings []store.GroupMapping) *store.GroupAssignment {
	set := map[string]bool{}
	for _, g := range groups {
		set[directory.NormalizeDN(g)] = true
	}
	sorted := append([]store.GroupMapping(nil), mappings...)
	sort.SliceStable(sorted, func(i, j int) bool { return sorted[i].Priority < sorted[j].Priority })
	var a store.GroupAssignment
	found := false
	for _, m := range sorted {
		if !set[directory.NormalizeDN(m.GroupDN)] {
			continue
		}
		found = true
		if a.DepartmentID == nil && m.DepartmentID != nil {
			a.DepartmentID = m.DepartmentID
		}
		if a.JobRoleID == nil && m.JobRoleID != nil {
			a.JobRoleID = m.JobRoleID
		}
	}
	if !found {
		return nil
	}
	return &a
}

// ProfileOf converts a directory entry to the store's profile.
func ProfileOf(e directory.Entry, state string) store.DirectoryProfile {
	return store.DirectoryProfile{ExternalID: e.ExternalID, DN: e.DN, Username: e.Username, Email: e.Email,
		DisplayName: e.DisplayName, EmployeeNumber: e.EmployeeNumber, Department: e.Department,
		Manager: e.Manager, Groups: e.Groups, State: state}
}

func stateOf(e directory.Entry, allowed []string) string {
	switch {
	case e.Disabled:
		return "disabled"
	case !Eligible(e.Groups, allowed):
		return "ineligible"
	default:
		return "present"
	}
}

// PreviewRow is one line of the import preview.
type PreviewRow struct {
	directory.Entry
	State     string `json:"state"`
	Action    string `json:"action"` // provision | update | link_review | skip_disabled | skip_ineligible | none
	LinkState string `json:"link_state"`
}

// Preview reads the directory and reports what a sync would do, without
// writing anything.
func (s *Service) Preview(ctx context.Context, businessID string, limit int) ([]PreviewRow, error) {
	conn, err := s.store.GetLDAPConnection(ctx, businessID)
	if err != nil {
		return nil, err
	}
	dir, err := s.DirectoryFor(conn)
	if err != nil {
		return nil, err
	}
	if limit <= 0 || limit > 500 {
		limit = 100
	}
	entries, err := dir.ListUsers(ctx, limit)
	if err != nil {
		return nil, err
	}
	existing, _, err := s.store.ListDirectoryUsers(ctx, businessID, store.DirectoryUserQuery{Limit: 200})
	if err != nil {
		return nil, err
	}
	byExt := map[string]store.DirectoryUser{}
	for _, d := range existing {
		byExt[d.ExternalID] = d
	}
	out := make([]PreviewRow, 0, len(entries))
	for _, e := range entries {
		r := PreviewRow{Entry: e, State: stateOf(e, conn.AllowedGroups), LinkState: "new"}
		ex, known := byExt[e.ExternalID]
		if known {
			r.LinkState = ex.LinkState
		}
		switch {
		case r.State == "disabled":
			r.Action = "skip_disabled"
		case r.State == "ineligible":
			r.Action = "skip_ineligible"
		case known && ex.LinkState == "linked":
			r.Action = "update"
		case known && ex.LinkState == "link_pending":
			r.Action = "link_review"
		case conn.AutoProvision:
			r.Action = "provision"
		default:
			r.Action = "none"
		}
		out = append(out, r)
	}
	return out, nil
}

// SyncOutcome is returned by RunSync.
type SyncOutcome struct {
	JobID  string          `json:"job_id"`
	Status string          `json:"status"`
	Stats  store.SyncStats `json:"stats"`
	Code   string          `json:"error_code,omitempty"`
	Error  string          `json:"error,omitempty"`
}

// RunSync performs one synchronization. The directory is read completely
// before anything is written; any read failure aborts with no changes.
func (s *Service) RunSync(ctx context.Context, businessID, trigger string, actor *string, confirmMass bool) (SyncOutcome, error) {
	conn, err := s.store.GetLDAPConnection(ctx, businessID)
	if err != nil {
		return SyncOutcome{}, err
	}
	if !conn.Enabled {
		return SyncOutcome{}, fmt.Errorf("%w: directory integration is disabled", directory.ErrConfig)
	}
	settings, err := s.store.GetAuthSettings(ctx, businessID)
	if err != nil {
		return SyncOutcome{}, err
	}
	jobID, err := s.store.StartSyncJob(ctx, businessID, trigger, actor)
	if err != nil {
		return SyncOutcome{}, err
	}
	out := SyncOutcome{JobID: jobID}
	finish := func(status, code, msg string, stats store.SyncStats) (SyncOutcome, error) {
		out.Status, out.Code, out.Error, out.Stats = status, code, msg, stats
		statsMap := map[string]any{"seen": stats.Seen, "identities_created": stats.Created,
			"identities_updated": stats.Updated, "accounts_provisioned": stats.Provisioned,
			"pending_review": stats.PendingReview, "marked_missing": stats.Missing, "deactivated": stats.Deactivated,
			"reactivated": stats.Reactivated, "sessions_revoked": stats.SessionsRevoked, "groups": stats.Groups,
			"deactivation_candidates": stats.Candidates, "active_linked": stats.ActiveLinked}
		// Use a fresh context: the job must be closed even if the caller's
		// context was cancelled mid-sync.
		fctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()
		if err := s.store.FinishSyncJob(fctx, jobID, status, statsMap, code, msg); err != nil {
			obs.Error("finish sync job failed", "err", err, "job", jobID)
		}
		return out, nil
	}

	dir, err := s.DirectoryFor(conn)
	if err != nil {
		return finish("failed", directory.Code(err), err.Error(), store.SyncStats{})
	}
	entries, err := dir.ListUsers(ctx, 0)
	if err != nil {
		return finish("failed", directory.Code(err), err.Error(), store.SyncStats{})
	}
	_ = s.store.HeartbeatSyncJob(ctx, jobID, map[string]any{"phase": "users_read", "count": len(entries)})
	groups, err := dir.ListGroups(ctx, 0)
	if err != nil {
		return finish("failed", directory.Code(err), err.Error(), store.SyncStats{})
	}
	_ = s.store.HeartbeatSyncJob(ctx, jobID, map[string]any{"phase": "groups_read", "count": len(groups)})
	mappings, err := s.store.ListGroupMappings(ctx, businessID)
	if err != nil {
		return finish("failed", "INTERNAL", "could not load group mappings", store.SyncStats{})
	}
	in := store.SyncInput{BusinessID: businessID, AutoProvision: conn.AutoProvision, AutoDeactivate: conn.AutoDeactivate,
		DeactivationAction: settings.DeactivationAction, ConfirmMass: confirmMass, Assignments: map[string]*store.GroupAssignment{}}
	seen := map[string]bool{}
	for _, e := range entries {
		if seen[e.ExternalID] {
			continue // duplicate immutable id in the directory: first wins, never merge
		}
		seen[e.ExternalID] = true
		in.Profiles = append(in.Profiles, ProfileOf(e, stateOf(e, conn.AllowedGroups)))
		if a := AssignmentFor(e.Groups, mappings); a != nil {
			in.Assignments[e.ExternalID] = a
		}
	}
	for _, g := range groups {
		in.Groups = append(in.Groups, store.DirectoryGroupRow{DN: g.DN, Name: g.Name, MemberCount: g.MemberCount})
	}
	stats, err := s.store.ApplySync(ctx, in)
	if errors.Is(err, store.ErrMassDeactivation) {
		return finish("aborted", "MASS_DEACTIVATION_GUARD",
			fmt.Sprintf("sync would deactivate %d of %d active directory accounts; re-run with confirmation", stats.Candidates, stats.ActiveLinked), stats)
	}
	if err != nil {
		obs.Error("apply sync failed", "err", err, "business", businessID)
		return finish("failed", "INTERNAL", "could not apply directory changes", stats)
	}
	return finish("succeeded", "", "", stats)
}

// StartScheduler runs due scheduled syncs every minute until ctx ends.
func (s *Service) StartScheduler(ctx context.Context, audit func(businessID string, out SyncOutcome, err error)) {
	go func() {
		t := time.NewTicker(time.Minute)
		defer t.Stop()
		for {
			select {
			case <-ctx.Done():
				return
			case <-t.C:
			}
			due, err := s.store.ListDueSyncs(ctx)
			if err != nil {
				obs.Warn("list due directory syncs failed", "err", err)
				continue
			}
			for _, biz := range due {
				sctx, cancel := context.WithTimeout(ctx, 30*time.Minute)
				out, err := s.RunSync(sctx, biz, "scheduled", nil, false)
				cancel()
				if errors.Is(err, store.ErrSyncRunning) {
					continue
				}
				if audit != nil {
					audit(biz, out, err)
				}
			}
		}
	}()
}

// failureLimiter throttles repeated failed sign-ins per (organization,
// username). It protects users from online guessing and protects the
// customer's directory from lockout storms triggered through this service.
type failureLimiter struct {
	mu     sync.Mutex
	max    int
	window time.Duration
	hits   map[string][]time.Time
	sweep  time.Time
}

func newFailureLimiter(max int, window time.Duration) *failureLimiter {
	return &failureLimiter{max: max, window: window, hits: map[string][]time.Time{}}
}

func (l *failureLimiter) prune(k string, now time.Time) []time.Time {
	h := l.hits[k]
	i := 0
	for i < len(h) && now.Sub(h[i]) > l.window {
		i++
	}
	h = h[i:]
	if len(h) == 0 {
		delete(l.hits, k)
	} else {
		l.hits[k] = h
	}
	return h
}

func (l *failureLimiter) allowed(k string) bool {
	l.mu.Lock()
	defer l.mu.Unlock()
	now := time.Now()
	if now.Sub(l.sweep) > l.window {
		for key := range l.hits {
			l.prune(key, now)
		}
		l.sweep = now
	}
	return len(l.prune(k, now)) < l.max
}

func (l *failureLimiter) fail(k string) {
	l.mu.Lock()
	defer l.mu.Unlock()
	l.hits[k] = append(l.prune(k, time.Now()), time.Now())
}

func (l *failureLimiter) reset(k string) {
	l.mu.Lock()
	defer l.mu.Unlock()
	delete(l.hits, k)
}
