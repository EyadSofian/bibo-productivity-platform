package handlers

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"slices"
	"strings"
	"time"
	"unicode/utf8"

	"ctracking/backend/internal/auth"
	"ctracking/backend/internal/live"
	"ctracking/backend/internal/obs"
	"ctracking/backend/internal/qodo"
	"ctracking/backend/internal/store"

	"github.com/gin-gonic/gin"
	"github.com/google/uuid"
)

const (
	maxMessageChars = 1000
	maxWidgetTasks  = 200
	maxWidgetWork   = 3
)

// WidgetHandler serves the desktop widget: one read for everything it shows
// (GET /v1/me/widget), and messages from the owner to employees.
type WidgetHandler struct {
	store    *store.Store
	commands *live.CommandBus
	qodo     *qodo.Client // nil when not linked
}

func NewWidgetHandler(s *store.Store, bus *live.CommandBus, q *qodo.Client) *WidgetHandler {
	return &WidgetHandler{store: s, commands: bus, qodo: q}
}

// widgetTask is an open task from either system.
type widgetTask struct {
	ID       string  `json:"id"`
	Source   string  `json:"source"` // "qodo" | "bibo"
	Title    string  `json:"title"`
	DueDate  *string `json:"due_date"`
	Overdue  bool    `json:"overdue"`
	DueToday bool    `json:"due_today"`
	Running  bool    `json:"running"`
	URL      string  `json:"url,omitempty"`

	TrackedSeconds int64 `json:"tracked_seconds"`
}

type widgetWork struct {
	Title   string `json:"title"`
	Minutes int    `json:"minutes"`
}

// Feed answers GET /v1/me/widget?from=&to=&lang= — only ever about the caller.
// from/to bound today on the person's own clock.
func (h *WidgetHandler) Feed(c *gin.Context) {
	from, to, ok := boundedWindow(c, maxRosterWindow)
	if !ok {
		return
	}
	ctx := c.Request.Context()
	userID, _ := auth.UserID(c)
	businessID, err := h.store.ResolveBusinessForUser(ctx, userID, nil)
	if errors.Is(err, store.ErrNotFound) || errors.Is(err, store.ErrAmbiguousBusiness) {
		c.JSON(http.StatusOK, gin.H{"managed": false})
		return
	}
	if err != nil {
		serverError(c, err)
		return
	}
	policy, err := h.store.WidgetPolicyFor(ctx, businessID)
	if err != nil {
		serverError(c, err)
		return
	}
	messages, err := h.store.MessagesFor(ctx, userID, businessID)
	if err != nil {
		serverError(c, err)
		return
	}
	tasks, err := h.ownTasks(ctx, userID, time.Unix(from+24*3600, 0))
	if err != nil {
		serverError(c, err)
		return
	}
	linked, qodoState := h.qodoTasks(ctx, userID, businessID)
	tasks = append(tasks, linked...)
	slices.SortStableFunc(tasks, func(a, b widgetTask) int { return urgency(a) - urgency(b) })
	total, overdue := len(tasks), 0
	for _, t := range tasks {
		if t.Overdue {
			overdue++
		}
	}
	leads, err := h.store.LeadsFor(ctx, userID, businessID)
	if err != nil {
		serverError(c, err)
		return
	}
	profile, hr, err := h.store.OwnHR(ctx, userID, businessID)
	if err != nil {
		// Attendance is an extra: without it the rest still shows.
		obs.Error("widget: attendance lookup failed", "err", err)
		profile, hr = nil, nil
	}
	if !slices.Contains(policy.Sections, "attendance") {
		hr = nil
	} else {
		hr = h.withFingerprints(ctx, userID, businessID, hr)
	}
	sent, err := h.store.OwnReplies(ctx, userID, businessID)
	if err != nil {
		serverError(c, err)
		return
	}
	lang := "en"
	if c.Query("lang") == "ar" {
		lang = "ar"
	}
	work, day, err := h.work(ctx, userID, from, to, lang)
	if err != nil {
		serverError(c, err)
		return
	}
	c.JSON(http.StatusOK, gin.H{
		"managed":  true,
		"settings": policy,
		"messages": messages,
		"tasks":    tasks[:min(total, maxWidgetTasks)],
		"task_counts": gin.H{
			"open": total, "overdue": overdue,
		},
		"qodo": qodoState,
		"work": gin.H{"day": day, "items": work},
		// null for everyone the lead distribution system does not hand leads to.
		"leads": leads,
		// null for someone Odoo does not know. Only ever about the caller.
		"profile": profile,
		"hr":      hr,
		"sent":    sent,
	})
}

