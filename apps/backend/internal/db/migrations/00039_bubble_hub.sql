-- +goose Up
-- The bubble shows attendance and time off, takes messages to management, and says
-- whether it is on screen (ticket 179).
ALTER TABLE businesses ALTER COLUMN widget_sections SET DEFAULT '{hours,idle,task,tasks,summary,attendance,messages}';
UPDATE businesses SET widget_sections = array_append(widget_sections, 'attendance') WHERE NOT 'attendance' = ANY (widget_sections);

-- shown | shown_setup | hidden | company_off | failed | opening; NULL before desktop 1.8.0.
ALTER TABLE devices ADD COLUMN widget_state text, ADD COLUMN widget_state_at timestamptz;

CREATE TABLE employee_replies (
    id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    business_id uuid NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
    user_id     uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    body        text NOT NULL,
    created_at  timestamptz NOT NULL DEFAULT now(),
    read_at     timestamptz
);
CREATE INDEX idx_employee_replies_business ON employee_replies (business_id, created_at DESC);
CREATE INDEX idx_employee_replies_user ON employee_replies (user_id, created_at DESC);

-- +goose Down
DROP TABLE employee_replies;
ALTER TABLE devices DROP COLUMN widget_state, DROP COLUMN widget_state_at;
UPDATE businesses SET widget_sections = array_remove(widget_sections, 'attendance');
ALTER TABLE businesses ALTER COLUMN widget_sections SET DEFAULT '{hours,idle,task,tasks,summary,messages}';
