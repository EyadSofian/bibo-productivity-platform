package handlers

import (
	"errors"
	"math"
	"net/http"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"

	"ctracking/backend/internal/obs"

	"ctracking/backend/internal/auth"
	"ctracking/backend/internal/store"

	"github.com/gin-gonic/gin"
	"github.com/google/uuid"
)

type PresenceHandler struct {
	store *store.Store

	healthMu   sync.Mutex
	lastHealth map[string]healthLogState
}

// widgetStates are what a desktop may say about its bubble (widget.rs).
var widgetStates = []string{"shown", "shown_setup", "hidden", "company_off", "failed", "opening"}

type healthLogState struct {
	signature string
	at        time.Time
}

func NewPresenceHandler(s *store.Store) *PresenceHandler {
	return &PresenceHandler{store: s, lastHealth: map[string]healthLogState{}}
}

// captureHealth is the desktop agent's typed self-report about URL and video
// capture. It carries times, counters and closed slugs only: never a URL or a
// window title.
type captureHealth struct {
	AppVersion     string `json:"app_version"`
	URLReader      string `json:"url_reader"`
	URLsEnabled    bool   `json:"urls_enabled"`
	BrowserSeenAt  int64  `json:"browser_seen_at"`
	URLReadAt      int64  `json:"url_read_at"`
	URLVisits      int64  `json:"url_visits"`
	URLMiss        string `json:"url_miss"`
	VideoFailure   string `json:"video_failure"`
	VideoFailureAt int64  `json:"video_failure_at"`
	UpdateCheckAt  int64  `json:"update_check_at"`
	UpdateState    string `json:"update_state"`
	Widget         string `json:"widget"`
}

// healthSlug keeps a reported value to a short lowercase slug.
func healthSlug(value string) string {
	if len(value) > 64 {
		return "invalid"
	}
	for _, r := range value {
		if !(r >= 'a' && r <= 'z' || r >= '0' && r <= '9' || r == '_' || r == ':' || r == '.' || r == '-') {
			return "invalid"
		}
	}
	return value
}

// logCaptureHealth writes one line per device when its capture state changes,
// and at most every 15 minutes otherwise, so an operator can read from the
// server logs why a device records no websites or video.
func (h *PresenceHandler) logCaptureHealth(deviceID string, health *captureHealth) {
	if health == nil {
		return
	}
	now := time.Now()
	urlState := "never"
	if health.URLReadAt > 0 {
		if now.Unix()-health.URLReadAt <= 15*60 {
			urlState = "recent"
		} else {
			urlState = "stale"
		}
	}
	signature := strings.Join([]string{
		healthSlug(health.AppVersion), healthSlug(health.URLReader),
		strconv.FormatBool(health.URLsEnabled), urlState,
		healthSlug(health.URLMiss), healthSlug(health.VideoFailure),
		healthSlug(health.UpdateState),
	}, "|")
	h.healthMu.Lock()
	previous, seen := h.lastHealth[deviceID]
	due := !seen || previous.signature != signature || now.Sub(previous.at) >= 15*time.Minute
	if due {
		h.lastHealth[deviceID] = healthLogState{signature: signature, at: now}
	}
	h.healthMu.Unlock()
	if !due {
		return
	}
	obs.Info("device capture health",
		"device", deviceID,
		"app_version", healthSlug(health.AppVersion),
		"url_reader", healthSlug(health.URLReader),
		"urls_enabled", health.URLsEnabled,
		"url_state", urlState,
		"url_read_at", health.URLReadAt,
		"browser_seen_at", health.BrowserSeenAt,
		"url_visits", health.URLVisits,
		"url_miss", healthSlug(health.URLMiss),
		"video_failure", healthSlug(health.VideoFailure),
		"video_failure_at", health.VideoFailureAt,
		"update_state", healthSlug(health.UpdateState),
		"update_check_at", health.UpdateCheckAt,
	)
}

type presenceHeartbeatReq struct {
	DeviceID    string                  `json:"device_id"`
	BusinessID  *string                 `json:"business_id"`
	State       string                  `json:"state"`
	App         *string                 `json:"app"`
	WindowTitle *string                 `json:"window_title"`
	Since       int64                   `json:"since"`
	Resources   *store.ResourceSnapshot `json:"resources"`
	Health      *captureHealth          `json:"capture_health"`
}

