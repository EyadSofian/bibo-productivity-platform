package store

import (
	"context"
	"encoding/json"
	"reflect"
	"strings"
	"testing"
	"time"

	"ctracking/backend/internal/testutil"
)

func TestOwnWorkShowsOnlyTheCallersWork(t *testing.T) {
	ctx := context.Background()
	pool := testutil.Pool(t)
	s := New(pool)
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
	owner, err := s.CreateUser(ctx, "owner@example.test", "", "x", "Owner", "")
	must(err)
	mona, biz, err := s.CreateEmployee(ctx, owner.ID, nil, "mona@example.test", "", "x", "Mona")
	must(err)
	sara, _, err := s.CreateEmployee(ctx, owner.ID, &biz.ID, "sara@example.test", "", "x", "Sara")
	must(err)

	now := time.Now().Unix()
	from, to := now-3600, now+1

	exec(`DROP SCHEMA IF EXISTS ai CASCADE`)
	items, built, err := s.OwnWork(ctx, mona.ID, from, to, "ar")
	if err != nil || len(items) != 0 || built != nil {
		t.Fatalf("without the AI layer: %v %v %v", items, built, err)
	}

	exec(`CREATE SCHEMA ai`)
	defer pool.Exec(ctx, `DROP SCHEMA ai CASCADE`)
	exec(`CREATE TABLE ai.daily_reports (business_id uuid, user_id uuid, day date, language text,
	      final boolean, built_at timestamptz DEFAULT now(), report jsonb)`)
	add := func(userID string, daysAgo int, lang, report string) {
		exec(`INSERT INTO ai.daily_reports (business_id, user_id, day, language, final, report)
		      VALUES ($1, $2, (to_timestamp($3) AT TIME ZONE 'Africa/Cairo')::date - $4::int, $5, false, $6)`,
			biz.ID, userID, now, daysAgo, lang, report)
	}
	add(mona.ID, 0, "ar", `{"metrics":{"score":41},"analysis":{"concerns":["slow"]},"work":{"match":"partly","tasks":[
	  {"title":"Invoices","detail":"Reviewed December","minutes":90,"first":"09:30","last":"11:00","relation":"core","confidence":"high",
	   "evidence":[{"kind":"app","source":"Excel","title":"dec.xlsx","minutes":70,"url":null}]},
	  {"title":"Mail","minutes":10,"first":"09:00","last":"09:10","relation":"unclear"},
	  {"title":"Videos","minutes":20,"first":"11:00","last":"11:20","relation":"non_work"}]}}`)
	add(mona.ID, 0, "en", `{"work":{"tasks":[{"title":"Invoices EN","minutes":90,"relation":"core"}]}}`)
	add(mona.ID, 5, "ar", `{"work":{"tasks":[{"title":"Old","minutes":1,"relation":"core"}]}}`)
	add(sara.ID, 0, "ar", `{"work":null}`)

	items, built, err = s.OwnWork(ctx, mona.ID, from, to, "ar")
	must(err)
	want := []WorkItem{
		{"Mail", "", 10, "09:00", "09:10", []WorkSource{}},
		{"Invoices", "Reviewed December", 90, "09:30", "11:00", []WorkSource{{"Excel", "dec.xlsx", 70}}},
	}
	if !reflect.DeepEqual(items, want) || built == nil {
		t.Fatalf("items = %+v built = %v", items, built)
	}
	raw, _ := json.Marshal(items)
	for _, private := range []string{"score", "concerns", "relation", "confidence"} {
		if strings.Contains(string(raw), private) {
			t.Errorf("owner-only field %q reached the employee: %s", private, raw)
		}
	}
	if items, _, err = s.OwnWork(ctx, mona.ID, from, to, "en"); err != nil || len(items) != 1 || items[0].Title != "Invoices EN" {
		t.Errorf("english: %+v %v", items, err)
	}
	if items, _, err = s.OwnWork(ctx, sara.ID, from, to, "ar"); err != nil || len(items) != 0 {
		t.Errorf("a report without work: %+v %v", items, err)
	}
}
