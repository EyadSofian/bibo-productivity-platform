package handlers

import (
	"errors"
	"net/http"
	"strings"
	"time"

	"ctracking/backend/internal/enterprise"
	"ctracking/backend/internal/store"

	"github.com/gin-gonic/gin"
)

type enrollReq struct {
	EnrollmentToken string `json:"enrollment_token"`
	DeviceID        string `json:"device_id"`
	Hostname        string `json:"hostname"`
	OS              string `json:"os"`
	AgentVersion    string `json:"agent_version"`
}

// Enroll is POST /v1/enrollment/enroll. It consumes one use of an enrollment
// token and returns a device secret exactly once. The device secret proves
// only that this machine is enrolled; it never identifies an employee.
func (h *EnterpriseHandler) Enroll(c *gin.Context) {
	var req enrollReq
	if err := c.ShouldBindJSON(&req); err != nil {
		entError(c, http.StatusBadRequest, "INVALID_REQUEST", "invalid body", false)
		return
	}
	if !enterprise.HasPrefix(req.EnrollmentToken, enterprise.PrefixEnrollment) || !validID(req.DeviceID) {
		entError(c, http.StatusUnauthorized, "ENROLLMENT_INVALID", "The enrollment credential is invalid, expired or already used.", false)
		return
	}
	secret, secretHash, _, err := enterprise.NewToken(enterprise.PrefixDevice)
	if err != nil {
		serverError(c, err)
		return
	}
	res, err := h.store.EnrollDevice(c.Request.Context(), store.EnrollInput{
		TokenHash: enterprise.HashToken(req.EnrollmentToken), DeviceID: req.DeviceID,
		Hostname: strings.TrimSpace(req.Hostname), OS: strings.TrimSpace(req.OS),
		AgentVersion: strings.TrimSpace(req.AgentVersion), SecretHash: secretHash,
	})
	switch {
	case errors.Is(err, store.ErrEnrollmentInvalid):
		entError(c, http.StatusUnauthorized, "ENROLLMENT_INVALID", "The enrollment credential is invalid, expired or already used.", false)
		return
	case errors.Is(err, store.ErrDeviceElsewhere):
		entError(c, http.StatusConflict, "DEVICE_ENROLLED_ELSEWHERE", "This computer is enrolled with another organization. That organization must revoke it first.", false)
		return
	case err != nil:
		serverError(c, err)
		return
	}
	action := "device.enrolled"
	if res.ReEnrolled {
		action = "device.reenrolled"
	}
	h.audit(c, res.BusinessID, "device", req.DeviceID, action, "device", req.DeviceID, "success", "", map[string]any{
		"enrollment_id": res.EnrollmentID, "token_id": res.TokenID, "hostname": truncateStr(req.Hostname, 128)})
	set, _ := h.store.GetAuthSettings(c.Request.Context(), res.BusinessID)
	c.Header("Cache-Control", "no-store")
	c.JSON(http.StatusCreated, gin.H{
		"enrollment_id":      res.EnrollmentID,
		"organization_id":    res.BusinessID,
		"device_id":          req.DeviceID,
		"device_secret":      secret,
		"deployment_channel": res.Channel,
		"auth_mode":          set.AuthMode,
		"enrollment_policy":  set.EnrollmentPolicy,
	})
}

type deviceStatusReq struct {
	DeviceID     string `json:"device_id"`
	DeviceSecret string `json:"device_secret"`
}

