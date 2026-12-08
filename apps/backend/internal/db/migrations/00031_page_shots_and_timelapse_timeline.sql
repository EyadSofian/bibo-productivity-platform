-- +goose Up
-- Page shots: besides the periodic ('interval') screenshot, the agent takes one
-- extra screenshot a few seconds after the employee opens a new web page
-- ('page'), tagged with that page's URL and title. The dashboard matches it to
-- the browser visit with the same URL. Existing rows are periodic shots, so
-- 'interval' is their true value, not a guess.
ALTER TABLE screenshots
    ADD COLUMN trigger text NOT NULL DEFAULT 'interval'
        CHECK (trigger IN ('interval','page'));
ALTER TABLE screenshots
    ADD COLUMN page_url text CHECK (char_length(page_url) <= 2048);
ALTER TABLE screenshots
    ADD COLUMN page_title text CHECK (char_length(page_title) <= 512);

-- The browser report looks up the page shot for each visit by user, exact URL
-- and a time window around the visit.
CREATE INDEX idx_screenshots_page_lookup ON screenshots (user_id, page_url, ts)
    WHERE trigger = 'page';

-- Time index of a daily video: [{"t_ms": <video offset of the slide>, "ts":
-- <unix seconds of the screenshot it shows>}, ...], one entry per screenshot
-- slide, sorted. NULL for videos built before it was recorded.
ALTER TABLE daily_timelapses ADD COLUMN timeline jsonb;

-- +goose Down
ALTER TABLE daily_timelapses DROP COLUMN timeline;
DROP INDEX IF EXISTS idx_screenshots_page_lookup;
ALTER TABLE screenshots DROP COLUMN page_title;
ALTER TABLE screenshots DROP COLUMN page_url;
ALTER TABLE screenshots DROP COLUMN trigger;