func urgency(t widgetTask) int {
	switch {
	case t.Running:
		return 0
	case t.Overdue:
		return 1
	case t.DueToday:
		return 2
	case t.DueDate != nil:
		return 3
	}
	return 4
}

// ownTasks are the tasks the owner assigned in BiBo itself. dayEnd is midnight on
// the person's own clock.
func (h *WidgetHandler) ownTasks(ctx context.Context, userID string, dayEnd time.Time) ([]widgetTask, error) {
	mine, err := h.store.ListTasksForEmployee(ctx, userID)
	if err != nil {
		return nil, err
	}
	out := []widgetTask{}
	now := time.Now()
	for _, t := range mine {
		if t.Status == "completed" || t.Status == "cancelled" {
			continue
		}
		item := widgetTask{ID: t.ID, Source: "bibo", Title: t.Title, Running: t.Status == "in_progress", TrackedSeconds: t.TrackedSeconds}
		if t.DueAt != nil {
			due := t.DueAt.Format(time.RFC3339)
			item.DueDate = &due
			item.Overdue = t.DueAt.Before(now)
			item.DueToday = !item.Overdue && t.DueAt.Before(dayEnd)
		}
		out = append(out, item)
	}
	return out, nil
}

// qodoTasks are the person's open Qodo tasks that still need them (not the ones
// waiting for a reviewer), and the state of the link: off | ok | no_account |
// unavailable. A Qodo problem never fails the feed.
func (h *WidgetHandler) qodoTasks(ctx context.Context, userID, businessID string) ([]widgetTask, string) {
	if h.qodo == nil || h.qodo.BusinessID != businessID {
		return nil, "off"
	}
	emails, err := h.store.WorkEmails(ctx, userID, businessID)
	if err != nil && !errors.Is(err, store.ErrNotFound) {
		obs.Error("widget: work e-mail lookup failed", "err", err)
		return nil, "unavailable"
	}
	for _, email := range emails {
		tasks, err := h.qodo.OpenTasks(ctx, email)
		if errors.Is(err, qodo.ErrNoAccount) {
			continue
		}
		if err != nil {
			obs.Warn("widget: Qodo tasks unavailable", "err", err)
			return nil, "unavailable"
		}
		out := []widgetTask{}
		for _, t := range tasks {
			if t.State == "submitted" || t.State == "signed_off" {
				continue
			}
			out = append(out, widgetTask{ID: t.ID, Source: "qodo", Title: t.Title, DueDate: t.DueDate, Overdue: t.Overdue, DueToday: t.DueToday, URL: t.URL})
		}
		return out, "ok"
	}
	return nil, "no_account"
}

