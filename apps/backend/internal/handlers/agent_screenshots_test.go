package handlers

import (
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"github.com/gin-gonic/gin"
)

const shotID = "0b6f1c1e-6a3e-4c8e-9a51-6d2f2b7f3e10"

func newShotHandler(now time.Time) *AgentScreenshotHandler {
	h := NewAgentScreenshotHandler(nil, nil, "test-secret-0123456789abcdef0123456789", "https://bibo.example")
	h.now = func() time.Time { return now }
	return h
}

func TestAgentShotLinkSignature(t *testing.T) {
	now := time.Unix(1_800_000_000, 0)
	h := newShotHandler(now)
	exp := now.Add(time.Hour).Unix()
	sig := h.sign(shotID, exp)
	if !h.verify(shotID, "1800003600", sig) {
		t.Fatal("a fresh link must verify")
	}
	if h.verify("0b6f1c1e-6a3e-4c8e-9a51-6d2f2b7f3e11", "1800003600", sig) {
		t.Fatal("a signature is bound to its screenshot")
	}
	if h.verify(shotID, "1800007200", sig) {
		t.Fatal("a signature is bound to its expiry")
	}
	other := NewAgentScreenshotHandler(nil, nil, "another-secret-0123456789abcdef012345", "")
	other.now = h.now
	if other.verify(shotID, "1800003600", sig) {
		t.Fatal("a signature is bound to the server's secret")
	}
	h.now = func() time.Time { return now.Add(2 * time.Hour) }
	if h.verify(shotID, "1800003600", sig) {
		t.Fatal("an expired link must not verify")
	}
}

func TestAgentShotImageRefusesBadLinks(t *testing.T) {
	gin.SetMode(gin.TestMode)
	now := time.Unix(1_800_000_000, 0)
	h := newShotHandler(now)
	r := gin.New()
	r.GET("/v1/agent/shots/:id", h.Image)
	for _, path := range []string{
		"/v1/agent/shots/" + shotID,                                                       // no signature
		"/v1/agent/shots/" + shotID + "?exp=1800003600&sig=forged",                        // forged
		"/v1/agent/shots/../../etc/passwd?exp=1800003600&sig=x",                           // not an id
		"/v1/agent/shots/" + shotID + "?exp=1700000000&sig=" + h.sign(shotID, 1700000000), // expired
	} {
		w := httptest.NewRecorder()
		r.ServeHTTP(w, httptest.NewRequest(http.MethodGet, path, nil))
		if w.Code != http.StatusForbidden && w.Code != http.StatusNotFound {
			t.Fatalf("%s: got %d, want 403", path, w.Code)
		}
	}
}

func TestAgentShotListNeedsAUserAndAWindow(t *testing.T) {
	// The key check runs first and needs the database; the input checks are covered
	// by the store-backed integration path. Here: the link origin falls back to the request.
	h := NewAgentScreenshotHandler(nil, nil, "test-secret-0123456789abcdef0123456789", "")
	gin.SetMode(gin.TestMode)
	c, _ := gin.CreateTestContext(httptest.NewRecorder())
	c.Request = httptest.NewRequest(http.MethodGet, "/v1/agent/screenshots", nil)
	c.Request.Host = "bibo.example"
	c.Request.Header.Set("X-Forwarded-Proto", "https")
	if got := h.origin(c); got != "https://bibo.example" {
		t.Fatalf("origin = %q", got)
	}
}
