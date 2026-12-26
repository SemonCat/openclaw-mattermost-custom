# SemonCat custom Mattermost plugin

This is a maintained downstream Mattermost plugin for OpenClaw. It is a
separate plugin identity from the official bundled `mattermost` plugin:

- Plugin id: `mattermost-custom`
- Package name: `openclaw-mattermost-custom`
- Runtime channel id: `mattermost`
- Preference: `preferOver: ["mattermost"]`

The custom plugin keeps the existing `channels.mattermost` configuration key.
When it is installed and selected, OpenClaw prefers it over the bundled
official plugin and disables the lower-priority owner in the effective runtime
configuration. The two plugins may both be installed and available, but they
must not be enabled as simultaneous Mattermost channel owners.

### Channel default model

Run these commands inside a Mattermost channel:

```text
/channel_model
/channel_model openai/gpt-5.6-terra
/channel_model default
```

The setting is stored in
`channels.modelByChannel.mattermost.<mattermost-channel-id>`. The command
preserves existing channel-header content and manages only its own first line.
After saving the setting, it clears the interactive parent channel session's
model/provider/runtime pin so newly created threads immediately use the new
channel default. Existing threads remain independent and keep their own
session-level `/model` overrides.

This package is private and is not published to npm or ClawHub. Build a
self-contained plugin artifact, then install that artifact into OpenClaw's
managed plugin directory:

```bash
mkdir -p .artifacts/releases/adapt-2026.12.21
npm run build
npm pack --omit=dev --pack-destination .artifacts/releases/adapt-2026.12.21
openclaw plugins install \
  ./.artifacts/releases/adapt-2026.12.21/openclaw-mattermost-custom-2026.12.21.tgz --force
```

Do not use `plugins install --link` or add this source checkout to
`plugins.load.paths` on a live Gateway. A linked full OpenClaw checkout can
resolve Plugin SDK runtime code from the checkout instead of the installed
Gateway version, defeating the plugin boundary and allowing incompatible core
state migrations.

If the bundled plugin is explicitly enabled in the operator config, switch
owners explicitly:

```bash
openclaw plugins disable mattermost
openclaw plugins enable mattermost-custom
```

To return to the official implementation:

```bash
openclaw plugins disable mattermost-custom
openclaw plugins enable mattermost
```

No `channels.mattermost` migration is needed in either direction. Restart the
Gateway after changing plugin enablement.

## Downstream behavior

Compared with the official plugin, this build preserves:

- Automatic Mattermost 12 message limits for ordinary replies, message-tool
  delivery, streaming previews, and restart recovery.
- Model-facing hints for the active text limit and implemented interactive
  controls.
- Dynamic native slash commands from core, skills, and installed plugins.
- With `commands.nativeSkills` set to `true`, shared slash menus reserve
  shortcuts that map to different skills on different agents, so a plugin
  cannot claim an ambiguous skill name.
- `/channel_model` for reading, setting, or resetting a channel-scoped default
  model while keeping a managed model label in the Mattermost channel header.
- Root-first slash-command names with deterministic `oc_` conflict fallbacks.
- Safe Mattermost command reconciliation without mutating foreign commands.
- Thread-aware slash-command callbacks and replies.
- Ack and lifecycle status reactions, including same-session steer correlation.
- Unknown-send reconciliation for durable text delivery, using opaque signed
  post metadata rather than matching visible message text.
- Message edit, delete, and pin actions enabled by default, plus reaction reads.
- Explicit `download-file` access to attachments on posts in the current
  conversation, with sender visibility, size, timeout, and download checks.
- Owner-only `/move_thread #channel` verified copy-then-delete moves without the
  licensed Mattermost move endpoint.
- Durable plan/subagent progress cards that remain after the final answer and
  continuously update linked child work-session progress until those subtasks settle.
- Native exec, plugin, and system-agent approval cards with canonical Gateway resolution.
- Native secret-entry dialogs that submit password fields directly to OpenClaw's protected store.
- Native `ask_user` option buttons that resolve the original Gateway question without a second agent turn.
- Native Mattermost 12 multi-select and multi-question dialogs, plus a
  `mattermost_form` tool for checkbox groups and row/column matrices.
- Durable interactive callback admission and replay across Gateway restarts.
- Bounded Mattermost thread and top-level room history recovery after Gateway restart or session reset.
- Durable edit/delete notices for existing channel and thread sessions.
- The Mattermost slash-trigger length cap fix.
- Mention-prefixed text commands such as `@bot /new`, without debounce or prose misrouting.
- Configurable mention gating for threads rooted in the receiving bot's own posts.
- Immediate recovery from transient channel/user lookup failures instead of negative caching.
- Live `messages.inbound` debounce updates without replacing the Mattermost connection.
- Native model/runtime confirmation with host validation and persisted-selection readback.
- Backlog-aware text debounce with sender/thread isolation and bounded batches.
- Explicit per-send silent delivery on servers supporting Mattermost's silent API.
- Channel/sender tool policies through the published host's shared policy pipeline.
- Ordered attachment delivery across posts of up to ten files, including ordinary inbound replies.

This artifact targets the published OpenClaw `2026.12.21` SDK and requires an
OpenClaw host at least that version. Its Node contract follows that release:
`>=24.16.0 <25 || >=26.1.0`. Development checks use Node `26.15.1`.

Ordinary posts and verified slash callbacks preserve their sender, account,
message, and thread binding through the Gateway's channel ingress API. The
Gateway still decides whether this plugin may supply trusted participant
identity. This wiring does not make a standalone install trusted, grant
operator scopes, or change channel and sender allowlists.

When `messages.statusReactions.enabled` is true, received posts show the configured
acknowledgement, followed by event-driven thinking, tool, and compaction reactions.
Successful delivery leaves a completion reaction. Run, dispatch and delivery
failures leave an error reaction. A stopped run clears the activity reactions.
Elapsed silence adds no hourglass or warning markers and does not imply that
work has stalled. Steered posts follow their active owner; queued follow-ups keep
their receipt until admission and settle with their own turn. Without explicit
status-reaction enablement, posts retain the existing plain acknowledgement.
Task cards and progress previews continue to carry the detailed task state.
Source-bound run starts establish independent post ownership even when the
configured queue mode predicted steering. Hosts advertising
`queued-source-lifecycle-v1` send admitted/tool/settled reactions to the original
source posts using their own delivery and error facts; refreshed renderer
callbacks cannot promote a different waiting source. Admission retries retain
the receipt until that source runs and reaches a terminal outcome. OpenClaw
2026.12.9 provides the terminal outcome on the standard queue callback path.

Mutable message-tool actions and bounded search are enabled by default for this
personal downstream plugin. Each gate can still be disabled globally or per account:

```json
{
  "channels": {
    "mattermost": {
      "actions": {
        "messages": false,
        "downloadFiles": true,
        "search": false,
        "reactions": true,
        "edit": true,
        "delete": true,
        "pins": true
      }
    }
  }
}
```

`messages` remains opt-in for channel reads, `downloadFiles` defaults to enabled
for explicit current-conversation attachment downloads, `search` defaults to
enabled independently, `reactions` enables add/remove/list, and action gates
can be overridden per account. A download requires the owning post ID and file
ID from its attachment metadata; each file is capped by the configured media
limit and 20 MiB, with a 10-second deadline.

### Message length and model hints

Successful Mattermost REST responses supply `X-Version-ID`. Once a response
identifies Mattermost 12 or newer, the default per-post text limit becomes
262,144; older or not-yet-identified servers use 16,383. Normal bot authentication
hydrates this information before inbound reply planning. Later REST responses
refresh it after server upgrades or downgrades. A newly started standalone sender
can use the conservative limit until its first successful response.

The plugin measures UTF-16 code units, matching OpenClaw's chunkers, and preserves
surrogate pairs at chunk boundaries. Ordinary Chinese and ASCII characters each
use one unit; many emoji use two. This is conservative relative to the server's
Unicode character count.

`channels.mattermost.textChunkLimit` and account-level overrides remain supported.
An explicit smaller value is preserved; a larger value is clamped to the observed
server limit. Omit this setting to use automatic detection. The former 4,000-unit
default and streaming ceiling no longer apply. Separate assistant/tool activity
boundaries and explicit newline chunking still follow their existing behavior.

Model hints advertise the effective account limit, presentation buttons,
single-select menus, native `ask_user` forms, `mattermost_form`, and the host's
protected secret-entry flow.

### Native choice forms

Short single-choice questions show buttons. If a label exceeds 32 Unicode
code points, the plugin uses a dropdown when the choices fit Mattermost's
menu limits. Option indices always refer to the original Gateway question.

With Mattermost 12+ and the hosted `resolveAnswers` runtime, **Other…** opens
a text field when the question allows a custom answer. A single free-text
question from the host shows **Enter answer**. The standard `ask_user` tool
accepts 2–4 options per question. For larger lists supplied by the host,
5–25 options fit a dropdown and up to 50 can use the dialog.

On a verified Mattermost 12+ server with the hosted `resolveAnswers` runtime,
ordinary `ask_user` prompts with multiple questions or `multiSelect: true`
receive one **Fill form** button. It opens the
same dialog on mobile and web. Multi-select questions use multi-select menus
and matrices show one menu per row. Single-choice questions use dropdowns.
The dialog preserves the original question text and optional Other input.

Multi-select wire values use opaque tokens, so the mobile app's
comma-separated serialization cannot split commas inside an original answer.

The form submits all answers and the verified clicker's channel, account and
sender to the original Gateway question. The host enforces the question's
answer-ownership policy and resolves it without a second agent turn. Stock
12.7 hosts, older Mattermost servers and unsupported questions retain the
host's text/Web UI fallback.
The dialog supports up to 50 options per question. Larger questions use the
text/Web UI fallback.

For an explicit matrix or a larger set of checkbox choices, the model can use
`mattermost_form` in the current trusted Mattermost conversation:

