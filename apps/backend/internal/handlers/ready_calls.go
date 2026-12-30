package handlers

import (
	"crypto/sha256"
	"crypto/subtle"
	"errors"
	"net/http"
	"slices"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"

	"ctracking/backend/internal/live"
	"ctracking/backend/internal/store"

	"github.com/gin-gonic/gin"
	"github.com/google/uuid"
)

const (
	readyCallTTL       = time.Hour
	maxReadyCallPeople = 200
	minReadyCallKey    = 32
)

// widgetVersion is the first desktop app that shows messages (ticket 176).
var widgetVersion = []int{1, 6, 19}

// ReadyCallHandler lets the lead distribution system ask employees whether they
// are ready and follow their answers (ticket 177). The question appears in the
// desktop widget like any message; confirming it there is the answer.
//
// People are named by Odoo hr.employee id, the one identity both systems share.
type ReadyCallHandler struct {
	store      *store.Store
	commands   *live.CommandBus
	key        [sha256.Size]byte
	businessID string
}

// NewReadyCallHandler returns nil when neither value is set: the feature is off.
func NewReadyCallHandler(s *store.Store, bus *live.CommandBus, key, businessID string) (*ReadyCallHandler, error) {
	if key == "" && businessID == "" {
		return nil, nil
	}
	if len(key) < minReadyCallKey {
		return nil, errors.New("READY_CALL_KEY must be at least 32 characters")
	}
	if _, err := uuid.Parse(businessID); err != nil {
		return nil, errors.New("READY_CALL_BUSINESS_ID must be a uuid")
	}
	return &ReadyCallHandler{store: s, commands: bus, key: sha256.Sum256([]byte(key)), businessID: businessID}, nil
}

// Required admits only the shared key.
func (h *ReadyCallHandler) Required() gin.HandlerFunc {
	return func(c *gin.Context) {
		token, ok := strings.CutPrefix(c.GetHeader("Authorization"), "Bearer ")
		sum := sha256.Sum256([]byte(token))
		if !ok || subtle.ConstantTimeCompare(sum[:], h.key[:]) != 1 {
			c.AbortWithStatusJSON(http.StatusUnauthorized, gin.H{"error": "invalid key"})
			return
		}
		c.Next()
	}
}

// Ping answers GET /v1/agent/ready-calls: the link works.
func (h *ReadyCallHandler) Ping(c *gin.Context) { c.JSON(http.StatusOK, gin.H{"status": "ok"}) }

type readyCallReq struct {
	Body    string `json:"body"`
	OdooIDs []int  `json:"odoo_ids"`
}

type readyCallPerson struct {
	OdooID int `json:"odoo_id"`
	// sent | no_account (not in BiBo) | no_widget (desktop app missing or older)
	State string `json:"state"`
}

// Send answers POST /v1/agent/ready-calls. Whoever cannot see the question is
// reported, so nobody waits for an answer that cannot come.
func (h *ReadyCallHandler) Send(c *gin.Context) {
	var req readyCallReq
	if c.ShouldBindJSON(&req) != nil {
		badRequest(c, "invalid body")
		return
	}
	req.Body = strings.TrimSpace(req.Body)
	if req.Body == "" || utf8.RuneCountInString(req.Body) > maxMessageChars {
		badRequest(c, "body must be 1-1000 characters")
		return
	}
	slices.Sort(req.OdooIDs)
	req.OdooIDs = slices.Compact(req.OdooIDs)
	if len(req.OdooIDs) == 0 || len(req.OdooIDs) > maxReadyCallPeople {
		badRequest(c, "odoo_ids must name 1-200 people")
		return
	}
	ctx := c.Request.Context()
	members, err := h.store.MembersByOdooID(ctx, h.businessID, req.OdooIDs)
	if err != nil {
		serverError(c, err)
		return
	}
	state := map[int]string{}
	users := []string{}
	for _, m := range members {
		if slices.ContainsFunc(m.Versions, showsMessages) {
			state[m.OdooID] = "sent"
			users = append(users, m.UserID)
		} else if state[m.OdooID] == "" {
			state[m.OdooID] = "no_widget"
		}
	}
	people := []readyCallPerson{}
	for _, id := range req.OdooIDs {
		s := state[id]
		if s == "" {
			s = "no_account"
		}
		people = append(people, readyCallPerson{OdooID: id, State: s})
	}
	if len(users) == 0 {
		c.JSON(http.StatusOK, gin.H{"id": nil, "people": people})
		return
	}
	id, sent, err := h.store.SendReadyCall(ctx, h.businessID, req.Body, users, readyCallTTL)
	if err != nil {
		serverError(c, err)
		return
	}
	wakeWidgets(ctx, h.store, h.commands, h.businessID, sent)
	c.JSON(http.StatusCreated, gin.H{"id": id, "people": people})
}

type readyPerson struct {
	OdooID int        `json:"odoo_id"`
	State  string     `json:"state"`
	Since  *time.Time `json:"since"`
	// Widget is whether a question can reach them.
	Widget bool `json:"widget"`
}

// People answers GET /v1/agent/ready-calls/people?odoo_ids=1,2: who of them is
// in BiBo (linked by e-mail) and whether they are active or idle now. It never
// says what they are doing. Someone who is not in BiBo is left out.
func (h *ReadyCallHandler) People(c *gin.Context) {
	ids := []int{}
	for _, part := range strings.Split(c.Query("odoo_ids"), ",") {
		id, err := strconv.ParseInt(strings.TrimSpace(part), 10, 32)
		if err != nil || len(ids) == maxReadyCallPeople {
			badRequest(c, "odoo_ids must name 1-200 people")
			return
		}
		ids = append(ids, int(id))
	}
	members, err := h.store.MembersByOdooID(c.Request.Context(), h.businessID, ids)
	if err != nil {
		serverError(c, err)
		return
	}
	people := []readyPerson{}
	for _, m := range members {
		p := readyPerson{OdooID: m.OdooID, State: m.State, Since: m.Since, Widget: slices.ContainsFunc(m.Versions, showsMessages)}
		if p.Since != nil {
			*p.Since = p.Since.UTC()
		}
		people = append(people, p)
	}
	c.JSON(http.StatusOK, gin.H{"people": people})
}

// Answers answers GET /v1/agent/ready-calls/:id.
func (h *ReadyCallHandler) Answers(c *gin.Context) {
	id := c.Param("id")
	if _, err := uuid.Parse(id); err != nil {
		badRequest(c, "id must be a uuid")
		return
	}
	ready, err := h.store.ReadyAnswers(c.Request.Context(), h.businessID, id)
	if errors.Is(err, store.ErrNotFound) {
		c.JSON(http.StatusNotFound, gin.H{"error": "call not found"})
		return
	}
	if err != nil {
		serverError(c, err)
		return
	}
	c.JSON(http.StatusOK, gin.H{"ready": ready})
}

// showsMessages reports whether a desktop version ("1.6.19") has the widget.
func showsMessages(version string) bool {
	parts := strings.Split(strings.TrimPrefix(strings.TrimSpace(version), "v"), ".")
	got := []int{0, 0, 0}
	for i := range min(len(parts), len(got)) {
		n, err := strconv.Atoi(strings.SplitN(parts[i], "-", 2)[0])
		if err != nil {
			return false
		}
		got[i] = n
	}
	return slices.Compare(got, widgetVersion) >= 0
}
