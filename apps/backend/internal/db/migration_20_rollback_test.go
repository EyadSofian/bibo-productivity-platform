package db

import (
	"context"
	"os"
	"testing"

	"github.com/jackc/pgx/v5/pgxpool"
)

// A migration that cannot be rolled back is a one-way door, and this one creates
// the tables the whole media plane depends on. The test applies the Down section
// and then re-applies Up through the real migrator -- which is exactly what a
// rollback followed by a redeploy does.
func TestMigration20RollsBackAndReapplies(t *testing.T) {
	dsn := os.Getenv("TEST_DATABASE_URL")
	if dsn == "" {
		t.Skip("TEST_DATABASE_URL is unset; skipping test that needs Postgres")
	}
	ctx := context.Background()

	if err := Migrate(dsn); err != nil {
		t.Fatalf("initial migrate: %v", err)
	}
	pool, err := pgxpool.New(ctx, dsn)
	if err != nil {
		t.Fatalf("connect: %v", err)
	}
	defer pool.Close()
	// Share the store/handler test lock while rolling back shared tables.
	conn, err := pool.Acquire(ctx)
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Release()
	if _, err := conn.Exec(ctx, `SELECT pg_advisory_lock($1)`, int64(0x62_74_72_6B)); err != nil {
		t.Fatal(err)
	}
	defer func() { _, _ = conn.Exec(ctx, `SELECT pg_advisory_unlock($1)`, int64(0x62_74_72_6B)) }()

	if got := mediaTableCount(t, ctx, pool); got != 4 {
		t.Fatalf("media tables before rollback = %d, want 4", got)
	}

	// The Down section of 00020_media_control_plane.sql, verbatim, plus the
	// later tables that reference it and the goose bookkeeping the migrator
	// would remove. This keeps the rollback exercise valid as new dependent
	// migrations are added.
	for _, stmt := range []string{
		// Later migrations do not touch the media tables, but goose refuses
		// to re-apply 20–26 underneath a newer recorded version.
		// 00039_bubble_hub Down.
		`DROP TABLE employee_replies`,
		`ALTER TABLE devices DROP COLUMN widget_state, DROP COLUMN widget_state_at`,
		// 00038_lead_requests Down.
		`DROP TABLE lead_requests`,
		`DROP TABLE lead_people`,
		// 00037_ready_calls Down.
		`ALTER TABLE employee_messages DROP COLUMN action, DROP COLUMN expires_at`,
		// 00036_widget Down.
		`DROP TABLE employee_message_recipients`,
		`DROP TABLE employee_messages`,
		`ALTER TABLE businesses DROP COLUMN widget_enabled, DROP COLUMN widget_sections, DROP COLUMN notify_new_tasks, DROP COLUMN idle_alert_minutes`,
		// 00035_password_reset Down.
		`ALTER TABLE users DROP COLUMN password_reset_at`,
		// 00034_refresh_confirmation Down.
		`ALTER TABLE authentication_sessions DROP COLUMN confirmed_refresh_jti`,
		// 00033_background_samples Down.
		`DROP TABLE background_samples`,
		// 00032_display_samples Down.
		`DROP TABLE display_samples`,
		// 00031_page_shots_and_timelapse_timeline Down.
		`ALTER TABLE daily_timelapses DROP COLUMN timeline`,
		`DROP INDEX IF EXISTS idx_screenshots_page_lookup`,
		`ALTER TABLE screenshots DROP COLUMN page_title`,
		`ALTER TABLE screenshots DROP COLUMN page_url`,
		`ALTER TABLE screenshots DROP COLUMN trigger`,
		// 00030_daily_timelapses Down.
		`DROP TABLE daily_timelapses`,
		// 00029_managed_passwordless Down (newest first).
		`ALTER TABLE organization_auth_settings DROP COLUMN managed_passwordless`,
		// 00028_enterprise_identity Down.
		`DROP TABLE enterprise_audit_events`,
		`DROP TABLE authentication_sessions`,
		`DROP TABLE managed_device_enrollments`,
		`DROP TABLE enterprise_enrollment_tokens`,
		`DROP TABLE directory_sync_jobs`,
		`DROP TABLE directory_group_mappings`,
		`DROP TABLE directory_groups`,
		`DROP TABLE external_identities`,
		`DROP TABLE ldap_connections`,
		`DROP TABLE directory_connectors`,
		`DROP TABLE organization_auth_settings`,
		`DROP INDEX idx_memberships_business_status`,
		`ALTER TABLE memberships DROP COLUMN status_reason`,
		`ALTER TABLE memberships DROP COLUMN status_changed_at`,
		`ALTER TABLE memberships DROP COLUMN status`,
		`ALTER TABLE users DROP CONSTRAINT users_identifier_chk`,
		`ALTER TABLE users ADD CONSTRAINT users_identifier_chk CHECK (email IS NOT NULL OR username IS NOT NULL)`,
		`ALTER TABLE users DROP COLUMN auth_source`,
		`DROP INDEX businesses_join_code_unique`,
		`ALTER TABLE businesses DROP COLUMN join_code`,
		`ALTER TABLE keystroke_buckets DROP COLUMN mouse_px`,
		`ALTER TABLE keystroke_buckets DROP COLUMN scrolls`,
		`ALTER TABLE keystroke_buckets DROP COLUMN clicks`,
		`ALTER TABLE media_sessions DROP COLUMN publisher_metrics_at`,
		`ALTER TABLE media_sessions DROP COLUMN publisher_metrics`,
		`DROP TABLE recording_gaps`,
		`DROP TABLE recording_assets`,
		`DROP INDEX idx_viewer_sessions_lease`,
		`ALTER TABLE viewer_sessions DROP COLUMN last_seen_at`,
		`DROP TABLE media_audit_events`,
		`DROP TABLE viewer_sessions`,
		`DROP TABLE media_tracks`,
		`DROP TABLE media_sessions`,
		`DROP TABLE task_events`,
		`DROP TABLE task_work_sessions`,
		`DROP TABLE tasks`,
		`DELETE FROM goose_db_version WHERE version_id BETWEEN 20 AND 39`,
	} {
		if _, err := pool.Exec(ctx, stmt); err != nil {
			t.Fatalf("rollback %q: %v", stmt, err)
		}
	}
	if got := mediaTableCount(t, ctx, pool); got != 0 {
		t.Fatalf("media tables after rollback = %d, want 0", got)
	}

	if err := Migrate(dsn); err != nil {
		t.Fatalf("re-migrate after rollback: %v", err)
	}
	if got := mediaTableCount(t, ctx, pool); got != 4 {
		t.Errorf("media tables after re-applying = %d, want 4", got)
	}
	var leases int
	if err := pool.QueryRow(ctx, `SELECT count(*) FROM information_schema.columns WHERE table_schema='public' AND table_name='viewer_sessions' AND column_name='last_seen_at'`).Scan(&leases); err != nil || leases != 1 {
		t.Fatalf("viewer lease migration did not reapply: count=%d err=%v", leases, err)
	}
	var recoveryColumns int
	if err := pool.QueryRow(ctx, `SELECT count(*) FROM information_schema.columns WHERE table_schema='public' AND table_name='recording_assets' AND column_name='last_checked_at'`).Scan(&recoveryColumns); err != nil || recoveryColumns != 1 {
		t.Fatalf("recording recovery migration did not reapply: count=%d err=%v", recoveryColumns, err)
	}
}

func mediaTableCount(t *testing.T, ctx context.Context, pool *pgxpool.Pool) int {
	t.Helper()
	var n int
	if err := pool.QueryRow(ctx, `
		SELECT count(*) FROM information_schema.tables
		 WHERE table_schema = 'public'
		   AND table_name IN ('media_sessions','media_tracks','viewer_sessions','media_audit_events')`).Scan(&n); err != nil {
		t.Fatalf("count media tables: %v", err)
	}
	return n
}