```json
{
  "title": "Deployment choices",
  "fields": [
    {
      "id": "checks",
      "label": "Preflight checks",
      "type": "select",
      "multiple": true,
      "options": [
        { "value": "backup", "label": "Backup" },
        { "value": "smoke", "label": "Smoke test" }
      ]
    },
    {
      "id": "access",
      "label": "Access matrix",
      "type": "matrix",
      "multiple": false,
      "rows": [
        { "value": "api", "label": "API" },
        { "value": "web", "label": "Web" }
      ],
      "columns": [
        { "value": "read", "label": "Read" },
        { "value": "write", "label": "Write" }
      ]
    }
  ]
}
```

The waiting tool returns choice arrays and structured matrix rows, for example
`{"checks":["backup","smoke"],"access":{"api":["read"],"web":["write"]}}`.
Matrix fields default to multiple choices per row; `multiple: false` uses one
choice per row. Set `optional: true` to allow an empty field or unanswered rows.
There are at most three fields, 50 choices per select, and 30 rows by 10 columns
per matrix. IDs use lowercase letters, digits and underscores, starting with a
letter. Display labels are safely shortened to the server's UTF-8 byte limit.
Forms accept ordinary choices only; credentials use the protected secret flow.

The tool is bound to the host-provided requester, account, channel, thread and session;
its arguments cannot choose a different destination. The default wait is 90
seconds, configurable with `timeoutSeconds` from 15 to 120. The host's tool/run
deadline can end the wait earlier. Closing a dialog leaves the question pending
so it can be reopened; tool cancellation or timeout retires it. Gateway
questions are transient: a Gateway restart invalidates the question and its
waiting tool. Reopening a dialog after monitor/controller reconstruction works
while the original Gateway question still exists; no local dialog registry is
required.

Callbacks verify a signed current bot control, the clicking user's channel
access, the original session, schema and expiry before resolving. They reject
foreign, changed and stale submissions, and the Gateway arbitrates concurrent
answers. A lost resolution response is read back rather than blindly replayed.
Terminal question finalization removes the form control.

The plugin uses the published SDK's authenticated loopback `GatewayClient` with
only `operator.questions` scope for question reads and the separately
requester-bound `mattermost_form` lifecycle. Ordinary `ask_user` form
submissions use the hosted answer resolver. Gateway shared
token/password authentication must resolve in the active runtime environment;
TLS uses normal certificate validation. Native dialogs need a user click's
short-lived trigger, so the model cannot open a modal without the button click.
The manifest adds `mattermost_form` to the declared tool capability surface;
deployment must review that capability change explicitly.

Set `channels.mattermost.requireMentionInBotThreads: false` to accept unmentioned
follow-ups in threads whose root post was sent by the receiving bot. Set it to
`true` to require explicit activation there even after the bot has participated.
Omitting it preserves the existing mention and participation behavior.

Account settings override the channel-wide value. For an individual channel,
`groups.<channelId>.requireMentionInBotThreads` overrides
`groups["*"].requireMentionInBotThreads`, then the account value. Unavailable,
deleted, cross-channel, or non-root posts retain the existing mention behavior;
sender and channel access restrictions still apply.

### Ingress and conversation links

Replies to an existing Mattermost thread keep that thread's root, including in
DMs whose effective `replyToMode` is `off`. Task cards, streaming progress and
the final answer share that root and use an independent thread session. New
top-level DMs remain flat unless `replyToModeByChatType.direct` enables threading.

Deferred Mattermost ingress releases its lane so later input in that channel/thread
can reach core while the earlier claim remains in the durable SQLite spool. Release
is not completion: existing heartbeat, adoption, cancellation, retry and restart
recovery still own the earlier input. Core decides follow-up/steer ordering.

After a short disconnect, the running monitor requests any events Mattermost
still retains for that WebSocket connection. Replayed posts pass through the
same durable queue and sender checks as live posts. If the server cannot replay
the gap, the monitor logs it and resumes with new events. See
[WebSocket reconnect recovery](docs/mattermost-websocket-reconnect.md).

Run `/fork [title]` from the reply box of an existing public or private
Mattermost channel thread. The command appears in autocomplete when native
Mattermost commands are enabled and the OpenClaw host exposes `/fork` for
Mattermost. You can also send `@OpenClaw /fork [title]` as a regular thread
reply. OpenClaw copies the conversation into an independent session, creates
a new root in the same channel, and posts a short recap there. The original
conversation continues in its own thread. The command requires current
membership for the requester and bot. If the new root cannot be confirmed,
check the channel before retrying.

To place the new thread in another channel in the same team, use
`/fork --channel ~project-notes [title]`. This also works in a bot-mention
thread reply. Bare slugs and `channel:ID` are also accepted.
A missing slug creates a private channel with the
requester and bot. An explicit channel ID must already exist. Both parties must
belong to an existing destination, and its audience must be contained in the
source audience. A private or restricted source cannot fork into a public
channel. The native autocomplete hint is `[--channel ~channel] [title]`.

When inbound debounce is enabled, a quiet text buffer checks the durable lane backlog
before flushing. Compatible input from the same sender/channel/thread can join the
batch; commands, system posts, attachments, other senders and other threads do not
extend it. Batches stop at 12 posts or 50,000 text characters. The published SDK's
maximum wait (five debounce windows) still applies even if the backlog reader stalls
or input keeps arriving. This does not enable debounce when its configured delay is zero.

Human posts with a `slack_attachment` link preview pass through normal sender and
thread checks and stay separate from debounced text. System posts still bypass
reply admission.

Hydrated Mattermost thread and permalink excerpts use the Gateway's supplemental
context, like other channels, not a wrapper in the user's message or command
text. The original thread routing and link visibility checks still apply.

OpenClaw 10.5 retires `conversationLink` from session storage and Gateway session
rows, and passes only session identity to Control UI header accessories.
`sessions.describe` cannot recover the former first-session launch link.
The Web UI Mattermost origin shortcut is therefore unavailable on this build.
The obsolete browser entry, manifest declaration, and unused inbound origin
metadata have been removed. This reduces the candidate's declared Control UI
capability surface; deployment must review that manifest change explicitly.
Restoring the shortcut requires a separately designed durable origin source.
Search result permalinks, authorized source-link hydration, native thread routing,
and task-card child session links keep their existing purpose and behavior.

### Channel instructions and skill availability

Configure trusted instructions and available skills by stable Mattermost channel
ID, using the same effective account `groups` map as mention gating:

```json
{
  "channels": {
    "mattermost": {
      "groups": {
        "*": { "systemPrompt": "Explain assumptions before proposing changes." },
        "cccccccccccccccccccccccccc": {
          "systemPrompt": "Use this channel for engineering support.",
          "skills": ["code-review"]
        },
        "ssssssssssssssssssssssssss": { "skills": [] }
      }
    }
  }
}
```

Each exact-channel field inherits its omitted value from `groups["*"]`. An
account without its own `groups` inherits the channel-wide map; an account that
defines `groups` replaces that map, then applies its own exact/wildcard rules.
Omitted `skills` preserves core behavior; `skills: []` makes no skills available.
Use canonical skill names, rather than slash-command aliases. Native named skill
commands and `/skill <name-or-alias>` check this filter before starting work.
Ordinary native commands remain available under their existing authorization.

Configured instructions and skill filters follow inbound posts, native slash
turns, and generic interaction turns through their normal channel/thread route.
Reaction session events retain that route; reactions do not gain a new independent
agent-turn trigger. DMs receive neither group field. Channel headers, purposes,
quoted posts, and menu values do not become configured instructions.

**A skill filter is not a security sandbox.** It controls skill availability and
named skill invocation, not tool permissions or what an agent can accomplish
using other tools. Existing sender and command authorization still applies.

### Channel and sender tool policies

The same effective account `groups` map also accepts the SDK's `tools` and
`toolsBySender` fields:

```json
{
  "channels": {
    "mattermost": {
      "groups": {
        "*": { "tools": { "deny": ["exec"] } },
        "cccccccccccccccccccccccccc": {
          "tools": { "allow": ["read", "write"] },
          "toolsBySender": {
            "id:uuuuuuuuuuuuuuuuuuuuuuuuuu": { "allow": ["read"] }
          }
        }
      }
    }
  }
}
```

Use stable Mattermost IDs with `id:` or `channel:mattermost:` keys. The shared
resolver prefers channel-qualified IDs, then IDs, then other typed identities,
then `"*"`. It checks sender policy before the same entry's `tools`, then falls
back to the wildcard entry when no exact policy exists. An exact `tools: {}`
is an explicit empty policy and stops that fallback. An empty allow list does
not mean deny-all; use explicit `deny` rules for restrictions. These policies
remain inside the host's global, agent, and runtime tool restrictions: a channel
allow cannot restore a globally denied tool.

Accounts inherit or replace the groups map using the published SDK's account
rules. A nonempty account map replaces the channel-wide map. With multiple
accounts an explicit empty account map also replaces it; the SDK preserves its
legacy empty-map inheritance for a single configured account. Omitted policy
fields preserve host behavior. Null policy objects and invalid field types are
rejected. The shared schema still accepts legacy untyped sender keys, but the
runtime resolver rejects them and requests `openclaw doctor --fix`; use typed
keys in new configuration. Scheduled/internal sender-independent selection uses
the host's `senderPolicyMode: "never"`. Skills remain a separate filter.

### Inbound attachment size limit

Each directly attached inbound file, including a video, uses the effective
`channels.mattermost.mediaMaxMb` limit. An account's
`channels.mattermost.accounts.<accountId>.mediaMaxMb` overrides the channel
setting; accounts without an override inherit it. If neither is set,
`agents.defaults.mediaMaxMb` applies, with an 8 MiB fallback when all are unset.
The unit is MiB (1,048,576 bytes).

For an explicit per-file ceiling of 1 GiB:

```json
{
  "channels": {
    "mattermost": {
      "mediaMaxMb": 1024
    }
  }
}
```

