package handlers

import (
	"errors"
	"net/http"
	"slices"

	"ctracking/backend/internal/auth"
	"ctracking/backend/internal/store"

	"github.com/gin-gonic/gin"
	"github.com/google/uuid"
)

const maxLeadCourses = 50

// Lead requests (ticket 178): an employee asks for leads from the desktop bubble,
// and the distribution system reads and answers. A request hands out nothing and
// dials nobody. It uses the ready calls' key and business.

// SetLeadPeople answers PUT /v1/agent/lead-requests/people: who may ask, their
// courses, and whether undistributed leads wait there.
func (h *ReadyCallHandler) SetLeadPeople(c *gin.Context) {
	var req struct {
		People []store.LeadPerson `json:"people"`
	}
	if c.ShouldBindJSON(&req) != nil || req.People == nil || len(req.People) > maxReadyCallPeople {
		badRequest(c, "people must list 0-200 people")
		return
	}
	slices.SortFunc(req.People, func(a, b store.LeadPerson) int { return a.OdooID - b.OdooID })
	for i, p := range req.People {
		if p.OdooID <= 0 || (i > 0 && req.People[i-1].OdooID == p.OdooID) || len(p.Courses) > maxLeadCourses {
			badRequest(c, "each person needs their own odoo_id and at most 50 courses")
			return
		}
	}
	if err := h.store.SetLeadPeople(c.Request.Context(), h.businessID, req.People); err != nil {
		serverError(c, err)
		return
	}
	c.JSON(http.StatusOK, gin.H{"status": "ok"})
}

// LeadRequests answers GET /v1/agent/lead-requests.
func (h *ReadyCallHandler) LeadRequests(c *gin.Context) {
	requests, err := h.store.LeadRequests(c.Request.Context(), h.businessID)
	if err != nil {
		serverError(c, err)
		return
	}
	c.JSON(http.StatusOK, gin.H{"requests": requests})
}

// AnswerLeadRequest answers POST /v1/agent/lead-requests/:id.
func (h *ReadyCallHandler) AnswerLeadRequest(c *gin.Context) {
	var req struct {
		State string `json:"state"`
	}
	id := c.Param("id")
	if _, err := uuid.Parse(id); err != nil || c.ShouldBindJSON(&req) != nil || (req.State != "done" && req.State != "declined") {
		badRequest(c, "id must be a uuid and state done or declined")
		return
	}
	ctx := c.Request.Context()
	userID, err := h.store.AnswerLeadRequest(ctx, h.businessID, id, req.State)
	switch {
	case errors.Is(err, store.ErrNotFound):
		c.JSON(http.StatusNotFound, gin.H{"error": "request not found"})
	case errors.Is(err, store.ErrNotOpen):
		c.JSON(http.StatusConflict, gin.H{"error": "request is not open"})
	case err != nil:
		serverError(c, err)
	default:
		wakeWidgets(ctx, h.store, h.commands, h.businessID, []string{userID})
		c.JSON(http.StatusOK, gin.H{"status": "ok"})
	}
}

// RequestLeads answers POST /v1/me/lead-requests {kind}. The error word is what the
// bubble shows a text for.
func (h *ReadyCallHandler) RequestLeads(c *gin.Context) {
	var req struct {
		Kind string `json:"kind"`
	}
	if c.ShouldBindJSON(&req) != nil || (req.Kind != "fresh" && req.Kind != "old") {
		badRequest(c, "kind must be fresh or old")
		return
	}
	userID, _ := auth.UserID(c)
	err := h.store.RequestLeads(c.Request.Context(), userID, h.businessID, req.Kind)
	switch {
	case errors.Is(err, store.ErrNotFound):
		c.JSON(http.StatusForbidden, gin.H{"error": "not_listed"})
	case errors.Is(err, store.ErrNoFreshLeads):
		c.JSON(http.StatusConflict, gin.H{"error": "no_fresh"})
	case errors.Is(err, store.ErrTooMany):
		c.JSON(http.StatusTooManyRequests, gin.H{"error": "too_many"})
	case err != nil:
		serverError(c, err)
	default:
		c.JSON(http.StatusCreated, gin.H{"status": "ok"})
	}
}

// CancelLeadRequest answers DELETE /v1/me/lead-requests/:id.
func (h *ReadyCallHandler) CancelLeadRequest(c *gin.Context) {
	id := c.Param("id")
	if _, err := uuid.Parse(id); err != nil {
		badRequest(c, "id must be a uuid")
		return
	}
	userID, _ := auth.UserID(c)
	err := h.store.CancelLeadRequest(c.Request.Context(), userID, h.businessID, id)
	if errors.Is(err, store.ErrNotFound) {
		c.JSON(http.StatusNotFound, gin.H{"error": "request not found"})
		return
	}
	if err != nil {
		serverError(c, err)
		return
	}
	c.JSON(http.StatusOK, gin.H{"status": "ok"})
}
