package handlers

import (
	"errors"
	"fmt"
	"math"
	"net/http"
	"strings"

	"ctracking/backend/internal/auth"
	"ctracking/backend/internal/obs"
	"ctracking/backend/internal/store"

	"github.com/gin-gonic/gin"
	"github.com/google/uuid"
)

// maxBatch caps how many rows of each kind a single sync request may carry.
const maxBatch = 1000

// cleanText removes what Postgres text cannot hold: NUL bytes and invalid UTF-8.
// Some Windows apps put a NUL in their window title; rejecting it would fail the
// whole batch, and the agent would resend that batch forever (ticket 180).
func cleanText(v string) string {
	return strings.ReplaceAll(strings.ToValidUTF8(v, ""), "\x00", "")
}

// cleanRequired is cleanText for a column that must not be empty: a value made
// only of unstorable bytes becomes "unknown", while a missing one stays empty
// and is rejected by the caller.
func cleanRequired(v string) string {
	if out := cleanText(v); out != "" || v == "" {
		return out
	}
	return "unknown"
}

func cleanOptional(v *string) *string {
	if v == nil {
		return nil
	}
	out := cleanText(*v)
	return &out
}

// clean makes every free-text field of the batch storable.
func (r *syncBatchReq) clean() {
	r.DeviceLabel = cleanOptional(r.DeviceLabel)
	r.DeviceOS = cleanOptional(r.DeviceOS)
	r.AgentVersion = cleanOptional(r.AgentVersion)
	for i := range r.Activity {
		a := &r.Activity[i]
		a.AppName, a.WindowTitle = cleanRequired(a.AppName), cleanOptional(a.WindowTitle)
	}
	for i := range r.Browser {
		b := &r.Browser[i]
		b.URL, b.PageTitle, b.Browser = cleanRequired(b.URL), cleanOptional(b.PageTitle), cleanOptional(b.Browser)
	}
	for i := range r.DisplaySamples {
		d := &r.DisplaySamples[i]
		d.AppName, d.WindowTitle = cleanRequired(d.AppName), cleanOptional(d.WindowTitle)
	}
	for i := range r.BackgroundSamples {
		r.BackgroundSamples[i].Process = cleanRequired(r.BackgroundSamples[i].Process)
	}
}

// SyncHandler ingests batched activity/keystroke/browser rows from the desktop.
type SyncHandler struct {
	store *store.Store
}

// NewSyncHandler wires the sync handler.
func NewSyncHandler(s *store.Store) *SyncHandler {
	return &SyncHandler{store: s}
}

type activityIn struct {
	ClientUUID  string  `json:"client_uuid"`
	Ts          int64   `json:"ts"`
	AppName     string  `json:"app_name"`
	WindowTitle *string `json:"window_title"`
	Pid         *int    `json:"pid"`
	DurationS   int     `json:"duration_s"`
	UpdatedAt   int64   `json:"updated_at"`
}

type keystrokeIn struct {
	ClientUUID string `json:"client_uuid"`
	TsBucket   int64  `json:"ts_bucket"`
	Count      int    `json:"count"`
	// Absent from agents that predate mouse counting; zero is then correct.
	Clicks    int   `json:"clicks"`
	Scrolls   int   `json:"scrolls"`
	MousePx   int64 `json:"mouse_px"`
	UpdatedAt int64 `json:"updated_at"`
}

type browserIn struct {
	ClientUUID string  `json:"client_uuid"`
	Ts         int64   `json:"ts"`
	URL        string  `json:"url"`
	PageTitle  *string `json:"page_title"`
	Browser    *string `json:"browser"`
	DurationS  int     `json:"duration_s"`
	UpdatedAt  int64   `json:"updated_at"`
}

type osStateIn struct {
	ClientUUID string `json:"client_uuid"`
	State      string `json:"state"`
	Ts         int64  `json:"ts"`
	DurationS  int    `json:"duration_s"`
	UpdatedAt  int64  `json:"updated_at"`
}