This raises the download/staging ceiling; it does not guarantee that a model
can read a video or that its context and media-processing limits accept the
file. Mattermost server and proxy upload limits still apply. Oversize inbound
files retain their ordered metadata slots, and the agent-facing notice identifies
the attachment position and effective byte limit; successfully downloaded
siblings remain available. Other download failures retain the generic
unavailable notice.

Referenced attachment hydration keeps its separate aggregate cap of at most
8 MiB and its existing file/time bounds, even when direct attachments allow
1024 MiB. Outbound grouped-send budgets keep their existing behavior.

### Silent sends and grouped attachments

Use accessible HTTPS links for pull requests, commits, and published documents.
Mattermost keeps the label of an inline link to a Gateway-local file and removes
its destination on both sends and message edits. Use a code span to show a path
and structured media to deliver the actual file in the same conversation or
thread. A path in message text does not request a file read or upload.

Message sends accept the host's per-send `silent: true` option. Outbound text,
media and payload adapters carry it to `POST /posts?silent=true`; omitted or false
keeps normal delivery. There is no account-wide silent default. Approval,
question, and other interactive delivery remains normal unless that individual
send explicitly requests silence. Mattermost 12 documents that silent posts stay
visible and emit WebSocket events, while suppressing notifications and unread/
mention increments. Only integration authors may request it; a human/PAT sender
can receive HTTP 403. The plugin reports that rejection without retrying as a
normal notification.

For multiple files, pass `mediaUrls` or `attachments` entries with supported
media/path fields. Ordinary inbound replies use the same sender. The sender
balances collections into groups of at most ten files in input order. Twelve
small files produce two posts of six in the same destination or thread. Each
group splits again when the next file would take the post above 20 MiB or the
effective media limit, whichever is smaller. A file over 20 MiB can travel
alone if the single-file policy allows it. The SDK applies its per-file limit,
local-root and network checks to every read. Single-file sends retain their
existing remote URL fallback.

The first post carries its attachments, the first permitted Markdown text chunk,
and supported presentation controls. Further attachment posts carry files only.
Caption overflow follows as text-only posts using the effective server/account
limit and configured streaming chunk mode. A failed read or upload in a
collection skips that attachment. The sender delivers the caption and remaining
files, then reports partial failure with the accepted post IDs. A failed reply
block also marks the task card failed even when there is no final reply.
Cancellation, loss of sending authority or a failed post creation stops
delivery and preserves receipts for posts already accepted.
An accepted create with an unreadable/missing identity stops delivery without a
blind create retry.
Failed preparation can leave uploaded, unattached files: the verified provider
file API has no standalone delete route, so cleanup remains server-managed.
No cleanup REST endpoint or plugin capability was added.

For signed delivery markers, the sender uploads all files before the first
post and retains their IDs to calculate the exact post count including caption
overflow. Other sends upload one count-balanced group at a time.
For an already counted multi-payload
intent that expands locally, markers are omitted rather than signing an
incorrect batch count. Media unknown-send reconciliation remains unsupported;
accepted receipts and accepted-without-ID failures keep their existing meaning.

### Native model and runtime picker

`/model` and `/models` browse the host's available models. Selecting a model opens
a confirmation view with the runtimes the host advertises for that exact model.
Choosing a runtime applies the model/runtime pair to the routed session. Browsing
does not mutate either setting, and only the user who opened the signed picker can
confirm it. Direct `/oc_model <provider/model> --runtime <runtime>` commands remain
available.

Every confirmation rebuilds the session-aware catalog, checks that the model/runtime
pair is still available, and delegates validation and persistence to the host.
The confirmation reads back the persisted selection and reports a mismatch instead
of claiming success when a newer update won. Explicit selections of the global
default still retain their Mattermost session pin and selected runtime.
The picker passes the prepared route capabilities to the host when applying a
selection. Choose reasoning separately with `/think persistent` on a GPT-6.3
Astra route that the host reports as supporting it.

An authoritative empty runtime list offers no apply button. If the host does not
supply runtime choices for a model, the view offers a model-only confirmation;
the host retains responsibility for validating the current runtime.

### Bounded message search

The `search` message action is enabled by default. Set
`channels.mattermost.actions.search: false` to disable it. Search does not require
or enable `actions.messages`, which remains `false` by default.
Per-account action settings override the channel-wide value; discovery advertises
search when an enabled account permits it, and dispatch checks the selected account.
Omitted per-account action fields inherit the channel-wide setting, including
when the account has an empty `actions` object.

Example action arguments (the target can be omitted when the tool supplies the
current Mattermost channel):

```json
{
  "action": "search",
  "channel": "mattermost",
  "target": "channel:cccccccccccccccccccccccccc",
  "query": "deployment rollback",
  "limit": 20,
  "senderId": "uuuuuuuuuuuuuuuuuuuuuuuuuu"
}
```

The installed host restricts agent search from this standalone plugin to the
exact current conversation/account. Direct operator/provider calls still undergo
the existing read authorization; provider bot membership alone grants no delegated
read authority. Search requires one team-backed channel and never offers team-wide,
cross-DM, or delegated cross-private-channel search.

Queries accept 1–200 characters of letters, numbers, and spaces. Operators such as
`in:`, `from:`, `OR`, `AND`, and `NOT` are rejected; the plugin constructs the
channel-name scope internally. The optional stable `senderId` filter is local to
the response. `limit` defaults to 20 and accepts 1–50. Results contain post and
thread IDs, safe snippets, timestamps when available, and same-instance permalinks,
without raw post properties. Snippets are capped at 500 characters each and 12,000
characters in total.

One provider response is read. Both its full posts record and order list are
capped at 1,000 entries; every source row is validated before any filtering or
output limiting. Malformed or foreign-channel rows reject the whole response,
including rows outside the requested output window. `sourceCount` counts the
full validated posts record, `orderedCount` counts its order list, `eligibleCount`
counts ordered posts after deleted/sender filtering, and `outputCount` counts
returned snippets. `truncated` reports local result/text truncation.
`completeness` is always `"unknown"`: Mattermost SQL ignores pagination controls,
and provider caps and index freshness are unknown. API/index errors are reported
as errors, rather than represented as an empty successful search.

Search and channel history reads add `senderName` (the Mattermost username) to
returned posts when available, without replacing stable sender IDs. The plugin
looks up distinct authors in one bounded request after the read is authorized.
If the lookup is unavailable, the original results still return with IDs.

### Quote a specific post

For a `message` tool `send` in the current Mattermost channel, use `quotePostId`
for the particular post and keep `threadId` as the original thread root:

```json
{
  "action": "send",
  "channel": "mattermost",
  "target": "channel:cccccccccccccccccccccccccc",
  "threadId": "rrrrrrrrrrrrrrrrrrrrrrrrrr",
  "quotePostId": "qqqqqqqqqqqqqqqqqqqqqqqqqq",
  "message": "I will follow up on this."
}
```

Use a native channel ID and a post in that same thread. For an unthreaded send,
omit `threadId` and quote a top-level post in the current channel. The excerpt is
limited to 240 characters, renders as literal text, and does not repeat mentions
or copy attachments. The **Original message** link opens the exact quoted post,
including when it was a reply rather than the root; quoting does not move the send
to another thread. Unavailable or out-of-scope quotes fail before the send.

### Room history and source corrections

A reply clears only the pending messages included in its context. Messages
newer than the request and messages received during the reply remain available
for the next mention, subject to the configured history limit.

The first admitted top-level room turn after restart or session reset can recover
one page of earlier root messages, using the existing `historyLimit` (zero
disables recovery). The request is capped at 200 posts and five seconds, and the
retained context fits the configured history window. It excludes the current
debounce batch, other threads, bot progress/results, deleted/system posts and
future timestamps. Sender/context visibility and session rotation fences apply.
Native thread recovery keeps its existing endpoint; flat DMs do not gain room
recovery.

`post_edited` and `post_deleted` events use durable ingress revision identities,
so reconnect replay does not produce duplicate notices. For an existing routed
session, edits add bounded, quoted, untrusted replacement text; deletions add
identity-only notices. Bot and system mutations are ignored. Notices do not
rewrite consumed transcripts or start an agent response, and cancellation or a
session reset during admission prevents publication into a replacement session.

### Private channel creation

The `message` action `channel-create` takes an undecorated channel slug as `name` and adds
the trusted requester to the new private channel. In a team channel, the team
comes from the current conversation. In a direct message with the bot, supply
`teamId`; both participants must already belong to that team. The bot account
needs Mattermost permission to create private channels and manage their members.

```json
{
  "action": "channel-create",
  "channel": "mattermost",
  "name": "project-discussion"
}
```

If a creation or membership write cannot be confirmed, check the channel before
retrying. A same-name channel is reused only when it was created by this bot
and its current private audience is exactly the bot and requester.

### Explicit historical attachment downloads

The `message` action `download-file` takes `postId` (or `messageId`) and `fileId`
from a prior metadata read. It is enabled by default, independently of
`actions.messages`; set `actions.downloadFiles: false` globally or per account
to disable it.

```json
{
  "action": "download-file",
  "channel": "mattermost",
  "postId": "pppppppppppppppppppppppppp",
  "fileId": "ffffffffffffffffffffffffff"
}
```

Downloads require the trusted originating sender and exact current Mattermost
account/conversation, even for public channels. The plugin verifies post/file
ownership and sender-history visibility, uses the trusted media saver with the
private-network opt-in, then confirms the post still owns the file. Each action
has a ten-second total deadline and a 20 MiB ceiling, reduced by the effective
Mattermost/agent media limit. Cancellation, stale authority, changed ownership
or an oversized save rejects the result and removes any unclaimed temporary
file. Images return host image content; other files return a local media result
for analysis. Metadata reads do not automatically download files.

### Stopping a turn

Use the native `/stop` command to stop work. Bare `stop` and `abort` are ordinary
chat messages. REST and companion previews do not
add a standalone Stop button. Legacy buttons on older posts return an expired
response without cancelling a run or starting another agent turn.

### Referenced attachment content

Admitted inbound turns materialize attachment content from one same-channel
reference by default. To keep referenced files metadata-only, set:

