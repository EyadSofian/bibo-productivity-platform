package handlers

import (
	"errors"
	"net/http"
	"strings"
	"time"

	"ctracking/backend/internal/auth"
	"ctracking/backend/internal/enterprise"
	"ctracking/backend/internal/middleware"
	"ctracking/backend/internal/obs"
	"ctracking/backend/internal/store"

	"github.com/gin-gonic/gin"
	"github.com/google/uuid"
)

// EnterpriseHandler serves Enterprise Managed Mode: LDAP sign-in, owner
// administration, device enrollment and the directory connector protocol.
type EnterpriseHandler struct {
	store     *store.Store
	tok       *auth.Manager
	svc       *enterprise.Service
	publicURL string
}

// NewEnterpriseHandler wires the handler. publicURL is the backend URL placed
// into generated managed-deployment configurations ("" = derive from request).
func NewEnterpriseHandler(st *store.Store, tok *auth.Manager, svc *enterprise.Service, publicURL string) *EnterpriseHandler {
	return &EnterpriseHandler{store: st, tok: tok, svc: svc, publicURL: strings.TrimRight(publicURL, "/")}
}

// entError writes the enterprise error body: {"error","code","request_id","retryable"}.
// The flat "error" string keeps every existing client's error display working.
func entError(c *gin.Context, status int, code, msg string, retryable bool) {
	c.AbortWithStatusJSON(status, gin.H{"error": msg, "code": code, "request_id": middleware.RequestIDOf(c), "retryable": retryable})
}

func (h *EnterpriseHandler) audit(c *gin.Context, businessID, actorType, actorID, action, targetType, targetID, outcome, reason string, meta map[string]any) {
	if businessID == "" {
		return
	}
	if err := h.store.InsertAudit(c.Request.Context(), store.AuditEvent{BusinessID: businessID, ActorType: actorType,
		ActorID: actorID, Action: action, TargetType: targetType, TargetID: targetID, Outcome: outcome, Reason: reason,
		IP: c.ClientIP(), RequestID: middleware.RequestIDOf(c), Metadata: meta}); err != nil {
		obs.Error("enterprise audit write failed", "err", err, "action", action, "request_id", middleware.RequestIDOf(c))
	}
}

func validID(s string) bool {
	_, err := uuid.Parse(s)
	return err == nil
}

type ldapLoginReq struct {
	BusinessID        string `json:"business_id"`
	Username          string `json:"username"`
	Password          string `json:"password"`
	DeviceID          string `json:"device_id"`
	DeviceSecret      string `json:"device_secret"`
	OSUser            string `json:"os_user"`
	IdentityAssertion string `json:"identity_assertion"`
}

