package handlers

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"strconv"
	"strings"
	"time"

	"ctracking/backend/internal/auth"
	"ctracking/backend/internal/enterprise"
	"ctracking/backend/internal/enterprise/directory"
	"ctracking/backend/internal/store"

	"github.com/gin-gonic/gin"
)

const ctxEnterpriseBusiness = "enterprise_business_id"

// RequireOwner is middleware for /v1/enterprise/businesses/:id/*. The caller
// must own the business named in the path. A business the caller does not own
// is reported as not found, so tenants cannot probe for each other's ids.
func (h *EnterpriseHandler) RequireOwner() gin.HandlerFunc {
	return func(c *gin.Context) {
		userID, _ := auth.UserID(c)
		biz := c.Param("id")
		if !validID(biz) {
			entError(c, http.StatusNotFound, "NOT_FOUND", "business not found", false)
			return
		}
		owns, err := h.store.OwnsBusiness(c.Request.Context(), userID, biz)
		if err != nil {
			serverError(c, err)
			c.Abort()
			return
		}
		if !owns {
			entError(c, http.StatusNotFound, "NOT_FOUND", "business not found", false)
			return
		}
		c.Set(ctxEnterpriseBusiness, biz)
		c.Next()
	}
}

func bizOf(c *gin.Context) string { return c.GetString(ctxEnterpriseBusiness) }

func actorOf(c *gin.Context) string {
	id, _ := auth.UserID(c)
	return id
}

// Overview is GET .../overview.
func (h *EnterpriseHandler) Overview(c *gin.Context) {
	o, err := h.store.GetEnterpriseOverview(c.Request.Context(), bizOf(c))
	if err != nil {
		serverError(c, err)
		return
	}
	c.JSON(http.StatusOK, gin.H{"overview": o, "secret_storage_configured": h.svc.Box() != nil})
}

// GetAuthSettings is GET .../auth-settings.
func (h *EnterpriseHandler) GetAuthSettings(c *gin.Context) {
	set, err := h.store.GetAuthSettings(c.Request.Context(), bizOf(c))
	if err != nil {
		serverError(c, err)
		return
	}
	c.JSON(http.StatusOK, gin.H{"settings": set})
}

type authSettingsReq struct {
	AuthMode             string `json:"auth_mode"`
	EnterpriseManaged    bool   `json:"enterprise_managed"`
	JoinCodeEnabled      bool   `json:"join_code_enabled"`
	PublicListingEnabled bool   `json:"public_listing_enabled"`
	EnrollmentPolicy     string `json:"enrollment_policy"`
	DeactivationAction   string `json:"deactivation_action"`
	SessionMaxAgeHours   int    `json:"session_max_age_hours"`
	OfflineGraceHours    int    `json:"offline_grace_hours"`
	ManagedPasswordless  bool   `json:"managed_passwordless"`
}

// PutAuthSettings is PUT .../auth-settings.
func (h *EnterpriseHandler) PutAuthSettings(c *gin.Context) {
	var req authSettingsReq
	if err := c.ShouldBindJSON(&req); err != nil {
		entError(c, http.StatusBadRequest, "INVALID_REQUEST", "invalid body", false)
		return
	}
	switch req.AuthMode {
	case "local", "ldap", "mixed":
	default:
		entError(c, http.StatusBadRequest, "INVALID_REQUEST", "auth_mode must be local, ldap or mixed", false)
		return
	}
	if req.EnrollmentPolicy != "optional" && req.EnrollmentPolicy != "required" {
		entError(c, http.StatusBadRequest, "INVALID_REQUEST", "enrollment_policy must be optional or required", false)
		return
	}
	if req.DeactivationAction != "suspend_and_revoke" && req.DeactivationAction != "revoke_sessions_only" {
		entError(c, http.StatusBadRequest, "INVALID_REQUEST", "deactivation_action is invalid", false)
		return
	}
	if req.SessionMaxAgeHours < 1 || req.SessionMaxAgeHours > 2160 || req.OfflineGraceHours < 0 || req.OfflineGraceHours > 720 {
		entError(c, http.StatusBadRequest, "INVALID_REQUEST", "session_max_age_hours must be 1-2160 and offline_grace_hours 0-720", false)
		return
	}
	biz := bizOf(c)
	if req.AuthMode != "local" {
		// Switching employees to the directory before it works would lock
		// everyone but the owner out. Require an enabled, tested connection.
		conn, err := h.store.GetLDAPConnection(c.Request.Context(), biz)
		if errors.Is(err, store.ErrNotFound) || (err == nil && (!conn.Enabled || conn.LastTestOK == nil || !*conn.LastTestOK)) {
			entError(c, http.StatusConflict, "LDAP_NOT_READY", "Enable the LDAP integration and run a successful test before switching the authentication mode.", false)
			return
		}
		if err != nil {
			serverError(c, err)
			return
		}
	}
	if req.AuthMode == "ldap" {
		// Directory-only organizations never accept join codes.
		req.JoinCodeEnabled = false
	}
	if req.ManagedPasswordless && req.AuthMode == "local" {
		// Passwordless sign-in is a directory feature; it is meaningless without it.
		entError(c, http.StatusBadRequest, "INVALID_REQUEST", "managed_passwordless requires directory sign-in (ldap or mixed)", false)
		return
	}
	before, _ := h.store.GetAuthSettings(c.Request.Context(), biz)
	set, err := h.store.SaveAuthSettings(c.Request.Context(), actorOf(c), store.AuthSettings{
		BusinessID: biz, AuthMode: req.AuthMode, EnterpriseManaged: req.EnterpriseManaged,
		JoinCodeEnabled: req.JoinCodeEnabled, PublicListingEnabled: req.PublicListingEnabled,
		EnrollmentPolicy: req.EnrollmentPolicy, DeactivationAction: req.DeactivationAction,
		SessionMaxAgeHours: req.SessionMaxAgeHours, OfflineGraceHours: req.OfflineGraceHours,
		ManagedPasswordless: req.ManagedPasswordless,
	})
	if err != nil {
		serverError(c, err)
		return
	}
	h.audit(c, biz, "user", actorOf(c), "config.auth_settings.updated", "business", biz, "success", "", map[string]any{
		"auth_mode_from": before.AuthMode, "auth_mode_to": set.AuthMode, "join_code_enabled": set.JoinCodeEnabled,
		"enrollment_policy": set.EnrollmentPolicy, "enterprise_managed": set.EnterpriseManaged})
	c.JSON(http.StatusOK, gin.H{"settings": set})
}

