// Command directory-connector is the Enterprise Directory Connector: a small,
// organization-operated agent that lets a cloud-hosted BiBo backend use an LDAP
// directory on a private network without exposing any LDAP port.
//
// It makes outbound HTTPS long-poll requests only. The LDAP host and the
// service-account credentials live here, in the customer's network; the
// backend sends typed operations (authenticate, look up, list, test) with the
// non-secret attribute mapping and receives mapped results. The connector
// refuses any search base outside its own configured base DN and never
// contacts a host other than its configured directory.
//
// Configuration (environment; *_FILE variants read the value from a file):
//
//	BIBO_BACKEND_URL           https://workforce.example.com   (required)
//	BIBO_CONNECTOR_TOKEN[_FILE] bdc_...                        (required)
//	LDAP_HOST, LDAP_PORT        directory endpoint             (required)
//	LDAP_SECURITY               ldaps | starttls               (default ldaps)
//	LDAP_BASE_DN                upper bound for every search   (required)
//	LDAP_BIND_DN                read-only service account      (required)
//	LDAP_BIND_PASSWORD[_FILE]                                  (required)
//	LDAP_CA_FILE                PEM bundle for a private CA    (optional)
//	LDAP_CONNECT_TIMEOUT_S, LDAP_SEARCH_TIMEOUT_S              (default 10/15)
//	LDAP_ALLOWED_PORTS          default 389,636,3268,3269
//	CONNECTOR_CONCURRENCY       parallel jobs (default 4, max 16)
//	BIBO_ALLOW_HTTP_BACKEND     true only for local development against http://localhost
package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"math/rand/v2"
	"net/http"
	"net/url"
	"os"
	"os/signal"
	"strconv"
	"strings"
	"syscall"
	"time"

	"ctracking/backend/internal/enterprise"
	"ctracking/backend/internal/enterprise/directory"
)

// Version is set at build time with -ldflags "-X main.Version=...".
var Version = "dev"

type config struct {
	backend     string
	token       string
	ldap        directory.Config
	concurrency int
}

func main() {
	log := slog.New(slog.NewJSONHandler(os.Stdout, &slog.HandlerOptions{Level: slog.LevelInfo}))
	if len(os.Args) > 1 && (os.Args[1] == "--version" || os.Args[1] == "version") {
		fmt.Println(Version)
		return
	}
	cfg, err := load()
	if err != nil {
		log.Error("configuration invalid", "error", err.Error())
		os.Exit(2)
	}
	if len(os.Args) > 1 && os.Args[1] == "--check" {
		os.Exit(selfCheck(log, cfg))
	}
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	log.Info("directory connector starting", "version", Version, "backend", cfg.backend,
		"ldap_host", cfg.ldap.Host, "ldap_port", cfg.ldap.Port, "security", cfg.ldap.Security)
	if err := run(ctx, log, cfg); err != nil && !errors.Is(err, context.Canceled) {
		log.Error("connector stopped", "error", err.Error())
		os.Exit(1)
	}
}

func env(key, def string) string {
	if v := strings.TrimSpace(os.Getenv(key)); v != "" {
		return v
	}
	if path := strings.TrimSpace(os.Getenv(key + "_FILE")); path != "" {
		b, err := os.ReadFile(path)
		if err == nil {
			return strings.TrimSpace(string(b))
		}
	}
	return def
}

func atoi(s string, def int) int {
	n, err := strconv.Atoi(s)
	if err != nil {
		return def
	}
	return n
}

func load() (config, error) {
	c := config{
		backend:     strings.TrimRight(env("BIBO_BACKEND_URL", ""), "/"),
		token:       env("BIBO_CONNECTOR_TOKEN", ""),
		concurrency: atoi(env("CONNECTOR_CONCURRENCY", "4"), 4),
	}
	u, err := url.Parse(c.backend)
	if err != nil || u.Host == "" {
		return c, errors.New("BIBO_BACKEND_URL must be an absolute URL")
	}
	if u.Scheme != "https" {
		local := u.Hostname() == "localhost" || u.Hostname() == "127.0.0.1"
		if !(u.Scheme == "http" && local && env("BIBO_ALLOW_HTTP_BACKEND", "") == "true") {
			return c, errors.New("BIBO_BACKEND_URL must use https")
		}
	}
	if !enterprise.HasPrefix(c.token, enterprise.PrefixConnector) {
		return c, errors.New("BIBO_CONNECTOR_TOKEN is missing or malformed")
	}
	if c.concurrency < 1 || c.concurrency > 16 {
		c.concurrency = 4
	}
	c.ldap = directory.Config{
		Host:            env("LDAP_HOST", ""),
		Port:            atoi(env("LDAP_PORT", "636"), 636),
		Security:        env("LDAP_SECURITY", directory.SecurityLDAPS),
		BaseDN:          env("LDAP_BASE_DN", ""),
		BindDN:          env("LDAP_BIND_DN", ""),
		BindPassword:    env("LDAP_BIND_PASSWORD", ""),
		ConnectTimeoutS: atoi(env("LDAP_CONNECT_TIMEOUT_S", "10"), 10),
		SearchTimeoutS:  atoi(env("LDAP_SEARCH_TIMEOUT_S", "15"), 15),
		// Inside the customer network private addresses are the norm; the
		// target is still fixed to the configured host.
		AllowPrivateTargets: true,
	}
	for _, p := range strings.Split(env("LDAP_ALLOWED_PORTS", ""), ",") {
		if n := atoi(strings.TrimSpace(p), 0); n > 0 {
			c.ldap.AllowedPorts = append(c.ldap.AllowedPorts, n)
		}
	}
	if path := env("LDAP_CA_FILE", ""); path != "" {
		b, err := os.ReadFile(path)
		if err != nil {
			return c, fmt.Errorf("read LDAP_CA_FILE: %w", err)
		}
		c.ldap.CACertPEM = string(b)
	}
	if err := directory.ValidateConnection(c.ldap); err != nil {
		return c, err
	}
	if c.ldap.BaseDN == "" || c.ldap.BindDN == "" || c.ldap.BindPassword == "" {
		return c, errors.New("LDAP_BASE_DN, LDAP_BIND_DN and LDAP_BIND_PASSWORD are required")
	}
	return c, nil
}

