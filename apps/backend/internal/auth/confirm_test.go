package auth

import (
	"context"
	"errors"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"github.com/gin-gonic/gin"
)

type fakeSessions struct {
	confirmed chan string
	fail      chan error
}

func (f *fakeSessions) SessionActive(context.Context, string) (bool, error) { return true, nil }

func (f *fakeSessions) ConfirmRefresh(_ context.Context, sid, jti string) error {
	f.confirmed <- sid + "/" + jti
	return <-f.fail
}

// Using an access token proves its pair arrived. It is recorded once per pair,
// and again when the write failed (ticket 171).
func TestAccessTokenUseConfirmsItsRefreshToken(t *testing.T) {
	gin.SetMode(gin.TestMode)
	f := &fakeSessions{confirmed: make(chan string, 8), fail: make(chan error, 8)}
	m := NewManager("test-secret")
	m.SetSessionChecker(f)
	r := gin.New()
	r.GET("/", m.Required(), func(c *gin.Context) { c.Status(http.StatusOK) })
	call := func(jti string) {
		t.Helper()
		pair, err := m.IssueSession("u1", SessionSpec{SessionID: "s1", RefreshJTI: jti})
		if err != nil {
			t.Fatal(err)
		}
		req := httptest.NewRequest(http.MethodGet, "/", nil)
		req.Header.Set("Authorization", "Bearer "+pair.AccessToken)
		rec := httptest.NewRecorder()
		r.ServeHTTP(rec, req)
		if rec.Code != http.StatusOK {
			t.Fatalf("status %d", rec.Code)
		}
	}
	expect := func(want string) {
		t.Helper()
		select {
		case got := <-f.confirmed:
			if got != want {
				t.Fatalf("confirmed %q, want %q", got, want)
			}
		case <-time.After(5 * time.Second):
			t.Fatalf("no confirmation for %q", want)
		}
	}
	remembered := func() bool {
		m.cache.mu.Lock()
		defer m.cache.mu.Unlock()
		return m.cache.confirmed["s1"] != ""
	}

	call("a") // the request finishes while the write is still pending
	expect("s1/a")
	f.fail <- errors.New("database stalled")
	for deadline := time.Now().Add(5 * time.Second); remembered(); {
		if time.Now().After(deadline) {
			t.Fatal("failed confirmation was not forgotten")
		}
		time.Sleep(time.Millisecond)
	}
	f.fail <- nil
	f.fail <- nil
	call("a")
	expect("s1/a")
	call("a") // already recorded
	call("b") // next pair
	expect("s1/b")
}