// displayIn is one display-context stretch (ticket 166): the topmost window of
// one monitor. Absent from agents that predate it.
type displayIn struct {
	ClientUUID   string  `json:"client_uuid"`
	Ts           int64   `json:"ts"`
	DurationS    int     `json:"duration_s"`
	DisplayIndex int     `json:"display_index"`
	IsPrimary    bool    `json:"is_primary"`
	AppName      string  `json:"app_name"`
	WindowTitle  *string `json:"window_title"`
	UpdatedAt    int64   `json:"updated_at"`
}

// backgroundIn is one background-work stretch (ticket 168): a known work process
// that used the CPU. Absent from agents that predate it.
type backgroundIn struct {
	ClientUUID string  `json:"client_uuid"`
	Ts         int64   `json:"ts"`
	DurationS  int     `json:"duration_s"`
	Kind       string  `json:"kind"`
	Process    string  `json:"process"`
	CPUPct     float64 `json:"cpu_pct"`
	UpdatedAt  int64   `json:"updated_at"`
}

// validBackgroundKinds mirrors the CHECK constraint on background_samples.kind.
var validBackgroundKinds = map[string]bool{"ai_agent": true, "dev": true, "render": true, "call": true, "voice": true}

// maxProcessName bounds the normalized process name ("Claude Code", "Zoom call").
const maxProcessName = 80

// maxDisplayIndex bounds display_index (a smallint column); no desk has more.
const maxDisplayIndex = 32

// validOsStates mirrors the CHECK constraint on os_states.state. Validating here
// turns a bad agent build into a 400 naming the field, rather than a 500 from the
// database halfway through a batch.
var validOsStates = map[string]bool{"active": true, "idle": true, "suspended": true}

type syncBatchReq struct {
	DeviceID     string        `json:"device_id"`
	DeviceLabel  *string       `json:"device_label"`
	DeviceOS     *string       `json:"device_os"`
	AgentVersion *string       `json:"agent_version"`
	BusinessID   *string       `json:"business_id"`
	Activity     []activityIn  `json:"activity"`
	Keystrokes   []keystrokeIn `json:"keystrokes"`
	Browser      []browserIn   `json:"browser"`
	// Absent from older agents; an empty timeline is not an error.
	OsStates []osStateIn `json:"os_states"`
	// Absent from older agents (ticket 166).
	DisplaySamples []displayIn `json:"display_samples"`
	// Absent from older agents (ticket 168).
	BackgroundSamples []backgroundIn `json:"background_samples"`
}

