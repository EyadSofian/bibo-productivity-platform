package handlers

import (
	"errors"
	"net/http"
	"strings"
	"time"

	"ctracking/backend/internal/auth"
	"ctracking/backend/internal/middleware"
	"ctracking/backend/internal/obs"
	"ctracking/backend/internal/store"

	"github.com/gin-gonic/gin"
)

// AuthHandler serves registration, login, refresh, and the public picker.
type AuthHandler struct {
	store *store.Store
	tok   *auth.Manager
}

// NewAuthHandler wires the auth handler.
func NewAuthHandler(s *store.Store, tok *auth.Manager) *AuthHandler {
	return &AuthHandler{store: s, tok: tok}
}

// sessionTTL is the refresh lifetime for a session bound to businessID: the
// organization's session_max_age_hours, or the 30-day default.
func (h *AuthHandler) sessionTTL(c *gin.Context, businessID *string) time.Duration {
	if businessID == nil {
		return 30 * 24 * time.Hour
	}
	set, err := h.store.GetAuthSettings(c.Request.Context(), *businessID)
	if err != nil {
		return 30 * 24 * time.Hour
	}
	return time.Duration(set.SessionMaxAgeHours) * time.Hour
}

// issueSession creates a server-side session and returns a bound token pair.
func issueSession(c *gin.Context, st *store.Store, tok *auth.Manager, in store.NewSessionInput) (auth.TokenPair, string, error) {
	in.IP = c.ClientIP()
	in.UserAgent = c.Request.UserAgent()
	sid, jti, err := st.CreateAuthSession(c.Request.Context(), in)
	if err != nil {
		return auth.TokenPair{}, "", err
	}
	pair, err := tok.IssueSession(in.UserID, auth.SessionSpec{SessionID: sid, RefreshJTI: jti, RefreshTTL: in.TTL})
	return pair, sid, err
}

type registerReq struct {
	Email       string `json:"email"`    // optional if username is set
	Username    string `json:"username"` // optional if email is set
	Password    string `json:"password"`
	DisplayName string `json:"display_name"`
	AccountType string `json:"account_type"` // 'manager' (default) | 'parent'
}

// Register creates a new account (any user can be an owner) and returns tokens.
func (h *AuthHandler) Register(c *gin.Context) {
	var req registerReq
	if err := c.ShouldBindJSON(&req); err != nil {
		badRequest(c, "invalid body")
		return
	}
	req.Email = strings.TrimSpace(req.Email)
	req.Username = strings.ToLower(strings.TrimSpace(req.Username))
	req.DisplayName = strings.TrimSpace(req.DisplayName)
	if req.DisplayName == "" {
		badRequest(c, "display_name is required")
		return
	}
	if req.Email == "" && req.Username == "" {
		badRequest(c, "an email or username is required")
		return
	}
	if req.Username != "" && !usernameRe.MatchString(req.Username) {
		badRequest(c, "username must be 3-32 chars: lowercase letters, digits, underscores")
		return
	}
	if len(req.Password) < 8 {
		badRequest(c, "password must be at least 8 characters")
		return
	}
	if req.AccountType == "" {
		req.AccountType = "manager"
	}
	if req.AccountType != "manager" && req.AccountType != "parent" {
		badRequest(c, "account_type must be 'manager' or 'parent'")
		return
	}

	hash, err := auth.HashPassword(req.Password)
	if err != nil {
		serverError(c, err)
		return
	}
	u, err := h.store.CreateUser(c.Request.Context(), req.Email, req.Username, hash, req.DisplayName, req.AccountType)
	if errors.Is(err, store.ErrConflict) {
		c.JSON(http.StatusConflict, gin.H{"error": "that email or username is already taken"})
		return
	}
	if err != nil {
		serverError(c, err)
		return
	}
	h.issue(c, http.StatusCreated, u, nil)
}

type employeeRegisterReq struct {
	BusinessID  string `json:"business_id"`
	JoinCode    string `json:"join_code"`
	Email       string `json:"email"`
	Password    string `json:"password"`
	DisplayName string `json:"display_name"`
}

