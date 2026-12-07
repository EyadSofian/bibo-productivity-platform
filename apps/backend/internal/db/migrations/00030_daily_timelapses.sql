-- +goose Up
-- One video per employee per calendar day, built on the server from that day's
-- periodic screenshots (ADR 0006). Postgres holds metadata only; the MP4 lives
-- in the configured video store (the Railway volume today, Bunny Stream later).
CREATE TABLE daily_timelapses (
    id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    business_id       uuid NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
    user_id           uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    day               date NOT NULL,
    day_start         timestamptz NOT NULL,
    day_end           timestamptz NOT NULL,
    status            text NOT NULL DEFAULT 'pending'
                      CHECK (status IN ('pending','processing','ready','failed')),
    frame_count       integer NOT NULL DEFAULT 0 CHECK (frame_count >= 0),
    first_shot_at     timestamptz,
    last_shot_at      timestamptz,
    duration_ms       bigint NOT NULL DEFAULT 0 CHECK (duration_ms >= 0),
    byte_size         bigint NOT NULL DEFAULT 0 CHECK (byte_size >= 0),
    width             integer,
    height            integer,
    sha256            text,
    storage_provider  text NOT NULL DEFAULT 'local',
    storage_key       text,
    provider_video_id text,
    attempts          integer NOT NULL DEFAULT 0,
    error             text,
    built_at          timestamptz,
    created_at        timestamptz NOT NULL DEFAULT now(),
    updated_at        timestamptz NOT NULL DEFAULT now(),
    UNIQUE (business_id, user_id, day),
    CHECK (day_end > day_start)
);

CREATE INDEX idx_daily_timelapses_user_day ON daily_timelapses (user_id, day DESC);
CREATE INDEX idx_daily_timelapses_business_day ON daily_timelapses (business_id, day);

-- +goose Down
DROP TABLE daily_timelapses;