// DeviceStatus is POST /v1/enrollment/status: an enrolled agent learns whether
// it is still enrolled (e.g. to show "revoked by your administrator").
func (h *EnterpriseHandler) DeviceStatus(c *gin.Context) {
	var req deviceStatusReq
	if err := c.ShouldBindJSON(&req); err != nil || !validID(req.DeviceID) || !enterprise.HasPrefix(req.DeviceSecret, enterprise.PrefixDevice) {
		entError(c, http.StatusUnauthorized, "DEVICE_NOT_ENROLLED", "device not enrolled", false)
		return
	}
	biz, status, err := h.store.DeviceStatusByCredential(c.Request.Context(), req.DeviceID, enterprise.HashToken(req.DeviceSecret))
	if errors.Is(err, store.ErrDeviceUnenrolled) {
		entError(c, http.StatusUnauthorized, "DEVICE_NOT_ENROLLED", "device not enrolled", false)
		return
	}
	if err != nil {
		serverError(c, err)
		return
	}
	set, _ := h.store.GetAuthSettings(c.Request.Context(), biz)
	c.JSON(http.StatusOK, gin.H{"organization_id": biz, "status": status, "auth_mode": set.AuthMode,
		"enrollment_policy": set.EnrollmentPolicy, "offline_grace_hours": set.OfflineGraceHours})
}

const ctxConnector = "enterprise_connector"

// ConnectorAuth authenticates a directory connector by its bearer token.
func (h *EnterpriseHandler) ConnectorAuth() gin.HandlerFunc {
	return func(c *gin.Context) {
		token, ok := strings.CutPrefix(c.GetHeader("Authorization"), "Bearer ")
		if !ok || !enterprise.HasPrefix(token, enterprise.PrefixConnector) {
			entError(c, http.StatusUnauthorized, "CONNECTOR_UNAUTHORIZED", "invalid connector credential", false)
			return
		}
		cn, err := h.store.ConnectorByTokenHash(c.Request.Context(), enterprise.HashToken(token))
		if errors.Is(err, store.ErrNotFound) {
			entError(c, http.StatusUnauthorized, "CONNECTOR_UNAUTHORIZED", "invalid connector credential", false)
			return
		}
		if err != nil {
			serverError(c, err)
			c.Abort()
			return
		}
		c.Set(ctxConnector, cn)
		c.Next()
	}
}

type connectorPollReq struct {
	Version   string `json:"version"`
	Hostname  string `json:"hostname"`
	LastError string `json:"last_error"`
}

// ConnectorPoll is POST /v1/connector/poll: a long poll returning the next job
// (200) or nothing (204) after up to 25 s.
func (h *EnterpriseHandler) ConnectorPoll(c *gin.Context) {
	cn := c.MustGet(ctxConnector).(store.Connector)
	var req connectorPollReq
	_ = c.ShouldBindJSON(&req)
	wasOffline := !h.svc.Hub().Online(cn.ID)
	if err := h.store.TouchConnector(c.Request.Context(), cn.ID, req.Version, req.Hostname, req.LastError); err != nil {
		serverError(c, err)
		return
	}
	if wasOffline {
		h.audit(c, cn.BusinessID, "connector", cn.ID, "connector.connected", "connector", cn.ID, "success", "",
			map[string]any{"version": truncateStr(req.Version, 64), "hostname": truncateStr(req.Hostname, 128)})
	}
	job := h.svc.Hub().Poll(c.Request.Context(), cn.ID, 25*time.Second)
	if job == nil {
		c.Status(http.StatusNoContent)
		return
	}
	c.Header("Cache-Control", "no-store")
	c.JSON(http.StatusOK, gin.H{"job": job})
}

// ConnectorResult is POST /v1/connector/jobs/:job_id/result.
func (h *EnterpriseHandler) ConnectorResult(c *gin.Context) {
	cn := c.MustGet(ctxConnector).(store.Connector)
	var res enterprise.ConnectorResult
	if err := c.ShouldBindJSON(&res); err != nil {
		entError(c, http.StatusBadRequest, "INVALID_REQUEST", "invalid body", false)
		return
	}
	if !h.svc.Hub().Complete(cn.ID, c.Param("job_id"), res) {
		// Unknown, expired, or another connector's job: indistinguishable.
		entError(c, http.StatusNotFound, "NOT_FOUND", "job not found", false)
		return
	}
	c.JSON(http.StatusOK, gin.H{"status": "accepted"})
}