// RegisterEmployee lets an invited employee create their own credentials and
// join immediately. The owner shares the private join code from the dashboard.
func (h *AuthHandler) RegisterEmployee(c *gin.Context) {
	var req employeeRegisterReq
	if err := c.ShouldBindJSON(&req); err != nil {
		badRequest(c, "invalid body")
		return
	}
	req.BusinessID = strings.TrimSpace(req.BusinessID)
	req.JoinCode = strings.TrimSpace(req.JoinCode)
	req.Email = strings.ToLower(strings.TrimSpace(req.Email))
	req.DisplayName = strings.TrimSpace(req.DisplayName)
	if req.BusinessID == "" || req.JoinCode == "" || req.Email == "" || !strings.Contains(req.Email, "@") || req.DisplayName == "" {
		badRequest(c, "business_id, join_code, email and display_name are required")
		return
	}
	if len(req.Password) < 8 {
		badRequest(c, "password must be at least 8 characters")
		return
	}
	hash, err := auth.HashPassword(req.Password)
	if err != nil {
		serverError(c, err)
		return
	}
	_, err = h.store.RegisterEmployee(c.Request.Context(), req.BusinessID, req.JoinCode, req.Email, hash, req.DisplayName)
	switch {
	case errors.Is(err, store.ErrNotFound):
		c.JSON(http.StatusForbidden, gin.H{"error": "invalid company or join code"})
	case errors.Is(err, store.ErrJoinCodeDisabled):
		c.JSON(http.StatusForbidden, gin.H{"error": "this organization provisions accounts from its directory; sign in with your organization credentials", "code": "JOIN_CODE_DISABLED"})
	case errors.Is(err, store.ErrConflict):
		c.JSON(http.StatusConflict, gin.H{"error": "that email is already taken"})
	case err != nil:
		serverError(c, err)
	default:
		c.JSON(http.StatusCreated, gin.H{"status": "joined"})
	}
}

type loginReq struct {
	Identifier string `json:"identifier"` // email or username
	Email      string `json:"email"`      // legacy field; treated as an identifier
	Password   string `json:"password"`
	BusinessID string `json:"business_id"` // optional: employee picking their company
}

// Login verifies credentials and returns tokens. If business_id is supplied, the
// user must be a member of that business.
func (h *AuthHandler) Login(c *gin.Context) {
	var req loginReq
	if err := c.ShouldBindJSON(&req); err != nil {
		badRequest(c, "invalid body")
		return
	}

	identifier := req.Identifier
	if identifier == "" {
		identifier = req.Email
	}
	u, hash, err := h.store.GetUserByIdentifier(c.Request.Context(), identifier)
	if err != nil {
		// Same response for unknown user and bad password — don't leak which.
		unauthorized(c, "invalid credentials")
		return
	}
	ok, err := auth.VerifyPassword(hash, req.Password)
	if err != nil || !ok {
		unauthorized(c, "invalid credentials")
		return
	}

	var explicit *string
	if req.BusinessID != "" {
		explicit = &req.BusinessID
	}
	bound, err := h.store.LocalLoginPolicy(c.Request.Context(), u.ID, explicit)
	switch {
	case errors.Is(err, store.ErrForbidden):
		c.JSON(http.StatusForbidden, gin.H{"error": "not a member of that business"})
		return
	case errors.Is(err, store.ErrLocalAuthDisabled):
		h.auditLocal(c, explicit, u.ID, "denied", "local_auth_disabled")
		c.JSON(http.StatusForbidden, gin.H{"error": "your organization requires directory sign-in", "code": "LOCAL_AUTH_DISABLED"})
		return
	case errors.Is(err, store.ErrAccountInactive):
		h.auditLocal(c, explicit, u.ID, "denied", "account_inactive")
		c.JSON(http.StatusForbidden, gin.H{"error": "your account is not active", "code": "ACCOUNT_INACTIVE"})
		return
	case err != nil:
		serverError(c, err)
		return
	}
	h.auditLocal(c, bound, u.ID, "success", "")
	h.issue(c, http.StatusOK, u, bound)
}

// auditLocal records local sign-ins into organizations that have enterprise
// settings, so break-glass owner use is visible in the enterprise audit log.
func (h *AuthHandler) auditLocal(c *gin.Context, businessID *string, userID, outcome, reason string) {
	if businessID == nil {
		return
	}
	set, err := h.store.GetAuthSettings(c.Request.Context(), *businessID)
	if err != nil || (!set.EnterpriseManaged && set.AuthMode == "local") {
		return
	}
	if err := h.store.InsertAudit(c.Request.Context(), store.AuditEvent{BusinessID: *businessID, ActorType: "user",
		ActorID: userID, Action: "auth.local.login", TargetType: "user", TargetID: userID, Outcome: outcome,
		Reason: reason, IP: c.ClientIP(), RequestID: middleware.RequestIDOf(c)}); err != nil {
		obs.Warn("enterprise audit write failed", "err", err)
	}
}

