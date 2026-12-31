// Package qodo reads a person's own tasks and fingerprint attendance from Qodo, the
// company's workspace, through its signed app bridge (POST /api/app-bridge, ops
// "tasks" and "attendance").
//
// Qodo trusts the e-mail inside a signed request, so the caller decides whose
// record is read: it must only pass the e-mail of the signed-in person, and only
// for members of the one business that owns the Qodo workspace (BusinessID).
package qodo

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strings"
	"sync"
	"time"

	"github.com/golang-jwt/jwt/v5"
)

const (
	issuer   = "qodo-bridge"
	audience = "qodo-app-bridge"
	// minSecret is the shortest secret Qodo accepts.
	minSecret = 16
	timeout   = 6 * time.Second
	// freshFor keeps a person's several devices, and the pushes that make them
	// all ask at once, to one Qodo request.
	freshFor = 45 * time.Second
	maxBody  = 1 << 20
)

// ErrNoAccount: Qodo has no active account for this e-mail.
var ErrNoAccount = errors.New("no Qodo account")

// Task is one open task assigned to the person.
type Task struct {
	ID       string  `json:"id"`
	Title    string  `json:"title"`
	DueDate  *string `json:"dueDate"`
	Priority string  `json:"priority"`
	State    string  `json:"state"` // assigned | working | submitted | signed_off
	Overdue  bool    `json:"overdue"`
	DueToday bool    `json:"dueToday"`
	URL      string  `json:"-"`
}

// Client is nil when the link is not configured.
type Client struct {
	BusinessID string
	base       string
	secret     []byte
	http       *http.Client
	now        func() time.Time

	mu    sync.Mutex
	cache map[string]entry
	days  map[string]*attendanceEntry
}

type entry struct {
	at    time.Time
	tasks []Task
	err   error
}

// New returns nil, nil when nothing is configured, and an error when the
// configuration is incomplete or unsafe.
func New(baseURL, secret, businessID string) (*Client, error) {
	if baseURL == "" && secret == "" {
		return nil, nil
	}
	if baseURL == "" || businessID == "" || len(secret) < minSecret {
		return nil, fmt.Errorf("QODO_URL, QODO_BRIDGE_SECRET (%d+ characters) and QODO_BUSINESS_ID are all required", minSecret)
	}
	u, err := url.Parse(baseURL)
	local := err == nil && (u.Hostname() == "localhost" || u.Hostname() == "127.0.0.1")
	if err != nil || u.Host == "" || (u.Scheme != "https" && !(u.Scheme == "http" && local)) {
		return nil, errors.New("QODO_URL must be an https URL")
	}
	return &Client{
		BusinessID: businessID,
		base:       strings.TrimRight(baseURL, "/"),
		secret:     []byte(secret),
		http: &http.Client{
			// The request carries a credential; it goes to the configured host only.
			CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
		},
		now:   time.Now,
		cache: map[string]entry{},
		days:  map[string]*attendanceEntry{},
	}, nil
}

// OpenTasks returns the person's open tasks, most pressing first.
func (c *Client) OpenTasks(ctx context.Context, email string) ([]Task, error) {
	now := c.now()
	c.mu.Lock()
	hit, ok := c.cache[email]
	c.mu.Unlock()
	if ok && now.Sub(hit.at) < freshFor {
		return hit.tasks, hit.err
	}
	tasks, err := c.fetch(ctx, email)
	if ctx.Err() != nil {
		return nil, ctx.Err() // the caller left; says nothing about Qodo
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	for key, e := range c.cache {
		if now.Sub(e.at) >= freshFor {
			delete(c.cache, key)
		}
	}
	c.cache[email] = entry{at: now, tasks: tasks, err: err}
	return tasks, err
}

func (c *Client) fetch(ctx context.Context, email string) ([]Task, error) {
	ctx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()
	var out struct {
		Open []Task `json:"open"`
	}
	if err := c.ask(ctx, email, map[string]string{"op": "tasks"}, &out); err != nil {
		return nil, err
	}
	for i := range out.Open {
		out.Open[i].URL = c.base + "/tasks?task=" + url.QueryEscape(out.Open[i].ID)
	}
	return out.Open, nil
}

// ask sends one operation signed for this person. The caller bounds ctx.
func (c *Client) ask(ctx context.Context, email string, operation map[string]string, out any) error {
	body, err := json.Marshal(operation)
	if err != nil {
		return err
	}
	digest := sha256.Sum256(body)
	now := c.now()
	token, err := jwt.NewWithClaims(jwt.SigningMethodHS256, jwt.MapClaims{
		"iss": issuer, "aud": audience, "sub": strings.ToLower(email),
		"iat": now.Unix(), "exp": now.Add(time.Minute).Unix(),
		// Binds the token to this exact body.
		"h": base64.RawURLEncoding.EncodeToString(digest[:]),
	}).SignedString(c.secret)
	if err != nil {
		return err
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, c.base+"/api/app-bridge", bytes.NewReader(body))
	if err != nil {
		return err
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Authorization", "Bearer "+token)
	resp, err := c.http.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	switch resp.StatusCode {
	case http.StatusOK:
	case http.StatusNotFound, http.StatusForbidden:
		// 404 also means "no such route"; only Qodo's own answer is about the account.
		var refusal struct {
			Error string `json:"error"`
		}
		_ = json.NewDecoder(io.LimitReader(resp.Body, maxBody)).Decode(&refusal)
		if refusal.Error == "unknown_user" || refusal.Error == "forbidden" {
			return ErrNoAccount
		}
		return fmt.Errorf("qodo answered %d", resp.StatusCode)
	default:
		return fmt.Errorf("qodo answered %d", resp.StatusCode)
	}
	if err := json.NewDecoder(io.LimitReader(resp.Body, maxBody)).Decode(out); err != nil {
		return fmt.Errorf("qodo answer: %w", err)
	}
	return nil
}