// GetLDAP is GET .../ldap. The bind password is never returned.
func (h *EnterpriseHandler) GetLDAP(c *gin.Context) {
	conn, err := h.store.GetLDAPConnection(c.Request.Context(), bizOf(c))
	if errors.Is(err, store.ErrNotFound) {
		c.JSON(http.StatusOK, gin.H{"connection": nil, "defaults": defaultLDAP(bizOf(c))})
		return
	}
	if err != nil {
		serverError(c, err)
		return
	}
	c.JSON(http.StatusOK, gin.H{"connection": conn, "defaults": defaultLDAP(bizOf(c))})
}

// defaultLDAP is an OpenLDAP-flavoured starting point. Every field is
// editable: nothing below is assumed by the code paths.
func defaultLDAP(biz string) store.LDAPConnection {
	return store.LDAPConnection{BusinessID: biz, Connectivity: "direct", Port: 636, Security: "ldaps",
		UserFilter: "(&(objectClass=inetOrgPerson)(uid={username}))", UserListFilter: "(objectClass=inetOrgPerson)",
		GroupFilter: "(objectClass=groupOfNames)", AttrUsername: "uid", AttrEmail: "mail", AttrDisplayName: "cn",
		AttrEmployeeID: "employeeNumber", AttrImmutableID: "entryUUID", AttrMemberOf: "memberOf",
		AttrGroupMember: "member", AttrGroupName: "cn", AttrDepartment: "departmentNumber", AttrManager: "manager",
		ConnectTimeoutS: 10, SearchTimeoutS: 15, AllowedGroups: []string{}, AutoProvision: true, AutoDeactivate: true, Enabled: true}
}

type ldapReq struct {
	store.LDAPConnection
	// Write-only. Omitted/null keeps the stored secret.
	BindPassword      *string `json:"bind_password"`
	ClearBindPassword bool    `json:"clear_bind_password"`
}