```json
{
  "channels": {
    "mattermost": {
      "referenceMedia": { "enabled": false }
    }
  }
}
```

Accounts inherit this setting, including when `referenceMedia` is empty or its
`enabled` field is omitted. Set `accounts.<accountId>.referenceMedia.enabled`
to `false` to disable it for that account, or `true` to override a global opt-out.
Omitting the configuration object or `enabled` field defaults to enabled when
no global setting is inherited. Disabling
`permalinkHydration.enabled` also disables reference media. The plugin chooses
one explicit same-instance post permalink/preview reference, otherwise the native
thread root. It checks post identity, channel, deletion state, file ownership when
available, and sender visibility before fetching files. A reference in another
channel is never downloaded, including private channels and DMs.

An explicit same-instance permalink in an accepted team-channel post can
hydrate the linked post and its attachment metadata when the current channel
audience is contained in the target channel audience. Both the bot and the
requester must belong to both channels in the same team. A private post cannot
be hydrated into a public channel. `mattermost_thread` uses the same check for
these links from the current turn. The check does not grant thread history or
attachment downloads in the linked channel.

Downloads deduplicate current-post files and stop at four referenced files, ten
seconds total, or an aggregate budget capped at 8 MiB and reduced by the configured
Mattermost/agent media limit. Each attempted transfer reserves its validated file
size (one byte for a zero-size declaration); failed transfers do not refund their
allowance, and saved files must fit it. Cancellation skips supplemental media.
The existing trusted media saver and private-network opt-in apply. Deleted, denied,
or unavailable files preserve text/metadata context. Ordinary history/tool reads
do not download attachments, and supplemental content does not classify commands.

### REST throttling recovery

Idempotent reads, scoped search, and post updates can retry explicit HTTP 429
rejections, with at most three attempts and a total budget of the shorter of the
request timeout and 30 seconds. The plugin strictly validates provider
`Retry-After` seconds/HTTP dates or Mattermost `X-RateLimit-Reset` duration seconds.
Missing, invalid, excessive, or over-budget delays fail without an early retry;
waiting can be aborted. Updates keep the original post identity.
Authentication failures, server/network errors, creates, uploads, deletes, and
commands do not gain REST replay. Existing create reconciliation remains
authoritative for ambiguous sends and accepted responses without a usable post ID.

Interactive buttons automatically use native Mattermost Blocks on Mattermost
11.10 and newer, based on the server's `X-Version-ID` response header. Older
servers use legacy interactive attachments because they may accept `mm_blocks`
props without rendering them. Set `channels.mattermost.interactions.blocks` to
`true` or `false` to override detection. If the version cannot be determined,
the existing Blocks default is preserved. An explicit HTTP 400 rejection falls
back once to legacy attachments; transport failures are not retried because the
first post may already have been accepted.

SDK single-select presentations use the same detection/override/fallback rules:
legacy attachment `select` menus on older servers and Blocks `static_select` on
supported servers. Menus support 1–25 distinct SDK value choices (values up to
200 characters, labels up to 100), including canonical question option mappings.
Unsupported typed actions, mixed menus, and invalid menus fall back to presentation
text. For example, a reply presentation can contain:

```json
{
  "blocks": [{
    "type": "select",
    "placeholder": "Choose environment",
    "options": [
      { "label": "Staging", "value": "staging" },
      { "label": "Production", "value": "production" }
    ]
  }]
}
```

Selections are checked against the current signed, bot-authored post control and
existing user/channel authorization. Controls expire after 24 hours. Different
choices have different durable identities; retrying the same choice replays once.
Generic values become descriptive agent input, including values resembling slash
commands or callback namespaces. They do not execute privileged commands.
Question menus resolve the original Gateway question and retire the control after
an answer; terminal clicks and replay cannot create an extra agent turn.

Message-tool `send` and `edit` presentations also support typed button callbacks:
`{"label":"Review","action":{"type":"callback","value":"pick:today"}}`.
The value reaches the conversation agent as quoted callback data, including values
such as `/new`; it does not execute a slash command. Native question, approval,
secret and model controls retain their own handlers. Typed callbacks from other
plugin reply presentations still use text fallback; typed commands and typed
select options remain unsupported.

Each rendered callback button has a fresh control identity, expires after
24 hours and requires a current bot-authored post plus existing sender/channel
authorization. Editing with a presentation replaces controls and invalidates
older callbacks, even when the label stays the same. Text-only edits preserve
controls. Presentation edits require this account's bot to own the post.
Disabled presentation buttons remain visible as text labels and never produce
callback or question actions, on both legacy attachments and Blocks. Editing a
presentation to disable every button also removes its previous controls; old
HTTP clicks and queued callbacks cannot use the retired controls.
Callbacks preserve up to 2,000 characters of data. Retries of the same control
by the same user share one durable event identity, including across restart.
The queue rechecks the current control and authorization before dispatch.

Native approval cards enable automatically when a stable 26-character
Mattermost user id is available in `execApprovals.approvers`, `allowFrom`, or
`commands.ownerAllowFrom`. They default to the originating Mattermost
conversation; routing can be changed per account:

```json
{
  "channels": {
    "mattermost": {
      "execApprovals": {
        "enabled": "auto",
        "approvers": ["abcdefghijklmnopqrstuvwxyz"],
        "target": "channel"
      }
    }
  }
}
```

Approval decisions use typed, HMAC-signed callback context and the canonical
Gateway approval service, so first-answer-wins state remains authoritative.
Mutable usernames are deliberately ignored for privileged approval decisions.
Pending cards are edited in place when resolved, expired, or cancelled.
Native approval eligibility, account selection, target resolution and runtime
availability use the public asynchronous SDK contracts; stable approvers,
origin/DM/both delivery and canonical terminal decisions retain their rules.

With the maintained v2 `resolveSecret` runtime, secret requests originating in
Mattermost include an **Enter credential** button. It opens a Mattermost
password dialog for the requested secret. The submitted value is handled synchronously
by the authenticated plugin callback route and sent through OpenClaw's store-bound secret-question
resolver; it is never posted to the conversation or written to the durable interaction queue. Only
stable Mattermost users accepted by the approval/owner allowlist may open or submit the dialog.
The resolver receives the verified channel, account and sender for the host's
ownership check. The Web UI link remains available for reviewing host
restrictions and is the fallback when the resolver is absent.

Validated button callbacks are stored before Mattermost receives HTTP 200.
They use a separate `interactions.sqlite` queue under the plugin state directory,
with stable action identity for deduplication and per-post lanes for ordering.
Transient drain failures retry within the normal bounded ingress policy, and
uncompleted callbacks replay after restart. HMAC tokens and full post props are
never written to the callback queue. A storage failure returns HTTP 503 so
Mattermost can retry instead of losing an acknowledged action.

### Native reply usage footer

OpenClaw owns reply footers. This plugin sends the final `ReplyPayload` supplied
by core, including any native usage footer, without appending its own statistics
or issuing a footer-only post edit. Task cards, progress and response prefixes
keep their existing behavior. No plugin-specific footer toggle is needed.

Use native chat commands to choose a session's display:

- `/usage off` disables the footer and persists that session override.
- `/usage tokens` shows native token/cache counts without a custom template.
- `/usage full` enables the native rich footer or configured template.
- `/usage reset` clears the session override and inherits the configured default.

The effective mode is the session override, then the channel entry in
`messages.responseUsage`, then its `default`, then `off`. `/new` and `/reset`
preserve the explicit usage preference; use `/usage reset` to clear it.

For a future Mattermost-only default, retain the existing template path and
change the native mode configuration to:

```json
{
  "messages": {
    "responseUsage": { "default": "off", "mattermost": "full" },
    "usageTemplate": "~/.openclaw/usage-footer.json"
  }
}
```

An existing explicit `/usage off` still takes precedence; use `/usage full` or
`/usage reset` in that session. `messages.usageTemplate` is global and applies
only to `full`, not `tokens`. To display only a model name in Mattermost, **merge
only this entry into the existing file's `output.surfaces` object**:

```json
"mattermost": [
  { "when": "model.display_name", "text": "Model: {model.display_name}" }
]
```

Preserve the file's existing `output.default`, `output.surfaces.discord`,
aliases, reasoning/context/cost pieces and other settings. A surface without its
own entry uses `output.default`. The fragment above is not a replacement file:
a standalone template that omits or changes `output.default` can change other
channels' layouts. Native templates also accept inline objects; file templates
support `~` and reload dynamically when changed. No live configuration or
template change is made by installing this plugin.

Native footers remain usage-gated: if core has no qualifying usage, even a
model-only template produces no footer. Other selectable native contract fields
include token/cache counts, model/provider/reasoning, context, estimated cost
and turn duration when available. Tool counts and model/tool timing breakdowns
are not native contract fields. The model label reflects core's recorded model
metadata; it is not independent proof of provider execution identity. Missing
fields stay subject to native guards and fallback behavior.

### Unlicensed thread moves

Run the following command from the reply box inside the source thread:

```text
/move_thread #target-channel
```

The owner-only command runs directly instead of starting an agent turn, so the
source root can be deleted without also deleting an in-flight streaming/final
reply. It replaces the licensed `POST /posts/{id}/move` endpoint with the same
basic provider sequence Mattermost uses internally: re-upload attachments,
create the destination root and replies in chronological order, then delete the
source root (Mattermost deletes its replies with it).

The downstream implementation adds a stricter commit gate. Every destination
post must be readable with the expected channel, root, text, attachment ids,
and operation marker, and the source thread must still match its original
snapshot. A copy or verification failure keeps the source and removes the
known destination copy. An ambiguous source-delete result is reported as
unknown and keeps the verified destination copy; it is never deleted when that
could cause data loss.

Moves are bounded to 100 posts and 24 attachments, with each attachment using
the configured Mattermost/agent media limit (8 MiB when unset). REST-created
copies are authored by the configured bot because Mattermost overwrites
`user_id` with the authenticated API user. Original author ids, timestamps,
source post ids, and the operation id are retained in the
`openclaw_mattermost_move` post property. Text and uploaded file contents are
preserved; reactions, pins, and arbitrary source post properties are not copied.

