package handlers

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"

	"ctracking/backend/internal/auth"
	"ctracking/backend/internal/live"
	"ctracking/backend/internal/store"
	"ctracking/backend/internal/testutil"

	"github.com/gin-gonic/gin"
	"github.com/google/uuid"
)

func TestLeadRequestsFromTheBubble(t *testing.T) {
	gin.SetMode(gin.TestMode)
	ctx := context.Background()
	pool := testutil.Pool(t)
	st := store.New(pool)
	tok := auth.NewManager("test-secret")
	must := func(err error) {
		t.Helper()
		if err != nil {
			t.Fatal(err)
		}
	}
	exec := func(sql string, args ...any) {
		t.Helper()
		_, err := pool.Exec(ctx, sql, args...)
		must(err)
	}
	exec(`DROP SCHEMA IF EXISTS ai CASCADE`)
	owner, err := st.CreateUser(ctx, "owner@example.test", "", "x", "Owner", "")
	must(err)
	other, err := st.CreateUser(ctx, "other@example.test", "", "x", "Other", "")
	must(err)
	biz, err := st.CreateBusiness(ctx, owner.ID, "Main", "team")
	must(err)
	foreign, err := st.CreateBusiness(ctx, other.ID, "Foreign", "team")
	must(err)
	employee := func(boss, business, name string) string {
		t.Helper()
		e, _, err := st.CreateEmployee(ctx, boss, &business, name+"@example.test", "", "x", name)
		must(err)
		return e.ID
	}
	mona, sara, outsider := employee(owner.ID, biz.ID, "mona"), employee(owner.ID, biz.ID, "sara"), employee(other.ID, foreign.ID, "out")
	device := uuid.NewString()
	exec(`INSERT INTO devices (id, user_id, business_id, agent_version) VALUES ($1, $2, $3, '1.7.0')`, device, mona, biz.ID)

	bus := live.NewCommandBus()
	woken, cancel := bus.Subscribe(device)
	defer cancel()
	h, err := NewReadyCallHandler(st, bus, readyKey, biz.ID)
	must(err)
	r := gin.New()
	g := r.Group("/leads", h.Required())
	g.GET("", h.LeadRequests)
	g.PUT("/people", h.SetLeadPeople)
	g.POST("/:id", h.AnswerLeadRequest)
	a := r.Group("/me", tok.Required())
	a.GET("/widget", NewWidgetHandler(st, bus, nil).Feed)
	a.POST("/lead-requests", h.RequestLeads)
	a.DELETE("/lead-requests/:id", h.CancelLeadRequest)
	do := func(method, path, bearer, body string) (int, map[string]any) {
		req := httptest.NewRequest(method, path, strings.NewReader(body))
		req.Header.Set("Authorization", "Bearer "+bearer)
		rec := httptest.NewRecorder()
		r.ServeHTTP(rec, req)
		out := map[string]any{}
		_ = json.Unmarshal(rec.Body.Bytes(), &out)
		return rec.Code, out
	}
	want := func(code int, method, path, bearer, body string) map[string]any {
		t.Helper()
		got, out := do(method, path, bearer, body)
		if got != code {
			t.Fatalf("%s %s %s: %d %v, want %d", method, path, body, got, out, code)
		}
		return out
	}
	as := func(user string) string {
		t.Helper()
		pair, err := tok.Issue(user)
		must(err)
		return pair.AccessToken
	}
	leads := func(user string) any {
		t.Helper()
		return want(200, "GET", "/me/widget?from=1000&to=2000", as(user), "")["leads"]
	}
	requests := func() []any {
		t.Helper()
		return want(200, "GET", "/leads", readyKey, "")["requests"].([]any)
	}
	const fresh, old = `{"kind":"fresh"}`, `{"kind":"old"}`

	// The shared key opens the system's side only, and a login the employee's only.
	for _, bad := range []string{"", "wrong", as(owner.ID)} {
		want(401, "GET", "/leads", bad, "")
		want(401, "PUT", "/leads/people", bad, `{"people":[]}`)
		want(401, "POST", "/leads/"+uuid.NewString(), bad, `{"state":"done"}`)
	}
	want(401, "POST", "/me/lead-requests", readyKey, fresh)

	// Without BiBo AI's links nobody is known, and nothing breaks.
	want(200, "PUT", "/leads/people", readyKey, `{"people":[{"odoo_id":10,"courses":["CFM"],"fresh":true}]}`)
	if leads(mona) != nil || len(requests()) != 0 {
		t.Fatal("someone was found without links")
	}
	exec(`CREATE SCHEMA ai`)
	t.Cleanup(func() { _, _ = pool.Exec(context.Background(), `DROP SCHEMA IF EXISTS ai CASCADE`) })
	exec(`CREATE TABLE ai.employee_links (business_id uuid, user_id uuid, odoo_id integer)`)
	exec(`INSERT INTO ai.employee_links VALUES ($1,$2,10), ($1,$3,20), ($4,$5,10)`, biz.ID, mona, sara, foreign.ID, outsider)

	for _, bad := range []string{`{`, `{}`, `{"people":[{"odoo_id":0}]}`, `{"people":[{"odoo_id":1},{"odoo_id":1}]}`} {
		want(400, "PUT", "/leads/people", readyKey, bad)
	}
	// Only the people on the system's list have the tab.
	if got := fmt.Sprint(leads(mona)); got != "map[courses:[CFM] requests:[]]" {
		t.Fatalf("mona: %s", got)
	}
	for _, user := range []string{sara, outsider} {
		if leads(user) != nil {
			t.Fatal("the tab reached someone who gets no leads")
		}
		want(403, "POST", "/me/lead-requests", as(user), fresh)
	}
	want(400, "POST", "/me/lead-requests", as(mona), `{"kind":"all"}`)

	// Pressing many times at once is one request.
	var wg sync.WaitGroup
	token := as(mona)
	for range 8 {
		wg.Go(func() { do("POST", "/me/lead-requests", token, fresh) })
	}
	wg.Wait()
	got := requests()
	if len(got) != 1 {
		t.Fatalf("requests: %v", got)
	}
	first := got[0].(map[string]any)
	if first["odoo_id"] != 10.0 || first["kind"] != "fresh" || first["state"] != "open" || first["answered_at"] != nil {
		t.Fatalf("request: %v", first)
	}
	id := first["id"].(string)

	// Someone else cannot take it back; a wrong answer changes nothing.
	want(404, "DELETE", "/me/lead-requests/"+id, as(sara), "")
	want(400, "POST", "/leads/"+id, readyKey, `{"state":"open"}`)
	want(404, "POST", "/leads/"+uuid.NewString(), readyKey, `{"state":"done"}`)
	want(200, "POST", "/leads/"+id, readyKey, `{"state":"done"}`)
	select {
	case cmd := <-woken:
		if cmd.Type != live.CommandWidgetChanged {
			t.Fatalf("wake: %+v", cmd)
		}
	default:
		t.Fatal("the answer did not wake the desktop")
	}
	want(409, "POST", "/leads/"+id, readyKey, `{"state":"declined"}`)
	want(404, "DELETE", "/me/lead-requests/"+id, as(mona), "")
	if got := leads(mona).(map[string]any)["requests"].([]any)[0].(map[string]any); got["state"] != "done" || got["answered_at"] == nil {
		t.Fatalf("mona sees: %v", got)
	}

	// With no fresh leads she is told at once, and can ask for old ones.
	want(200, "PUT", "/leads/people", readyKey, `{"people":[{"odoo_id":10,"courses":["CFM"],"fresh":false}]}`)
	if out := want(409, "POST", "/me/lead-requests", as(mona), fresh); out["error"] != "no_fresh" {
		t.Fatalf("no fresh: %v", out)
	}
	want(201, "POST", "/me/lead-requests", as(mona), old)
	if got := requests(); len(got) != 2 || got[0].(map[string]any)["kind"] != "old" {
		t.Fatalf("the refused request reached the admin: %v", got)
	}
	want(200, "DELETE", "/me/lead-requests/"+requests()[0].(map[string]any)["id"].(string), as(mona), "")
	// An old report turns nobody away.
	exec(`UPDATE lead_people SET updated_at = now() - interval '11 minutes'`)
	want(201, "POST", "/me/lead-requests", as(mona), fresh)

	// Handled ones leave after a day, open ones stay.
	exec(`UPDATE lead_requests SET created_at = now() - interval '25 hours', answered_at = CASE WHEN state = 'open' THEN NULL ELSE now() - interval '25 hours' END`)
	if got := requests(); len(got) != 1 || got[0].(map[string]any)["state"] != "open" {
		t.Fatalf("a day later: %v", got)
	}
	exec(`INSERT INTO lead_requests (business_id, user_id, kind, state) SELECT $1, $2, 'old', 'cancelled' FROM generate_series(1, 20)`, biz.ID, mona)
	want(429, "POST", "/me/lead-requests", as(mona), old)

	// Off the list, the tab goes.
	want(200, "PUT", "/leads/people", readyKey, `{"people":[]}`)
	if leads(mona) != nil {
		t.Fatal("the tab outlived the list")
	}
}
