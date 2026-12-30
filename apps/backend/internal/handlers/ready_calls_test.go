package handlers

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http/httptest"
	"strings"
	"testing"

	"ctracking/backend/internal/auth"
	"ctracking/backend/internal/live"
	"ctracking/backend/internal/store"
	"ctracking/backend/internal/testutil"

	"github.com/gin-gonic/gin"
	"github.com/google/uuid"
)

const readyKey = "0123456789abcdef0123456789abcdef"

func TestReadyCallReachesTheWidgetAndReportsAnswers(t *testing.T) {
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
	mona, _, err := st.CreateEmployee(ctx, owner.ID, &biz.ID, "mona@example.test", "", "x", "Mona")
	must(err)
	sara, _, err := st.CreateEmployee(ctx, owner.ID, &biz.ID, "sara@example.test", "", "x", "Sara")
	must(err)
	outsider, _, err := st.CreateEmployee(ctx, other.ID, &foreign.ID, "out@example.test", "", "x", "Out")
	must(err)
	device := uuid.NewString()
	for _, d := range [][]string{{device, mona.ID, biz.ID, "1.6.19"}, {uuid.NewString(), sara.ID, biz.ID, "1.6.18"}, {uuid.NewString(), outsider.ID, foreign.ID, "1.7.0"}} {
		exec(`INSERT INTO devices (id, user_id, business_id, agent_version) VALUES ($1, $2, $3, $4)`, d[0], d[1], d[2], d[3])
	}

	bus := live.NewCommandBus()
	woken, cancel := bus.Subscribe(device)
	defer cancel()
	h, err := NewReadyCallHandler(st, bus, readyKey, biz.ID)
	must(err)
	w := NewWidgetHandler(st, bus, nil)
	r := gin.New()
	g := r.Group("/calls", h.Required())
	g.GET("", h.Ping)
	g.POST("", h.Send)
	g.GET("/people", h.People)
	g.GET("/:id", h.Answers)
	a := r.Group("", tok.Required())
	a.GET("/me/widget", w.Feed)
	a.POST("/me/messages/:message_id/read", w.ReadMessage)
	a.POST("/b/:id/messages", w.SendMessage)
	do := func(method, path, bearer, body string) (int, map[string]any) {
		t.Helper()
		req := httptest.NewRequest(method, path, strings.NewReader(body))
		req.Header.Set("Authorization", "Bearer "+bearer)
		rec := httptest.NewRecorder()
		r.ServeHTTP(rec, req)
		out := map[string]any{}
		_ = json.Unmarshal(rec.Body.Bytes(), &out)
		return rec.Code, out
	}
	as := func(user string) string {
		t.Helper()
		pair, err := tok.Issue(user)
		must(err)
		return pair.AccessToken
	}
	messages := func(user string) []any {
		t.Helper()
		code, out := do("GET", "/me/widget?from=1000&to=2000", as(user), "")
		if code != 200 {
			t.Fatalf("feed: %d %v", code, out)
		}
		return out["messages"].([]any)
	}
	const ask = `{"body":"Ready?","odoo_ids":[10,20,30,40,10]}`

	for _, bad := range []string{"", "wrong", as(owner.ID)} {
		if code, _ := do("POST", "/calls", bad, ask); code != 401 {
			t.Fatalf("key %.8q: %d", bad, code)
		}
	}
	// No BiBo AI in this deployment: nobody can be found, and nothing breaks.
	if code, out := do("POST", "/calls", readyKey, ask); code != 200 || out["id"] != nil {
		t.Fatalf("without links: %d %v", code, out)
	}

	exec(`CREATE SCHEMA ai`)
	t.Cleanup(func() { _, _ = pool.Exec(context.Background(), `DROP SCHEMA IF EXISTS ai CASCADE`) })
	exec(`CREATE TABLE ai.employee_links (business_id uuid, user_id uuid, odoo_id integer)`)
	exec(`INSERT INTO ai.employee_links VALUES ($1,$2,10), ($1,$3,20), ($4,$5,30)`, biz.ID, mona.ID, sara.ID, foreign.ID, outsider.ID)

	for _, bad := range []string{`{`, `{"body":" ","odoo_ids":[10]}`, `{"body":"x","odoo_ids":[]}`, `{"body":"` + strings.Repeat("x", 1001) + `","odoo_ids":[10]}`} {
		if code, _ := do("POST", "/calls", readyKey, bad); code != 400 {
			t.Fatalf("%.40s: %d", bad, code)
		}
	}

	// Who is at their computer: only linked people, without what they work on.
	exec(`UPDATE devices SET presence_state = 'idle', presence_since = 1000, presence_seen_at = now(), current_app = 'Secret' WHERE id = $1`, device)
	exec(`UPDATE devices SET presence_state = 'active', presence_since = 1000, presence_seen_at = now() - interval '5 minutes' WHERE user_id = $1`, sara.ID)
	code, out := do("GET", "/calls/people?odoo_ids=10,20,30,40", readyKey, "")
	if got := fmt.Sprint(out["people"]); code != 200 || got != "[map[odoo_id:10 since:1970-01-01T00:16:40Z state:idle widget:true] map[odoo_id:20 since:<nil> state:offline widget:false]]" {
		t.Fatalf("people: %d %s", code, got)
	}
	for _, bad := range []string{"", "?odoo_ids=", "?odoo_ids=x", "?odoo_ids=99999999999", "?odoo_ids=1" + strings.Repeat(",1", 200)} {
		if code, _ := do("GET", "/calls/people"+bad, readyKey, ""); code != 400 {
			t.Fatalf("%.30s: %d", bad, code)
		}
	}
	if code, _ := do("GET", "/calls/people?odoo_ids=10", "wrong", ""); code != 401 {
		t.Fatalf("people without the key: %d", code)
	}

	code, out = do("POST", "/calls", readyKey, ask)
	if code != 201 {
		t.Fatalf("send: %d %v", code, out)
	}
	if got := fmt.Sprint(out["people"]); got != "[map[odoo_id:10 state:sent] map[odoo_id:20 state:no_widget] map[odoo_id:30 state:no_account] map[odoo_id:40 state:no_account]]" {
		t.Fatalf("people: %s", got)
	}
	select {
	case cmd := <-woken:
		if cmd.Type != live.CommandWidgetChanged {
			t.Fatalf("wake: %+v", cmd)
		}
	default:
		t.Fatal("the call did not wake the desktop")
	}
	id := out["id"].(string)
	got := messages(mona.ID)
	if len(got) != 1 || got[0].(map[string]any)["action"] != "ready" || got[0].(map[string]any)["body"] != "Ready?" {
		t.Fatalf("mona's widget: %v", got)
	}
	if len(messages(sara.ID)) != 0 || len(messages(outsider.ID)) != 0 {
		t.Fatal("the call reached someone it was not sent to")
	}
	ready := func() []any {
		t.Helper()
		code, out := do("GET", "/calls/"+id, readyKey, "")
		if code != 200 {
			t.Fatalf("answers: %d %v", code, out)
		}
		return out["ready"].([]any)
	}
	if len(ready()) != 0 {
		t.Fatal("nobody answered yet")
	}
	if code, _ := do("POST", "/me/messages/"+id+"/read", as(mona.ID), ""); code != 200 {
		t.Fatalf("confirm: %d", code)
	}
	if got := ready(); len(got) != 1 || got[0].(map[string]any)["odoo_id"] != 10.0 || got[0].(map[string]any)["ready_at"] == nil {
		t.Fatalf("answers: %v", got)
	}

	// It leaves the widget when its time is over, answered or not.
	exec(`UPDATE employee_messages SET expires_at = now() - interval '1 second' WHERE id = $1`, id)
	exec(`UPDATE employee_message_recipients SET read_at = NULL WHERE message_id = $1`, id)
	if got := messages(mona.ID); len(got) != 0 {
		t.Fatalf("an expired call is still shown: %v", got)
	}

	// The key cannot follow what the owner writes to employees.
	code, out = do("POST", "/b/"+biz.ID+"/messages", as(owner.ID), `{"body":"private","all":true}`)
	if code != 201 {
		t.Fatalf("owner message: %d", code)
	}
	if got := messages(mona.ID); len(got) != 1 || got[0].(map[string]any)["action"] != nil {
		t.Fatalf("an owner's message changed: %v", got)
	}
	for path, want := range map[string]int{"/calls/" + out["id"].(string): 404, "/calls/" + uuid.NewString(): 404, "/calls/x": 400, "/calls": 200} {
		if code, _ := do("GET", path, readyKey, ""); code != want {
			t.Fatalf("%s: %d, want %d", path, code, want)
		}
	}
}

func TestReadyCallConfiguration(t *testing.T) {
	if h, err := NewReadyCallHandler(nil, nil, "", ""); h != nil || err != nil {
		t.Fatalf("off: %v %v", h, err)
	}
	id := uuid.NewString()
	for name, v := range map[string][2]string{"short key": {"short", id}, "no key": {"", id}, "no business": {readyKey, ""}, "bad business": {readyKey, "x"}} {
		if h, err := NewReadyCallHandler(nil, nil, v[0], v[1]); h != nil || err == nil {
			t.Errorf("%s was accepted", name)
		}
	}
	for v, want := range map[string]bool{"1.6.19": true, "1.6.20": true, "1.10.0": true, "2.0": true, "v1.6.19-dev": true, "1.6.18": false, "1.5.99": false, "": false, "dev": false} {
		if showsMessages(v) != want {
			t.Errorf("%q: want %v", v, want)
		}
	}
}