When an agent emits a structured plan update or the host admits a child session,
the plugin lazily creates one durable Mattermost progress card in the same
channel or thread and edits that post for the rest of the turn. Tool/reasoning
streaming keeps its existing preview post, and
the final answer keeps its existing delivery path; neither reuses or deletes the
task-card post. Successful runs mark the card completed only when the explicit
parent checklist is complete; completed subtasks alone leave outstanding parent
steps incomplete. A native successful yielded end (`yielded`, paused liveness,
and `end_turn`, without failure or cancellation) keeps the parent In progress,
even when all children or checklist steps are complete. Yielded children remain
active until their real terminal. Failed or aborted runs retain a truthful failed or cancelled
terminal state. Child-only cards use the distinct `subagent_progress` identity
with no synthetic checklist; a late real plan upgrades that same physical post to
`task_progress`. Ordinary turns with neither a plan nor an admitted child do not
create a durable card. Cleanup-only discovery cannot create a card after a final.
Card API failures are isolated from final-answer delivery and use bounded create
fallback to avoid duplicate posts.

The same card lists background processes reported as running by `exec` and
subagents admitted by the parent session. Processes use the tool's display title
or a numbered fallback. The card shows up to five processes, active first, and
counts additional entries. It omits commands, output and process identifiers.
Process queries update only known entries. When a run's continuation receipts
all agree and match the number of tracked processes, the card applies that
outcome to the group. Otherwise it drops unresolved rows after settlement.
Processes alone cannot create a card or complete a checklist step.

A normal progress reply may describe work spawned by an earlier turn. A successful,
same-run `sessions_yield` result with `already_pending` can identify those active
children for an existing card, after exact parent and child session-incarnation
checks. This does not give the progress reply a new yield claim. The card remains
In progress while that work runs; child settlement and proven parent continuation
update the same post. Once the work settles, unfinished checklist steps still
produce Incomplete. Historical children without that pending-work evidence are
not adopted merely because they share a thread.

Cancelled cards include a reason when evidenced by the host's stable `restart`
or `superseded` stop reason or its typed restart abort error. A generic abort says
`Task cancelled; reason unavailable.` It does not attribute cancellation to a
person. Failed cards describe the recorded timeout, agent failure, turn dispatch
failure, reply delivery failure, or failed subagent. For a classified provider
failure, the card uses recognized codes from the parent run's error observation.
If the provider request was sent and its outcome is unknown, the card asks the
reader to check for completed work before retrying. Explicit timeout facts take
precedence over a mechanical abort. These notes use the existing Markdown and
explanation payload. Raw exceptions and arbitrary reason text stay out of the card.

When the Gateway restarts an interrupted Mattermost run, a host-provided
`restartChannelSource` can reattach its original Mattermost card without a new
message. The plugin verifies the original request and its sender against
Mattermost and selects the single bot-owned In progress or restart-cancelled
card bound to that request, account, agent, and channel or direct conversation.
Threaded turns must also match the original thread. Automatic recovery scans
backward from the newest reply using the creation timestamp and post ID. It checks
for duplicate cards through the original request's entire millisecond. If the
cursor stalls or ten pages of 100 replies cannot establish a unique match,
automatic recovery leaves the card untouched. A verified restart reopens
the cancelled card with its saved checklist. The recovered run's native plan
events, committed progress tool saves, and settled lifecycle write to that same
post. When a reply is recorded before steering is confirmed, the plugin holds
updates until Core correlates that row to the recovered run. Final results use
the normal delivery path. Automatic attachment requires the host source receipt
and the card's exact requester binding.

A standalone `繼續` reply can resume a task card cancelled by a Gateway restart.
The sender must match the thread root author and the nearest ordinary input
before the card. The plugin checks up to 30 preceding replies and considers
the single newest bot-owned task card for the exact route. New cards record the
requester's post and sender. Older cards require a single author across the
ordinary inputs visible before the card in that window. Ordinary input after
the card was created closes this path, except for standalone `繼續` replies from
the same sender after the restart cancellation. An admitted run updates the
original post with its checklist, new subagents, and terminal status. An empty yield keeps the card
cancelled so a later explicit reply can retry. A host receipt for pending exec
work keeps the resumed card active and lets the existing exec continuation settle it.

A native parent continuation can update the same card when a committed
`subagent_settle` input names a child the original task recorded, in the exact
parent session incarnation. Requester-settle wakes use the same provenance.
An exec wake can continue a retained card when its committed `internal_system`
input names `exec` and an origin run with a pending host receipt for that
agent and session incarnation. A successor that launches more exec work can
carry the same card through another yield. Each origin can have multiple
pending receipts.

The bridge applies matching successful native `progress_card` saves, including
direct calls, calls through a wrapper, and committed nested tool records.
Direct calls require a matching successful result with a positive saved
revision. Core may persist text-only tool results without broadcasting a
transcript row. The bridge also matches live tool results to committed calls
in the admitted run and records pending exec origins at yield, before a sibling
wake can replace that input. Saves can update Markdown, replace the checklist, or change its
length. Transcript finalization usually joins a committed terminal assistant
with its native lifecycle receipt. A clean yield uses the strict
successful-pause lifecycle and proof that `sessions_yield` succeeded.
Repeated yields keep the card In progress. A settled exec receipt can finish
its admitted successor even when the successor saved progress and emitted no
terminal assistant. A successful finish with all steps checked leaves the
card Completed. A partial checklist remains Incomplete.

Session reset, failure or cancellation, and account stop can end ownership.
Ownership is in memory with a 24-hour absolute lifetime, at most 100 retained tasks,
and a bounded 32-row successor buffer; ordinary original-run transcript volume does
not consume that buffer. Automatic parent continuation uses the existing
process-local ownership. A continuation never creates a card for an unadmitted
turn or an accepted post with no usable identity. Final answers keep their
separate delivery path.
Automatic `sessions_send` notifications and runtime notices without an exec
origin can retain observation while native-save projection is open. A
committed successor in the exact parent incarnation must save a nonempty
native `progress_card` with a positive revision. A notice with a named exec
origin requires a matching pending host receipt. An unrelated wake or ordinary
human input closes any unbound exec candidate, while the recorded origin and
any already admitted exec run remain eligible. Initial runtime notices leave
the original callback writer intact.

When Core confirms a Mattermost steer by annotating the same committed input
row with its target run, that run can keep writing the original card. This
also covers a steer whose Mattermost post arrived before the original card
was published. Ordinary human input ends automatic native-save projection
for the previous task.
Pending exact exec work can still finish on its original post while a fresh
task uses a separate card. If a distinct Mattermost run starts, the older card
can finish when its last exec receipt settles, even if the new run has no card.
The older card preserves its checklist and shows Failed or Cancelled for an
unsuccessful receipt. If tracking stops while the card is still waiting and
has no active child work, it shows Incomplete.

In progress streaming mode, the host may offer its `adoptProgressDraft`
capability on a waiting reply. The plugin transfers only a confirmed, bot-owned
preview alongside an existing card in the exact channel/thread and session
incarnation. The host then updates that same preview with prepared operation
names/statuses across child settlement, requester continuation, repeated yields,
and steering. The preview stays bounded to one post and retires when the host
settles its task debt; session replacement, account stop, or the bounded custody
lifetime also revoke it. Rejected adoption or an unavailable confirmation read
keeps ordinary final delivery; abort and session replacement still stop stale work.

When the host offers the same capability on a status notice for a yielded
background command, the progress preview can also follow that command without
a task card. With tool progress enabled, Mattermost keeps the waiting text and
the host's prepared activity in one **Work details** post in the source thread.
If no preview exists yet, Mattermost creates a silent one for the handoff. A
host that does not offer custody can still send the ordinary status notice.

Host-adopted custody preserves observation across same-session input. After
ordinary human input, a trusted settle from a recorded child or an exact live
exec continuation can authorize committed progress. Host retirement drains an
already-proven terminal update, and that run's missing lifecycle receipt can
still finalize the card. A pending exec keeps its own receipt tracking.
Session replacement, account stop, and expiry revoke queued writes.
Continuation commentary follows the host's source-reply policy, and final
answers keep their own delivery path.

### Styled progress cards on web and desktop

The optional `openclaw-stream` companion 0.5.1 in [companion/](companion/README.md)
renders matching bordered Progress and Activity cards with compact theme-aware
headers. Progress supports optional Plan, Subagents and Processes sections, visible plan and
child counts, blue completion checks, a spinning current step, terminal
status, subtask links, and the last update time. It follows the Mattermost theme,
supports narrow web layouts and reduced motion, and works with either REST or
companion reply streaming. The channel artifact and companion artifact must both
contain this feature; no remote development backend is needed.

Card updates persist versioned presentation props and the full Markdown checklist
together on the existing task post. Companion 0.3.0 also projects a native
attachment card for the official mobile app: a theme-aware border, status and
progress count, single-column steps, static status symbols, and safe subtask links.
The official app cannot run the web spinner or custom CSS. The persisted Markdown
remains complete; disabling the companion restores it without a duplicate checklist.
Invalid or stale presentation data retains Markdown. Bot-owned restart recovery
restores the full checklist before deciding Completed versus Incomplete, and its
terminal-heading edits remain authoritative.
Installation and Gateway restarts require separate operator authorization.

Companion 0.4.0 starts task checklists, bounded subagent progress, and already
published non-final drafts/commentary/tool summaries under collapsed work details.
Each web reader controls their own disclosure; progress updates preserve its
open/closed state while mounted. Explicit final delivery removes the work
presentation, including same-text edits and confirmed earlier answer chunks.
Unconfirmed partial assistant prose uses the neutral **Work details** heading.
This does not enable disabled tool, commentary, or reasoning publication.

Native Blocks are a companion read projection with a complete legacy attachment
fallback. Stored Markdown remains canonical for recovery and companion-disabled
clients. Oversized work snapshots retain Markdown rather than exceeding native
text budgets. Native client compatibility and the pending fresh inbound
production check are documented in [collapsible work details](docs/collapsible-progress.md).

