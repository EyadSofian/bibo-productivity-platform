-- +goose Up
-- Leads an employee asks for from the desktop bubble (ticket 178).
--
-- lead_people is the distribution system's own list of who it hands leads to,
-- replaced whole each time it reports. fresh: undistributed leads in their courses.
CREATE TABLE lead_people (
    business_id uuid NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
    odoo_id     integer NOT NULL,
    courses     text[] NOT NULL DEFAULT '{}',
    fresh       boolean NOT NULL,
    updated_at  timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (business_id, odoo_id)
);

CREATE TABLE lead_requests (
    id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    business_id uuid NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
    user_id     uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    kind        text NOT NULL CHECK (kind IN ('fresh', 'old')),
    state       text NOT NULL DEFAULT 'open' CHECK (state IN ('open', 'done', 'declined', 'cancelled')),
    created_at  timestamptz NOT NULL DEFAULT now(),
    answered_at timestamptz
);
-- One open request of a kind per person, however many times they press.
CREATE UNIQUE INDEX lead_requests_one_open ON lead_requests (business_id, user_id, kind) WHERE state = 'open';
CREATE INDEX lead_requests_recent ON lead_requests (business_id, created_at DESC);

-- +goose Down
DROP TABLE lead_requests;
DROP TABLE lead_people;
