package qodo

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"reflect"
	"sync"
	"testing"
	"time"
)

// fakeQodo answers each month with what the test put there.
type fakeQodo struct {
	mu     sync.Mutex
	asked  []string
	months map[string]string
	status int
}

func (f *fakeQodo) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	var body struct{ Op, Month string }
	raw, _ := io.ReadAll(r.Body)
	_ = json.Unmarshal(raw, &body)
	f.mu.Lock()
	defer f.mu.Unlock()
	f.asked = append(f.asked, body.Op+" "+body.Month)
	if f.status != 0 {
		w.WriteHeader(f.status)
		return
	}
	fmt.Fprint(w, f.months[body.Month])
}

func (f *fakeQodo) set(change func()) { f.mu.Lock(); defer f.mu.Unlock(); change() }

func attendanceClient(t *testing.T, f *fakeQodo, clock *time.Time) *Client {
	t.Helper()
	srv := httptest.NewServer(f)
	t.Cleanup(srv.Close)
	c, err := New(srv.URL, "0123456789abcdef", "b")
	if err != nil {
		t.Fatal(err)
	}
	var mu sync.Mutex
	c.now = func() time.Time { mu.Lock(); defer mu.Unlock(); return *clock }
	return c
}

const january = `{"linked":true,"connected":true,"found":true,"range":{"dataUntil":"2027-01-10T14:00:00"},"days":[
	{"date":"2027-01-06","status":"absent","punches":[]},
	{"date":"2027-01-07","status":"leave","punches":[],"timeOff":{"type":"Annual","approved":true}},
	{"date":"2027-01-08","status":"off","punches":[]},
	{"date":"2027-01-09","status":"incomplete","first":"09:12:00","last":null,"worked":null,"punches":["09:12:00"]},
	{"date":"2027-01-10","status":"ontime","first":"09:00:00","last":"13:30:00","worked":240.4,"punches":["09:00:00","12:00:00","13:30:00"]}]}`
const december = `{"linked":true,"connected":true,"found":true,"days":[
	{"date":"2026-12-01","status":"absent","punches":[]},
	{"date":"2026-12-31","status":"late","first":"09:40:00","last":"17:00:00","worked":440,"punches":["09:40:00","17:00:00"],"timeOff":{"type":"Late permission","approved":false}}]}`

func TestAttendanceBecomesTheBubblesDays(t *testing.T) {
	clock := time.Date(2027, 1, 10, 15, 0, 0, 0, cairo)
	f := &fakeQodo{months: map[string]string{"2027-01": january, "2026-12": december}}
	c := attendanceClient(t, f, &clock)
	got, err := c.Attendance(context.Background(), "mona@example.test")
	if err != nil {
		t.Fatal(err)
	}
	if !reflect.DeepEqual(f.asked, []string{"attendance 2027-01", "attendance 2026-12"}) {
		t.Fatalf("asked %v", f.asked)
	}
	if got.At.Hour() != 14 {
		t.Fatalf("the time shown must be the newest punch that arrived: %v", got.At)
	}
	states := ""
	for _, d := range got.Days {
		states += d.Date[5:] + " " + d.State + "\n"
	}
	// No gaps, nothing older than 28 days, newest first.
	want := "01-10 present\n01-09 present\n01-08 off\n01-07 leave\n01-06 none\n01-05 unknown\n01-04 unknown\n01-03 unknown\n01-02 unknown\n01-01 unknown\n12-31 present\n"
	if states != want {
		t.Fatalf("got\n%s", states)
	}
	today, single, leave, late := got.Days[0], got.Days[1], got.Days[3], got.Days[10]
	if *today.FirstIn != "2027-01-10T09:00:00+02:00" || !today.Open || today.LastOut != nil || today.Minutes != 240 {
		t.Fatalf("three punches today mean still in: %+v", today)
	}
	if single.Open || single.LastOut != nil {
		t.Fatalf("one punch on an older day is not still open: %+v", single)
	}
	if leave.Note != "Annual" || late.Note != "" || *late.LastOut != "2026-12-31T17:00:00+02:00" {
		t.Fatalf("%+v %+v", leave, late)
	}
}

func TestAPendingDayIsOnlyWaitingToday(t *testing.T) {
	d := qodoDay{Date: "2027-01-09", Status: "pending"}
	if a, b := bubbleDay(d, "2027-01-09").State, bubbleDay(d, "2027-01-10").State; a != "waiting" || b != "unknown" {
		t.Fatal(a, b)
	}
}

func TestAnOutageKeepsTheLastAttendance(t *testing.T) {
	var mu sync.Mutex
	clock := time.Date(2027, 1, 30, 15, 0, 0, 0, cairo)
	f := &fakeQodo{months: map[string]string{"2027-01": january}}
	c := attendanceClient(t, f, &clock)
	c.now = func() time.Time { mu.Lock(); defer mu.Unlock(); return clock }
	ask := func() (*Attendance, error) { return c.Attendance(context.Background(), "mona@example.test") }
	settle := func() {
		t.Helper()
		for range 200 {
			c.mu.Lock()
			running := c.days["mona@example.test"].running
			c.mu.Unlock()
			if running == nil {
				return
			}
			time.Sleep(5 * time.Millisecond)
		}
		t.Fatal("the refresh never ended")
	}
	if _, err := ask(); err != nil {
		t.Fatal(err)
	}
	_, _ = ask()
	if f.set(func() {}); len(f.asked) != 1 {
		t.Fatalf("asked again within five minutes: %v", f.asked)
	}
	f.set(func() { f.status = 503 })
	pass := func(d time.Duration) { mu.Lock(); clock = clock.Add(d); mu.Unlock() }
	pass(6 * time.Minute)
	_, _ = ask()
	settle()
	if got, err := ask(); err != nil || len(got.Days) == 0 {
		t.Fatalf("an outage must not empty the calendar: %v", err)
	}
	pass(13 * time.Hour)
	_, _ = ask()
	settle()
	if got, err := ask(); err == nil {
		t.Fatalf("half a day old is no longer shown: %+v", got)
	}
}

func TestSomeoneWithoutAFingerprintRecord(t *testing.T) {
	clock := time.Date(2027, 1, 30, 15, 0, 0, 0, cairo)
	for _, answer := range []string{`{"linked":false}`, `{"linked":true,"connected":true,"found":false}`} {
		c := attendanceClient(t, &fakeQodo{months: map[string]string{"2027-01": answer}}, &clock)
		if _, err := c.Attendance(context.Background(), "x@example.test"); !errors.Is(err, ErrNoRecord) {
			t.Fatal(answer, err)
		}
	}
}