Set `channels.mattermost.streaming.progress.commentary` to `true` in progress
mode to publish completed assistant commentary as a regular reply as it arrives.
These posts preserve Markdown and stay in the source thread. Later Activity and
final delivery wait for earlier commentary to settle. This option follows source
reply policy and is available as an account-level override. With commentary
disabled, tool progress can still show a transient preamble, but yielding work
does not turn that preamble into a persistent status reply.

### Task-card ordering and late-plan handoff

Plan and result callbacks do not always arrive in visual order. Core can enter
result delivery before the ordered plan callback runs, and commentary can create
a visible result post before the first plan update reaches this plugin. The
task-card lifecycle therefore cannot treat "result started" or "result post
exists" as a reason to discard a late plan.

When no result post exists yet, the plan write owns the first Mattermost create
and the result waits behind it. When commentary already created the first result
post, the draft stream performs an identity handoff:

1. Flush the current commentary preview.
2. Copy its visible text into a new `turn_result` post.
3. Convert the older post into `task_progress` and keep editing it as the card.
4. Continue later tool progress and final delivery on the new result identity.

This preserves both content and chronological ordering without deleting or
reposting the durable card. If the copy is not accepted, the original post stays
the editable result identity and card creation fails without disrupting final
delivery. If Mattermost accepts the copy but returns no usable identity, the
stream stops that path rather than retrying and risking duplicate posts.

Ordered assistant snapshots may shorten an earlier draft, and a shorter final
can still edit that preview in place. Slow REST preview writes coalesce newer
background updates into the next throttle window; explicit final flushes and
activity boundaries still wait for pending writes without that extra delay.

### Optional companion WebSocket previews

The default preview transport remains REST. To add faster web previews, build
the `openclaw-stream` server/web plugin from [companion/](companion/README.md)
in this repository and install its separate Mattermost artifact on Mattermost
12+. Configure its **Allowed Mattermost bot IDs** with the channel bot's user ID
and enable the plugin. The companion source shares this Git repository but is
not included in the root OpenClaw npm artifact. Then opt in on OpenClaw:

```json
{
  "channels": {
    "mattermost": {
      "streaming": {
        "transport": "companion"
      }
    }
  }
}
```

Account-level `streaming.transport` overrides are also supported. This option
selects the preview transport; existing streaming mode and source-reply policy
still determine which text may be shown. The implementation needs no core
patch or new credential: authenticated requests use the existing Mattermost bot
token at the configured server origin.

Web previews carry cumulative text at a 250 ms minimum interval. The normal
1,200 ms REST checkpoints remain for mobile, unsupported clients, and durable
delivery. Missing/incompatible capabilities or a rejected snapshot switch that
draft back to REST. WebSocket acceptance never counts as final delivery; the
existing persistent edit, readback, and delivery receipt still own completion.
Boundaries, finalization, and late-plan identity handoff close the old generation
and preserve its text. The existing authorized `/stop` remains the cancellation
entry point.

The companion does not add the Agents plugin's native mobile streaming UI.
Restart recovery and host-adopted progress continuation continue through their
existing REST path. Transient snapshots are bounded, expire, and are local to a
Mattermost server process; reconnect readback is best effort in a multi-node
deployment. A durable post edit takes precedence over older preview state.

Set `transport` to `"rest"` (or remove it) to roll back. Existing posts retain
their durable message body when the companion is disabled or removed. Changes
to production installations, allowlists, Gateway configuration, and restarts
require explicit operator authorization. The implementation contract and local
verification are recorded in
[the companion implementation notes](docs/companion-streaming-implementation.md).

OpenClaw 2026.9.4 restart-recovery runs also reconnect channel/group session
events to the original Mattermost thread. Recovery keeps the typing indicator
alive and restores tool progress in a temporary preview post; terminal recovery
clears that preview and leaves core's durable final-answer delivery unchanged.
Ordinary typing and tool previews continue to use their existing inbound-turn
callbacks, so they are not double-rendered.

Inbound WebSocket posts are persisted through a plugin-owned SQLite ingress
queue under the OpenClaw state directory before dispatch. The separate spool is
required because beta.2 reserves the host channel-ingress queue for trusted
official plugins. Uncompleted posts can still be reclaimed after a Gateway
restart, and debounce/adoption lifecycle settlement keeps retry and dead-letter
handling bounded. The seven-day thread-participation mention-bypass window is
persisted across Gateway restarts.

If OpenClaw exhausts its reply-session initialization retries, Mattermost can
post a silent busy notice at the original reply destination and consume the
inbound message. Automatic reply policy still applies. A definite delivery
failure keeps the existing ingress retry path. An accepted or unconfirmed
post attempt is consumed to avoid a duplicate notice.

After a posted message is committed as a terminal ingress failure, the plugin
can send one best-effort, silent warning in its original thread. This does not
retry the task or change progress cards. The warning requires the current
account, sender/channel access, mention/onchar/thread and automatic-reply
policies to permit it; pairing requests are never created for this purpose.
Malformed events, edits, deletions, self/system posts and still-retryable
failures do not generate warnings. Cancellation, shutdown or a changed config
fences pending notice transport. Delivery is bounded by the SDK's 15-second
notice timeout. Notice failures are logged without reopening failed input;
notification delivery is not a durable exactly-once guarantee.

## Package build

The package build bundles plugin-owned TypeScript only. OpenClaw Plugin SDK,
`ws`, and `zod` imports remain external and resolve from the installed host or
the plugin's declared runtime dependencies. This keeps OpenClaw core code and
state migrations out of the plugin artifact.

This release targets the published OpenClaw `2026.12.21` SDK and requires host
and plugin API `>=2026.12.21`. Earlier hosts are not covered by this build's
compatibility checks. The build verifies every emitted SDK subpath and named
binding against the exact dev dependency in this checkout's `node_modules`;
linked host checkouts and Gateway host overrides are not used.

Build before installing or packing the plugin:

```bash
npm run build
npm pack --omit=dev
```

## Upstream sync

This repository is a standalone plugin repo, not an OpenClaw monorepo fork.
The official bundled Mattermost plugin lives upstream in the OpenClaw
monorepo at `extensions/mattermost`. When syncing Mattermost fixes from
upstream, review the official change first, then apply the equivalent source
changes in this repo's `src/`. Recheck the downstream command, callback,
reaction, and trigger-cap behavior when upstream touches the corresponding
files.

### OpenClaw 2026.12.21 adaptation

Scheduled replies to a private channel or group DM can recover its group
session from an explicit `channel:<id>` or `group:<id>` target. Directory
search accepts both the printed channel ID and the complete bare ID.
See the [12.21 upstream review](docs/upstream-2026.12.21.md).

### OpenClaw 2026.12.18 adaptation

A queued single-message DM can pick up a text correction before the agent runs.
The sender, conversation, thread, post type and attachment IDs must still match.
Edits to pending group text also follow a queued reply after its live history
window clears. See the [12.18 upstream review](docs/upstream-2026.12.18.md).

### OpenClaw 2026.12.17 adaptation

Peer searches and listings include all accessible teams of the selected bot.
A chat prefix such as `!` in `onchar` mode activates ordinary chat. For an
explicit Bash request, mention the bot and use `/bash`. See the
[12.17 upstream review](docs/upstream-2026.12.17.md) for details.

### OpenClaw 2026.12.16 adaptation

Long text sends now split at the account and server limits. Each part uses
its original thread and only the first carries the controls. The slash model
picker stays on a single editable post. See the
[12.16 upstream review](docs/upstream-2026.12.16.md) for delivery and
continuation coverage.

### OpenClaw 2026.12.15 adaptation

The inbound turn passes the selected history records to the host for cleanup.
DM channel creation uses the SDK's bounded retry delays. The
[12.15 upstream review](docs/upstream-2026.12.15.md) covers both contracts
and the cross-channel changes.

### OpenClaw 2026.12.14 adaptation

This build advances the published SDK and fixes two task-card continuation
cases. Exec wakes with a named origin can update only a card with the matching
pending host receipt. A later Mattermost turn can end the old card when its
last exec receipt settles, even when that turn has no card of its own. The
[12.14 upstream review](docs/upstream-2026.12.14.md) covers the release and
cross-channel audit.

### OpenClaw 2026.12.13 adaptation

The standalone plugin targets the published `openclaw@2026.12.13` SDK.
Native direct-message slash commands now pass the configured main-session owner
pin to Core so a different authorized sender cannot change the owner's reminder
route. The [12.13 upstream review](docs/upstream-2026.12.13.md) covers route
preservation, release metadata, and the cross-channel audit.

### Previous OpenClaw 2026.12.12 adaptation

The standalone plugin targets the published `openclaw@2026.12.12` SDK. A failed
edit of an existing preview keeps its post available for later updates. The
[12.12 upstream review](docs/upstream-2026.12.12.md) covers preview recovery,
`/stop` and Core's group participation contract.

### Previous OpenClaw 2026.12.11 adaptation

The standalone plugin targets the published `openclaw@2026.12.11` SDK.
The [12.11 upstream review](docs/upstream-2026.12.11.md) covers shared skill
shortcuts, changes in other channels and the SDK exports used by task cards.

### Previous OpenClaw 2026.12.10 adaptation

This release builds against the exact published SDK for `v2026.12.10`
(`0f68edcaed4adacaf1ce2df4d887bf603949b664`). The bundled Mattermost update
advances release metadata. The standalone model/runtime picker now forwards
the prepared route capabilities for host-side Astra reasoning validation.
The [12.10 upstream review](docs/upstream-2026.12.10.md) records the channel
audit and public picker contracts.

### Previous OpenClaw 2026.12.9 adaptation

