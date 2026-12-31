// Package server wires the router, middleware, and routes together.
package server

import (
	"context"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"time"

	"ctracking/backend/internal/auth"
	"ctracking/backend/internal/config"
	"ctracking/backend/internal/enterprise"
	"ctracking/backend/internal/filestore"
	"ctracking/backend/internal/handlers"
	"ctracking/backend/internal/live"
	"ctracking/backend/internal/media"
	"ctracking/backend/internal/media/livekit"
	recordingstore "ctracking/backend/internal/media/s3store"
	"ctracking/backend/internal/middleware"
	"ctracking/backend/internal/obs"
	"ctracking/backend/internal/qodo"
	"ctracking/backend/internal/retention"
	"ctracking/backend/internal/store"

	sentrygin "github.com/getsentry/sentry-go/gin"
	"github.com/gin-gonic/gin"
)

// New builds the Gin engine with all routes registered. The store, file store, and
// retention service are shared with the caller (which also runs the retention sweeper).
func New(ctx context.Context, cfg *config.Config, st *store.Store, files *filestore.Store, ret *retention.Service) *gin.Engine {
	// Route gin's own output (access logs, route table, debug warnings) into the same
	// captured stream as obs/log so every line lands in the log file too.
	gin.DefaultWriter = obs.Writer()
	gin.DefaultErrorWriter = obs.Writer()

	r := gin.New()

	// Decide whose X-Forwarded-For we believe, BEFORE anything calls ClientIP().
	// gin's default is to trust every proxy, which lets any client forge the header
	// and mint itself a fresh rate-limit bucket (verified: rotating X-Forwarded-For
	// defeated the login limiter entirely). Trusting nobody is the safe default;
	// a real deployment behind an edge sets TRUSTED_PROXIES or TRUSTED_PLATFORM so
	// legitimate callers are still told apart.
	if cfg.TrustedPlatform != "" {
		r.TrustedPlatform = cfg.TrustedPlatform
	}
	if err := r.SetTrustedProxies(cfg.TrustedProxies); err != nil {
		// A malformed CIDR must not silently fall back to trusting everyone.
		obs.Warn("invalid TRUSTED_PROXIES; trusting no proxy", "error", err)
		_ = r.SetTrustedProxies(nil)
	}

	// RequestID goes first so every later middleware, log line and error body
	// carries the same id.
	r.Use(middleware.RequestID(), gin.Logger(), gin.Recovery(), middleware.CORS(cfg.AllowedOrigin))

	// Report panics to Sentry (then re-panic so gin.Recovery still returns 500).
	// No-op when SENTRY_DSN is unset (the hub has no client).
	if cfg.SentryDSN != "" {
		r.Use(sentrygin.New(sentrygin.Options{Repanic: true}))
	}

	r.GET("/healthz", handlers.NewHealthHandler(st, cfg.LegacyStillCaptureEnabled).Health)

	tok := auth.NewManager(cfg.JWTSecret)
	// Server-side sessions make sid-bearing access tokens revocable within
	// the checker's cache window. Legacy tokens are unaffected.
	tok.SetSessionChecker(st)
	authH := handlers.NewAuthHandler(st, tok)
	ownerH := handlers.NewOwnerHandler(st, tok, cfg.LegacyStillCaptureEnabled)
	syncH := handlers.NewSyncHandler(st)
	shotH := handlers.NewScreenshotHandler(st, files, cfg.LegacyStillCaptureEnabled)
	reportsH := handlers.NewReportsHandler(st, files)
	// Screenshots for an outside agent holding a BiBo AI key (Qodo's employee brief).
	agentShotsH := handlers.NewAgentScreenshotHandler(st, files, cfg.JWTSecret, cfg.PublicBaseURL)
	retentionH := handlers.NewRetentionHandler(st, ret)
	timelapseH := handlers.NewTimelapseHandler(st, newTimelapseService(ctx, cfg, st, files))
	// Live frames are ephemeral and stay out of Postgres; see internal/live.
	// The command bus is how an agent hears about work without waiting for its
	// next heartbeat -- an accelerator over the polling paths, never a
	// replacement for them.
	liveHub := live.NewHub()
	liveCommands := live.NewCommandBus()

	deviceH := handlers.NewDeviceHandler(st, liveCommands, cfg.LegacyStillCaptureEnabled)
	// No SFU is wired up yet (slice V05): the unconfigured provider fails every
	// operation with a typed error the handlers turn into
	// MEDIA_PROVIDER_UNCONFIGURED, rather than silently doing nothing.
	mediaProvider := mediaProviderFor(cfg)
	mediaH := handlers.NewMediaHandler(st, mediaProvider, recordingStoreFor(cfg),
		time.Duration(cfg.MediaTokenTTLSeconds)*time.Second)
	mediaH.StartRecordingMaintenance(ctx, 10*time.Second)
	presenceH := handlers.NewPresenceHandler(st)
	remoteAssistH := handlers.NewRemoteAssistHandler(st, liveHub, liveCommands)
	liveViewH := handlers.NewLiveViewHandler(st, liveHub, liveCommands)
	monitoringProfileH := handlers.NewMonitoringProfileHandler(st)
	organizationH := handlers.NewOrganizationHandler(st)
	taskH := handlers.NewTaskHandler(st, liveCommands)
	ownerH.WithCommands(liveCommands)
	qodoClient, err := qodo.New(cfg.QodoURL, cfg.QodoBridgeSecret, cfg.QodoBusinessID)
	if err != nil {
		obs.Warn("Qodo tasks are not linked", "err", err)
	}
	widgetH := handlers.NewWidgetHandler(st, liveCommands, qodoClient)
	readyCallH, err := handlers.NewReadyCallHandler(st, liveCommands, cfg.ReadyCallKey, cfg.ReadyCallBusinessID)
	if err != nil {
		obs.Warn("Ready calls are off", "err", err)
	}
	downloadsH := handlers.NewDownloadsHandler(st, cfg.StaticDir)
	keepaliveH := handlers.NewKeepaliveHandler(cfg.KeepaliveToken)

	// Counted installer downloads (production, when static content is served). Takes
	// precedence over the static NoRoute fallback below.
	if cfg.StaticDir != "" {
		r.GET("/download/:file", downloadsH.Serve)
	}

	v1 := r.Group("/v1")

	// Agent screenshots: a BiBo AI key lists one person's shots in a window with
	// signed, expiring image links; the signed link alone serves the image.
	v1.GET("/agent/screenshots", middleware.LoginRateLimit(), agentShotsH.List)
	v1.GET("/agent/shots/:id", agentShotsH.Image)

	// The lead distribution system: ready calls and who is at their computer.
	if readyCallH != nil {
		calls := v1.Group("/agent/ready-calls", readyCallH.Required())
		calls.GET("", readyCallH.Ping)
		calls.POST("", readyCallH.Send)
		calls.GET("/people", readyCallH.People)
		calls.GET("/:id", readyCallH.Answers)
		leads := v1.Group("/agent/lead-requests", readyCallH.Required())
		leads.GET("", readyCallH.LeadRequests)
		leads.PUT("/people", readyCallH.SetLeadPeople)
		leads.POST("/:id", readyCallH.AnswerLeadRequest)
	}

	// Public picker (no auth).
	v1.GET("/public/businesses", authH.PublicBusinesses)
	// Public download totals (aggregate counts only).
	v1.GET("/public/stats/downloads", downloadsH.Stats)
	// Curated sensitive-app list for screenshot privacy mode / skip-list
	// suggestions (public: the desktop needs it in personal mode too).
	v1.GET("/public/screenshot-privacy-apps", handlers.PrivacyApps)

	// CPU keep-alive (token-gated, NOT rate-limited): keeps the Oracle Always Free
	// box above the idle-reclamation CPU threshold. Only mounted when a token is set.
	if keepaliveH.Enabled() {
		v1.POST("/keepalive", keepaliveH.Burn)
	}

	// Password-bearing endpoints are rate-limited to throttle credential
	// guessing. Refresh uses a signed high-entropy token and is deliberately
	// outside that small burst budget: all agent workers can observe the same
	// 15-minute expiry at once, and throttling them used to break only some
	// subsystems while the device still appeared online.
	a := v1.Group("/auth")
	authLimiter := middleware.LoginRateLimit()
	a.POST("/register", authLimiter, authH.Register)
	a.POST("/register-employee", authLimiter, authH.RegisterEmployee)
	a.POST("/login", authLimiter, authH.Login)
	a.POST("/refresh", authH.Refresh)

	if cfg.EnterpriseModeEnabled {
		registerEnterprise(ctx, cfg, st, tok, v1, authLimiter)
	}

	// Protected routes. Owner/sync/report routes register under this group in
	// later tasks.
	authed := v1.Group("", tok.Required())
	authed.GET("/me", authH.Me)
	authed.GET("/me/work", reportsH.OwnWork)
	authed.GET("/me/widget", widgetH.Feed)
	authed.POST("/me/messages", widgetH.Write)
	authed.POST("/me/messages/:message_id/read", widgetH.ReadMessage)
	if readyCallH != nil {
		authed.POST("/me/lead-requests", readyCallH.RequestLeads)
		authed.DELETE("/me/lead-requests/:id", readyCallH.CancelLeadRequest)
	}
	authed.POST("/auth/logout", authH.Logout)

	// Owner: business + employee management.
	authed.POST("/businesses", ownerH.CreateBusiness)
	authed.GET("/businesses/mine", ownerH.ListMine)
	authed.GET("/businesses/:id/employees", ownerH.ListEmployees)
	authed.GET("/businesses/:id/join-code", ownerH.JoinCode)
	authed.POST("/businesses/:id/join-code/rotate", ownerH.RotateJoinCode)
	authed.PATCH("/businesses/:id/settings", ownerH.UpdateSettings)
	// Desktop widget: messages to employees and the state of the Qodo link.
	authed.GET("/businesses/:id/widget", widgetH.Overview)
	authed.POST("/businesses/:id/messages", widgetH.SendMessage)
	authed.POST("/businesses/:id/replies/:reply_id/read", widgetH.ReadReply)
	authed.POST("/businesses/:id/screenshots/cleanup", retentionH.Cleanup)
	authed.POST("/employees", ownerH.CreateEmployee)
	// Its own limiter: each reset hashes a password.
	authed.POST("/businesses/:id/employees/:employee_id/password-reset", middleware.LoginRateLimit(), ownerH.ResetEmployeePassword)

	// Device fleet inventory & per-machine monitoring control (F40).
	authed.GET("/businesses/:id/devices", deviceH.List)
	authed.POST("/devices/:device_id/monitoring", deviceH.SetMonitoring)
	authed.POST("/devices/:device_id/live-capture", deviceH.RequestLiveCapture)
	authed.POST("/devices/:device_id/remote-assist", remoteAssistH.Request)
	authed.GET("/devices/:device_id/remote-assist/pending", remoteAssistH.Pending)
	authed.GET("/remote-assist/:session_id", remoteAssistH.Session)
	authed.POST("/remote-assist/:session_id/decision", remoteAssistH.Decide)
	authed.POST("/remote-assist/:session_id/end", remoteAssistH.End)
	authed.POST("/remote-assist/:session_id/actions", remoteAssistH.Action)
	authed.GET("/remote-assist/:session_id/actions", remoteAssistH.Actions)
	// The frame upload is registered with the ingest group below (rate-limited).
	authed.GET("/remote-assist/:session_id/frame", remoteAssistH.Frame)
	// Server-push replacement for the dashboard's frame poll.
	authed.GET("/remote-assist/:session_id/frames/stream", remoteAssistH.FrameStream)
	// Video media control plane (docs/adr/0002-video-first-media-plane.md).
	// Metadata, authorization and short-lived tokens only -- no media bytes.
	authed.POST("/devices/:device_id/media/live", mediaH.StartLive)
	authed.GET("/employees/:employee_id/recordings", mediaH.ListRecordings)
	authed.GET("/businesses/:id/recordings/summary", mediaH.RecordingSummary)
	authed.GET("/recordings/:recording_id", mediaH.Recording)
	authed.POST("/recordings/:recording_id/playback-token", mediaH.PlaybackToken)
	authed.GET("/media/agent/session", mediaH.AgentSession)
	authed.GET("/media/sessions/:session_id", mediaH.Session)
	authed.POST("/media/sessions/:session_id/heartbeat", mediaH.ViewerHeartbeat)
	authed.POST("/media/sessions/:session_id/viewer-token", mediaH.ViewerToken)
	authed.POST("/media/sessions/:session_id/stop", mediaH.Stop)
	// Agent-authenticated: the store predicate requires the session's device to
	// belong to the calling agent's own user, so this cannot mint a token for
	// another device even with a valid agent credential.
	authed.POST("/media/sessions/:session_id/publisher-token", mediaH.PublisherToken)

	// Live view: the owner's frame stream, and the agent's command stream.
	// Holding the first open is what keeps the agent capturing.
	authed.GET("/devices/:device_id/live/stream", liveViewH.Stream)
	authed.GET("/agent/commands/stream", liveViewH.AgentCommands)
	authed.GET("/agent/live/status", liveViewH.AgentStatus)
	authed.POST("/devices/:device_id/archive", deviceH.Archive)
	authed.POST("/devices/:device_id/restore", deviceH.Restore)
	authed.GET("/businesses/:id/monitoring-profiles", monitoringProfileH.List)
	authed.POST("/monitoring-profiles", monitoringProfileH.Create)
	authed.PUT("/monitoring-profiles/:profile_id", monitoringProfileH.Update)
	authed.DELETE("/monitoring-profiles/:profile_id", monitoringProfileH.Delete)
	authed.GET("/monitoring-profiles/resolved", monitoringProfileH.Resolved)

	// Lightweight departments and job roles (F7).
	authed.GET("/businesses/:id/organization", organizationH.List)
	authed.POST("/departments", organizationH.CreateDepartment)
	authed.PUT("/departments/:item_id", organizationH.UpdateDepartment)
	authed.DELETE("/departments/:item_id", organizationH.DeleteDepartment)
	authed.POST("/job-roles", organizationH.CreateJobRole)
	authed.PUT("/job-roles/:item_id", organizationH.UpdateJobRole)
	authed.DELETE("/job-roles/:item_id", organizationH.DeleteJobRole)
	authed.PUT("/businesses/:id/employees/:employee_id/organization", organizationH.AssignEmployee)

	// Task execution is the boundary that gives activity and video a work context.
	// Owners assign work; employees control only their own measured sessions.
	authed.GET("/businesses/:id/tasks", taskH.ListBusiness)
	authed.POST("/tasks", taskH.Create)
	authed.GET("/tasks/mine", taskH.ListMine)
	authed.POST("/tasks/:task_id/start", taskH.Start)
	authed.POST("/tasks/:task_id/pause", taskH.Pause)
	authed.POST("/tasks/:task_id/complete", taskH.Complete)
	authed.POST("/tasks/:task_id/cancel", taskH.Cancel)
	authed.GET("/tasks/:task_id/timeline", taskH.Timeline)
	authed.GET("/tasks/:task_id/analysis", taskH.Analysis)

	// Capture policy for the desktop (employee's org settings).
	authed.GET("/policy", ownerH.Policy)

	// Sync ingest (desktop → backend, one-directional). Rate-limited: these are the
	// only routes a device can push unbounded data through, so a looping client or
	// a stolen agent token is capped here rather than at the database.
	ingest := v1.Group("", tok.Required(), middleware.IngestRateLimit())
	ingest.POST("/sync/batch", syncH.Batch)
	ingest.POST("/sync/screenshots", shotH.Upload)
	ingest.POST("/presence/heartbeat", presenceH.Heartbeat)
	ingest.POST("/remote-assist/:session_id/frame", remoteAssistH.UploadFrame)
	ingest.POST("/agent/live/frame", liveViewH.UploadFrame)
	// A publisher reporting its own progress. Rate-limited with the other
	// agent-push routes: a reconnect storm reports state on every attempt.
	ingest.POST("/agent/media/sessions/:session_id/state", mediaH.AgentState)

	// Owner read path (reporting).
	authed.GET("/reports/employees", reportsH.Roster)
	authed.GET("/reports/team", reportsH.Team)
	authed.GET("/reports/departments", reportsH.Departments)
	authed.GET("/reports/departments/:id", reportsH.Department)
	authed.GET("/reports/employees/:id/activity", reportsH.Activity)
	authed.GET("/reports/employees/:id/keystrokes", reportsH.Keystrokes)
	authed.GET("/reports/employees/:id/browser", reportsH.Browser)
	authed.GET("/reports/employees/:id/ai-summary", reportsH.AISummary)
	authed.GET("/reports/employees/:id/states", reportsH.States)
	authed.GET("/reports/employees/:id/day-tasks", reportsH.DayTasks)
	authed.GET("/reports/employees/:id/displays", reportsH.Displays)
	authed.GET("/reports/employees/:id/background", reportsH.Background)
	authed.GET("/reports/employees/:id/screenshots", reportsH.Screenshots)
	authed.GET("/reports/employees/:id/presence", presenceH.Employee)
	authed.GET("/screenshots/:client_uuid", reportsH.ScreenshotImage)
	authed.GET("/reports/employees/:id/timelapses", timelapseH.List)
	authed.POST("/reports/employees/:id/timelapses/rebuild", timelapseH.Rebuild)
	authed.GET("/timelapses/:tid/video", timelapseH.Video)

	// Serve static content (same origin as the API) when configured:
	//   /         → marketing landing page (dir/index.html)
	//   /admin/*  → web-admin SPA       (dir/admin/index.html)
	if cfg.StaticDir != "" {
		r.NoRoute(staticSite(cfg.StaticDir))
	}

	return r
}