type refreshReq struct {
	RefreshToken string `json:"refresh_token"`
}

// Refresh exchanges a valid refresh token for a new token pair.
func (h *AuthHandler) Refresh(c *gin.Context) {
	var req refreshReq
	if err := c.ShouldBindJSON(&req); err != nil {
		badRequest(c, "invalid body")
		return
	}
	cl, err := h.tok.ParseRefreshClaims(req.RefreshToken)
	if err != nil {
		unauthorized(c, "invalid refresh token")
		return
	}
	if cl.SessionID == "" {
		// Pre-session token: upgrade it to a revocable session once, unless
		// the account has since become ineligible.
		if err := h.store.LegacyRefreshAllowed(c.Request.Context(), cl.UserID); err != nil {
			if errors.Is(err, store.ErrSessionInvalid) || errors.Is(err, store.ErrAccountInactive) {
				unauthorized(c, "invalid refresh token")
				return
			}
			serverError(c, err)
			return
		}
		pair, _, err := issueSession(c, h.store, h.tok, store.NewSessionInput{UserID: cl.UserID, AuthMethod: "legacy"})
		if err != nil {
			serverError(c, err)
			return
		}
		c.JSON(http.StatusOK, pair)
		return
	}
	rot, err := h.store.RotateAuthSession(c.Request.Context(), cl.SessionID, cl.TokenID)
	switch {
	case errors.Is(err, store.ErrRefreshReuse):
		h.tok.ForgetSession(cl.SessionID)
		obs.Warn("refresh token reuse detected; session revoked", "session", cl.SessionID)
		unauthorized(c, "invalid refresh token")
		return
	case errors.Is(err, store.ErrSessionInvalid), errors.Is(err, store.ErrAccountInactive):
		h.tok.ForgetSession(cl.SessionID)
		unauthorized(c, "invalid refresh token")
		return
	case err != nil:
		serverError(c, err)
		return
	}
	if rot.UserID != cl.UserID {
		unauthorized(c, "invalid refresh token")
		return
	}
	pair, err := h.tok.IssueSession(rot.UserID, auth.SessionSpec{SessionID: cl.SessionID, RefreshJTI: rot.NewJTI,
		RefreshTTL: time.Until(rot.ExpiresAt)})
	if err != nil {
		serverError(c, err)
		return
	}
	c.JSON(http.StatusOK, pair)
}

// Logout revokes the caller's own server-side session. Legacy tokens have no
// session; logout then only clears client state, which is all it ever did.
func (h *AuthHandler) Logout(c *gin.Context) {
	userID, _ := auth.UserID(c)
	sid := auth.SessionID(c)
	if sid != "" {
		if err := h.store.RevokeOwnSession(c.Request.Context(), userID, sid); err != nil && !errors.Is(err, store.ErrNotFound) {
			serverError(c, err)
			return
		}
		h.tok.ForgetSession(sid)
	}
	c.JSON(http.StatusOK, gin.H{"status": "signed_out"})
}

// PublicBusinesses lists businesses + owner names for the login picker (no auth).
func (h *AuthHandler) PublicBusinesses(c *gin.Context) {
	list, err := h.store.ListPublicBusinesses(c.Request.Context())
	if err != nil {
		serverError(c, err)
		return
	}
	c.JSON(http.StatusOK, gin.H{"businesses": list})
}

// Me returns the authenticated user (protected route).
func (h *AuthHandler) Me(c *gin.Context) {
	userID, ok := auth.UserID(c)
	if !ok {
		unauthorized(c, "unauthenticated")
		return
	}
	u, err := h.store.GetUserByID(c.Request.Context(), userID)
	if err != nil {
		serverError(c, err)
		return
	}
	c.JSON(http.StatusOK, gin.H{
		"id":           u.ID,
		"email":        u.Email,
		"username":     u.Username,
		"display_name": u.DisplayName,
		"account_type": u.AccountType,
	})
}

func (h *AuthHandler) issue(c *gin.Context, status int, u store.User, businessID *string) {
	pair, _, err := issueSession(c, h.store, h.tok, store.NewSessionInput{UserID: u.ID, BusinessID: businessID,
		AuthMethod: "local", TTL: h.sessionTTL(c, businessID)})
	if err != nil {
		serverError(c, err)
		return
	}
	c.JSON(status, gin.H{
		"user": gin.H{
			"id":           u.ID,
			"email":        u.Email,
			"username":     u.Username,
			"display_name": u.DisplayName,
			"account_type": u.AccountType,
		},
		"tokens":      pair,
		"auth_method": "local",
	})
}
