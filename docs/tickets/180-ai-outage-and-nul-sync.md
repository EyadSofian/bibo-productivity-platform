# 180 — Reports survive an AI outage; a NUL byte no longer blocks a device's sync

**Status:** Code ready and tested. Not deployed.

## What happened (2026-12-28 to 12-31)
- The OpenAI account ran out of credits on 12-30 and 12-31. Labelling a new app or website failed, which failed the employee's report and with it all of `bibo_team_day`, although the device data was there. The chat agent only saw "The request failed on the server" and reported that tracking had stopped.
- `POST /v1/sync/batch` failed about every 16 minutes from 12-28 with SQLSTATE 22021: a text field held a NUL byte, which Postgres cannot store. The whole batch was rejected and resent, so that employee's new activity never arrived. The log did not name the device.

## Change
- **AI service:** a report is built from the measured numbers when the model fails, and carries `ai_error` (`no_credits`, `unavailable`, `failed`). It is rebuilt once the model answers again. `bibo_team_day` adds a `warning` when some reports are partial.
- After a provider failure, model calls are refused for 60 seconds, so a team report does not wait for the same failure once per person.
- Requests that do need the model (a profile's themes) answer 503 with the reason. Other failures are now logged with their traceback.
- **Backend:** NUL bytes and invalid UTF-8 are removed from every text field of a sync batch. A failed batch logs `sync batch failed` with the user and device.

## Checked
`TestSyncBatchStoresRowsWithNULBytes` gives the production error on the old code and passes now.

## After deploy
The blocked device resends its waiting rows by itself. Look for `sync batch failed` in the web logs: there should be none.
