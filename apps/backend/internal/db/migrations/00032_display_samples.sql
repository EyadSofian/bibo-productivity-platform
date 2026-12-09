-- +goose Up
-- Display context (ticket 166): what each monitor showed.
--
-- `activity_samples` records only the foreground window, and only while input is
-- active, so a meeting, a lesson or an AI agent left running on a second screen is
-- invisible and the person watching it reads as away. The agent now samples the
-- topmost window of every monitor once a minute and at the moment input stops,
-- and merges consecutive identical samples into stretches (ts, duration_s).
--
-- display_index 0 is the primary monitor, then the others left to right. Only the
-- app name and window title are stored: no window bounds, no pixels.
--
-- `client_uuid` is the natural key, as on the other synced tables: the agent
-- extends a stretch in place and re-sends it, which upserts.

CREATE TABLE display_samples (
    id                bigserial PRIMARY KEY,
    client_uuid       uuid NOT NULL UNIQUE,
    user_id           uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    business_id       uuid NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
    device_id         uuid NOT NULL,
    ts                bigint NOT NULL,
    duration_s        integer NOT NULL CHECK (duration_s > 0),
    display_index     smallint NOT NULL CHECK (display_index >= 0),
    is_primary        boolean NOT NULL DEFAULT false,
    app_name          text NOT NULL,
    window_title      text,
    client_updated_at bigint NOT NULL,
    received_at       timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX idx_display_samples_biz_user_ts ON display_samples(business_id, user_id, ts);

-- +goose Down
DROP TABLE display_samples;
