-- +goose Up
-- Messages another Engosoft system sends and waits on (ticket 177).
--
-- action: what the confirm button means. NULL = "I've read it", ready = "I'm ready".
-- expires_at: a call to be ready in five minutes says nothing an hour later.
ALTER TABLE employee_messages
    ADD COLUMN action text CHECK (action IN ('ready')),
    ADD COLUMN expires_at timestamptz;

-- +goose Down
ALTER TABLE employee_messages
    DROP COLUMN action,
    DROP COLUMN expires_at;
