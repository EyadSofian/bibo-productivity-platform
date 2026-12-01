package enterprise

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"sync"
	"time"

	"ctracking/backend/internal/enterprise/directory"

	"github.com/google/uuid"
)

// Connector operations. This closed set is the entire protocol surface: a
// connector cannot be asked to open arbitrary connections or proxy traffic.
const (
	OpAuthenticate = "authenticate"
	OpLookupUser   = "lookup_user"
	OpListUsers    = "list_users"
	OpListGroups   = "list_groups"
	OpTest         = "test"
)

// ErrConnectorOffline means no connector is polling for this organization.
var ErrConnectorOffline = errors.New("directory connector is offline")

// ErrConnectorBusy means the connector's queue is full.
var ErrConnectorBusy = errors.New("directory connector is busy")

// ConnectorJob is what a polling connector receives.
type ConnectorJob struct {
	ID       string            `json:"id"`
	Op       string            `json:"op"`
	Mapping  directory.Mapping `json:"mapping"`
	Username string            `json:"username,omitempty"`
	// Present only for OpAuthenticate. Held in memory only; never logged or
	// persisted on either side.
	Password  string    `json:"password,omitempty"`
	TestKind  string    `json:"test_kind,omitempty"`
	Limit     int       `json:"limit,omitempty"`
	ExpiresAt time.Time `json:"expires_at"`

	connectorID string
	result      chan ConnectorResult
}

// ConnectorResult is what a connector posts back.
type ConnectorResult struct {
	OK        bool                  `json:"ok"`
	ErrorCode string                `json:"error_code,omitempty"`
	Error     string                `json:"error,omitempty"`
	Entry     *directory.Entry      `json:"entry,omitempty"`
	Entries   []directory.Entry     `json:"entries,omitempty"`
	Groups    []directory.Group     `json:"groups,omitempty"`
	Test      *directory.TestResult `json:"test,omitempty"`
}

type connectorQueue struct {
	jobs     chan *ConnectorJob
	lastPoll time.Time
}

// ConnectorHub brokers jobs between the API and connectors' long polls. It is
// in-process: a multi-replica deployment needs a shared queue (documented).
type ConnectorHub struct {
	mu      sync.Mutex
	queues  map[string]*connectorQueue
	pending map[string]*ConnectorJob
}

// NewConnectorHub builds an empty hub.
func NewConnectorHub() *ConnectorHub {
	return &ConnectorHub{queues: map[string]*connectorQueue{}, pending: map[string]*ConnectorJob{}}
}

func (h *ConnectorHub) queue(connectorID string) *connectorQueue {
	q, ok := h.queues[connectorID]
	if !ok {
		q = &connectorQueue{jobs: make(chan *ConnectorJob, 64)}
		h.queues[connectorID] = q
	}
	return q
}

// Online reports whether the connector polled recently.
func (h *ConnectorHub) Online(connectorID string) bool {
	h.mu.Lock()
	defer h.mu.Unlock()
	q, ok := h.queues[connectorID]
	return ok && time.Since(q.lastPoll) < 70*time.Second
}

// Submit queues a job and waits for its result or ctx cancellation.
func (h *ConnectorHub) Submit(ctx context.Context, connectorID string, job ConnectorJob) (ConnectorResult, error) {
	if !h.Online(connectorID) {
		return ConnectorResult{}, ErrConnectorOffline
	}
	deadline, ok := ctx.Deadline()
	if !ok {
		deadline = time.Now().Add(30 * time.Second)
	}
	j := job
	j.ID = uuid.NewString()
	j.ExpiresAt = deadline
	j.connectorID = connectorID
	j.result = make(chan ConnectorResult, 1)

	h.mu.Lock()
	q := h.queue(connectorID)
	h.pending[j.ID] = &j
	h.mu.Unlock()
	defer func() {
		h.mu.Lock()
		delete(h.pending, j.ID)
		h.mu.Unlock()
	}()

	select {
	case q.jobs <- &j:
	default:
		return ConnectorResult{}, ErrConnectorBusy
	}
	select {
	case r := <-j.result:
		return r, nil
	case <-ctx.Done():
		return ConnectorResult{}, fmt.Errorf("%w: connector did not answer in time", directory.ErrUnavailable)
	}
}

// Poll blocks until a job is available for connectorID or wait elapses.
func (h *ConnectorHub) Poll(ctx context.Context, connectorID string, wait time.Duration) *ConnectorJob {
	h.mu.Lock()
	q := h.queue(connectorID)
	q.lastPoll = time.Now()
	h.mu.Unlock()

	timer := time.NewTimer(wait)
	defer timer.Stop()
	for {
		select {
		case j := <-q.jobs:
			if time.Now().After(j.ExpiresAt) {
				continue // its caller already gave up
			}
			h.mu.Lock()
			q.lastPoll = time.Now()
			h.mu.Unlock()
			return j
		case <-timer.C:
			h.mu.Lock()
			q.lastPoll = time.Now()
			h.mu.Unlock()
			return nil
		case <-ctx.Done():
			return nil
		}
	}
}

// Complete delivers a result. A connector may only complete its own jobs.
func (h *ConnectorHub) Complete(connectorID, jobID string, r ConnectorResult) bool {
	h.mu.Lock()
	j, ok := h.pending[jobID]
	h.mu.Unlock()
	if !ok || j.connectorID != connectorID {
		return false
	}
	select {
	case j.result <- r:
	default:
	}
	return true
}