// PutLDAP is PUT .../ldap.
func (h *EnterpriseHandler) PutLDAP(c *gin.Context) {
	var req ldapReq
	if err := c.ShouldBindJSON(&req); err != nil {
		entError(c, http.StatusBadRequest, "INVALID_REQUEST", "invalid body", false)
		return
	}
	biz := bizOf(c)
	conn := req.LDAPConnection
	conn.BusinessID = biz
	conn.Host = strings.TrimSpace(conn.Host)
	if conn.Connectivity != "direct" && conn.Connectivity != "connector" {
		entError(c, http.StatusBadRequest, "INVALID_REQUEST", "connectivity must be direct or connector", false)
		return
	}
	if conn.SyncIntervalMinutes != 0 && (conn.SyncIntervalMinutes < 15 || conn.SyncIntervalMinutes > 10080) {
		entError(c, http.StatusBadRequest, "INVALID_REQUEST", "sync interval must be 0 (manual) or 15-10080 minutes", false)
		return
	}
	if conn.ConnectTimeoutS < 1 || conn.ConnectTimeoutS > 60 || conn.SearchTimeoutS < 1 || conn.SearchTimeoutS > 120 {
		entError(c, http.StatusBadRequest, "INVALID_REQUEST", "timeouts out of range (connect 1-60 s, search 1-120 s)", false)
		return
	}
	for _, g := range conn.AllowedGroups {
		if g == "" || len(g) > 1024 {
			entError(c, http.StatusBadRequest, "INVALID_REQUEST", "allowed groups must be DNs", false)
			return
		}
	}
	if err := directory.ValidateMapping(enterprise.MappingOf(conn)); err != nil {
		entError(c, http.StatusBadRequest, "DIRECTORY_CONFIG_INVALID", err.Error(), false)
		return
	}
	if conn.Connectivity == "direct" {
		cfg := h.svc.ConfigOf(conn)
		if err := directory.ValidateConnection(cfg); err != nil {
			entError(c, http.StatusBadRequest, "DIRECTORY_CONFIG_INVALID", err.Error(), false)
			return
		}
		conn.ConnectorID = nil
	} else {
		if conn.ConnectorID == nil || !validID(*conn.ConnectorID) {
			entError(c, http.StatusBadRequest, "INVALID_REQUEST", "connector_id is required for connector mode", false)
			return
		}
		// The connector holds host and bind credentials locally.
		conn.Host, conn.BindDN = "", ""
		req.ClearBindPassword, req.BindPassword = true, nil
	}
	var sealed []byte
	if req.BindPassword != nil && *req.BindPassword != "" {
		if h.svc.Box() == nil {
			entError(c, http.StatusServiceUnavailable, "SECRET_STORAGE_UNAVAILABLE", "ENTERPRISE_SECRET_KEY is not configured on the server; bind credentials cannot be stored.", false)
			return
		}
		var err error
		sealed, err = h.svc.Box().Seal([]byte(*req.BindPassword), enterprise.BindAAD(biz))
		if err != nil {
			serverError(c, err)
			return
		}
	}
	saved, err := h.store.SaveLDAPConnection(c.Request.Context(), actorOf(c), conn, sealed, req.ClearBindPassword)
	if errors.Is(err, store.ErrNotFound) {
		entError(c, http.StatusBadRequest, "INVALID_REQUEST", "connector not found", false)
		return
	}
	if err != nil {
		serverError(c, err)
		return
	}
	h.audit(c, biz, "user", actorOf(c), "config.ldap.updated", "ldap_connection", saved.ID, "success", "", map[string]any{
		"connectivity": saved.Connectivity, "host": saved.Host, "port": saved.Port, "security": saved.Security,
		"enabled": saved.Enabled, "bind_password_changed": sealed != nil || req.ClearBindPassword,
		"allowed_groups": len(saved.AllowedGroups), "auto_provision": saved.AutoProvision, "auto_deactivate": saved.AutoDeactivate})
	c.JSON(http.StatusOK, gin.H{"connection": saved})
}

type ldapTestReq struct {
	Kind     string `json:"kind"`
	Username string `json:"username"`
}

// TestLDAP is POST .../ldap/test.
func (h *EnterpriseHandler) TestLDAP(c *gin.Context) {
	var req ldapTestReq
	if err := c.ShouldBindJSON(&req); err != nil {
		entError(c, http.StatusBadRequest, "INVALID_REQUEST", "invalid body", false)
		return
	}
	kind := directory.TestKind(req.Kind)
	switch kind {
	case directory.TestConnection, directory.TestTLS, directory.TestServiceBind, directory.TestUserSearch,
		directory.TestGroupSearch, directory.TestMapping:
	default:
		entError(c, http.StatusBadRequest, "INVALID_REQUEST", "unknown test kind", false)
		return
	}
	biz := bizOf(c)
	conn, err := h.store.GetLDAPConnection(c.Request.Context(), biz)
	if errors.Is(err, store.ErrNotFound) {
		entError(c, http.StatusConflict, "LDAP_NOT_CONFIGURED", "Save an LDAP configuration first.", false)
		return
	}
	if err != nil {
		serverError(c, err)
		return
	}
	ctx, cancel := context.WithTimeout(c.Request.Context(), 60*time.Second)
	defer cancel()
	var res directory.TestResult
	dir, err := h.svc.DirectoryFor(conn)
	if err != nil {
		res = directory.TestResult{Kind: kind, OK: false, Code: directory.Code(err), Detail: err.Error()}
	} else {
		res, err = dir.Test(ctx, kind, strings.TrimSpace(req.Username))
		if err != nil {
			res = directory.TestResult{Kind: kind, OK: false, Code: directory.Code(err), Detail: err.Error()}
		}
	}
	// The overall readiness flag tracks the service-bind level test (the
	// minimum that proves sign-in can work).
	if kind == directory.TestServiceBind || kind == directory.TestUserSearch || kind == directory.TestMapping || !res.OK {
		_ = h.store.RecordLDAPTest(c.Request.Context(), biz, res.OK, res.Detail)
	}
	outcome := "success"
	if !res.OK {
		outcome = "failure"
	}
	h.audit(c, biz, "user", actorOf(c), "config.ldap.tested", "ldap_connection", conn.ID, outcome, res.Code, map[string]any{"kind": string(kind)})
	c.JSON(http.StatusOK, gin.H{"result": res})
}

// PreviewImport is POST .../ldap/preview.
func (h *EnterpriseHandler) PreviewImport(c *gin.Context) {
	ctx, cancel := context.WithTimeout(c.Request.Context(), 2*time.Minute)
	defer cancel()
	rows, err := h.svc.Preview(ctx, bizOf(c), 200)
	if errors.Is(err, store.ErrNotFound) {
		entError(c, http.StatusConflict, "LDAP_NOT_CONFIGURED", "Save an LDAP configuration first.", false)
		return
	}
	if err != nil {
		entError(c, http.StatusBadGateway, directory.Code(err), err.Error(), true)
		return
	}
	summary := map[string]int{}
	for _, r := range rows {
		summary[r.Action]++
	}
	c.JSON(http.StatusOK, gin.H{"rows": rows, "summary": summary})
}