// Batch validates and idempotently upserts a sync batch, returning the accepted
// client_uuids per kind so the desktop can mark exactly those rows synced.
func (h *SyncHandler) Batch(c *gin.Context) {
	userID, _ := auth.UserID(c)

	var req syncBatchReq
	if err := c.ShouldBindJSON(&req); err != nil {
		badRequest(c, "invalid body")
		return
	}
	if _, err := uuid.Parse(req.DeviceID); err != nil {
		badRequest(c, "device_id must be a uuid")
		return
	}
	if len(req.Activity) > maxBatch || len(req.Keystrokes) > maxBatch ||
		len(req.Browser) > maxBatch || len(req.OsStates) > maxBatch ||
		len(req.DisplaySamples) > maxBatch || len(req.BackgroundSamples) > maxBatch {
		badRequest(c, fmt.Sprintf("batch too large (max %d per kind)", maxBatch))
		return
	}

	req.clean()

	act := make([]store.ActivityRow, 0, len(req.Activity))
	keys := make([]store.KeystrokeRow, 0, len(req.Keystrokes))
	brs := make([]store.BrowserRow, 0, len(req.Browser))
	accAct := make([]string, 0, len(req.Activity))
	accKeys := make([]string, 0, len(req.Keystrokes))
	accBrowser := make([]string, 0, len(req.Browser))

	for i, a := range req.Activity {
		if err := validUUID(a.ClientUUID); err != nil {
			badRequest(c, fmt.Sprintf("activity[%d]: %v", i, err))
			return
		}
		if a.AppName == "" {
			badRequest(c, fmt.Sprintf("activity[%d]: app_name required", i))
			return
		}
		act = append(act, store.ActivityRow{
			ClientUUID: a.ClientUUID, Ts: a.Ts, AppName: a.AppName, WindowTitle: a.WindowTitle,
			Pid: a.Pid, DurationS: a.DurationS, ClientUpdatedAt: a.UpdatedAt,
		})
		accAct = append(accAct, a.ClientUUID)
	}
	for i, k := range req.Keystrokes {
		if err := validUUID(k.ClientUUID); err != nil {
			badRequest(c, fmt.Sprintf("keystrokes[%d]: %v", i, err))
			return
		}
		if k.Count < 0 || k.Clicks < 0 || k.Scrolls < 0 || k.MousePx < 0 {
			badRequest(c, fmt.Sprintf("keystrokes[%d]: counts must not be negative", i))
			return
		}
		keys = append(keys, store.KeystrokeRow{
			ClientUUID: k.ClientUUID, TsBucket: k.TsBucket, Count: k.Count,
			Clicks: k.Clicks, Scrolls: k.Scrolls, MousePx: k.MousePx, ClientUpdatedAt: k.UpdatedAt,
		})
		accKeys = append(accKeys, k.ClientUUID)
	}
	for i, b := range req.Browser {
		if err := validUUID(b.ClientUUID); err != nil {
			badRequest(c, fmt.Sprintf("browser[%d]: %v", i, err))
			return
		}
		if b.URL == "" {
			badRequest(c, fmt.Sprintf("browser[%d]: url required", i))
			return
		}
		brs = append(brs, store.BrowserRow{
			ClientUUID: b.ClientUUID, Ts: b.Ts, URL: b.URL, PageTitle: b.PageTitle,
			Browser: b.Browser, DurationS: b.DurationS, ClientUpdatedAt: b.UpdatedAt,
		})
		accBrowser = append(accBrowser, b.ClientUUID)
	}

	states := make([]store.OsStateRow, 0, len(req.OsStates))
	accStates := make([]string, 0, len(req.OsStates))
	for i, st := range req.OsStates {
		if err := validUUID(st.ClientUUID); err != nil {
			badRequest(c, fmt.Sprintf("os_states[%d]: %v", i, err))
			return
		}
		if !validOsStates[st.State] {
			badRequest(c, fmt.Sprintf("os_states[%d]: unknown state %q", i, st.State))
			return
		}
		// The table requires a positive duration; a zero-length interval carries
		// no information and would only be rejected by the CHECK constraint.
		if st.DurationS <= 0 {
			badRequest(c, fmt.Sprintf("os_states[%d]: duration_s must be positive", i))
			return
		}
		states = append(states, store.OsStateRow{
			ClientUUID: st.ClientUUID, State: st.State, Ts: st.Ts,
			DurationS: st.DurationS, ClientUpdatedAt: st.UpdatedAt,
		})
		accStates = append(accStates, st.ClientUUID)
	}

	displays := make([]store.DisplayRow, 0, len(req.DisplaySamples))
	accDisplays := make([]string, 0, len(req.DisplaySamples))
	for i, d := range req.DisplaySamples {
		if err := validUUID(d.ClientUUID); err != nil {
			badRequest(c, fmt.Sprintf("display_samples[%d]: %v", i, err))
			return
		}
		if d.AppName == "" {
			badRequest(c, fmt.Sprintf("display_samples[%d]: app_name required", i))
			return
		}
		if d.DurationS <= 0 {
			badRequest(c, fmt.Sprintf("display_samples[%d]: duration_s must be positive", i))
			return
		}
		if d.DisplayIndex < 0 || d.DisplayIndex > maxDisplayIndex {
			badRequest(c, fmt.Sprintf("display_samples[%d]: display_index out of range", i))
			return
		}
		displays = append(displays, store.DisplayRow{
			ClientUUID: d.ClientUUID, Ts: d.Ts, DurationS: d.DurationS, DisplayIndex: d.DisplayIndex,
			IsPrimary: d.IsPrimary, AppName: d.AppName, WindowTitle: d.WindowTitle, ClientUpdatedAt: d.UpdatedAt,
		})
		accDisplays = append(accDisplays, d.ClientUUID)
	}

	background := make([]store.BackgroundRow, 0, len(req.BackgroundSamples))
	accBackground := make([]string, 0, len(req.BackgroundSamples))
	for i, b := range req.BackgroundSamples {
		if err := validUUID(b.ClientUUID); err != nil {
			badRequest(c, fmt.Sprintf("background_samples[%d]: %v", i, err))
			return
		}
		if !validBackgroundKinds[b.Kind] {
			badRequest(c, fmt.Sprintf("background_samples[%d]: unknown kind %q", i, b.Kind))
			return
		}
		if b.Process == "" || len(b.Process) > maxProcessName {
			badRequest(c, fmt.Sprintf("background_samples[%d]: process must be 1-%d bytes", i, maxProcessName))
			return
		}
		if b.DurationS <= 0 {
			badRequest(c, fmt.Sprintf("background_samples[%d]: duration_s must be positive", i))
			return
		}
		if b.CPUPct < 0 || math.IsNaN(b.CPUPct) || math.IsInf(b.CPUPct, 0) {
			badRequest(c, fmt.Sprintf("background_samples[%d]: cpu_pct must be a non-negative number", i))
			return
		}
		background = append(background, store.BackgroundRow{
			ClientUUID: b.ClientUUID, Ts: b.Ts, DurationS: b.DurationS, Kind: b.Kind,
			Process: b.Process, CPUPct: b.CPUPct, ClientUpdatedAt: b.UpdatedAt,
		})
		accBackground = append(accBackground, b.ClientUUID)
	}

	businessID, err := h.store.ResolveBusinessForUser(c.Request.Context(), userID, req.BusinessID)
	switch {
	case errors.Is(err, store.ErrNotFound):
		c.JSON(http.StatusForbidden, gin.H{"error": "user belongs to no business"})
		return
	case errors.Is(err, store.ErrForbidden):
		c.JSON(http.StatusForbidden, gin.H{"error": "not a member of that business"})
		return
	case errors.Is(err, store.ErrAmbiguousBusiness):
		badRequest(c, "multiple businesses: specify business_id")
		return
	case err != nil:
		serverError(c, err)
		return
	}

	for name, value := range map[string]*string{
		"device_label":  req.DeviceLabel,
		"device_os":     req.DeviceOS,
		"agent_version": req.AgentVersion,
	} {
		if value != nil && len(*value) > 255 {
			badRequest(c, name+" is too long")
			return
		}
	}

	res, err := h.store.SyncBatchWith(c.Request.Context(), userID, businessID, req.DeviceID,
		req.DeviceLabel, req.DeviceOS, req.AgentVersion, act, keys, brs, states,
		store.SyncExtras{Displays: displays, Background: background})
	if err != nil {
		// Names the device: the agent retries the same batch, so one that keeps
		// failing means an employee who looks inactive.
		obs.Error("sync batch failed", "user", userID, "device", req.DeviceID, "err", err)
		serverError(c, err)
		return
	}

	if res.MonitoringEnabled {
		obs.Info("sync batch accepted",
			"user", userID, "device", req.DeviceID,
			"activity", len(accAct), "keystrokes", len(accKeys), "browser", len(accBrowser),
			"os_states", len(accStates), "display_samples", len(accDisplays),
			"background_samples", len(accBackground))
	} else {
		// The device is registered and alive, but an owner has turned its
		// monitoring off, so the data was discarded. We still return the
		// client_uuids as accepted: the agent must mark them synced or it will
		// resend the same rows forever against a device that will keep dropping
		// them. monitoring_enabled:false tells a cooperating agent to stop
		// capturing; enforcement does not depend on it doing so.
		obs.Info("sync batch dropped — monitoring disabled",
			"user", userID, "device", req.DeviceID, "dropped", res.Dropped)
	}

	c.JSON(http.StatusOK, gin.H{
		"accepted": gin.H{
			"activity":   accAct,
			"keystrokes": accKeys,
			"browser":    accBrowser,
			"os_states":  accStates,
			// Ticket 166; older agents ignore the extra key.
			"display_samples": accDisplays,
			// Ticket 168; older agents ignore the extra key.
			"background_samples": accBackground,
		},
		"monitoring_enabled": res.MonitoringEnabled,
	})
}

func validUUID(s string) error {
	if _, err := uuid.Parse(s); err != nil {
		return errors.New("client_uuid must be a uuid")
	}
	return nil
}