// staticSite serves files from dir. The marketing page lives at the root and the
// web-admin SPA under /admin: any unmatched /admin/* path falls back to the SPA's
// index.html for client-side routing, everything else to the marketing index.
// Unmatched API paths still return JSON 404s.
func staticSite(dir string) gin.HandlerFunc {
	marketingIndex := filepath.Join(dir, "index.html")
	adminIndex := filepath.Join(dir, "admin", "index.html")
	// serve sends a file, forcing HTML to revalidate every load so a deploy takes
	// effect immediately (browsers otherwise heuristically cache HTML that carries
	// no Cache-Control and keep serving the stale page even on refresh). Cache-busted
	// assets (styles.css?v=, hashed JS/CSS) and latest.json keep their default behaviour.
	serve := func(c *gin.Context, file string) {
		if strings.HasSuffix(file, ".html") {
			c.Header("Cache-Control", "no-cache")
		}
		c.File(file)
	}
	return func(c *gin.Context) {
		p := c.Request.URL.Path
		if p == "/healthz" || p == "/v1" || strings.HasPrefix(p, "/v1/") {
			c.JSON(http.StatusNotFound, gin.H{"error": "not found"})
			return
		}
		file := filepath.Join(dir, filepath.Clean("/"+p))
		if fi, err := os.Stat(file); err == nil {
			if !fi.IsDir() {
				serve(c, file)
				return
			}
			// Directory request (e.g. a locale page like /zh/): serve its index.html
			// if present, so localized pages aren't swallowed by the root fallback.
			if idx := filepath.Join(file, "index.html"); idx != marketingIndex {
				if fi2, err2 := os.Stat(idx); err2 == nil && !fi2.IsDir() {
					serve(c, idx)
					return
				}
			}
		}
		if p == "/admin" || strings.HasPrefix(p, "/admin/") {
			serve(c, adminIndex)
			return
		}
		serve(c, marketingIndex)
	}
}