// withFingerprints puts the days Qodo has from the fingerprint devices in place of
// Odoo's, which holds almost no punches. Without them the record stays as it was.
func (h *WidgetHandler) withFingerprints(ctx context.Context, userID, businessID string, hr json.RawMessage) json.RawMessage {
	if h.qodo == nil || h.qodo.BusinessID != businessID {
		return hr
	}
	emails, err := h.store.WorkEmails(ctx, userID, businessID)
	if err != nil {
		if !errors.Is(err, store.ErrNotFound) {
			obs.Error("widget: work e-mail lookup failed", "err", err)
		}
		return hr
	}
	for _, email := range emails {
		days, err := h.qodo.Attendance(ctx, email)
		if errors.Is(err, qodo.ErrNoAccount) || errors.Is(err, qodo.ErrNoRecord) {
			continue
		}
		if err != nil {
			obs.Warn("widget: Qodo attendance unavailable", "err", err)
			return hr
		}
		merged := map[string]any{}
		if len(hr) > 0 {
			if err := json.Unmarshal(hr, &merged); err != nil {
				obs.Error("widget: stored attendance is not an object", "err", err)
				merged = map[string]any{}
			}
		}
		if merged == nil {
			merged = map[string]any{}
		}
		merged["attendance"] = days
		out, err := json.Marshal(merged)
		if err != nil {
			return hr
		}
		return out
	}
	return hr
}

// work is the AI layer's list of what the person worked on: today, or the day
// before while today has not been analysed yet. It goes through OwnWork, which
// carries no score, verdict or concern.
func (h *WidgetHandler) work(ctx context.Context, userID string, from, to int64, lang string) ([]widgetWork, string, error) {
	day := "today"
	items, built, err := h.store.OwnWork(ctx, userID, from, to, lang)
	if err == nil && built == nil {
		day = "yesterday"
		items, built, err = h.store.OwnWork(ctx, userID, from-24*3600, from, lang)
	}
	if err != nil {
		return nil, "", err
	}
	if built == nil {
		return []widgetWork{}, "", nil
	}
	slices.SortStableFunc(items, func(a, b store.WorkItem) int { return b.Minutes - a.Minutes })
	out := []widgetWork{}
	for _, w := range items[:min(len(items), maxWidgetWork)] {
		out = append(out, widgetWork{Title: w.Title, Minutes: w.Minutes})
	}
	return out, day, nil
}

// ReadMessage answers POST /v1/me/messages/:message_id/read.
func (h *WidgetHandler) ReadMessage(c *gin.Context) {
	id := c.Param("message_id")
	if _, err := uuid.Parse(id); err != nil {
		badRequest(c, "message_id must be a uuid")
		return
	}
	userID, _ := auth.UserID(c)
	err := h.store.MarkMessageRead(c.Request.Context(), userID, id)
	if errors.Is(err, store.ErrNotFound) {
		c.JSON(http.StatusNotFound, gin.H{"error": "message not found"})
		return
	}
	if err != nil {
		serverError(c, err)
		return
	}
	c.JSON(http.StatusOK, gin.H{"status": "ok"})
}

type writeReq struct {
	Body string `json:"body"`
}

// Write answers POST /v1/me/messages: the caller writes to management.
func (h *WidgetHandler) Write(c *gin.Context) {
	var req writeReq
	if c.ShouldBindJSON(&req) != nil {
		badRequest(c, "invalid body")
		return
	}
	req.Body = strings.TrimSpace(req.Body)
	if req.Body == "" || utf8.RuneCountInString(req.Body) > maxMessageChars {
		badRequest(c, "body must be 1-1000 characters")
		return
	}
	ctx := c.Request.Context()
	userID, _ := auth.UserID(c)
	businessID, err := h.store.ResolveBusinessForUser(ctx, userID, nil)
	if errors.Is(err, store.ErrNotFound) || errors.Is(err, store.ErrAmbiguousBusiness) {
		c.JSON(http.StatusForbidden, gin.H{"error": "not_member"})
		return
	}
	if err != nil {
		serverError(c, err)
		return
	}
	id, err := h.store.AddReply(ctx, userID, businessID, req.Body)
	if errors.Is(err, store.ErrTooMany) {
		c.JSON(http.StatusTooManyRequests, gin.H{"error": "too_many"})
		return
	}
	if err != nil {
		serverError(c, err)
		return
	}
	c.JSON(http.StatusCreated, gin.H{"id": id})
}

