package handlers

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"regexp"
	"strings"
	"testing"

	"ctracking/backend/internal/auth"
	"ctracking/backend/internal/store"
	"ctracking/backend/internal/testutil"

	"github.com/gin-gonic/gin"
)

func TestResetEmployeePassword(t *testing.T) {
	gin.SetMode(gin.TestMode)
	ctx := context.Background()
	pool := testutil.Pool(t)
	st := store.New(pool)
	tok := auth.NewManager("test-secret")
	tok.SetSessionChecker(st)
	must := func(err error) {
		t.Helper()
		if err != nil {
			t.Fatal(err)
		}
	}
	owner, err := st.CreateUser(ctx, "owner@example.test", "", "x", "Owner", "")
	must(err)
	other, err := st.CreateUser(ctx, "other@example.test", "", "x", "Other", "")
	must(err)
	biz, err := st.CreateBusiness(ctx, owner.ID, "Main", "team")
	must(err)
	foreign, err := st.CreateBusiness(ctx, other.ID, "Foreign", "team")
	must(err)
	oldHash, err := auth.HashPassword("old-password")
	must(err)
	employee := func(name string) string {
		t.Helper()
		e, _, err := st.CreateEmployee(ctx, owner.ID, &biz.ID, name+"@example.test", "", oldHash, name)
		must(err)
		return e.ID
	}

	r := gin.New()
	authH, ownerH := NewAuthHandler(st, tok), NewOwnerHandler(st, tok, false)
	r.POST("/login", authH.Login)
	r.POST("/refresh", authH.Refresh)
	authed := r.Group("", tok.Required())
	authed.GET("/me", authH.Me)
	authed.POST("/b/:id/e/:employee_id", ownerH.ResetEmployeePassword)
	call := func(method, path, access, body string) (int, map[string]any, http.Header) {
		t.Helper()
		req := httptest.NewRequest(method, path, strings.NewReader(body))
		req.Header.Set("Content-Type", "application/json")
		if access != "" {
			req.Header.Set("Authorization", "Bearer "+access)
		}
		rec := httptest.NewRecorder()
		r.ServeHTTP(rec, req)
		out := map[string]any{}
		_ = json.Unmarshal(rec.Body.Bytes(), &out)
		return rec.Code, out, rec.Header()
	}
	token := func(userID string) string {
		t.Helper()
		sid, jti, err := st.CreateAuthSession(ctx, store.NewSessionInput{UserID: userID, AuthMethod: "local"})
		must(err)
		pair, err := tok.IssueSession(userID, auth.SessionSpec{SessionID: sid, RefreshJTI: jti})
		must(err)
		return pair.AccessToken
	}
	hashOf := func(id string) (h string) {
		t.Helper()
		must(pool.QueryRow(ctx, `SELECT password_hash FROM users WHERE id = $1`, id).Scan(&h))
		return h
	}
	ownerTok, otherTok := token(owner.ID), token(other.ID)

	mona := employee("mona")
	monaTok := token(mona)
	legacy, err := tok.Issue(mona)
	must(err)
	// Cache the live verdict, so the reset has to drop it to take effect at once.
	if code, _, _ := call("GET", "/me", monaTok, ""); code != 200 {
		t.Fatalf("employee before reset: %d", code)
	}

	// Refused cases leave the password alone.
	shared, directory, suspended := employee("shared"), employee("directory"), employee("suspended")
	bizOwner := employee("bizowner")
	_, err = pool.Exec(ctx, `INSERT INTO memberships (user_id, business_id, role) VALUES ($1, $2, 'employee')`, shared, foreign.ID)
	must(err)
	_, err = pool.Exec(ctx, `UPDATE users SET auth_source = 'ldap' WHERE id = $1`, directory)
	must(err)
	_, err = pool.Exec(ctx, `UPDATE memberships SET status = 'suspended' WHERE user_id = $1`, suspended)
	must(err)
	_, err = st.CreateBusiness(ctx, bizOwner, "Own", "team")
	must(err)
	for name, tc := range map[string]struct {
		tok, biz, id string
		code         int
		reason       string
	}{
		"another owner":              {otherTok, biz.ID, mona, 404, "NOT_FOUND"},
		"another owner, own biz":     {otherTok, foreign.ID, mona, 404, "NOT_FOUND"},
		"the employee":               {monaTok, biz.ID, mona, 404, "NOT_FOUND"},
		"the owner's own account":    {ownerTok, biz.ID, owner.ID, 404, "NOT_FOUND"},
		"malformed id":               {ownerTok, biz.ID, "nope", 404, "NOT_FOUND"},
		"member of another business": {ownerTok, biz.ID, shared, 409, "SHARED_ACCOUNT"},
		"owns a business":            {ownerTok, biz.ID, bizOwner, 409, "SHARED_ACCOUNT"},
		"directory account":          {ownerTok, biz.ID, directory, 409, "DIRECTORY_ACCOUNT"},
		"suspended":                  {ownerTok, biz.ID, suspended, 409, "ACCOUNT_INACTIVE"},
	} {
		code, body, _ := call("POST", "/b/"+tc.biz+"/e/"+tc.id, tc.tok, "")
		if code != tc.code || body["code"] != tc.reason || body["password"] != nil {
			t.Errorf("%s: %d %v", name, code, body)
		}
	}
	for _, id := range []string{mona, shared, bizOwner, directory, suspended} {
		if hashOf(id) != oldHash {
			t.Errorf("refused reset changed the password of %s", id)
		}
	}

	code, body, header := call("POST", "/b/"+biz.ID+"/e/"+mona, ownerTok, "")
	password, _ := body["password"].(string)
	if code != 200 || !regexp.MustCompile(`^([a-z2-9]{4}-){2}[a-z2-9]{4}$`).MatchString(password) || header.Get("Cache-Control") != "no-store" {
		t.Fatalf("reset: %d %q %q", code, password, header.Get("Cache-Control"))
	}
	if code, _, _ := call("GET", "/me", monaTok, ""); code != 401 {
		t.Errorf("old session still works: %d", code)
	}
	if code, _, _ := call("POST", "/refresh", "", `{"refresh_token":"`+legacy.RefreshToken+`"}`); code != 401 {
		t.Errorf("pre-session token still works: %d", code)
	}
	if code, _, _ := call("POST", "/login", "", `{"identifier":"mona@example.test","password":"old-password"}`); code != 401 {
		t.Errorf("old password still works: %d", code)
	}
	if code, _, _ := call("POST", "/login", "", `{"identifier":"mona@example.test","password":"`+password+`"}`); code != 200 {
		t.Errorf("new password: %d", code)
	}
	if code, _, _ := call("GET", "/me", ownerTok, ""); code != 200 {
		t.Errorf("owner was signed out: %d", code)
	}

	events, err := st.ListAudit(ctx, biz.ID, store.AuditQuery{Action: "employee.password_reset", Limit: 10})
	must(err)
	if len(events) != 1 || events[0].ActorID != owner.ID || events[0].TargetID != mona {
		t.Fatalf("audit: %+v", events)
	}
	if raw, _ := json.Marshal(events); strings.Contains(string(raw), password) {
		t.Fatal("audit contains the password")
	}
}