type syncReq struct {
	ConfirmMassDeactivation bool `json:"confirm_mass_deactivation"`
}

// RunSync is POST .../sync (manual synchronization).
func (h *EnterpriseHandler) RunSync(c *gin.Context) {
	var req syncReq
	_ = c.ShouldBindJSON(&req)
	biz, actor := bizOf(c), actorOf(c)
	ctx, cancel := context.WithTimeout(c.Request.Context(), 10*time.Minute)
	defer cancel()
	out, err := h.svc.RunSync(ctx, biz, "manual", &actor, req.ConfirmMassDeactivation)
	switch {
	case errors.Is(err, store.ErrSyncRunning):
		entError(c, http.StatusConflict, "SYNC_RUNNING", "A synchronization is already running.", true)
		return
	case errors.Is(err, store.ErrNotFound):
		entError(c, http.StatusConflict, "LDAP_NOT_CONFIGURED", "Save an LDAP configuration first.", false)
		return
	case errors.Is(err, directory.ErrConfig):
		entError(c, http.StatusConflict, "LDAP_DISABLED", err.Error(), false)
		return
	case err != nil:
		serverError(c, err)
		return
	}
	h.auditSync(c, biz, "user", actor, out)
	c.JSON(http.StatusOK, gin.H{"sync": out})
}

func (h *EnterpriseHandler) auditSync(c *gin.Context, biz, actorType, actor string, out enterprise.SyncOutcome) {
	outcome := "success"
	if out.Status != "succeeded" {
		outcome = "failure"
	}
	h.audit(c, biz, actorType, actor, "directory.sync", "sync_job", out.JobID, outcome, out.Code, map[string]any{
		"seen": out.Stats.Seen, "provisioned": out.Stats.Provisioned, "deactivated": out.Stats.Deactivated,
		"reactivated": out.Stats.Reactivated, "pending_review": out.Stats.PendingReview, "missing": out.Stats.Missing,
		"sessions_revoked": out.Stats.SessionsRevoked})
}

// ListSyncJobs is GET .../sync-jobs.
func (h *EnterpriseHandler) ListSyncJobs(c *gin.Context) {
	jobs, err := h.store.ListSyncJobs(c.Request.Context(), bizOf(c), 30)
	if err != nil {
		serverError(c, err)
		return
	}
	c.JSON(http.StatusOK, gin.H{"jobs": jobs})
}

// ListDirectoryUsers is GET .../directory/users.
func (h *EnterpriseHandler) ListDirectoryUsers(c *gin.Context) {
	limit, _ := strconv.Atoi(c.DefaultQuery("limit", "50"))
	offset, _ := strconv.Atoi(c.DefaultQuery("offset", "0"))
	users, total, err := h.store.ListDirectoryUsers(c.Request.Context(), bizOf(c), store.DirectoryUserQuery{
		Search: truncateStr(strings.TrimSpace(c.Query("q")), 128), LinkState: c.Query("link_state"),
		State: c.Query("state"), Limit: limit, Offset: offset})
	if err != nil {
		serverError(c, err)
		return
	}
	c.JSON(http.StatusOK, gin.H{"users": users, "total": total})
}

type linkReq struct {
	UserID string `json:"user_id"`
}

// LinkIdentity is POST .../directory/users/:identity_id/link.
func (h *EnterpriseHandler) LinkIdentity(c *gin.Context) {
	var req linkReq
	if err := c.ShouldBindJSON(&req); err != nil || !validID(req.UserID) {
		entError(c, http.StatusBadRequest, "INVALID_REQUEST", "user_id is required", false)
		return
	}
	biz, idID := bizOf(c), c.Param("identity_id")
	err := h.store.LinkIdentity(c.Request.Context(), biz, idID, req.UserID)
	switch {
	case errors.Is(err, store.ErrNotFound):
		entError(c, http.StatusNotFound, "NOT_FOUND", "identity or member not found", false)
		return
	case errors.Is(err, store.ErrIdentityLinked):
		entError(c, http.StatusConflict, "IDENTITY_LINKED", "This directory identity is already linked.", false)
		return
	case errors.Is(err, store.ErrUserAlreadyLinked):
		entError(c, http.StatusConflict, "ACCOUNT_LINKED", "That account is already linked to another directory identity.", false)
		return
	case errors.Is(err, store.ErrOwnerProtected):
		entError(c, http.StatusForbidden, "OWNER_PROTECTED", "The organization owner cannot be linked to a directory identity.", false)
		return
	case err != nil:
		serverError(c, err)
		return
	}
	h.audit(c, biz, "user", actorOf(c), "identity.linked", "external_identity", idID, "success", "admin_reviewed", map[string]any{"user_id": req.UserID})
	c.JSON(http.StatusOK, gin.H{"status": "linked"})
}