That release builds against the exact published SDK for `v2026.12.9`
(`1ffc7c24dd1d7def70742d88cb6137c91f8f2d39`). It routes slash commands and
model picker actions by the fetched conversation's team, uses room and model
provider display names, resolves account-qualified command-owner approvers, and
uses the host's stop outcome to settle progress and reactions. The
[12.9 upstream review](docs/upstream-2026.12.9.md) records the channel audit and
Core contracts.

### Previous OpenClaw 2026.12.8 adaptation

This release builds against the exact published SDK for `v2026.12.8`
(`d62c5728597f6dd708ac856b25befb3f62b1fca1`). The bundled Mattermost change
updates package metadata. The [12.8 upstream review](docs/upstream-2026.12.8.md)
covers Slack reply routing and interaction access, Core delivery changes, and
the host contracts for native forms and durable progress.

### Previous OpenClaw 2026.12.7 adaptation

This release builds against `v2026.12.7`
(`717efdcffbbea0a66b5c6113889e1d0562550e3c`). The bundled Mattermost change
updates release metadata. The downstream build retains native WebSocket
replay, read and search author display, quoted sends, and the owner-bound
native form and secret handlers. See the
[12.7 upstream review](docs/upstream-2026.12.7.md) for the host contracts
needed by the native dialogs and progress continuation.

### Previous OpenClaw 2026.12.6 adaptation

This release builds against `v2026.12.6`
(`d2bdde99bd3e4ff2907e70c001901982f83492ce`). Native single-choice, multi-form
and secret interactions carry the verified Mattermost caller to the host.
The maintained host supplies the optional resolvers for multi-form and secret
submission. The validated background-exec overlay keeps the same **Work
details** post through planless handoffs and reads session identity
asynchronously. See the [12.6 upstream review](docs/upstream-2026.12.6.md).

### Previous OpenClaw 2026.12.5 adaptation

This release builds against the exact published SDK for `v2026.12.5`
(`7dea2a3e6a26f18ffb892546843155b42ca26fb5`). The message tool uses native
Mattermost post IDs for implicit replies. A synthetic scheduled turn ID leaves
the reply target unset, while a native thread root remains available for
threaded delivery. The [12.5 upstream review](docs/upstream-2026.12.5.md)
records the cross-channel comparison and the maintained Core contracts.

### Previous OpenClaw 2026.12.4 adaptation

This release builds against the exact published SDK for `v2026.12.4`
(`ba32dcf00fb71074f3e8bac94d14c1cb009430a0`). A durably admitted button
continuation carries the sender's command-access decision into the reply turn.
The agent receives the callback text as prose with an empty command body.
The [12.4 upstream review](docs/upstream-2026.12.4.md) records the cross-channel
comparison and the host capabilities required for the maintained behavior.

### Previous OpenClaw 2026.12.3 adaptation

That release builds against the exact published SDK for `v2026.12.3`
(`c690870c055d6fa0c7b421b5e95ed207b2f79704`). It retains the 12.1
prepared-run callback and nullable model default handling. The
[12.3 upstream review](docs/upstream-2026.12.3.md) records which downstream
patches were carried forward and which ingress paths changed.

### Previous OpenClaw 2026.11.13 adaptation

The artifact, exact published SDK, minimum host and plugin API target upstream
`v2026.11.13` (`4325eea797d92cc7782964e0c4a6f1c48a9b0ab0`). Legacy attachments
and native Blocks share the upstream alphanumeric action-ID policy. Generated
IDs avoid collisions with explicitly supplied alphanumeric IDs, and the signed
callback context retains the original callback value. Buttons already stored
with an unroutable ID need to be sent again.

The published SDK preserves Markdown links when splitting a long file caption.
The standalone test exercises the actual Mattermost upload and post sequence,
including thread roots and receipts.

The private host still supplies managed ingress trust for `mattermost-custom`,
current-conversation authorization for `download-file`, native `/fork`
discovery, `questionGatewayRuntime.resolveSecret`, and the native exec
continuation receipts used by progress cards. These contracts require
verification against the maintained 2026.11.13 host. The managed ingress
approval is bound to the specific package integrity and runtime fingerprint.

### Previous OpenClaw 2026.11.10 adaptation

The artifact, exact published development SDK, minimum host, plugin API and
build metadata advance together to 2026.11.10. The Node engine requirement
remains `>=24.16.0 <25 || >=26.1.0`.

### Previous OpenClaw 2026.11.7 adaptation

Remote attachment downloads for outbound messages and agent replies honor the
host's `tools.web.fetch.ssrfPolicy.blockedHostnames` through the published
outbound media SDK. Web-fetch private-network exceptions stay scoped to web
fetch. Mattermost continues to use its existing local-file access checks and
attachment delivery semantics.

### Previous OpenClaw 2026.11.6 adaptation

This build advances the artifact, exact published development SDK, minimum host,
plugin API and build metadata together to 2026.11.6, and follows the official
Mattermost runtime dependency update to `zod` 4.6.7. The Node engine contract
remains `>=24.16.0 <25 || >=26.1.0`.

The adaptation preserves the downstream progress continuation and input fences,
asynchronous approvals, signed typed callbacks and thread delivery changes.
Official bot-policy additions and preview refactors are outside this
compatibility update. The build checks the actual emitted SDK imports against
the published dependency; maintained-host pairing remains a separate artifact
acceptance step.

Official PostgreSQL support now covers five configurable host store families;
the custom Mattermost ingress and interaction spools remain local SQLite.
Source comparisons, port decisions and migration limits are recorded in
[the 11.6 upstream review](docs/upstream-2026.11.6.md).

### Previous OpenClaw 2026.11.4 adaptation

This build advances the artifact, exact published development SDK, minimum host,
plugin API and build metadata together to 2026.11.4. Official Mattermost runtime
source is unchanged from 11.3; its only change is package version declarations.
The Node engine contract remains `>=24.16.0 <25 || >=26.1.0`.

The published SDK adds transcript replay and session-streaming exports while
retaining the existing export map. Host delivery custody, uncertainty notices,
source-reply transcript mirroring and startup admission fixes stay host-owned.
This plugin continues to consume them through public SDK boundaries.

All downstream 11.3 behavior is retained, including bounded permalink
punctuation parsing and successful native progress-card projection after
automatic session wakes, with human input and session-incarnation fences.
Source comparison, PostgreSQL support and the artifact validation boundary are
recorded in [the 11.4 upstream review](docs/upstream-2026.11.4.md).

### Previous OpenClaw 2026.11.3 adaptation

This build advances the artifact, exact published development SDK, minimum host,
plugin API and build metadata together to 2026.11.3. The Node engine contract
remains `>=24.16.0 <25 || >=26.1.0`.

Unscoped directory discovery now deduplicates clients by normalized server URL,
token and private-network policy. Accounts that share a token across servers or
use different network policies no longer hide a valid directory connection;
identical connections still share one lookup. Explicit account-scoped discovery
keeps its existing boundary.

Existing downstream commands, controls, reactions, task cards, child progress,
yield/continuation handling, thread routing, delivery and companion previews
remain in place. Host-owned private child-result filtering and child handoffs
are consumed through the published SDK. Source comparison, validation and
deployment requirements are recorded in
[the 11.3 upstream review](docs/upstream-2026.11.3.md).

### Previous OpenClaw 2026.11.2 adaptation

This build advances the artifact, exact published development SDK, minimum host,
plugin API and build metadata together to 2026.11.2. The Node engine contract
remains `>=24.16.0 <25 || >=26.1.0`.

Official Mattermost source is unchanged apart from package contracts. The host
retains sender-account identity across durable delivery retries and applies the
retry age gate to session-start conflicts; the plugin consumes those fixes
through the published SDK. Existing downstream fixes remain in place, including
late-plan card/result ordering, DM threads, terminal task cards, stale Stop
control cleanup, transient tool-preview retirement and companion deleted-post
cache cleanup. The source comparison, compatibility checks and deployment
boundary are recorded in [the 11.2 upstream review](docs/upstream-2026.11.2.md).

### Previous OpenClaw 2026.11.1 adaptation

This build advances the artifact, exact published development SDK, minimum host,
plugin API and build metadata together to 2026.11.1. The Node engine contract
remains `>=24.16.0 <25 || >=26.1.0`.

The official Mattermost delta contains package declarations and restores the
implicit-default secret contract already preserved downstream. No additional
Mattermost behavior needs to be ported. Shared ingress retry and plugin
background-work fixes remain host-owned and are consumed through the published
SDK. Custom commands, native controls, task cards, reactions, thread routing,
recovery, silent delivery and companion previews keep their existing behavior.
The source comparison, compatibility checks and deployment boundary are recorded
in [the 11.1 upstream review](docs/upstream-2026.11.1.md).

### Previous OpenClaw 2026.10.10 adaptation

This build advances the artifact, exact published development SDK, minimum host,
plugin API and build metadata together to 2026.10.10. The Node engine contract
follows the published host: `>=24.16.0 <25 || >=26.1.0`.

When a newer non-system post appears after a preview in the same thread, final
delivery creates a fresh post before deleting the preview. Root-level previews
check the channel timeline, including thread replies. Other threads do not move
a threaded final, and an unavailable order check retains in-place finalization.
The check reads at most 200 posts; it does not prove the absence of later posts
beyond that page or prevent a post arriving after the read. Existing task-card
identity handoff and REST preview coalescing remain in place.

Explicit `textMode: "delta"` answer blocks append to the active answer preview,
including repeated chunks; ordinary partial snapshots still replace it. A final
status notice preserves the complete answer and sends a separate status post.
Ordinary final text remains authoritative.

