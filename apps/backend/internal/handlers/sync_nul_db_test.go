package handlers

import (
	"context"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"ctracking/backend/internal/store"
	"ctracking/backend/internal/testutil"

	"github.com/gin-gonic/gin"
	"github.com/google/uuid"
)

// A batch with a NUL in a window title used to fail with SQLSTATE 22021 and be
// resent forever; every row of it must be stored and acknowledged (ticket 180).
func TestSyncBatchStoresRowsWithNULBytes(t *testing.T) {
	pool := testutil.Pool(t)
	gin.SetMode(gin.TestMode)
	ctx := context.Background()
	s := store.New(pool)
	owner := uuid.NewString()
	if _, err := pool.Exec(ctx, `INSERT INTO users (id, email, password_hash, display_name) VALUES ($1, 'nul@example.com', 'x', 'Owner')`, owner); err != nil {
		t.Fatal(err)
	}
	if _, err := s.CreateBusiness(ctx, owner, "Acme", "team"); err != nil {
		t.Fatal(err)
	}
	first, second := uuid.NewString(), uuid.NewString()
	body := `{"device_id":"` + uuid.NewString() + `","activity":[` +
		`{"client_uuid":"` + first + `","ts":1700000000,"app_name":"Excel","window_title":"a\u0000b","duration_s":60},` +
		`{"client_uuid":"` + second + `","ts":1700000060,"app_name":"Chrome","window_title":"ok","duration_s":60}]}`
	w := httptest.NewRecorder()
	c, _ := gin.CreateTestContext(w)
	c.Set("user_id", owner)
	c.Request = httptest.NewRequest(http.MethodPost, "/v1/sync/batch", strings.NewReader(body))
	c.Request.Header.Set("Content-Type", "application/json")
	NewSyncHandler(s).Batch(c)
	if w.Code != http.StatusOK || !strings.Contains(w.Body.String(), first) || !strings.Contains(w.Body.String(), second) {
		t.Fatalf("status %d body %s, want both rows acknowledged", w.Code, w.Body.String())
	}
	var title string
	if err := pool.QueryRow(ctx, `SELECT window_title FROM activity_samples WHERE client_uuid = $1`, first).Scan(&title); err != nil || title != "ab" {
		t.Fatalf("stored title %q, err %v", title, err)
	}
}
