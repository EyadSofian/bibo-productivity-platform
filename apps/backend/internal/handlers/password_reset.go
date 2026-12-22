package handlers

import (
	"crypto/rand"
	"errors"
	"math/big"
	"net/http"

	"ctracking/backend/internal/auth"
	"ctracking/backend/internal/middleware"
	"ctracking/backend/internal/store"

	"github.com/gin-gonic/gin"
)

// passwordAlphabet leaves out characters people confuse when reading a password
// aloud or copying it by hand (0/o, 1/l/i).
const passwordAlphabet = "abcdefghjkmnpqrstuvwxyz23456789"

// generatePassword returns three groups of four characters (about 59 bits).
func generatePassword() (string, error) {
	out := make([]byte, 0, 14)
	for i := 0; i < 12; i++ {
		if i > 0 && i%4 == 0 {
			out = append(out, '-')
		}
		n, err := rand.Int(rand.Reader, big.NewInt(int64(len(passwordAlphabet))))
		if err != nil {
			return "", err
		}
		out = append(out, passwordAlphabet[n.Int64()])
	}
	return string(out), nil
}

// ResetEmployeePassword is POST /v1/businesses/:id/employees/:employee_id/password-reset.
// The server chooses the password and returns it once; only its hash is stored.
func (h *OwnerHandler) ResetEmployeePassword(c *gin.Context) {
	ownerID, _ := auth.UserID(c)
	password, err := generatePassword()
	if err != nil {
		serverError(c, err)
		return
	}
	hash, err := auth.HashPassword(password)
	if err != nil {
		serverError(c, err)
		return
	}
	sessions, err := h.store.ResetEmployeePassword(c.Request.Context(), ownerID, c.Param("id"), c.Param("employee_id"),
		hash, c.ClientIP(), middleware.RequestIDOf(c))
	switch {
	case errors.Is(err, store.ErrNotFound):
		entError(c, http.StatusNotFound, "NOT_FOUND", "employee not found", false)
		return
	case errors.Is(err, store.ErrDirectoryAccount):
		entError(c, http.StatusConflict, "DIRECTORY_ACCOUNT", "this account signs in with the company directory password", false)
		return
	case errors.Is(err, store.ErrSharedAccount):
		entError(c, http.StatusConflict, "SHARED_ACCOUNT", "this account belongs to another business too", false)
		return
	case errors.Is(err, store.ErrAccountInactive):
		entError(c, http.StatusConflict, "ACCOUNT_INACTIVE", "this account is not active", false)
		return
	case err != nil:
		serverError(c, err)
		return
	}
	for _, sid := range sessions {
		h.tok.ForgetSession(sid)
	}
	c.Header("Cache-Control", "no-store")
	c.JSON(http.StatusOK, gin.H{"password": password})
}
