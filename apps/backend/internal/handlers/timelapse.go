package handlers

import (
	"errors"
	"net/http"
	"strings"
	"time"

	"ctracking/backend/internal/auth"
	"ctracking/backend/internal/obs"
	"ctracking/backend/internal/store"
	"ctracking/backend/internal/timelapse"

	"github.com/gin-gonic/gin"
)

// TimelapseHandler serves daily screenshot videos (docs/adr/0006). Access uses
// the same owner scope as the screenshots they are built from, and every
// playback start is written to media_audit_events.
type TimelapseHandler struct {
	store *store.Store
	svc   *timelapse.Service // nil when videos are disabled on this server
}

func NewTimelapseHandler(st *store.Store, svc *timelapse.Service) *TimelapseHandler {
	return &TimelapseHandler{store: st, svc: svc}
}

func (h *TimelapseHandler) owns(c *gin.Context) (ownerID, empID string, ok bool) {
	ownerID, _ = auth.UserID(c)
	empID = c.Param("id")
	owns, err := h.store.OwnsEmployee(c.Request.Context(), ownerID, empID)
	if err != nil {
		serverError(c, err)
		return "", "", false
	}
	if !owns {
		c.JSON(http.StatusForbidden, gin.H{"error": "not your employee"})
		return "", "", false
	}
	return ownerID, empID, true
}

// List returns an employee's daily videos overlapping [from, to).
func (h *TimelapseHandler) List(c *gin.Context) {
	ownerID, empID, ok := h.owns(c)
	if !ok {
		return
	}
	from := parseInt64(c.Query("from"), time.Now().Add(-7*24*time.Hour).Unix())
	to := parseInt64(c.Query("to"), time.Now().Unix()+1)
	list, err := h.store.TimelapsesReport(c.Request.Context(), empID, ownerID, from, to)
	if err != nil {
		serverError(c, err)
		return
	}
	tz := ""
	if h.svc != nil {
		tz = h.svc.Location().String()
	}
	c.JSON(http.StatusOK, gin.H{"timelapses": list, "enabled": h.svc.Enabled(), "time_zone": tz})
}

// Rebuild queues a fresh build of one employee-day.
func (h *TimelapseHandler) Rebuild(c *gin.Context) {
	ownerID, empID, ok := h.owns(c)
	if !ok {
		return
	}
	if !h.svc.Enabled() {
		c.JSON(http.StatusServiceUnavailable, gin.H{"error": "daily videos are not enabled on this server", "code": "timelapse_disabled"})
		return
	}
	var body struct {
		Day string `json:"day"`
	}
	if err := c.ShouldBindJSON(&body); err != nil || timelapse.ParseDay(body.Day) != nil {
		badRequest(c, "day must be YYYY-MM-DD")
		return
	}
	bizID, err := h.store.EmployeeBusinessForOwner(c.Request.Context(), ownerID, empID)
	if errors.Is(err, store.ErrNotFound) {
		c.JSON(http.StatusForbidden, gin.H{"error": "not your employee"})
		return
	}
	if err != nil {
		serverError(c, err)
		return
	}
	queued := h.svc.Enqueue(bizID, empID, body.Day)
	c.JSON(http.StatusAccepted, gin.H{"queued": queued, "day": body.Day})
}

// Video streams the MP4. http.ServeContent answers Range requests, so the
// browser can seek without downloading the whole day.
func (h *TimelapseHandler) Video(c *gin.Context) {
	ownerID, _ := auth.UserID(c)
	t, err := h.store.TimelapseForOwner(c.Request.Context(), ownerID, c.Param("tid"))
	if errors.Is(err, store.ErrNotFound) {
		c.JSON(http.StatusNotFound, gin.H{"error": "not found"})
		return
	}
	if err != nil {
		serverError(c, err)
		return
	}
	if h.svc == nil {
		c.JSON(http.StatusNotFound, gin.H{"error": "not found"})
		return
	}
	f, err := h.svc.Open(t)
	if errors.Is(err, timelapse.ErrRemote) {
		c.JSON(http.StatusConflict, gin.H{"error": "video is hosted by the storage provider", "code": "timelapse_remote"})
		return
	}
	if err != nil {
		c.JSON(http.StatusNotFound, gin.H{"error": "not found"})
		return
	}
	defer f.Close()
	fi, err := f.Stat()
	if err != nil {
		serverError(c, err)
		return
	}

	// One audit row per playback start, not per seek.
	if rng := c.GetHeader("Range"); rng == "" || strings.HasPrefix(rng, "bytes=0-") {
		if err := h.store.RecordMediaAudit(c.Request.Context(), store.MediaAuditEvent{
			BusinessID: t.BusinessID, ActorType: "user", ActorID: ownerID,
			Action: store.AuditTimelapseView, Outcome: store.OutcomeAllowed,
			Metadata: map[string]any{"timelapse_id": t.ID, "employee_id": t.UserID, "day": t.Day},
		}); err != nil {
			obs.Warn("timelapse: audit write failed", "err", err)
		}
	}

	c.Header("Cache-Control", "private, no-store")
	c.Header("Content-Type", "video/mp4")
	http.ServeContent(c.Writer, c.Request, t.Day+".mp4", fi.ModTime(), f)
}