// mediaProviderFor selects the SFU implementation.
//
// An unrecognised MEDIA_PROVIDER falls back to the unconfigured provider and
// says so, rather than booting with no media plane and no explanation.
// LiveKit is selected only when its required configuration is valid.
func mediaProviderFor(cfg *config.Config) media.MediaProvider {
	switch cfg.MediaProvider {
	case "livekit":
		p, err := livekit.New(livekit.Config{
			URL: cfg.LiveKitURL, APIKey: cfg.LiveKitAPIKey, APISecret: cfg.LiveKitAPISecret,
			S3Endpoint: cfg.RecordingS3Endpoint, S3Bucket: cfg.RecordingS3Bucket,
			S3Region: cfg.RecordingS3Region, S3AccessKey: cfg.RecordingS3AccessKey,
			S3SecretKey: cfg.RecordingS3SecretKey, S3ForcePathStyle: cfg.RecordingS3ForcePathStyle,
		})
		if err != nil {
			obs.Warn("LiveKit configuration is incomplete; media is unavailable")
			return media.NewUnconfigured()
		}
		return p
	case "", "unconfigured":
		return media.NewUnconfigured()
	default:
		obs.Warn("unknown MEDIA_PROVIDER; live video is disabled",
			"provider", cfg.MediaProvider)
		return media.NewUnconfigured()
	}
}

