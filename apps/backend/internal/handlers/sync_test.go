package handlers

import (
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