// Heartbeat accepts a cheap 30-second presence signal from the signed-in
// employee's desktop app. It is intentionally separate from telemetry sync.
func (h *PresenceHandler) Heartbeat(c *gin.Context) {
	userID, _ := auth.UserID(c)
	var req presenceHeartbeatReq
	if err := c.ShouldBindJSON(&req); err != nil {
		badRequest(c, "invalid body")
		return
	}
	if _, err := uuid.Parse(req.DeviceID); err != nil {
		badRequest(c, "device_id must be a uuid")
		return
	}
	if req.State != "online" && req.State != "active" && req.State != "idle" {
		badRequest(c, "state must be online, active or idle")
		return
	}
	req.App = cleanPresenceText(req.App, 255)
	req.WindowTitle = cleanPresenceText(req.WindowTitle, 1000)
	if req.State == "online" {
		req.App = nil
		req.WindowTitle = nil
	}
	if !validResourceSnapshot(req.Resources) {
		badRequest(c, "invalid resource snapshot")
		return
	}
	if req.Since <= 0 || req.Since > time.Now().Unix()+60 {
		req.Since = time.Now().Unix()
	}

	businessID, err := h.store.ResolveBusinessForUser(c.Request.Context(), userID, req.BusinessID)
	switch {
	case errors.Is(err, store.ErrNotFound), errors.Is(err, store.ErrForbidden):
		c.JSON(http.StatusForbidden, gin.H{"error": "not a member of that business"})
		return
	case errors.Is(err, store.ErrAmbiguousBusiness):
		badRequest(c, "multiple businesses: specify business_id")
		return
	case err != nil:
		serverError(c, err)
		return
	}

	enabled, err := h.store.UpdatePresence(
		c.Request.Context(), userID, businessID, req.DeviceID,
		req.State, req.App, req.WindowTitle, req.Since, req.Resources,
	)
	if errors.Is(err, store.ErrForbidden) {
		c.JSON(http.StatusForbidden, gin.H{"error": "device belongs to another account"})
		return
	}
	if err != nil {
		serverError(c, err)
		return
	}
	h.logCaptureHealth(req.DeviceID, req.Health)
	if req.Health != nil && slices.Contains(widgetStates, req.Health.Widget) {
		if err := h.store.SetWidgetState(c.Request.Context(), userID, req.DeviceID, req.Health.Widget); err != nil {
			obs.Warn("presence: widget state not saved", "err", err)
		}
	}
	captureRequested, err := h.store.ConsumeLiveCaptureRequest(
		c.Request.Context(), userID, businessID, req.DeviceID,
	)
	if err != nil {
		serverError(c, err)
		return
	}
	c.JSON(http.StatusOK, gin.H{
		"status": "ok", "monitoring_enabled": enabled,
		"capture_requested": captureRequested,
	})
}

func validResourceSnapshot(value *store.ResourceSnapshot) bool {
	if value == nil {
		return true
	}
	cpu := float64(value.CPUPct)
	return !math.IsNaN(cpu) && !math.IsInf(cpu, 0) && cpu >= 0 && cpu <= 100 &&
		value.MemoryUsedBytes >= 0 && value.MemoryTotalBytes >= value.MemoryUsedBytes &&
		value.DiskUsedBytes >= 0 && value.DiskTotalBytes >= value.DiskUsedBytes &&
		value.NetworkRxBPS >= 0 && value.NetworkTxBPS >= 0
}

// Employee returns the freshest presence for an employee owned by the caller.
func (h *PresenceHandler) Employee(c *gin.Context) {
	ownerID, _ := auth.UserID(c)
	presence, err := h.store.PresenceForOwner(c.Request.Context(), ownerID, c.Param("id"))
	if errors.Is(err, store.ErrForbidden) {
		c.JSON(http.StatusForbidden, gin.H{"error": "not your employee"})
		return
	}
	if err != nil {
		serverError(c, err)
		return
	}
	c.JSON(http.StatusOK, gin.H{"presence": presence})
}

func cleanPresenceText(value *string, max int) *string {
	if value == nil {
		return nil
	}
	clean := strings.TrimSpace(*value)
	if clean == "" {
		return nil
	}
	runes := []rune(clean)
	if len(runes) > max {
		clean = string(runes[:max])
	}
	return &clean
}