// ProvisionIdentity is POST .../directory/users/:identity_id/provision.
func (h *EnterpriseHandler) ProvisionIdentity(c *gin.Context) {
	biz, idID := bizOf(c), c.Param("identity_id")
	uid, err := h.store.ProvisionIdentity(c.Request.Context(), biz, idID)
	switch {
	case errors.Is(err, store.ErrNotFound):
		entError(c, http.StatusNotFound, "NOT_FOUND", "identity not found", false)
		return
	case errors.Is(err, store.ErrIdentityLinked):
		entError(c, http.StatusConflict, "IDENTITY_LINKED", "This directory identity is already linked.", false)
		return
	case err != nil:
		serverError(c, err)
		return
	}
	h.audit(c, biz, "user", actorOf(c), "identity.provisioned", "external_identity", idID, "success", "admin_reviewed", map[string]any{"user_id": uid})
	c.JSON(http.StatusOK, gin.H{"status": "provisioned", "user_id": uid})
}

// UnlinkIdentity is POST .../directory/users/:identity_id/unlink.
func (h *EnterpriseHandler) UnlinkIdentity(c *gin.Context) {
	biz, idID := bizOf(c), c.Param("identity_id")
	uid, err := h.store.UnlinkIdentity(c.Request.Context(), biz, idID)
	if errors.Is(err, store.ErrNotFound) {
		entError(c, http.StatusNotFound, "NOT_FOUND", "linked identity not found", false)
		return
	}
	if err != nil {
		serverError(c, err)
		return
	}
	h.audit(c, biz, "user", actorOf(c), "identity.unlinked", "external_identity", idID, "success", "", map[string]any{"user_id": uid})
	c.JSON(http.StatusOK, gin.H{"status": "unlinked"})
}

type memberStatusReq struct {
	Status string `json:"status"`
	Reason string `json:"reason"`
}

// SetMemberStatus is POST .../members/:user_id/status.
func (h *EnterpriseHandler) SetMemberStatus(c *gin.Context) {
	var req memberStatusReq
	if err := c.ShouldBindJSON(&req); err != nil {
		entError(c, http.StatusBadRequest, "INVALID_REQUEST", "invalid body", false)
		return
	}
	switch req.Status {
	case "active", "suspended", "deprovisioned":
	default:
		// directory_disabled and pending are set by the system only.
		entError(c, http.StatusBadRequest, "INVALID_REQUEST", "status must be active, suspended or deprovisioned", false)
		return
	}
	biz, uid := bizOf(c), c.Param("user_id")
	revoked, err := h.store.SetMemberStatus(c.Request.Context(), biz, uid, req.Status, req.Reason)
	switch {
	case errors.Is(err, store.ErrNotFound):
		entError(c, http.StatusNotFound, "NOT_FOUND", "employee not found", false)
		return
	case errors.Is(err, store.ErrOwnerProtected):
		entError(c, http.StatusForbidden, "OWNER_PROTECTED", "The organization owner cannot be suspended.", false)
		return
	case err != nil:
		serverError(c, err)
		return
	}
	h.audit(c, biz, "user", actorOf(c), "account.status_changed", "user", uid, "success", truncateStr(req.Reason, 200),
		map[string]any{"status": req.Status, "sessions_revoked": revoked})
	c.JSON(http.StatusOK, gin.H{"status": req.Status, "sessions_revoked": revoked})
}

// ListGroups is GET .../groups (synced groups + mappings + org structure).
func (h *EnterpriseHandler) ListGroups(c *gin.Context) {
	biz := bizOf(c)
	groups, err := h.store.ListDirectoryGroups(c.Request.Context(), biz)
	if err != nil {
		serverError(c, err)
		return
	}
	mappings, err := h.store.ListGroupMappings(c.Request.Context(), biz)
	if err != nil {
		serverError(c, err)
		return
	}
	org, err := h.store.ListOrganization(c.Request.Context(), actorOf(c), biz)
	if err != nil {
		serverError(c, err)
		return
	}
	conn, cerr := h.store.GetLDAPConnection(c.Request.Context(), biz)
	allowed := []string{}
	if cerr == nil {
		allowed = conn.AllowedGroups
	}
	c.JSON(http.StatusOK, gin.H{"groups": groups, "mappings": mappings, "organization": org, "allowed_groups": allowed})
}

type mappingReq struct {
	GroupDN      string  `json:"group_dn"`
	Role         string  `json:"role"`
	DepartmentID *string `json:"department_id"`
	JobRoleID    *string `json:"job_role_id"`
	Priority     int     `json:"priority"`
}

