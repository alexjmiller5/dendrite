# Dendrite

Email that a coding agent is waiting for goes to that agent. The agent registers what it expects on its task. When a matching email arrives, Dendrite messages the agent's conversation, reopening it if it was closed. Email that no registration covers is left alone.

```sh
dendrite register TASK_ID --about 'Reply about the records request sent on December 20' \
  --search 'from:records.example.com' --search 'thread:1a2b3c4d5e6f7a8b' --until 2027-01-31
dendrite inbox TASK_ID
dendrite done TASK_ID 12
```

`--about` is required and catches a reply from an unexpected sender. Each `--search` uses Gmail search syntax and must name a sender or a thread. A registration can hold several searches and a date range, and ends when its task closes.

## How it works

```mermaid
flowchart LR
  Gmail -->|push| Google[Google Pub/Sub] -->|push| Service[Cloudflare Worker]
  Agent -->|registers on its task| Service
  Service -->|matches and description checks| Worker[Worker on the Mac]
  Worker -->|axon route| Axon -->|existing conversation, or a new agent| Agent
```

- Gmail pushes a notice for each new email, so nothing polls the inbox. An hourly job renews the Gmail watch and picks up anything a notice missed.
- The service runs each registration's searches. If none match, a small Claude model with no tools compares the sender, subject and preview with the descriptions. That check runs on the Mac with its Claude login.
- Mail that fails Gmail's sender checks never matches.
- Several emails for one task reach the same conversation as one message while it is busy.

It needs [Soma](https://github.com/alexjmiller5/soma) for tasks and [Axon](https://github.com/alexjmiller5/axon) for delivery: Axon sends each alert to the task's conversation, or starts a new agent when there is none to resume.

## Install

Import `homeManagerModules.default` and set:

```nix
services.dendrite = {
  enable = true;
  url = "https://dendrite.example.workers.dev";
  tokenCommand = [ "security" "find-generic-password" "-s" "dendrite" "-w" ];
  worker.enable = true; # on the one Mac that runs the agents
};
```

## Watches

A watch sends a task's agent a message when something new shows up in a source other than email. Each watch is a row of the Soma `triggers` table: a source name, an exact filter, a daily cap, an optional description, and either a task (`task_id`) or a task template (`template_id`). Editing the row is all it takes to add, switch off or retarget one. Rows whose source is not declared on this Mac belong to other services and are not read.

A source is a command on the Mac. It gets the row's filter as its last argument and prints a JSON list with one element per thing that matches right now: a plain key (letters, digits, `.`, `_`, `-`), or `{"key": "<key>", "text": "<text>"}` when the row has a description to check the text against. A source name is letters, digits, `_` and `-`, at most 40. Declare it once:

```nix
services.dendrite.watch = {
  enable = true;
  sources.chat = [ "/path/to/list-chat-threads" ];
};
```

Every five minutes `dendrite watch` runs each active row's source. The first look only remembers what is there. After that, a key it has not seen hands the row's task to `axon route` with a fixed message, at most `daily_cap` times a day (10 when empty). A row with a template gets `axon route --template`, which starts a new task from it. A row with both a task and a template, or neither, sends nothing. The message never contains anything the source read. The agent reads the source itself, following its task's notes, and finishes with `dendrite watch --seen <id>` so its own replies do not count as new.

When the row has a description, a small Claude model with no tools reads each new item's text (its first 4000 characters) next to the description. Only items that could be what the description asks for are sent. The others are remembered as seen and do not count toward the cap. The text goes to that check and nowhere else. A new item without text is refused, and a check that fails is tried again on the next run.

## Hooks

A hook lets another service say "item KEY is ready for this conversation" the moment it happens. The worker then puts a fixed message into that exact conversation within seconds.

```sh
curl -X POST https://dendrite.example.workers.dev/hooks/reviews \
  -H "Authorization: Bearer $TOKEN" \
  -d '{"key": "item-42", "to": "claude SESSION_ID /path/to/project"}'
```

`key` is letters, digits, `.`, `_` and `-`, at most 64. `to` is the agent (`claude`, `codex` or `pi`), its session and its folder, separated by single spaces. Posting the same key again is accepted and does nothing. Nothing else in the body is kept.

The message comes only from the Mac's own settings, with `{key}` replaced by the key:

```nix
services.dendrite.hooks.reviews = "Review {key} is ready. Open it and follow its instructions.";
```

The worker runs `axon deliver` for each event. A busy conversation is tried again every 15 seconds. An event whose source has no message here, or whose `to` does not parse is dropped with one log line. When the conversation cannot be resumed, `axon route --conversation` gives the message to its open task, or drops it when none is open. Events are deleted after 30 days.

Mint a token for each source with `scripts/hook-token.py SOURCE`.

Get a token for each machine from whoever runs the service.

## Run the service

1. Create a Google Cloud project with the Gmail and Pub/Sub APIs on. Create a Pub/Sub topic and let `gmail-api-push@system.gserviceaccount.com` publish to it.
2. Create a service account for pushes, then a push subscription to `https://<worker>/gmail/push` that signs with that account and uses the same address as its audience.
3. Set up Google sign-in for the project, publish it to production (a login from an app in testing expires after 7 days) and create a **Desktop** client. Run `scripts/google-oauth.py client.json` and approve read-only Gmail access.
4. Put your names in `wrangler.jsonc`, create the D1 database, then run `just migrate`.
5. Put the values in `.env.tpl` in your secret store and deploy.
6. Mint a token for each machine with `scripts/client-token.py NAME`.

If `dendrite status` shows `invalid_grant`, repeat the Google approval in step 3 and deploy the new login.