// connectorDirectory implements directory.Directory over the hub.
type connectorDirectory struct {
	hub         *ConnectorHub
	connectorID string
	mapping     directory.Mapping
	timeout     time.Duration
}

// NewConnectorDirectory returns a Directory whose operations run on the
// organization's connector.
func NewConnectorDirectory(hub *ConnectorHub, connectorID string, m directory.Mapping, timeout time.Duration) directory.Directory {
	if timeout <= 0 {
		timeout = 20 * time.Second
	}
	return &connectorDirectory{hub: hub, connectorID: connectorID, mapping: m, timeout: timeout}
}

func (d *connectorDirectory) run(ctx context.Context, job ConnectorJob, longOp bool) (ConnectorResult, error) {
	timeout := d.timeout
	if longOp {
		timeout = 5 * time.Minute
	}
	ctx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()
	job.Mapping = d.mapping
	r, err := d.hub.Submit(ctx, d.connectorID, job)
	if err != nil {
		if errors.Is(err, ErrConnectorOffline) || errors.Is(err, ErrConnectorBusy) {
			return r, fmt.Errorf("%w: %v", directory.ErrUnavailable, err)
		}
		return r, err
	}
	if !r.OK {
		return r, directory.FromCode(r.ErrorCode, r.Error)
	}
	return r, nil
}

func (d *connectorDirectory) Authenticate(ctx context.Context, username, password string) (directory.Entry, error) {
	if password == "" || !directory.ValidUsername(username) {
		return directory.Entry{}, directory.ErrInvalidCredentials
	}
	r, err := d.run(ctx, ConnectorJob{Op: OpAuthenticate, Username: username, Password: password}, false)
	if err != nil {
		return directory.Entry{}, err
	}
	if r.Entry == nil || r.Entry.ExternalID == "" {
		return directory.Entry{}, directory.ErrMissingImmutableID
	}
	return *r.Entry, nil
}

func (d *connectorDirectory) LookupUser(ctx context.Context, username string) (directory.Entry, error) {
	r, err := d.run(ctx, ConnectorJob{Op: OpLookupUser, Username: username}, false)
	if err != nil {
		return directory.Entry{}, err
	}
	if r.Entry == nil {
		return directory.Entry{}, directory.ErrUserNotFound
	}
	return *r.Entry, nil
}

func (d *connectorDirectory) ListUsers(ctx context.Context, limit int) ([]directory.Entry, error) {
	r, err := d.run(ctx, ConnectorJob{Op: OpListUsers, Limit: limit}, true)
	return r.Entries, err
}

func (d *connectorDirectory) ListGroups(ctx context.Context, limit int) ([]directory.Group, error) {
	r, err := d.run(ctx, ConnectorJob{Op: OpListGroups, Limit: limit}, true)
	return r.Groups, err
}

func (d *connectorDirectory) Test(ctx context.Context, kind directory.TestKind, username string) (directory.TestResult, error) {
	r, err := d.run(ctx, ConnectorJob{Op: OpTest, TestKind: string(kind), Username: username}, false)
	if err != nil {
		return directory.TestResult{Kind: kind, OK: false, Code: directory.Code(err), Detail: err.Error()}, nil
	}
	if r.Test == nil {
		return directory.TestResult{Kind: kind, OK: false, Code: "DIRECTORY_ERROR", Detail: "connector returned no result"}, nil
	}
	return *r.Test, nil
}

// ExecuteJob runs one job against a local directory. Used by the connector
// binary; the backend never calls it. The job's mapping may narrow but never
// widen the connector's locally configured base DN.
func ExecuteJob(ctx context.Context, local directory.Config, job ConnectorJob) ConnectorResult {
	fail := func(err error) ConnectorResult {
		return ConnectorResult{OK: false, ErrorCode: directory.Code(err), Error: err.Error()}
	}
	m := job.Mapping
	for _, dn := range []string{m.BaseDN, m.UserSearchBase, m.GroupSearchBase} {
		if dn != "" && !directory.UnderBase(dn, local.BaseDN) {
			return fail(fmt.Errorf("%w: search base is outside the connector's allowed base DN", directory.ErrConfig))
		}
	}
	if m.BaseDN == "" {
		m.BaseDN = local.BaseDN
	}
	cfg := local
	cfg.Mapping = m
	client, err := directory.NewClient(cfg)
	if err != nil {
		return fail(err)
	}
	switch job.Op {
	case OpAuthenticate:
		e, err := client.Authenticate(ctx, job.Username, job.Password)
		if err != nil {
			return fail(err)
		}
		return ConnectorResult{OK: true, Entry: &e}
	case OpLookupUser:
		e, err := client.LookupUser(ctx, job.Username)
		if err != nil {
			return fail(err)
		}
		return ConnectorResult{OK: true, Entry: &e}
	case OpListUsers:
		list, err := client.ListUsers(ctx, job.Limit)
		if err != nil {
			return fail(err)
		}
		return ConnectorResult{OK: true, Entries: list}
	case OpListGroups:
		list, err := client.ListGroups(ctx, job.Limit)
		if err != nil {
			return fail(err)
		}
		return ConnectorResult{OK: true, Groups: list}
	case OpTest:
		res, err := client.Test(ctx, directory.TestKind(job.TestKind), job.Username)
		if err != nil {
			return fail(err)
		}
		return ConnectorResult{OK: true, Test: &res}
	default:
		return fail(fmt.Errorf("%w: unsupported operation", directory.ErrConfig))
	}
}

// MarshalJobForWire is used by the poll handler.
func MarshalJobForWire(j *ConnectorJob) ([]byte, error) { return json.Marshal(j) }
