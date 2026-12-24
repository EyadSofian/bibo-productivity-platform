package handlers

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"ctracking/backend/internal/auth"
	"ctracking/backend/internal/live"
	"ctracking/backend/internal/qodo"
	"ctracking/backend/internal/store"
	"ctracking/backend/internal/testutil"

	"github.com/gin-gonic/gin"
	"github.com/golang-jwt/jwt/v5"
	"github.com/google/uuid"
)

func TestWidgetFeedSettingsAndMessages(t *testing.T) {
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
	_, err := pool.Exec(ctx, `DROP SCHEMA IF EXISTS ai CASCADE`)
	must(err)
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
	outsider, _, err := st.CreateEmployee(ctx, other.ID, &foreign.ID, "ceo@example.test", "", "x", "Outsider")
	must(err)
	device := uuid.NewString()
	_, err = pool.Exec(ctx, `INSERT INTO devices (id, user_id, business_id) VALUES ($1, $2, $3)`, device, mona.ID, biz.ID)
	must(err)

	asked := []string{}
	down := false
	qodoSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		claims := jwt.MapClaims{}
		_, err := jwt.ParseWithClaims(strings.TrimPrefix(r.Header.Get("Authorization"), "Bearer "), claims,
			func(*jwt.Token) (any, error) { return []byte("0123456789abcdef"), nil })
		if err != nil || down {
			w.WriteHeader(500)
			return
		}
		sub := claims["sub"].(string)
		asked = append(asked, sub)
		if sub != "mona@example.test" {
			w.WriteHeader(404)
			fmt.Fprint(w, `{"error":"unknown_user"}`)
			return
		}
		fmt.Fprint(w, `{"open":[
			{"id":"q 1","title":"Later","dueDate":null,"state":"assigned"},
			{"id":"q2","title":"Late","dueDate":"2020-01-01","state":"working","overdue":true},
			{"id":"q3","title":"In review","dueDate":null,"state":"submitted"}]}`)
	}))
	defer qodoSrv.Close()
	client, err := qodo.New(qodoSrv.URL, "0123456789abcdef", biz.ID)
	must(err)

	bus := live.NewCommandBus()
	woken, cancel := bus.Subscribe(device)
	defer cancel()
	expectWake := func(what string) {
		t.Helper()
		select {
		case cmd := <-woken:
			if cmd.Type != live.CommandWidgetChanged {
				t.Fatalf("%s: %+v", what, cmd)
			}
		default:
			t.Fatalf("%s did not wake the agent", what)
		}
	}
	build := func(q *qodo.Client) func(method, path, user, body string) (int, map[string]any) {
		r := gin.New()
		h, ownerH, taskH := NewWidgetHandler(st, bus, q), NewOwnerHandler(st, tok, false).WithCommands(bus), NewTaskHandler(st, bus)
		a := r.Group("", tok.Required())
		a.GET("/me/widget", h.Feed)
		a.POST("/me/messages/:message_id/read", h.ReadMessage)
		a.GET("/b/:id/widget", h.Overview)
		a.POST("/b/:id/messages", h.SendMessage)
		a.PATCH("/b/:id/settings", ownerH.UpdateSettings)
		a.POST("/tasks", taskH.Create)
		return func(method, path, user, body string) (int, map[string]any) {
			t.Helper()
			pair, err := tok.Issue(user)
			must(err)
			req := httptest.NewRequest(method, path, strings.NewReader(body))
			req.Header.Set("Authorization", "Bearer "+pair.AccessToken)
			rec := httptest.NewRecorder()
			r.ServeHTTP(rec, req)
			out := map[string]any{}
			_ = json.Unmarshal(rec.Body.Bytes(), &out)
			return rec.Code, out
		}
	}
	call := build(client)
	now := time.Now().Unix()
	feedPath := fmt.Sprintf("/me/widget?from=%d&to=%d&lang=ar", now-3600, now+1)
	feed := func(user string) map[string]any {
		t.Helper()
		code, out := call("GET", feedPath, user, "")
		if code != 200 {
			t.Fatalf("feed: %d %v", code, out)
		}
		return out
	}

	// Defaults, and Qodo tasks: most pressing first, none waiting for a reviewer.
	f := feed(mona.ID)
	settings := f["settings"].(map[string]any)
	if settings["enabled"] != true || len(settings["sections"].([]any)) != len(store.WidgetSections) || settings["idle_alert_minutes"] != 10.0 {
		t.Fatalf("defaults: %v", settings)
	}
	tasks := f["tasks"].([]any)
	if f["qodo"] != "ok" || len(tasks) != 2 || tasks[0].(map[string]any)["title"] != "Late" ||
		tasks[1].(map[string]any)["url"] != qodoSrv.URL+"/tasks?task=q+1" || f["task_counts"].(map[string]any)["overdue"] != 1.0 {
		t.Fatalf("qodo tasks: %v", f)
	}
	if f["work"].(map[string]any)["day"] != "" {
		t.Fatalf("no analysis yet: %v", f["work"])
	}
	feed(mona.ID)
	if len(asked) != 1 {
		t.Fatalf("a second read within seconds must not ask Qodo again: %v", asked)
	}
	if got := feed(sara.ID)["qodo"]; got != "no_account" {
		t.Fatalf("sara: %v", got)
	}
	// Someone in another company never reaches Qodo, whatever e-mail they use.
	if got := feed(outsider.ID)["qodo"]; got != "off" {
		t.Fatalf("outsider: %v", got)
	}
	for _, e := range asked {
		if e == "ceo@example.test" {
			t.Fatal("Qodo was asked about another company's member")
		}
	}

	// A Qodo outage leaves the rest of the feed working.
	down = true
	fresh, err := qodo.New(qodoSrv.URL, "0123456789abcdef", biz.ID)
	must(err)
	call = build(fresh)
	if code, out := call("POST", "/tasks", owner.ID, fmt.Sprintf(`{"business_id":%q,"assignee_user_id":%q,"title":"Call back"}`, biz.ID, mona.ID)); code != 201 {
		t.Fatalf("create task: %d %v", code, out)
	}
	expectWake("a new task")
	f = feed(mona.ID)
	if tasks = f["tasks"].([]any); f["qodo"] != "unavailable" || len(tasks) != 1 || tasks[0].(map[string]any)["source"] != "bibo" {
		t.Fatalf("during an outage: %v", f)
	}

	// Settings.
	settingsPath := "/b/" + biz.ID + "/settings"
	for _, bad := range []string{`{"widget_sections":["score"]}`, `{"widget_sections":null}`, `{"idle_alert_minutes":-1}`, `{"idle_alert_minutes":null}`, `{"widget_enabled":"no"}`} {
		if code, _ := call("PATCH", settingsPath, owner.ID, bad); code != 400 {
			t.Fatalf("%s: %d", bad, code)
		}
	}
	good := `{"widget_enabled":false,"widget_sections":["tasks","hours","tasks"],"notify_new_tasks":false,"idle_alert_minutes":0}`
	if code, _ := call("PATCH", settingsPath, mona.ID, good); code != 403 {
		t.Fatalf("an employee changed the settings: %d", code)
	}
	if code, out := call("PATCH", settingsPath, owner.ID, good); code != 200 {
		t.Fatalf("settings: %d %v", code, out)
	}
	expectWake("new settings")
	settings = feed(mona.ID)["settings"].(map[string]any)
	if settings["enabled"] != false || fmt.Sprint(settings["sections"]) != "[hours tasks]" || settings["notify_new_tasks"] != false || settings["idle_alert_minutes"] != 0.0 {
		t.Fatalf("saved settings: %v", settings)
	}

	// Messages.
	msgPath := "/b/" + biz.ID + "/messages"
	for body, want := range map[string]int{
		`{"body":" ","all":true}`: 400,
		`{"body":"hi"}`:           400,
		`{"body":"hi","all":true,"user_ids":["` + mona.ID + `"]}`:            400,
		`{"body":"hi","user_ids":["x"]}`:                                     400,
		`{"body":"hi","user_ids":["` + mona.ID + `","` + outsider.ID + `"]}`: 404,
		`{"body":"` + strings.Repeat("م", 1001) + `","all":true}`:            400,
	} {
		if code, _ := call("POST", msgPath, owner.ID, body); code != want {
			t.Fatalf("%.60s: %d, want %d", body, code, want)
		}
	}
	if code, _ := call("POST", msgPath, other.ID, `{"body":"hi","all":true}`); code != 403 {
		t.Fatalf("another owner sent a message: %d", code)
	}
	if code, out := call("POST", msgPath, owner.ID, `{"body":"اجتماع الساعة 3","all":true}`); code != 201 || out["recipients"] != 2.0 {
		t.Fatalf("send to all: %d %v", code, out)
	}
	expectWake("a message")
	if code, _ := call("POST", msgPath, owner.ID, `{"body":"Mona only","user_ids":["`+mona.ID+`","`+mona.ID+`"]}`); code != 201 {
		t.Fatalf("send to one: %d", code)
	}
	if n := len(feed(sara.ID)["messages"].([]any)); n != 1 {
		t.Fatalf("sara sees %d messages", n)
	}
	mine := feed(mona.ID)["messages"].([]any)
	if len(mine) != 2 || mine[0].(map[string]any)["body"] != "Mona only" {
		t.Fatalf("mona: %v", mine)
	}
	id := mine[0].(map[string]any)["id"].(string)
	if code, _ := call("POST", "/me/messages/"+id+"/read", sara.ID, ""); code != 404 {
		t.Fatalf("sara read mona's message: %d", code)
	}
	if code, _ := call("POST", "/me/messages/"+id+"/read", mona.ID, ""); code != 200 {
		t.Fatalf("read: %d", code)
	}
	if code, _ := call("GET", "/b/"+biz.ID+"/widget", mona.ID, ""); code != 403 {
		t.Fatalf("an employee opened the owner's list: %d", code)
	}
	code, over := call("GET", "/b/"+biz.ID+"/widget", owner.ID, "")
	sent := over["messages"].([]any)
	if code != 200 || over["qodo_linked"] != true || len(sent) != 2 ||
		sent[0].(map[string]any)["read_count"] != 1.0 || sent[1].(map[string]any)["read_count"] != 0.0 || len(sent[1].(map[string]any)["recipients"].([]any)) != 2 {
		t.Fatalf("owner's list: %d %v", code, over)
	}
}

func TestQodoLinkNeedsACompleteSafeConfiguration(t *testing.T) {
	if c, err := qodo.New("", "", ""); c != nil || err != nil {
		t.Fatalf("not configured: %v %v", c, err)
	}
	for name, v := range map[string][3]string{
		"no business":  {"https://q.example", "0123456789abcdef", ""},
		"short secret": {"https://q.example", "short", "b"},
		"no secret":    {"https://q.example", "", "b"},
		"plain http":   {"http://q.example", "0123456789abcdef", "b"},
		"no host":      {"q.example", "0123456789abcdef", "b"},
	} {
		if c, err := qodo.New(v[0], v[1], v[2]); c != nil || err == nil {
			t.Errorf("%s was accepted", name)
		}
	}
}