// selfCheck verifies TLS and the service bind locally, without the backend.
func selfCheck(log *slog.Logger, cfg config) int {
	m := directory.Mapping{UserFilter: "(uid={username})", UserListFilter: "(objectClass=*)", GroupFilter: "(objectClass=*)",
		AttrUsername: "uid", AttrImmutableID: "entryUUID", AttrGroupName: "cn", AttrGroupMember: "member", BaseDN: cfg.ldap.BaseDN}
	lc := cfg.ldap
	lc.Mapping = m
	client, err := directory.NewClient(lc)
	if err != nil {
		log.Error("check failed", "error", err.Error())
		return 1
	}
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	res, _ := client.Test(ctx, directory.TestServiceBind, "")
	log.Info("service bind check", "ok", res.OK, "code", res.Code, "detail", res.Detail)
	if !res.OK {
		return 1
	}
	return 0
}

type pollResponse struct {
	Job *enterprise.ConnectorJob `json:"job"`
}

var errRevoked = errors.New("connector credential rejected (revoked or rotated)")

func run(ctx context.Context, log *slog.Logger, cfg config) error {
	hostname, _ := os.Hostname()
	httpc := &http.Client{Timeout: 40 * time.Second}
	sem := make(chan struct{}, cfg.concurrency)
	backoff := time.Second
	var lastErr string
	for {
		if ctx.Err() != nil {
			return ctx.Err()
		}
		job, err := poll(ctx, httpc, cfg, hostname, lastErr)
		if errors.Is(err, errRevoked) {
			return err
		}
		if err != nil {
			lastErr = err.Error()
			wait := backoff + time.Duration(rand.Int64N(int64(backoff/2)+1))
			log.Warn("poll failed; retrying", "error", lastErr, "retry_in", wait.String())
			select {
			case <-time.After(wait):
			case <-ctx.Done():
				return ctx.Err()
			}
			if backoff < time.Minute {
				backoff *= 2
			}
			continue
		}
		backoff, lastErr = time.Second, ""
		if job == nil {
			continue
		}
		sem <- struct{}{}
		go func(j *enterprise.ConnectorJob) {
			defer func() { <-sem }()
			start := time.Now()
			jctx, cancel := context.WithDeadline(ctx, j.ExpiresAt)
			res := enterprise.ExecuteJob(jctx, cfg.ldap, *j)
			cancel()
			j.Password = "" // drop the credential as soon as it is used
			// Operational log: op, outcome code and duration only. Never the
			// password, never attribute values.
			log.Info("job completed", "job", j.ID, "op", j.Op, "ok", res.OK, "code", res.ErrorCode,
				"ms", time.Since(start).Milliseconds())
			if err := report(ctx, httpc, cfg, j.ID, res); err != nil {
				log.Warn("result delivery failed", "job", j.ID, "error", err.Error())
			}
		}(job)
	}
}

func poll(ctx context.Context, httpc *http.Client, cfg config, hostname, lastErr string) (*enterprise.ConnectorJob, error) {
	body, _ := json.Marshal(map[string]string{"version": Version, "hostname": hostname, "last_error": lastErr})
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, cfg.backend+"/v1/connector/poll", bytes.NewReader(body))
	if err != nil {
		return nil, err
	}
	req.Header.Set("Authorization", "Bearer "+cfg.token)
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("User-Agent", "bibo-directory-connector/"+Version)
	resp, err := httpc.Do(req)
	if err != nil {
		return nil, fmt.Errorf("backend unreachable")
	}
	defer resp.Body.Close()
	switch resp.StatusCode {
	case http.StatusNoContent:
		return nil, nil
	case http.StatusOK:
		var pr pollResponse
		if err := json.NewDecoder(io.LimitReader(resp.Body, 1<<20)).Decode(&pr); err != nil {
			return nil, fmt.Errorf("invalid poll response")
		}
		return pr.Job, nil
	case http.StatusUnauthorized:
		return nil, errRevoked
	default:
		return nil, fmt.Errorf("backend returned %d", resp.StatusCode)
	}
}

func report(ctx context.Context, httpc *http.Client, cfg config, jobID string, res enterprise.ConnectorResult) error {
	body, err := json.Marshal(res)
	if err != nil {
		return err
	}
	for attempt := 0; attempt < 3; attempt++ {
		req, err := http.NewRequestWithContext(ctx, http.MethodPost, cfg.backend+"/v1/connector/jobs/"+url.PathEscape(jobID)+"/result", bytes.NewReader(body))
		if err != nil {
			return err
		}
		req.Header.Set("Authorization", "Bearer "+cfg.token)
		req.Header.Set("Content-Type", "application/json")
		resp, err := httpc.Do(req)
		if err == nil {
			resp.Body.Close()
			if resp.StatusCode < 500 {
				return nil
			}
		}
		time.Sleep(time.Duration(attempt+1) * 500 * time.Millisecond)
	}
	return errors.New("gave up after retries")
}
