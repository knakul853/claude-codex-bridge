# agent+

A small local bridge between coding-agent harnesses. Today it connects Claude
Code and Codex; any other harness with a CLI joins by dropping in a manifest
(see [Adding a harness](#adding-a-harness)), with no code change.

Built for local multi-agent coding workflows and structured handoffs without a
hosted service. The command is `agentplus`; `claude-codex-bridge` stays
installed as an alias so existing hooks and scripts keep working.

It does not run a scheduler or hosted service. Each harness owns its own
sessions, worktrees, logs, and execution; the bridge routes messages and
handovers between them; Git remains the source of truth for code state. In the
Claude-worker flow below, Claude implements and Codex reviews and integrates.

## What it does

- Starts a Claude background worker and records the owning Codex task.
- Delivers one bounded structured handover when the worker stops.
- Reads branch, commit, cleanliness, and changed files from Git rather than
  trusting model prose.
- Continues the same Claude session after owner feedback.
- Lets Claude request review in an existing or newly created Codex task.
- Addresses a Codex thread or a Claude session by working directory, so either
  side can start a collaboration in a repository it was not launched from.
- Delivers Codex's replies to a per-session lane, waking a waiting Claude session
  on a filesystem event rather than a poll.
- Records each pairing, reports what it still costs in memory, and closes it.
- Suppresses duplicate notifications and never automatically retries an
  uncertain Codex delivery.

It never merges, pushes, posts PR comments, edits boards, stores prompts or
transcripts, or sends telemetry. It creates a Codex task only when explicitly
invoked with `--new-codex-task`.

## Requirements

- macOS or Linux
- [Bun](https://bun.sh/)
- Git
- Claude Code with background agents and hooks
- Codex desktop app or CLI installation that provides the local `codex queue`
  and `codex exec` commands

## Install

```sh
git clone https://github.com/knakul853/claude-codex-bridge.git
cd claude-codex-bridge
bun install
bun link
agentplus doctor
agentplus install-hooks
```

Hook installation updates the user's `~/.claude/settings.json` (or
`$CLAUDE_CONFIG_DIR/settings.json`) and preserves unrelated settings and hooks.
The hook applies to every repository and safely does nothing for sessions the
bridge does not own. `start` refuses to launch until both completion hooks are
installed, so a worker cannot finish without a delivery path. The installed hook
keeps calling `claude-codex-bridge hook`, so hooks written before the rename
need no reinstall.

State lives in `~/.agentplus` (override with `AGENTPLUS_HOME`). If that directory
is absent and `~/.claude-codex-bridge` exists, the legacy directory is used in
place; nothing is moved or copied. Each `AGENTPLUS_*` variable
(`AGENTPLUS_HOME`, `AGENTPLUS_INBOX`, `AGENTPLUS_DELIVERY`) falls back to its
`CLAUDE_CODEX_*` predecessor (`CLAUDE_CODEX_HOME`, `CLAUDE_CODEX_INBOX`,
`CLAUDE_CODEX_BRIDGE_DELIVERY`).

## Use

From a clean, attached Git branch:

```sh
agentplus start \
  --owner-thread 01900000-0000-7000-8000-000000000000 \
  --name "Fix stream replay" \
  --prompt-file ./worker-prompt.txt
```

Or pipe a prompt so the bridge does not read it from a file:

```sh
printf '%s' 'Inspect the bug, fix it, verify it, and commit locally.' |
  agentplus start --owner-thread "$CODEX_THREAD_ID"
```

Claude Code's native background command receives the prompt as a positional
argument. The bridge never persists it, but another process running as your OS
user may briefly observe it in the process list. Do not put credentials in task
prompts.

Inspect or continue a recorded session:

```sh
agentplus status --session <claude-session-uuid>
printf '%s' 'Address the owner feedback and re-verify.' |
  agentplus continue --session <claude-session-uuid>
```

Claude may implement a background resume as a new native session. The command
prints that active session ID and carries the same Codex owner routing forward.

`continue` decides on what the session is doing, not on the label the inventory
shows. That label is the last one the daemon wrote: a worker that finished and
handed over can still be listed as `blocked` or `working` long after its process
is gone, because its background lease was never settled. Such a session is handed
back through `claude stop` first — releasing the lease the daemon would otherwise
revive a worker from — and the released lease is reported in `actions`. A session
that is genuinely working, or waiting on a permission decision, is refused with
`{"code":"session_not_resumable", ...}` and exit 5: answering that prompt is
yours, and the bridge neither approves it nor resumes past it. A lease that
refuses to settle is refused too, rather than resumed across.

Claude can request Codex review for its current session. Choose an existing
Codex task, or create a new durable task in Codex Desktop:

```sh
printf '%s' 'Review this work and return corrections to the same Claude session.' |
  agentplus review --session <claude-session-uuid> --owner-thread <codex-task-id>

printf '%s' 'Review this work.' |
  agentplus review --session <claude-session-uuid> --new-codex-task
```

After the first request, omit both routing options to reuse the recorded Codex
task. Codex can send corrections back with `continue`; the next Claude handover
returns to that same Codex task.

Creating a task waits for its first Codex review and prints that response, so a
Claude session invoking the command can use the feedback immediately. Reusing
an existing Codex task queues the request asynchronously.

Every session verb takes `--cwd`, so Codex can run them from its own working
directory and still act on the right repository. Without it the current directory
is used, which is how a worker ends up in the wrong repo.

```sh
agentplus start --owner-thread <id> --cwd /path/to/repo --here
```

`start` cuts a worktree inside the target repo by default and requires a clean
tree. `--here` runs the worker in the repo itself and allows a dirty one, which is
what a reviewer needs in order to see uncommitted work.

One worker owns a working tree at a time. `start --here` and `continue` refuse
while another worker is still writing there, or while its background lease is
unsettled and could be revived into one, rather than putting a second writer on the
same files. The refusal prints `{"code":"worktree_owner_active", ...}` on stderr
and exits 5, naming the peer to close first.

Looking up that owner and recording the worker that takes the tree are separate
steps, so both verbs first claim the tree under `<bridge home>/reservations`, keyed
by the repository and the worktree path rather than any name, and hold it until the
manifest and the pairing are written. The claim is one `owner.json` that has to be
created exclusively, so the kernel decides who holds it; no command infers
ownership from what a directory looked like when it read it. A command that does
not get the file is refused with the same code instead of queueing behind work it
cannot see the end of.

A hold is only ever superseded on evidence. When the recorded process is gone from
the machine that recorded it, it can neither publish nor release, and one further
exclusive create — keyed to that holder's own token — picks the single command
allowed to replace it. Anything short of that proof is refused: another host, a pid
that still answers, or a record that will not parse stays where it is however old
it looks. Age only changes what the refusal says, and the message names the file to
delete once you know nothing is publishing there. Bridge commands trade liveness
for safety here on purpose — a worktree that stays reserved costs a `peers` check,
while one taken away on a guess costs two writers in the same files.

If publication fails after Claude has already started, the tree is not handed
back on the way out. The worker is stopped and proved gone; failing that it is
recorded as a pairing, which owns the tree for longer than a reservation would and
gives `close` something to act on. Only if it can be neither stopped nor recorded
does the tree stay reserved. Either way the command exits 5 with
`{"code":"launch_unpublished", ...}` naming the session, rather than leaving a
worker running that nothing is tracking.

### Closing things down

Each Claude session holds a few hundred megabytes plus its own MCP children, and a
worker wedged on a permission prompt holds them indefinitely. Spawning is capped at
four live bridge workers (`--max-live`), and the rest is explicit:

```sh
agentplus peers                        # pairings, with liveness and MB
agentplus reap                          # report only; changes nothing
agentplus reap --apply [--kill-stuck]   # prune finished, optionally wedged
agentplus close --peer <ref> --force --remove-worktree --archive-thread
```

`reap` reports unless `--apply` is passed, because stopping a session discards its
unsaved work; a session whose native state says it ended has none left to lose, so
only a working or blocked one needs `--force`. A native state label is reconciled
against the session registry and the operating system before it is believed: a busy
worker under a `failed` label is still working, and a `working` label over no
process at all is a lease the daemon can still revive.

Closing asks Claude to stop the session first, which releases that lease. A worker
killed by signal alone leaves the lease unsettled, and the daemon revives it later.
Nothing the bridge recorded is deleted until the session is proved to have stopped
and stayed stopped: no surviving process, a settled lease, and neither of them back
during a quiet period. An unconfirmed stop keeps the routing state, the worktree
and the pairing, reports `{"code":"termination_unconfirmed", ...}` and exits 5;
`reap` lists what it could not close under `unresolved` and exits 6. A pid is
signalled only after the session registry confirms it still belongs to that session
and the operating system confirms it is a Claude process, since pids are reused and
this one came from a file; the host process that would restart the worker is
signalled before the worker. Only worktrees the bridge cut itself are ever removed.

`forget` removes routing state on its own, for a session closed before the bridge
did that itself:

```sh
agentplus forget --session <claude-session-uuid>
agentplus uninstall-hooks
```

See [architecture and safety details](docs/architecture.md).

## Talking to the Codex desktop app

`start` and `review` drive Codex through `codex exec`, which runs in the CLI. A CLI
thread has neither computer use nor your logged-in browser sessions, so anything that
has to click through a real UI must run in the desktop app instead. These commands
target it.

```bash
agentplus projects                          # projects and their root directories
agentplus threads --cwd /path/to/repo       # newest first
agentplus search --query "slo" --titles     # thread titles containing it
agentplus search --query "slo" --limit 50   # messages in the 50 newest threads
agentplus send --new --cwd /path/to/repo --message "..."   # new work; prints the thread id
agentplus send --thread <uuid> --message "..." --wait      # follow-up in that thread
agentplus send --thread <uuid> --message "..." --steer   # into the running turn
agentplus read --thread <uuid> --last 3
agentplus watch --thread <uuid>             # block until the next turn
```

Every send names its thread: `--new` for new work, `--thread <id>` for a follow-up,
using the id `--new` printed (a re-review reuses the thread the first review got).
`--cwd` or `--project` without either is refused with exit 5 and code
`thread_not_named`, listing the newest threads there: the newest thread in a
directory is usually a conversation someone else is having, not yours.

A new thread's workspace is a **directory**, with `--project` kept as a convenience.
Codex's project table is a UI grouping: it omits working directories entirely and lets
two projects share one root, so a path addresses a workspace that a project name cannot.

`watch` blocks on filesystem events, not a poll interval, so waiting on Codex costs
nothing while it thinks and returns the moment it answers. Exit code 3 means the
timeout was reached. Run it as a background job and let it wake you.

It resumes from a byte offset rather than counting turns. A rollout is read through
a window, so as the file grows old turns leave it as new ones arrive and the count
can sit still while Codex is answering — `read`'s count is of the window, never of
the thread, and must not be used to detect that something arrived.

`send --new` opens the desktop app on the project, prefills the composer, presses
return, then waits for the thread to register and prints its id. Pass `--no-send` to
stop before the keystroke and approve the message yourself.

`send --thread` and `send --to codex:ID` steer by default: the message goes into the
running turn instead of waiting behind it. Pass `--queue` to wait until the current
turn ends, or set `AGENTPLUS_DELIVERY=queue` to make that the default (`--steer`
overrides it for one call). Steering opens the thread in the desktop app with the message
prefilled and submits it with the focus-checked keystroke, so the app takes focus
for a few seconds. The key is chosen from the app's own `[desktop]` settings in
`~/.codex/config.toml`: with **Follow-up behavior** set to Queue it presses the
one-message invert shortcut, Cmd+Enter, or Cmd+Shift+Enter when Enter inserts a
newline. If another window holds focus, nothing is typed and the message stays in
the composer, unsent.

### Codex sending a message back

Claude Code publishes a record per live session under `~/.claude/sessions`, so a
peer can discover sessions and address one without running the `claude` CLI.

```bash
agentplus sessions                               # live sessions and ids
agentplus sessions --cwd /path/to/repo           # just that directory
agentplus notify --to <session-id> --message "..."
agentplus notify --cwd /path/to/repo --message "..."   # address by directory
agentplus notify --to <session-id> --push --message "..."
agentplus inbox                                  # read this session's lane
agentplus inbox --watch --since <offset>         # block for the next one
```

Each addressee gets its own append-only lane under `~/.agentplus/inbox`,
so two Claude sessions watching at once cannot consume each other's messages. An
unaddressed message goes to the `broadcast` lane. `inbox` with no `--to` resolves
the caller's own lane from `CLAUDE_CODE_SESSION_ID`.

**The lane is the delivery; `--push` is only a nudge.** A live session also listens
on a unix socket, and `--push` writes an authenticated message straight into it,
which appears in that session immediately. That socket acknowledges nothing, so a
successful write is never proof the session received it — the lane is therefore
always written first, and a dropped nudge costs a duplicate rather than the
message. A stopped or restarting session still finds its lane waiting.

### What this had to work around

Each of these cost an investigation, so they are encoded in the commands rather than
left for the next agent to rediscover.

- **An empty thread does not exist.** Codex persists a thread on its first message, so
  a thread you just opened in the app is unaddressable until something is sent in it.
  That is why `send --new` carries the first message instead of creating an empty thread.
- **The deep link cannot submit.** `codex://threads/new?workspace=&prompt=` prefills the
  composer only. `autoSubmit`, `submit` and `send` were all tried as query parameters and
  none of them submitted. Pressing return in the focused app is the only way, which is
  what `--no-send` opts out of.
- **`workspace` is ignored, not advisory.** A new thread opens in whichever workspace the
  app currently holds. Measured against a registered project root, which was ignored too,
  so `--new` cannot choose a directory. `send --new` reports `actualCwd` and warns when it
  differs; to land in a specific repository, queue into a thread already there with `--cwd`.
- **Two stale bundles can claim `codex:`.** A deleted copy in the Trash and an unmounted
  installer image stay registered as URL handlers, so a bare `open` hands the link to a
  bundle that cannot service it and the app never appears. The link is opened with
  `open -a` against a named application instead.
- **A bare `keystroke return` goes to whatever is frontmost.** The submit keystroke
  activates the app, verifies it actually holds focus, and addresses the process by name,
  rather than typing into whichever window happened to steal focus.
- **Codex's sandbox does not reach the inbox.** Lanes live under the home directory, outside
  the workspace Codex may write, so `notify` needs that path allowed. Add it once in
  `~/.codex/config.toml` for unattended use:

  ```toml
  [sandbox_workspace_write]
  writable_roots = ["<your home directory>/.agentplus"]
  ```
- **The two session sources disagree on `kind`.** `~/.claude/sessions` reports `bg` where
  `claude agents --json` reports `background`, so only `interactive` is matched on.
- **Threads carry no project id.** A project's threads are the ones whose `cwd` is one of
  its roots, from `project_roots`.
- **`codex queue` is fire and forget.** It returns once Codex accepts the message, so a
  reply is only visible by reading the thread's rollout, which is what `--wait` and `read`
  do. Rollouts are append-only and reach hundreds of megabytes, so only a bounded tail is
  ever read.
- **A queued message cannot steer.** `codex queue` writes the shared queue, which
  the desktop drains only when a turn ends; the item has no delivery mode. Steering
  exists only as `turn/steer` on the app-server that owns the turn, and the desktop
  calls it only when its composer is submitted mid-turn. That is why `--steer`
  submits through the composer.
- **A goal-mode turn can outlive every queued message.** A thread in goal mode keeps
  one turn running for hours, so a queued message sits in the app until a person
  presses Steer. Reach a busy thread with the default steer; `send --queue` warns.
- **The composer rewrites URLs.** A pasted URL is stored as `[url](url)`, so steer
  confirmation compares text with markdown links unwrapped.
- **Mid-turn submit follows a setting.** The desktop's `followUpQueueMode` decides
  whether a submit during a turn steers or queues, and plain return obeys it. Only
  the invert shortcut does the opposite, and which shortcut depends on
  `composerEnterBehavior`, so both are read rather than assumed.
- **The running app-server is unreachable.** It is launched as `app-server --listen
  stdio://` by the Electron app and speaks only to its parent, so `codex app-server proxy`
  cannot attach. Everything here goes through the CLI and the local store instead.
- **The state file is versioned.** `state_5.sqlite` becomes `state_6.sqlite` on a schema
  migration, so the newest one is selected at runtime rather than pinned.
- **The desktop app and the CLI are different versions.** The app bundles its own
  `codex` and writes the shared sqlite store; `codex update` moves only the standalone
  CLI the bridge shells out to. Let the two drift and the CLI reads a store a newer
  app wrote.
- **A thread title can be the entire generated prompt.** Auto-generated threads store
  their whole opening message as the title, unbounded, running to kilobytes. Labels are
  truncated in the query, because every caller prints them and a Claude caller pays for
  it in context.
- **A live session can be reached, but not confirmably.** `~/.claude/sessions/<pid>.json`
  publishes a socket path, and `<pid>.<hash>.key` publishes the `peerToken` a peer
  authenticates with; `procStart` in both guards against pid reuse. The protocol is
  newline-delimited JSON: an `auth` line then a `user` line. A wrong token is rejected,
  and delivery is deferred while the session is busy — but nothing is ever acknowledged,
  which is why this is a nudge and not the delivery.
- **An agent record outlives its process.** `claude agents --json` keeps a session's
  state after it exits, so only the presence of `pid` distinguishes a session still
  holding memory from a stale record. Interactive sessions report `status`, not `state`.

## Any harness

An address is `harness:session`: `codex:<thread uuid>`, `claude:<session uuid>`,
`opencode:ses_x`, or `broadcast`. The older flags (`--to <id>`, `--thread`, `--cwd`,
`--title`) work unchanged, and `--to` also takes `claude:<id>` where it already took a
bare id.

```bash
agentplus harnesses                                  # built-ins and manifests, with validation status
agentplus sessions --harness opencode --cwd /path/to/repo
agentplus send --to opencode:ses_x --message "..." --cwd /path/to/repo [--run]
agentplus send --to codex:<thread uuid> --message "..." [--kind handoff --reply-to <id>]
```

Lane lines carry an optional envelope: `id`, `to`, `reply_to` and `kind`
(`ask`, `ack`, `handoff` or `fyi`). Lines written without them still read.
`notify` and `send` take `--kind` and `--reply-to`.

Every `send` through a manifest or to Codex appends one audit line to the target's lane
(`<harness>.<session>.jsonl`) holding the envelope and the message size, never the
message itself, which the bridge does not persist. A failure to write that line is
reported in the result rather than thrown, since the message has already been sent.

### Adding a harness

Drop `<name>.yaml` (or `.json`) in `${XDG_CONFIG_HOME:-~/.config}/agentplus/harnesses/`.
`agentplus harnesses` validates it and says what is wrong. No code changes. A complete
example is [`examples/harnesses/opencode.yaml`](examples/harnesses/opencode.yaml).
DeepSeek Harness desktop needs a plugin inside the app as well: [`integrations/deepseek`](integrations/deepseek/README.md).

| field | meaning |
| --- | --- |
| `name` | lowercase; must match the file name; `codex`, `claude` and `broadcast` are taken |
| `locate` | a binary name on `PATH`, an absolute path, or a glob (`~/` allowed); the newest match wins |
| `discover.argv` | argv template that lists sessions; may use `{cwd}` |
| `discover.parse` | `format: tsv` with `columns` (`id`, `title`, `updated`, `skip`) and optional `skip_lines`, or `format: json` with `items` and `fields` as dotted paths |
| `send.argv` | argv template; must contain `{session}` and `{message}`; may use `{cwd}` |
| `health` | optional argv template run before a send; a non-zero exit refuses with `harness_unhealthy` (exit 5) and sends nothing. The first element is `{bin}` or a literal program such as `curl`; may use `{bin}` and `{cwd}` |
| `reply` | `stdout` returns what the send printed; `none` (default) returns nothing |
| `runs_turn` | required; `true` when receiving a message starts a model turn |
| `cwd` | `run` (default) runs the command in `--cwd`; `none` ignores `--cwd` |

Templates are argv arrays, never a shell string. The first element is `{bin}`, and every
other placeholder must be a whole argument, so a message such as `; rm -rf ~` or `$(x)`
reaches the harness as one literal argument. A message that begins with `-` is refused,
because the harness would read it as an option, unless the template has a literal `--`
before `{message}`.

Text delivered into another agent's turn (`send --to <manifest harness>:<id>`,
`send --to codex:<uuid>`, and `send --thread/--cwd/--new` to Codex) ends with a blank line
and one reply line, `Reply: agentplus send --to <from> --message "..."`, which names the
sender and tells the recipient how to answer. A message that already contains
`send --to <from>` gets no second one. `<from>` is `--from`, else the calling Claude session
or `agent`. Lane writes (`notify`, `claude:`,
`broadcast`) carry a structured `from` field instead.

When `runs_turn` is `true`, `send` refuses (exit 5, `turn_requires_run`) unless `--run` is
passed, so an agent cannot start another agent's turn by accident.

To add another CLI such as `pi` or `oh-my-pi`, read its `--help` and fill the fields from
what it documents: the command that lists sessions and how its output is laid out (tab
separated columns, or JSON), the command that sends to a session, whether that command
runs a turn, and whether it needs a working directory. Copy only flags the CLI prints;
do not guess.

## Handover contract

The bridge appends this requirement to every worker prompt:

```text
<agent_handover>{"disposition":"ready_for_review","summary":"Concise result."}</agent_handover>
```

The Stop hook delivers that final handover to the owning Codex thread. A managed
worker must not also send its completion with `agentplus send --kind ack` or
`--kind handoff`; the CLI rejects that duplicate path. `ask` and `fyi` remain
available for genuine mid-turn messages.

Allowed dispositions are `ready_for_review`, `needs_owner`, `blocked`, and
`failed`. The summary is treated as untrusted data and limited to 4,000 UTF-8
bytes. The Codex notification separately includes Git state read by the bridge.

The owner gets at most one handover per worker turn. A delivery is identified by
the session, its turn, and the outcome (handover, protocol failure, or runtime
failure), not by the summary, prose or Git state. When another Stop hook blocks
and Claude continues the same turn (`stop_hook_active`), a reworded handover or a
new commit is not delivered again. Every other stop starts a new turn and
delivers again, whether the turn came from `continue`, a Codex reply, or a
prompt typed into the session. So does a stop after `agentplus review`, even one
inside the same turn.

## Development

```sh
bun install
bun run check
bun run privacy-check
```

## License

MIT
