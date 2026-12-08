package handlers

import (
	"bytes"
	"mime/multipart"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"unicode/utf8"

	"ctracking/backend/internal/filestore"
	"ctracking/backend/internal/obs"

	"github.com/gin-gonic/gin"
)

func TestParseShotTrigger(t *testing.T) {
	for in, want := range map[string]string{"": "interval", "interval": "interval", "page": "page"} {
		if got, ok := parseShotTrigger(in); !ok || got != want {
			t.Errorf("parseShotTrigger(%q) = %q, %v; want %q", in, got, ok, want)
		}
	}
	for _, in := range []string{"Page", "INTERVAL", "manual", " page"} {
		if _, ok := parseShotTrigger(in); ok {
			t.Errorf("parseShotTrigger(%q) accepted", in)
		}
	}
}

func TestCleanPageURL(t *testing.T) {
	keep := []string{
		"https://example.com/a?b=c#d",
		"http://localhost:3000/",
		"HTTPS://Example.com/Path",
	}
	for _, in := range keep {
		if got := cleanPageURL(in); got == nil || *got != in {
			t.Errorf("cleanPageURL(%q) = %v, want it kept verbatim", in, got)
		}
	}
	if got := cleanPageURL("  https://example.com/x \n"); got == nil || *got != "https://example.com/x" {
		t.Errorf("surrounding space must be trimmed, got %v", got)
	}
	long := "https://example.com/" + strings.Repeat("a", maxPageURLLen)
	drop := []string{
		"", "   ", "example.com", "/relative/path", "ftp://example.com/f",
		"javascript:alert(1)", "file:///etc/passwd", "chrome://settings", "https://",
		"https://exa\x00mple.com/", "https://example.com/\xff", long,
	}
	for _, in := range drop {
		if got := cleanPageURL(in); got != nil {
			t.Errorf("cleanPageURL(%q) = %q, want nil", in, *got)
		}
	}
	exact := "https://example.com/" + strings.Repeat("é", maxPageURLLen-len("https://example.com/"))
	if cleanPageURL(exact) == nil {
		t.Error("a URL of exactly the limit in characters must be kept")
	}
}

func TestCleanPageTitle(t *testing.T) {
	if cleanPageTitle("") != nil || cleanPageTitle(" \t ") != nil {
		t.Error("blank title must become nil")
	}
	if got := cleanPageTitle("  Inbox (3)  "); got == nil || *got != "Inbox (3)" {
		t.Errorf("title not trimmed: %v", got)
	}
	long := strings.Repeat("ع", maxPageTitleLen+10)
	got := cleanPageTitle(long)
	if got == nil || utf8.RuneCountInString(*got) != maxPageTitleLen || !utf8.ValidString(*got) {
		t.Errorf("long title must be cut to %d runes on a rune boundary", maxPageTitleLen)
	}
	if got := cleanPageTitle("a\x00b\xffc"); got == nil || *got != "abc" {
		t.Errorf("NUL and invalid UTF-8 must be removed, got %v", got)
	}
}

func uploadWith(t *testing.T, extra map[string]string) *httptest.ResponseRecorder {
	t.Helper()
	var body bytes.Buffer
	w := multipart.NewWriter(&body)
	fields := map[string]string{
		"client_uuid": testClientUUID,
		"device_id":   testDeviceUUID,
		"ts":          "1756700000",
		"updated_at":  "1756700000",
	}
	for k, v := range extra {
		fields[k] = v
	}
	for k, v := range fields {
		if err := w.WriteField(k, v); err != nil {
			t.Fatal(err)
		}
	}
	part, err := w.CreateFormFile("image", "shot.webp")
	if err != nil {
		t.Fatal(err)
	}
	_, _ = part.Write([]byte("RIFF\x00\x00\x00\x00WEBPVP8 "))
	if err := w.Close(); err != nil {
		t.Fatal(err)
	}
	// The store is nil: with the still pipeline retired nothing may touch it.
	h := NewScreenshotHandler(nil, filestore.New(t.TempDir()), false)
	rec := httptest.NewRecorder()
	c, _ := gin.CreateTestContext(rec)
	c.Request = httptest.NewRequest(http.MethodPost, "/v1/sync/screenshots", &body)
	c.Request.Header.Set("Content-Type", w.FormDataContentType())
	h.Upload(c)
	return rec
}

func TestScreenshotUploadRejectsUnknownTrigger(t *testing.T) {
	obs.ResetCounters()
	if rec := uploadWith(t, map[string]string{"trigger": "manual"}); rec.Code != http.StatusBadRequest {
		t.Fatalf("status = %d, want 400", rec.Code)
	}
	if got := obs.LegacyStillCaptureRejected(); got != 0 {
		t.Errorf("rejected counter = %d, want 0: a malformed request is not a legacy capture", got)
	}
}

func TestScreenshotUploadAcceptsPageTriggerAndBadPageURL(t *testing.T) {
	for _, extra := range []map[string]string{
		{"trigger": "page", "page_url": "https://example.com/", "page_title": "Example"},
		{"trigger": "page", "page_url": "not a url"},
		{"trigger": "interval", "page_url": "javascript:alert(1)"},
		{"trigger": ""},
	} {
		if rec := uploadWith(t, extra); rec.Code != http.StatusOK {
			t.Errorf("%v: status = %d, want 200 (body %s)", extra, rec.Code, rec.Body.String())
		}
	}
}