// CreateGroupMapping is POST .../group-mappings.
func (h *EnterpriseHandler) CreateGroupMapping(c *gin.Context) {
	var req mappingReq
	if err := c.ShouldBindJSON(&req); err != nil {
		entError(c, http.StatusBadRequest, "INVALID_REQUEST", "invalid body", false)
		return
	}
	req.GroupDN = strings.TrimSpace(req.GroupDN)
	if req.GroupDN == "" || len(req.GroupDN) > 1024 {
		entError(c, http.StatusBadRequest, "INVALID_REQUEST", "group_dn is required", false)
		return
	}
	// Privileged roles are not mappable. Say so explicitly instead of
	// silently downgrading, so an administrator is never misled.
	if req.Role != "" && req.Role != "employee" {
		entError(c, http.StatusForbidden, "PRIVILEGED_ROLE_NOT_MAPPABLE", "Directory groups can only grant the employee role. Administrator access is never granted by group membership.", false)
		return
	}
	if req.DepartmentID == nil && req.JobRoleID == nil {
		entError(c, http.StatusBadRequest, "INVALID_REQUEST", "a mapping must set a department or job role", false)
		return
	}
	if req.Priority == 0 {
		req.Priority = 100
	}
	biz := bizOf(c)
	m, err := h.store.CreateGroupMapping(c.Request.Context(), actorOf(c), biz, store.GroupMapping{GroupDN: req.GroupDN,
		DepartmentID: req.DepartmentID, JobRoleID: req.JobRoleID, Priority: req.Priority})
	switch {
	case errors.Is(err, store.ErrConflict):
		entError(c, http.StatusConflict, "MAPPING_EXISTS", "That group is already mapped.", false)
		return
	case errors.Is(err, store.ErrNotFound):
		entError(c, http.StatusBadRequest, "INVALID_REQUEST", "department or job role not found in this organization", false)
		return
	case err != nil:
		serverError(c, err)
		return
	}
	h.audit(c, biz, "user", actorOf(c), "group.mapping_created", "group_mapping", m.ID, "success", "", map[string]any{"group_dn": m.GroupDN})
	c.JSON(http.StatusCreated, gin.H{"mapping": m})
}

// DeleteGroupMapping is DELETE .../group-mappings/:mapping_id.
func (h *EnterpriseHandler) DeleteGroupMapping(c *gin.Context) {
	biz, id := bizOf(c), c.Param("mapping_id")
	if err := h.store.DeleteGroupMapping(c.Request.Context(), biz, id); err != nil {
		if errors.Is(err, store.ErrNotFound) {
			entError(c, http.StatusNotFound, "NOT_FOUND", "mapping not found", false)
			return
		}
		serverError(c, err)
		return
	}
	h.audit(c, biz, "user", actorOf(c), "group.mapping_deleted", "group_mapping", id, "success", "", nil)
	c.JSON(http.StatusOK, gin.H{"status": "deleted"})
}

// ListManagedDevices is GET .../devices.
func (h *EnterpriseHandler) ListManagedDevices(c *gin.Context) {
	list, err := h.store.ListManagedDevices(c.Request.Context(), bizOf(c))
	if err != nil {
		serverError(c, err)
		return
	}
	c.JSON(http.StatusOK, gin.H{"devices": list})
}

type revokeReq struct {
	Reason string `json:"reason"`
}

// RevokeManagedDevice is POST .../devices/:enrollment_id/revoke.
func (h *EnterpriseHandler) RevokeManagedDevice(c *gin.Context) {
	var req revokeReq
	_ = c.ShouldBindJSON(&req)
	biz, id := bizOf(c), c.Param("enrollment_id")
	deviceID, n, err := h.store.RevokeManagedDevice(c.Request.Context(), actorOf(c), biz, id, req.Reason)
	if errors.Is(err, store.ErrNotFound) {
		entError(c, http.StatusNotFound, "NOT_FOUND", "active device enrollment not found", false)
		return
	}
	if err != nil {
		serverError(c, err)
		return
	}
	h.audit(c, biz, "user", actorOf(c), "device.revoked", "device", deviceID, "success", truncateStr(req.Reason, 200),
		map[string]any{"enrollment_id": id, "sessions_revoked": n})
	c.JSON(http.StatusOK, gin.H{"status": "revoked", "sessions_revoked": n})
}

// ListEnrollmentTokens is GET .../enrollment-tokens.
func (h *EnterpriseHandler) ListEnrollmentTokens(c *gin.Context) {
	list, err := h.store.ListEnrollmentTokens(c.Request.Context(), bizOf(c))
	if err != nil {
		serverError(c, err)
		return
	}
	c.JSON(http.StatusOK, gin.H{"tokens": list})
}

type enrollmentTokenReq struct {
	Label    string `json:"label"`
	TTLHours int    `json:"ttl_hours"`
	MaxUses  int    `json:"max_uses"`
	Channel  string `json:"channel"`
}

// CreateEnrollmentToken is POST .../enrollment-tokens. The token is shown once.
func (h *EnterpriseHandler) CreateEnrollmentToken(c *gin.Context) {
	var req enrollmentTokenReq
	if err := c.ShouldBindJSON(&req); err != nil {
		entError(c, http.StatusBadRequest, "INVALID_REQUEST", "invalid body", false)
		return
	}
	if req.TTLHours < 1 || req.TTLHours > 720 {
		entError(c, http.StatusBadRequest, "INVALID_REQUEST", "ttl_hours must be 1-720 (at most 30 days)", false)
		return
	}
	if req.MaxUses < 1 || req.MaxUses > 1000 {
		entError(c, http.StatusBadRequest, "INVALID_REQUEST", "max_uses must be 1-1000", false)
		return
	}
	if req.Channel == "" {
		req.Channel = "stable"
	}
	if req.Channel != "stable" && req.Channel != "pilot" {
		entError(c, http.StatusBadRequest, "INVALID_REQUEST", "channel must be stable or pilot", false)
		return
	}
	token, hash, prefix, err := enterprise.NewToken(enterprise.PrefixEnrollment)
	if err != nil {
		serverError(c, err)
		return
	}
	biz := bizOf(c)
	t, err := h.store.CreateEnrollmentToken(c.Request.Context(), actorOf(c), biz, truncateStr(strings.TrimSpace(req.Label), 120),
		req.Channel, time.Duration(req.TTLHours)*time.Hour, req.MaxUses, hash, prefix)
	if err != nil {
		serverError(c, err)
		return
	}
	h.audit(c, biz, "user", actorOf(c), "enrollment.token_created", "enrollment_token", t.ID, "success", "",
		map[string]any{"ttl_hours": req.TTLHours, "max_uses": req.MaxUses, "prefix": prefix})
	cfg, err := h.managedConfig(c, biz, t)
	if err != nil {
		serverError(c, err)
		return
	}
	cfg["enrollment_token"] = token
	c.Header("Cache-Control", "no-store")
	c.JSON(http.StatusCreated, gin.H{"token": t, "secret": token, "managed_config": cfg})
}

