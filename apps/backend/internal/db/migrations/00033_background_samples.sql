-- +goose Up
-- Background work (ticket 168): known work processes that used the CPU.
--
-- `os_states` counts a minute as active only when the keyboard or mouse moved, so
-- an AI agent (Claude Code, Codex…), a build, a render, a call or voice control
-- running without input reads as idle. The agent now samples its own user's
-- processes every 30 s and records, per (kind, process), the stretches in which a
-- known work process used the CPU, merged into (ts, duration_s) with the mean CPU.
--
-- kind: ai_agent | dev | render | call | voice. process: a normalized display name
-- ("Claude Code", "Rust build", "Zoom call"). No pid, path or command line is ever
-- sent or stored.
--
-- `client_uuid` is the natural key, as on the other synced tables: the agent
-- extends a stretch in place and re-sends it, which upserts.

CREATE TABLE background_samples (
    id                bigserial PRIMARY KEY,
    client_uuid       uuid NOT NULL UNIQUE,
    user_id           uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    business_id       uuid NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
    device_id         uuid NOT NULL,
    ts                bigint NOT NULL,
    duration_s        integer NOT NULL CHECK (duration_s > 0),
    kind              text NOT NULL CHECK (kind IN ('ai_agent', 'dev', 'render', 'call', 'voice')),
    process           text NOT NULL,
    cpu_pct           real NOT NULL DEFAULT 0 CHECK (cpu_pct >= 0),
    client_updated_at bigint NOT NULL,
    received_at       timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX idx_background_samples_biz_user_ts ON background_samples(business_id, user_id, ts);

-- +goose Down
DROP TABLE background_samples;
