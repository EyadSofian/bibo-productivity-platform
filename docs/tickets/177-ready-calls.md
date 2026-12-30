# 177 — Ready calls from the lead distribution system

**Status:** Backend ready, off until its two variables are set. The "I'm ready" button label ships with the next desktop version; 1.6.19 already shows the question and answers it with "I've read it".

Before leads are handed out, the distribution system asks the people on shift whether they are ready. The question appears in the desktop widget like any message, and confirming it is the answer.

## API

Bearer `READY_CALL_KEY`. The key does this and nothing else: it cannot read the owner's messages, activity or screenshots.

| Request | Answer |
| --- | --- |
| `GET /v1/agent/ready-calls` | the link works |
| `GET /v1/agent/ready-calls/people?odoo_ids=1,2` | who is in BiBo, and `active`, `idle`, `online` (tracking paused) or `offline`, since when, and whether a question can reach them. Never what they are doing |
| `POST /v1/agent/ready-calls` `{body, odoo_ids}` | `id`, and per person `sent`, `no_account` or `no_widget` (older than 1.6.19) |
| `GET /v1/agent/ready-calls/:id` | who confirmed, and when |

- People are named by Odoo `hr.employee` id and found through `ai.employee_links`, which matches e-mails.
- A question leaves the widget after an hour, answered or not (`employee_messages.expires_at`).
- `employee_messages.action = 'ready'` changes the button label only.

## Variables

| Variable | Value |
| --- | --- |
| `READY_CALL_KEY` | a random secret of 32+ characters, shared with the distribution system only |
| `READY_CALL_BUSINESS_ID` | the one BiBo company it may reach |

With either missing or malformed the endpoints do not exist.