// RevokeEnrollmentToken is POST .../enrollment-tokens/:token_id/revoke.
func (h *EnterpriseHandler) RevokeEnrollmentToken(c *gin.Context) {
	biz, id := bizOf(c), c.Param("token_id")
	if err := h.store.RevokeEnrollmentToken(c.Request.Context(), biz, id); err != nil {
		if errors.Is(err, store.ErrNotFound) {
			entError(c, http.StatusNotFound, "NOT_FOUND", "token not found", false)
			return
		}
		serverError(c, err)
		return
	}
	h.audit(c, biz, "user", actorOf(c), "enrollment.token_revoked", "enrollment_token", id, "success", "", nil)
	c.JSON(http.StatusOK, gin.H{"status": "revoked"})
}

func (h *EnterpriseHandler) backendURL(c *gin.Context) string {
	if h.publicURL != "" {
		return h.publicURL
	}
	scheme := "https"
	if c.Request.TLS == nil && strings.HasPrefix(c.Request.Host, "localhost") {
		scheme = "http"
	}
	return scheme + "://" + c.Request.Host
}

// managedConfig is the non-secret managed deployment document.
func (h *EnterpriseHandler) managedConfig(c *gin.Context, biz string, t store.EnrollmentToken) (map[string]any, error) {
	set, err := h.store.GetAuthSettings(c.Request.Context(), biz)
	if err != nil {
		return nil, err
	}
	provider := "local"
	if set.AuthMode != "local" {
		provider = "ldap"
	}
	return map[string]any{
		"schema":                "bibo.managed-config/v1",
		"mode":                  "enterprise",
		"backend_url":           h.backendURL(c),
		"organization_id":       biz,
		"enrollment_config_id":  t.ID,
		"deployment_channel":    t.Channel,
		"auth_provider":         provider,
		"enrollment_policy":     set.EnrollmentPolicy,
		"enrollment_expires_at": t.ExpiresAt.UTC().Format(time.RFC3339),
	}, nil
}

// DeploymentConfig is GET .../deployment-config?token_id=. It never includes
// the token secret (shown once at creation).
func (h *EnterpriseHandler) DeploymentConfig(c *gin.Context) {
	biz := bizOf(c)
	t, err := h.store.GetEnrollmentToken(c.Request.Context(), biz, c.Query("token_id"))
	if errors.Is(err, store.ErrNotFound) {
		entError(c, http.StatusNotFound, "NOT_FOUND", "token not found", false)
		return
	}
	if err != nil {
		serverError(c, err)
		return
	}
	cfg, err := h.managedConfig(c, biz, t)
	if err != nil {
		serverError(c, err)
		return
	}
	c.JSON(http.StatusOK, gin.H{"managed_config": cfg, "token": t})
}

// ListConnectors is GET .../connectors.
func (h *EnterpriseHandler) ListConnectors(c *gin.Context) {
	list, err := h.store.ListConnectors(c.Request.Context(), bizOf(c))
	if err != nil {
		serverError(c, err)
		return
	}
	type row struct {
		store.Connector
		Online bool `json:"online"`
	}
	out := make([]row, 0, len(list))
	for _, cn := range list {
		out = append(out, row{Connector: cn, Online: cn.RevokedAt == nil && h.svc.Hub().Online(cn.ID)})
	}
	c.JSON(http.StatusOK, gin.H{"connectors": out})
}

type connectorReq struct {
	Name string `json:"name"`
}

// CreateConnector is POST .../connectors. The token is shown once.
func (h *EnterpriseHandler) CreateConnector(c *gin.Context) {
	var req connectorReq
	if err := c.ShouldBindJSON(&req); err != nil || strings.TrimSpace(req.Name) == "" {
		entError(c, http.StatusBadRequest, "INVALID_REQUEST", "name is required", false)
		return
	}
	token, hash, prefix, err := enterprise.NewToken(enterprise.PrefixConnector)
	if err != nil {
		serverError(c, err)
		return
	}
	biz := bizOf(c)
	cn, err := h.store.CreateConnector(c.Request.Context(), actorOf(c), biz, truncateStr(strings.TrimSpace(req.Name), 120), hash, prefix)
	if err != nil {
		serverError(c, err)
		return
	}
	h.audit(c, biz, "user", actorOf(c), "connector.created", "connector", cn.ID, "success", "", map[string]any{"prefix": prefix})
	c.Header("Cache-Control", "no-store")
	c.JSON(http.StatusCreated, gin.H{"connector": cn, "secret": token, "backend_url": h.backendURL(c)})
}