// ReadReply answers POST /v1/businesses/:id/replies/:reply_id/read.
func (h *WidgetHandler) ReadReply(c *gin.Context) {
	if !requireBusinessOwner(c, h.store) {
		return
	}
	id := c.Param("reply_id")
	if _, err := uuid.Parse(id); err != nil {
		badRequest(c, "reply_id must be a uuid")
		return
	}
	userID, err := h.store.MarkReplyRead(c.Request.Context(), c.Param("id"), id)
	if errors.Is(err, store.ErrNotFound) {
		c.JSON(http.StatusNotFound, gin.H{"error": "message not found"})
		return
	}
	if err != nil {
		serverError(c, err)
		return
	}
	wakeWidgets(c.Request.Context(), h.store, h.commands, c.Param("id"), []string{userID})
	c.JSON(http.StatusOK, gin.H{"status": "ok"})
}

// Overview answers GET /v1/businesses/:id/widget: what the owner's screen needs
// besides the business settings.
func (h *WidgetHandler) Overview(c *gin.Context) {
	if !requireBusinessOwner(c, h.store) {
		return
	}
	messages, err := h.store.SentMessages(c.Request.Context(), c.Param("id"), 20)
	if err != nil {
		serverError(c, err)
		return
	}
	replies, err := h.store.Replies(c.Request.Context(), c.Param("id"))
	if err != nil {
		serverError(c, err)
		return
	}
	c.JSON(http.StatusOK, gin.H{
		"replies":     replies,
		"qodo_linked": h.qodo != nil && h.qodo.BusinessID == c.Param("id"),
		"messages":    messages,
	})
}

type sendMessageReq struct {
	Body string `json:"body"`
	// Empty means every employee, but only when All says so.
	UserIDs []string `json:"user_ids"`
	All     bool     `json:"all"`
}

// SendMessage answers POST /v1/businesses/:id/messages.
func (h *WidgetHandler) SendMessage(c *gin.Context) {
	if !requireBusinessOwner(c, h.store) {
		return
	}
	var req sendMessageReq
	if c.ShouldBindJSON(&req) != nil {
		badRequest(c, "invalid body")
		return
	}
	req.Body = strings.TrimSpace(req.Body)
	if req.Body == "" || utf8.RuneCountInString(req.Body) > maxMessageChars {
		badRequest(c, "body must be 1-1000 characters")
		return
	}
	if req.All == (len(req.UserIDs) > 0) {
		badRequest(c, "choose either all employees or user_ids")
		return
	}
	for i, id := range req.UserIDs {
		parsed, err := uuid.Parse(id)
		if err != nil {
			badRequest(c, "user_ids must be uuids")
			return
		}
		req.UserIDs[i] = parsed.String()
	}
	slices.Sort(req.UserIDs)
	req.UserIDs = slices.Compact(req.UserIDs)

	ctx := c.Request.Context()
	ownerID, _ := auth.UserID(c)
	id, sent, err := h.store.SendMessage(ctx, ownerID, c.Param("id"), req.Body, req.UserIDs)
	if errors.Is(err, store.ErrNotFound) {
		c.JSON(http.StatusNotFound, gin.H{"error": "employee not found"})
		return
	}
	if err != nil {
		serverError(c, err)
		return
	}
	wakeWidgets(ctx, h.store, h.commands, c.Param("id"), sent)
	c.JSON(http.StatusCreated, gin.H{"id": id, "recipients": len(sent)})
}

// wakeWidgets tells the agents of these people (everyone when empty) to read
// their feed now. Without it they still read it within a minute.
func wakeWidgets(ctx context.Context, s *store.Store, bus *live.CommandBus, businessID string, userIDs []string) {
	if bus == nil {
		return
	}
	devices, err := s.DeviceIDsOf(ctx, businessID, userIDs)
	if err != nil {
		obs.Warn("widget: could not list devices to wake", "err", err)
		return
	}
	for _, id := range devices {
		bus.Publish(id, live.Command{Type: live.CommandWidgetChanged})
	}
}
