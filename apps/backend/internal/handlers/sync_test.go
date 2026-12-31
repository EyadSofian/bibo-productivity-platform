package handlers

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/gin-gonic/gin"
)

// Malformed display samples (ticket 166) are rejected before any database work,
// naming the row, like every other row kind of the batch.
func TestSyncBatchRejectsInvalidDisplaySamples(t *testing.T) {
	gin.SetMode(gin.TestMode)
	h := NewSyncHandler(nil) // validation fails before the store is used
	const device = `"device_id":"0f8fad5b-d9cb-469f-a165-70867728950e"`
	const id = `"client_uuid":"7c9e6679-7425-40de-944b-e07fc1f90ae7"`
	cases := map[string]string{
		"bad uuid":       `{` + device + `,"display_samples":[{"client_uuid":"x","app_name":"Zoom","duration_s":60}]}`,
		"no app":         `{` + device + `,"display_samples":[{` + id + `,"app_name":"","duration_s":60}]}`,
		"zero duration":  `{` + device + `,"display_samples":[{` + id + `,"app_name":"Zoom","duration_s":0}]}`,
		"negative index": `{` + device + `,"display_samples":[{` + id + `,"app_name":"Zoom","duration_s":60,"display_index":-1}]}`,
		"huge index":     `{` + device + `,"display_samples":[{` + id + `,"app_name":"Zoom","duration_s":60,"display_index":99}]}`,
	}
	for name, body := range cases {
		t.Run(name, func(t *testing.T) {
			w := httptest.NewRecorder()
			c, _ := gin.CreateTestContext(w)
			c.Request = httptest.NewRequest(http.MethodPost, "/v1/sync/batch", strings.NewReader(body))
			c.Request.Header.Set("Content-Type", "application/json")
			h.Batch(c)
			if w.Code != http.StatusBadRequest || !strings.Contains(w.Body.String(), "display_samples[0]") {
				t.Fatalf("status %d body %s, want 400 naming display_samples[0]", w.Code, w.Body.String())
			}
		})
	}
}

// Malformed background samples (ticket 168) are rejected before any database
// work, naming the row.
func TestSyncBatchRejectsInvalidBackgroundSamples(t *testing.T) {
	gin.SetMode(gin.TestMode)
	h := NewSyncHandler(nil) // validation fails before the store is used
	const device = `"device_id":"0f8fad5b-d9cb-469f-a165-70867728950e"`
	const id = `"client_uuid":"7c9e6679-7425-40de-944b-e07fc1f90ae7"`
	long := strings.Repeat("x", 81)
	cases := map[string]string{
		"bad uuid":      `{` + device + `,"background_samples":[{"client_uuid":"x","kind":"dev","process":"Cargo","duration_s":30}]}`,
		"unknown kind":  `{` + device + `,"background_samples":[{` + id + `,"kind":"game","process":"Steam","duration_s":30}]}`,
		"no process":    `{` + device + `,"background_samples":[{` + id + `,"kind":"dev","process":"","duration_s":30}]}`,
		"long process":  `{` + device + `,"background_samples":[{` + id + `,"kind":"dev","process":"` + long + `","duration_s":30}]}`,
		"zero duration": `{` + device + `,"background_samples":[{` + id + `,"kind":"ai_agent","process":"Codex","duration_s":0}]}`,
		"negative cpu":  `{` + device + `,"background_samples":[{` + id + `,"kind":"call","process":"Zoom call","duration_s":30,"cpu_pct":-1}]}`,
	}
	for name, body := range cases {
		t.Run(name, func(t *testing.T) {
			w := httptest.NewRecorder()
			c, _ := gin.CreateTestContext(w)
			c.Request = httptest.NewRequest(http.MethodPost, "/v1/sync/batch", strings.NewReader(body))
			c.Request.Header.Set("Content-Type", "application/json")
			h.Batch(c)
			if w.Code != http.StatusBadRequest || !strings.Contains(w.Body.String(), "background_samples[0]") {
				t.Fatalf("status %d body %s, want 400 naming background_samples[0]", w.Code, w.Body.String())
			}
		})
	}
}

// A NUL byte in any free text must not fail the batch (ticket 180): the agent
// would resend the same rows forever.
func TestSyncBatchCleanRemovesUnstorableText(t *testing.T) {
	body := `{"device_label":"PC\u0000","activity":[{"app_name":"Exc\u0000el","window_title":"\u0000تقرير\u0000"},{"app_name":"\u0000"},{"app_name":""}],` +
		`"browser":[{"url":"https://a.com/\u0000x","page_title":"p\u0000","browser":"Ed\u0000ge"}],` +
		`"display_samples":[{"app_name":"Zo\u0000om","window_title":"m\u0000"}],"background_samples":[{"process":"Co\u0000dex"}]}`
	var req syncBatchReq
	if err := json.Unmarshal([]byte(body), &req); err != nil {
		t.Fatal(err)
	}
	req.clean()
	out, err := json.Marshal(req)
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(out), `\u0000`) {
		t.Fatalf("NUL left in %s", out)
	}
	if a := req.Activity; a[0].AppName != "Excel" || *a[0].WindowTitle != "تقرير" || a[1].AppName != "unknown" || a[2].AppName != "" {
		t.Fatalf("activity cleaned to %s", out)
	}
	if req.Browser[0].URL != "https://a.com/x" || req.Activity[1].WindowTitle != nil {
		t.Fatalf("cleaned to %s", out)
	}
}