// RotateConnector is POST .../connectors/:connector_id/rotate.
func (h *EnterpriseHandler) RotateConnector(c *gin.Context) {
	token, hash, prefix, err := enterprise.NewToken(enterprise.PrefixConnector)
	if err != nil {
		serverError(c, err)
		return
	}
	biz, id := bizOf(c), c.Param("connector_id")
	cn, err := h.store.RotateConnector(c.Request.Context(), biz, id, hash, prefix)
	if errors.Is(err, store.ErrNotFound) {
		entError(c, http.StatusNotFound, "NOT_FOUND", "connector not found", false)
		return
	}
	if err != nil {
		serverError(c, err)
		return
	}
	h.audit(c, biz, "user", actorOf(c), "connector.rotated", "connector", id, "success", "", map[string]any{"prefix": prefix})
	c.Header("Cache-Control", "no-store")
	c.JSON(http.StatusOK, gin.H{"connector": cn, "secret": token})
}

// RevokeConnector is POST .../connectors/:connector_id/revoke.
func (h *EnterpriseHandler) RevokeConnector(c *gin.Context) {
	biz, id := bizOf(c), c.Param("connector_id")
	if err := h.store.RevokeConnector(c.Request.Context(), biz, id); err != nil {
		if errors.Is(err, store.ErrNotFound) {
			entError(c, http.StatusNotFound, "NOT_FOUND", "connector not found", false)
			return
		}
		serverError(c, err)
		return
	}
	h.audit(c, biz, "user", actorOf(c), "connector.revoked", "connector", id, "success", "", nil)
	c.JSON(http.StatusOK, gin.H{"status": "revoked"})
}

// ListSessions is GET .../sessions?user_id=.
func (h *EnterpriseHandler) ListSessions(c *gin.Context) {
	uid := c.Query("user_id")
	if uid != "" && !validID(uid) {
		entError(c, http.StatusBadRequest, "INVALID_REQUEST", "user_id must be a uuid", false)
		return
	}
	list, err := h.store.ListBusinessSessions(c.Request.Context(), actorOf(c), bizOf(c), uid, 200)
	if err != nil {
		serverError(c, err)
		return
	}
	c.JSON(http.StatusOK, gin.H{"sessions": list})
}

// RevokeSession is POST .../sessions/:session_id/revoke.
func (h *EnterpriseHandler) RevokeSession(c *gin.Context) {
	biz, sid := bizOf(c), c.Param("session_id")
	if err := h.store.RevokeBusinessSession(c.Request.Context(), actorOf(c), biz, sid); err != nil {
		if errors.Is(err, store.ErrNotFound) {
			entError(c, http.StatusNotFound, "NOT_FOUND", "session not found", false)
			return
		}
		serverError(c, err)
		return
	}
	h.tok.ForgetSession(sid)
	h.audit(c, biz, "user", actorOf(c), "session.revoked", "session", sid, "success", "", nil)
	c.JSON(http.StatusOK, gin.H{"status": "revoked"})
}

// RevokeMemberSessions is POST .../members/:user_id/sessions/revoke.
func (h *EnterpriseHandler) RevokeMemberSessions(c *gin.Context) {
	biz, uid := bizOf(c), c.Param("user_id")
	n, err := h.store.RevokeMemberSessions(c.Request.Context(), biz, uid)
	if errors.Is(err, store.ErrNotFound) {
		entError(c, http.StatusNotFound, "NOT_FOUND", "employee not found", false)
		return
	}
	if err != nil {
		serverError(c, err)
		return
	}
	h.audit(c, biz, "user", actorOf(c), "session.revoked_all", "user", uid, "success", "", map[string]any{"sessions_revoked": n})
	c.JSON(http.StatusOK, gin.H{"sessions_revoked": n})
}

// ListAudit is GET .../audit.
func (h *EnterpriseHandler) ListAudit(c *gin.Context) {
	before, _ := strconv.ParseInt(c.DefaultQuery("before", "0"), 10, 64)
	limit, _ := strconv.Atoi(c.DefaultQuery("limit", "50"))
	events, err := h.store.ListAudit(c.Request.Context(), bizOf(c), store.AuditQuery{
		Action: truncateStr(c.Query("action"), 64), Outcome: c.Query("outcome"),
		Search: truncateStr(strings.TrimSpace(c.Query("q")), 128), BeforeID: before, Limit: limit})
	if err != nil {
		serverError(c, err)
		return
	}
	var next any
	if len(events) > 0 && len(events) == clampLimit(limit) {
		next = fmt.Sprint(events[len(events)-1].ID)
	}
	c.JSON(http.StatusOK, gin.H{"events": events, "next_before": next})
}

func clampLimit(l int) int {
	if l <= 0 || l > 200 {
		return 50
	}
	return l
}
