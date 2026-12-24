-- +goose Up
-- Desktop widget control and messages from management (ticket 176).
--
-- widget_sections: what the widget shows, chosen by the owner.
-- idle_alert_minutes: tell the person after this long without input; 0 = never.
ALTER TABLE businesses
    ADD COLUMN widget_enabled boolean NOT NULL DEFAULT true,
    ADD COLUMN widget_sections text[] NOT NULL DEFAULT '{hours,idle,task,tasks,summary,messages}',
    ADD COLUMN notify_new_tasks boolean NOT NULL DEFAULT true,
    ADD COLUMN idle_alert_minutes integer NOT NULL DEFAULT 10
        CHECK (idle_alert_minutes BETWEEN 0 AND 240);

CREATE TABLE employee_messages (
    id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    business_id uuid NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
    sender_id   uuid REFERENCES users(id) ON DELETE SET NULL,
    body        text NOT NULL,
    created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX idx_employee_messages_business ON employee_messages (business_id, created_at DESC);

-- One row per person the message was sent to, fixed at send time: someone who
-- joins later does not receive old messages.
CREATE TABLE employee_message_recipients (
    message_id uuid NOT NULL REFERENCES employee_messages(id) ON DELETE CASCADE,
    user_id    uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    read_at    timestamptz,
    PRIMARY KEY (message_id, user_id)
);
CREATE INDEX idx_employee_message_recipients_user ON employee_message_recipients (user_id);

-- +goose Down
DROP TABLE employee_message_recipients;
DROP TABLE employee_messages;
ALTER TABLE businesses
    DROP COLUMN widget_enabled,
    DROP COLUMN widget_sections,
    DROP COLUMN notify_new_tasks,
    DROP COLUMN idle_alert_minutes;