Automatic progress previews and newly created task cards use Mattermost's native
silent create API. Their text, URLs and code remain intact. Assistant text taking
over a silent progress preview gets a normal successor before the progress post
is deleted; a direct final also sends normally before cleanup. REST, companion,
restart recovery and late-plan handoff preserve the distinction. This requires a
server and integration identity supporting silent posts, as described in
[Silent sends](#silent-sends-and-grouped-attachments). Assistant-created previews retain their
existing notification behavior; mentions added only by editing those ordinary
previews remain subject to Mattermost's edit notification semantics.

Automatic tool progress is transient. Block boundaries retire tool previews
instead of preserving them as assistant text. When an unadopted, text-only waiting status
matches the headline of a silent progress preview in the same thread, the plugin
finalizes that post in place and clears its transient work details. The status
keeps the original post ID and silent notification setting. Other unadopted
tool previews are removed after silent completion, execution failure or a status
notice. Assistant prose, durable task cards and host-owned continuation drafts
keep their existing ownership.

Owned preview cleanup makes at most two DELETE attempts within a ten-second
budget. After a transient error it reads back the post before retrying; a
subsequent read 404 confirms invisibility. Initial DELETE 404 and permission
errors remain failures. General message actions keep their original delete
policy. Source references and regression coverage for these three ports are in
[the 10.10 cross-channel notes](docs/cross-channel-2026.10.10.md).

Native slash registration and channel skill filtering await the host's prepared
skill catalog. History recovery and model/runtime pickers use asynchronous
session reads; thread participation uses the V2 persistent store. Recovery keeps
its session-rotation, cancellation and deadline checks. Delivered picker views
and model-selection notices are recorded through the host command-transcript
API, preserving routed thread sessions. A full DM pairing queue produces an
explicit notice instead of a missing pairing code. Inbound diagnostic logs carry
post identity and length without copying message text.

The custom implicit-default secret contract is retained: replacing it with the
new generic helper would drop the root token's existing account ownership.
Native secret dialogs still need the maintained host
`questionGatewayRuntime.resolveSecret` extension; the published 10.10 SDK alone
does not provide it. Source comparison, validation and deployment boundaries are recorded in
[the 10.10 upstream review](docs/upstream-2026.10.10.md).

### Previous OpenClaw 2026.10.9 adaptation

The official Mattermost 10.8-to-10.9 delta changes package declarations only.
This build advances the artifact version, exact published development SDK,
minimum host, plugin API and build metadata together to 2026.10.9. The public
SDK export map, SDK source, shared channel source and outbound source are
unchanged. The build validates emitted SDK subpaths and named bindings against
the exact installed npm dependency.

This maintenance release adds no Mattermost feature to port. Security patches,
workspace tool restrictions, model refresh synchronization, ACP working-directory
selection, database and disk-full recovery, transcript migration and safe update
rollback remain host-owned. Existing downstream commands, forms, task cards,
reactions, native footers and companion previews retain their current behavior.
Source comparison and standalone validation are recorded in
[the 10.9 upstream review](docs/upstream-2026.10.9.md).
This candidate also implements the four separately selected cross-channel
enhancements above; their contracts and validation are recorded in
[the cross-channel implementation notes](docs/cross-channel-2026.10.9.md).

### Previous OpenClaw 2026.10.8 adaptation

This build advances the artifact version, exact published development SDK,
minimum host, plugin API and build metadata together to 2026.10.8. It ports
the official Mattermost secret contract fix: a root bot credential and base URL
keep the implicit default account's SecretRef active after adding a named
account. Explicit default-account overrides and disabled accounts retain their
existing authority boundaries.

The host supplies the updated ingress recovery retry policy and source delivery
planning. This repository continues to use the public SDK and does not copy
host internals. Native reply footers, companion previews, commands, task cards,
reactions and delivery behavior keep their existing owners. Source comparison
and validation are recorded in
[the 10.8 upstream review](docs/upstream-2026.10.8.md).

### Previous OpenClaw 2026.10.7 adaptation

The official Mattermost 10.6-to-10.7 delta changes package declarations only.
This build advances the package version, exact published development SDK,
minimum host, plugin API and build metadata together to 2026.10.7. The public
SDK export map, SDK source, shared channel source and outbound source are
unchanged. The build validates emitted SDK subpaths and named bindings against
the exact installed npm dependency.

The SDK adaptation itself introduces no Mattermost lifecycle changes. The
separate opt-in companion transport described above adds WebSocket previews.
Existing
commands, callbacks, reactions, forms, attachment collections, silent delivery,
streaming, task cards and recovery behavior are preserved. Session recovery,
database continuity and update activation fixes remain host-owned. Source
comparison, validation and deployment boundaries are recorded in
[the 10.7 upstream review](docs/upstream-2026.10.7.md).

### Previous OpenClaw 2026.10.6 adaptation

The 10.6 build added explicit silent delivery, group/sender tool policies and
ordered attachment collections on one post. Their implementation and verification
boundaries are recorded in [the 10.6 adaptation](docs/upstream-2026.10.6.md).
Those downstream behaviors remain part of this build.

### Previous OpenClaw 2026.10.5 adaptation

That build targets the exact published 10.5 SDK and advances the package,
minimum host and plugin API contracts together. It ports the official
asynchronous inbound session-envelope read, outer HTTP status precedence for
DM retries, error-body failure handling, and effect-authority fencing for
custom transports. Permanent rejections are not retried because their details
mention transient errors; a dispatched post remains accepted if its sender
retires while its response is in flight.

The Control UI origin shortcut is unavailable because the host retires
`conversationLink` from session storage and Gateway rows as well as removing
`props.session`. The subsequent porting audit removes the inert browser entry
and unused metadata plumbing.
Existing long-message limits, forms, commands, task cards and recovery behavior
are preserved. The source comparison, decisions and validation are recorded in
[the historical 10.5 upstream review](docs/upstream-2026.10.5.md); the current
port inventory and cleanup decisions are in
[the downstream porting audit](docs/porting-audit-2026.10.5.md).

### Previous OpenClaw 2026.10.4 adaptation

The official Mattermost 10.3-to-10.4 delta changes package declarations only.
This build updates the exact published development SDK, minimum host, plugin API,
and build version to 2026.10.4. The official SDK and shared channel source trees
and the published SDK export map are unchanged; the build validates emitted SDK
subpaths and named bindings against the installed exact npm 10.4 dependency.

No Mattermost lifecycle implementation changes are introduced. Custom commands,
callbacks, approvals, protected secret dialogs, questions, reactions, threads,
streaming, recovery, late-plan ordering, yielded progress, and provenance-based
parent continuation retain their existing behavior. Gateway startup/shutdown,
transcript ownership, streaming performance, and update fixes belong to the host.
The source comparison and post-deployment acceptance checks are recorded in
[the 10.4 upstream review](docs/upstream-2026.10.4.md).

### Previous OpenClaw 2026.10.3 adaptation

The official Mattermost 10.2-to-10.3 delta changes package declarations only.
This build updates the exact published development SDK, minimum host, plugin API,
and build version to 2026.10.3. The official SDK and shared channel source trees
and the published SDK export map are unchanged; the build validates emitted SDK
subpaths and named bindings against the installed exact npm 10.3 dependency.

No Mattermost lifecycle implementation changes are introduced. Custom commands,
callbacks, approvals, protected secret dialogs, questions, reactions, threads,
streaming, recovery, late-plan ordering, yielded progress, and provenance-based
parent continuation retain their existing behavior. Core-owned fixes and the
remaining fresh-inbound post-deployment acceptance are recorded in
[the 10.3 upstream review](docs/upstream-2026.10.3.md).

### Previous OpenClaw 2026.10.2 adaptation

The official Mattermost 10.1-to-10.2 delta changed package version contracts
only. That adaptation updated the exact development SDK, minimum host, plugin API,
and build version to 2026.10.2. The public SDK export map and SDK source are
unchanged between those releases; its build checked every emitted SDK
subpath and named binding against the published 10.2 package.

No Mattermost lifecycle implementation changes were introduced. Existing
commands, callbacks, recovery, planless turns, late-plan ordering, yielded task
cards, and provenance-based parent continuation retain their current behavior.
The source identities, carried behavior, core-owned changes, deferred work,
and required post-deployment smoke checks are recorded in
[the 10.2 upstream review](docs/upstream-2026.10.2.md).

### Previous OpenClaw 2026.10.1 adaptation

This build replaces the removed `command-auth` SDK invocation helper with local
skill-invocation matching while retaining host-owned command discovery. It also
ports the official plugin's shared callback-path discovery, canonical ordered
inbound media facts, and account-scoped interaction-secret registration.

Callback registration and the legacy Gateway auth-bypass artifact now use the
same path discovery. The custom public default remains `/mattermost/command`.
Inbound attachment facts preserve failed-file positions and referenced media;
the host owns compatibility-field projection. Interaction secrets are registered
per account, with no global default secret shared across multiple accounts.

The source comparison, existing features, core-owned improvements, and deferred
items are recorded in [the upstream review](docs/upstream-2026.10.1.md).

From this standalone checkout, the focused proof is:

```bash
npm run build
vitest run
```

`npm run build` produces the plugin runtime under `dist/` (tsdown bundle with
OpenClaw Plugin SDK, `ws`, and `zod` kept external); `vitest run` covers the
shared Mattermost contract tests and the downstream behavior tests.

### Test status against the published npm SDK

This repo builds and tests against the published `openclaw` npm package
(`2026.12.21`), not the OpenClaw monorepo checkout. One category of tests
behaves differently from the monorepo for that reason:

- Ten suites import test-only Plugin SDK subpaths (`channel-test-helpers`,
  `plugin-test-runtime`, `test-env`, `test-state`,
  `plugin-state-test-runtime`, `plugin-test-api`, `channel-contract-testing`)
  that the published npm package intentionally does not ship (they exist only
  in the monorepo, resolved via tsconfig paths). They are excluded in
  `vitest.config.ts` and do not run in a standalone checkout.

The Mattermost ack/status integration suite uses a minimal local test-only shim
for its one debounce helper and therefore does run in the standalone checkout.

All included suites run green via `vitest run`.

`npx tsc --noEmit` is an additional diagnostic, not a passing standalone gate:
the published SDK omits declarations for several exported runtime subpaths, and
this checkout also has existing type errors. The runtime build checks actual SDK
exports; tests and build success do not imply a clean TypeScript check.

## Docs

See the OpenClaw docs (`docs/channels/mattermost.md` upstream) for the shared
Mattermost configuration and the official/custom coexistence and rollback
instructions.
