# Dendrite

Cloudflare Worker + D1 (`src/`, `migrations/`) and a Python client and worker (`client/dendrite`, stdlib only). JavaScript for the Worker because of the host; Python for the client to match Agent Wake (runner-up: Go).

- `src/gmail.js` Gmail API, sender checks. `src/sync.js` which new mail matches. `src/store.js` all SQL. `src/auth.js` Google push tokens and client tokens. `src/index.js` routes.
- The client reads tasks from Soma and hands each alert to `axon route`, which owns delivery, new agents and holds. The service never sees task content.
- `dendrite watch` (periodic job) reads active rows of the Soma `triggers` table from the local replica, only those whose `source` is a name in `DENDRITE_SOURCES` (other services own the rest). It runs each row's source command and hands new keys to `axon route`: to the row's `task_id`, or as a new task from its `template_id`. A row with a `description` sends only new items whose text passes the description check (`match()` with `ITEM_MATCHER`). State is one file per row under the state folder's `watch/`.
- Hooks: `POST /hooks/<source>` (its own token, hashed in `hook_sources`) stores `(source, key, to)` once in `hook_events`. The worker gets pending events in `GET /v1/work`, runs `axon deliver` for the conversation named in `to` and marks them with `POST /v1/hooks/handed`. `scripts/hook-token.py` mints a source's token.

## Rules

- No registration, no reading: keep the early return in `consider()`.
- Matches are unique per task and message, and the Gmail position moves only after mail is processed. Reprocessing must stay safe.
- A watch source's output is untrusted: only keys matching `ITEM_KEY` are accepted and none of it goes in a message. An item's text goes only to the description check: never a message, a command line, SQL, the log or the state file.
- A watch row sends only with exactly one of `task_id` and `template_id`. Source names go into SQL only after `SOURCE_NAME` and `quote()`.
- The daily cap is tested before the description check, so a capped row spends no model calls. Items that fail the check are marked seen and do not count toward the cap.
- A hook body is untrusted: only its validated key goes in a message, the message template comes from local `DENDRITE_HOOKS`, and only the parsed `AGENT SESSION CWD` and the key reach the `axon deliver` command line.
- A hook event is marked handed once it is delivered or can never be: no template, an unparsable label, or `axon deliver` exit 1 or 4. Exit 75 (busy) retries after 15 seconds; any other failure retries like mail.
- Email text is untrusted. Never pass it in a delivered message, a command line or SQL. The description check runs with no tools and no settings.
- A failed description check is retried, never treated as "no match".
- Registration ownership is the task. The recipient is the newest resume line in `agent_sessions`.
- Paused tasks hold their mail. A closed task ends its registrations.

## Resources owned

Worker, D1 database and Pub/Sub live under this project only: Worker and D1 `dendrite`; Google Cloud project `agent-email-aj5` (topic `gmail`, subscription `gmail-push`, service account `agent-email-push`, its own OAuth client, `gmail.readonly`). 1Password vault `Dendrite`. The CI token can edit only this Worker, so D1 migrations run with operator access: `just migrate` before pushing code that needs them.

Healthchecks.io check `dendrite` (`8138855e-5412-4c98-963a-ee331375743e`): pinged after each successful hourly Gmail check at minute 17 UTC, two hours of grace, alerts by email.

Runtime dependencies through their own interfaces: Soma CLI, Agent Wake CLI, Claude CLI.

## Work here

`just test`, `just check`. Push to main deploys. The Mac worker ships through the flake input in the machine's Nix config.
