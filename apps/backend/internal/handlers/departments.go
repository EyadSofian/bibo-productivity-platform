package handlers

import (
	"errors"
	"net/http"
	"strconv"

	"ctracking/backend/internal/auth"
	"ctracking/backend/internal/store"

	"github.com/gin-gonic/gin"
)

// Departments lists the Odoo departments of the businesses the caller owns,
// largest first (ticket 159). Read-only: the AI service syncs them from Odoo.
func (h *ReportsHandler) Departments(c *gin.Context) {
	ownerID, _ := auth.UserID(c)
	items, err := h.store.OdooDepartments(c.Request.Context(), ownerID)
	if err != nil {
		serverError(c, err)
		return
	}
	c.JSON(http.StatusOK, gin.H{"departments": items})
}

// Department returns one Odoo department (by its Odoo id) with its employees
// and direct sub-departments. Optional ?business_id picks the business when the
// caller owns more than one with Odoo data. 404 when missing or not the caller's.
func (h *ReportsHandler) Department(c *gin.Context) {
	ownerID, _ := auth.UserID(c)
	id, err := strconv.Atoi(c.Param("id"))
	if err != nil || id <= 0 {
		badRequest(c, "id must be a positive integer")
		return
	}
	detail, err := h.store.OdooDepartmentDetail(c.Request.Context(), ownerID, id, c.Query("business_id"))
	if errors.Is(err, store.ErrNotFound) {
		c.JSON(http.StatusNotFound, gin.H{"error": "not found"})
		return
	}
	if err != nil {
		serverError(c, err)
		return
	}
	c.JSON(http.StatusOK, detail)
}