// LDAPLogin is POST /v1/auth/ldap/login.
func (h *EnterpriseHandler) LDAPLogin(c *gin.Context) {
	var req ldapLoginReq
	if err := c.ShouldBindJSON(&req); err != nil {
		entError(c, http.StatusBadRequest, "INVALID_REQUEST", "invalid body", false)
		return
	}
	req.BusinessID = strings.TrimSpace(req.BusinessID)
	req.Username = strings.TrimSpace(req.Username)
	if !validID(req.BusinessID) {
		entError(c, http.StatusBadRequest, "INVALID_REQUEST", "business_id is required", false)
		return
	}
	if _, err := h.store.GetBusiness(c.Request.Context(), req.BusinessID); err != nil {
		if errors.Is(err, store.ErrNotFound) {
			// Indistinguishable from bad credentials: no organization probing.
			entError(c, http.StatusUnauthorized, "INVALID_CREDENTIALS", "Invalid username or password.", false)
			return
		}
		serverError(c, err)
		return
	}
	if req.DeviceID != "" && !validID(req.DeviceID) {
		entError(c, http.StatusBadRequest, "INVALID_REQUEST", "device_id must be a uuid", false)
		return
	}
	res, err := h.svc.LDAPLogin(c.Request.Context(), enterprise.LoginRequest{
		BusinessID: req.BusinessID, Username: req.Username, Password: req.Password, DeviceID: req.DeviceID,
		DeviceSecret: req.DeviceSecret, OSUser: req.OSUser, IdentityAssertion: req.IdentityAssertion,
	})
	// The username is recorded for investigation; the password never is.
	meta := map[string]any{"username": truncateStr(req.Username, 128)}
	if req.DeviceID != "" {
		meta["device_id"] = req.DeviceID
	}
	var le *enterprise.LoginError
	if errors.As(err, &le) {
		outcome := "failure"
		if le.HTTP == http.StatusForbidden {
			outcome = "denied"
		}
		meta["code"] = le.Code
		h.audit(c, req.BusinessID, "anonymous", "", "auth.ldap.login", "directory_user", truncateStr(req.Username, 128), outcome, le.Reason, meta)
		entError(c, le.HTTP, le.Code, le.Message, le.Retryable)
		return
	}
	if err != nil {
		serverError(c, err)
		return
	}
	pair, sid, err := issueSession(c, h.store, h.tok, store.NewSessionInput{UserID: res.UserID, BusinessID: &res.BusinessID,
		DeviceID: res.DeviceID, AuthMethod: "ldap", OSUser: req.OSUser,
		TTL: time.Duration(res.Settings.SessionMaxAgeHours) * time.Hour})
	if err != nil {
		serverError(c, err)
		return
	}
	meta["session_id"] = sid
	meta["provisioned"] = res.Provisioned
	h.audit(c, req.BusinessID, "user", res.UserID, "auth.ldap.login", "user", res.UserID, "success", "", meta)
	if res.Provisioned {
		h.audit(c, req.BusinessID, "system", "jit", "identity.provisioned", "user", res.UserID, "success", "", map[string]any{"username": truncateStr(req.Username, 128)})
	}
	c.JSON(http.StatusOK, gin.H{
		"user": gin.H{
			"id":           res.UserID,
			"email":        "",
			"username":     res.Username,
			"display_name": res.DisplayName,
			"account_type": "manager",
		},
		"tokens":      pair,
		"auth_method": "ldap",
		"business_id": res.BusinessID,
		"session": gin.H{
			"id":                  sid,
			"device_bound":        res.DeviceID != nil,
			"max_age_hours":       res.Settings.SessionMaxAgeHours,
			"offline_grace_hours": res.Settings.OfflineGraceHours,
		},
	})
}

// AuthOptions is GET /v1/public/businesses/:id/auth-options. It tells a
// sign-in screen which methods to offer. It reveals nothing a visitor of the
// picker could not already see, and nothing about the directory itself.
func (h *EnterpriseHandler) AuthOptions(c *gin.Context) {
	id := c.Param("id")
	if !validID(id) {
		entError(c, http.StatusNotFound, "NOT_FOUND", "not found", false)
		return
	}
	biz, err := h.store.GetBusiness(c.Request.Context(), id)
	if errors.Is(err, store.ErrNotFound) {
		entError(c, http.StatusNotFound, "NOT_FOUND", "not found", false)
		return
	}
	if err != nil {
		serverError(c, err)
		return
	}
	set, err := h.store.GetAuthSettings(c.Request.Context(), id)
	if err != nil {
		serverError(c, err)
		return
	}
	ldapReady := false
	if set.AuthMode != "local" {
		if conn, err := h.store.GetLDAPConnection(c.Request.Context(), id); err == nil && conn.Enabled {
			ldapReady = true
		}
	}
	c.JSON(http.StatusOK, gin.H{
		"business_id":        biz.ID,
		"name":               biz.Name,
		"auth_mode":          set.AuthMode,
		"ldap_available":     ldapReady,
		"local_available":    set.AuthMode != "ldap",
		"join_code_enabled":  set.JoinCodeEnabled && set.AuthMode != "ldap",
		"enterprise_managed": set.EnterpriseManaged,
		"enrollment_policy":  set.EnrollmentPolicy,
		// Managed passwordless: the agent may auto sign in the current OS user on
		// an enrolled device. Only advertised when LDAP is actually ready, so a
		// half-configured org never sends agents down the passwordless path.
		"passwordless": set.ManagedPasswordless && ldapReady,
	})
}

func truncateStr(s string, n int) string {
	if len(s) <= n {
		return s
	}
	return s[:n]
}