func recordingStoreFor(cfg *config.Config) media.RecordingStore {
	s, err := recordingstore.New(recordingstore.Config{
		Endpoint: cfg.RecordingS3Endpoint, Bucket: cfg.RecordingS3Bucket,
		Region: cfg.RecordingS3Region, AccessKey: cfg.RecordingS3AccessKey,
		SecretKey: cfg.RecordingS3SecretKey, ForcePathStyle: cfg.RecordingS3ForcePathStyle,
	})
	if err != nil {
		obs.Warn("recording storage is incomplete; session recording is disabled")
		return media.NewUnconfiguredStore()
	}
	return s
}

// registerEnterprise mounts Enterprise Managed Mode (ADR 0005).
func registerEnterprise(ctx context.Context, cfg *config.Config, st *store.Store, tok *auth.Manager, v1 *gin.RouterGroup, authLimiter gin.HandlerFunc) {
	box, err := enterprise.NewSecretBox(cfg.EnterpriseSecretKey)
	if err != nil {
		// A malformed key must not silently disable encryption.
		obs.Error("invalid ENTERPRISE_SECRET_KEY; bind credentials cannot be stored", "err", err)
		box = nil
	}
	if box == nil {
		obs.Warn("ENTERPRISE_SECRET_KEY is not set; LDAP bind credentials cannot be stored")
	}
	svc := enterprise.NewService(st, box, enterprise.NewConnectorHub(), enterprise.Options{
		AllowPrivateTargets: cfg.LDAPAllowPrivateTargets, AllowedPorts: cfg.LDAPAllowedPorts})
	h := handlers.NewEnterpriseHandler(st, tok, svc, cfg.PublicBaseURL)
	svc.StartScheduler(ctx, func(biz string, out enterprise.SyncOutcome, err error) {
		outcome, reason := "success", out.Code
		if err != nil || out.Status != "succeeded" {
			outcome = "failure"
		}
		if err != nil {
			reason = "SYNC_ERROR"
		}
		_ = st.InsertAudit(context.Background(), store.AuditEvent{BusinessID: biz, ActorType: "system", ActorID: "scheduler",
			Action: "directory.sync", TargetType: "sync_job", TargetID: out.JobID, Outcome: outcome, Reason: reason,
			Metadata: map[string]any{"seen": out.Stats.Seen, "provisioned": out.Stats.Provisioned,
				"deactivated": out.Stats.Deactivated, "trigger": "scheduled"}})
	})

	// Public, rate-limited: credentials and enrollment secrets pass here.
	v1.POST("/auth/ldap/login", authLimiter, h.LDAPLogin)
	v1.GET("/public/businesses/:id/auth-options", h.AuthOptions)
	v1.POST("/enrollment/enroll", authLimiter, h.Enroll)
	v1.POST("/enrollment/status", middleware.IngestRateLimit(), h.DeviceStatus)

	// Directory connector protocol (tenant-scoped bearer token).
	conn := v1.Group("/connector", h.ConnectorAuth())
	conn.POST("/poll", h.ConnectorPoll)
	conn.POST("/jobs/:job_id/result", h.ConnectorResult)

	// Owner administration.
	e := v1.Group("/enterprise/businesses/:id", tok.Required(), h.RequireOwner())
	e.GET("/overview", h.Overview)
	e.GET("/auth-settings", h.GetAuthSettings)
	e.PUT("/auth-settings", h.PutAuthSettings)
	e.GET("/ldap", h.GetLDAP)
	e.PUT("/ldap", h.PutLDAP)
	e.POST("/ldap/test", h.TestLDAP)
	e.POST("/ldap/preview", h.PreviewImport)
	e.POST("/sync", h.RunSync)
	e.GET("/sync-jobs", h.ListSyncJobs)
	e.GET("/directory/users", h.ListDirectoryUsers)
	e.POST("/directory/users/:identity_id/link", h.LinkIdentity)
	e.POST("/directory/users/:identity_id/provision", h.ProvisionIdentity)
	e.POST("/directory/users/:identity_id/unlink", h.UnlinkIdentity)
	e.POST("/members/:user_id/status", h.SetMemberStatus)
	e.POST("/members/:user_id/sessions/revoke", h.RevokeMemberSessions)
	e.GET("/groups", h.ListGroups)
	e.POST("/group-mappings", h.CreateGroupMapping)
	e.DELETE("/group-mappings/:mapping_id", h.DeleteGroupMapping)
	e.GET("/devices", h.ListManagedDevices)
	e.POST("/devices/:enrollment_id/revoke", h.RevokeManagedDevice)
	e.GET("/enrollment-tokens", h.ListEnrollmentTokens)
	e.POST("/enrollment-tokens", h.CreateEnrollmentToken)
	e.POST("/enrollment-tokens/:token_id/revoke", h.RevokeEnrollmentToken)
	e.GET("/deployment-config", h.DeploymentConfig)
	e.GET("/connectors", h.ListConnectors)
	e.POST("/connectors", h.CreateConnector)
	e.POST("/connectors/:connector_id/rotate", h.RotateConnector)
	e.POST("/connectors/:connector_id/revoke", h.RevokeConnector)
	e.GET("/sessions", h.ListSessions)
	e.POST("/sessions/:session_id/revoke", h.RevokeSession)
	e.GET("/audit", h.ListAudit)
}
