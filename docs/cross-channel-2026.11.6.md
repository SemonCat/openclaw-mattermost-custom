# OpenClaw 2026.11.6 cross-channel port review

Research date: 2026-11-20. Status: **recommendations only; no port implemented**.

This compares official 11.4 `d843d6af39a42cd3c30084edbeabeece732fd93a`
with official 11.6 `06afb10d3272cc9deaf38ca6a3b7b839d5935638`, against
Mattermost Custom `6cdb248ac92b21ea82020642351f7c68c3c957e9`.
The frozen 11.6 artifact, original validation evidence and pending maintained-core
pairing are unchanged.

The inventory covers changed paths in 20 channel extensions. Detailed source
tracing concentrates on Discord, Telegram, Slack, Matrix and official Mattermost,
with current downstream owners checked for applicability. Path counts include
tests and internal refactors; they are not counts of portable features. This is
not an exhaustive semantic audit of every changed channel line.

Primary source identities and hashes are in
`../.artifacts/operations/cross-channel-2026.11.6/source-evidence.json`;
the inventory and selected official patch are beside it. Existing upstream tests
were read, not executed. No live symptom or end-to-end reproduction is claimed.

## Recommendations

| Priority | Candidate | Practical benefit | Scope and confidence |
| --- | --- | --- | --- |
| 1 | Discord-style dead-letter notice | A message that permanently failed processing gets a truthful visible outcome instead of leaving the user waiting. | Medium: a confirmed missing plugin hook, with authorization and transport work required. |
| 2 | Disabled presentation controls | A control declared disabled cannot accidentally become an active callback. | Small to medium: local conversion omits the flag; prove affected real entry paths before fixing. |
| 3 | Bot collaboration policy and pair-loop guard | Allow useful bot-to-bot cooperation while bounding bots that keep waking each other. | Medium: new configuration and sender facts; benefit depends on actual multi-bot use. |
| 4 | Canonical Unicode directory matching | Visually identical names in composed/decomposed Unicode can be found consistently. | Small: direct Matrix and official Mattermost precedent, narrow local filter change. |
| Later | Stateful widgets | Rich interactive dashboards updated in place. | Large: useful product direction, not a drop-in Telegram API port. |

### 1. Notify after an ingress event has actually become a dead letter

Discord adds `drain.onDeadLetter` in
[ingress.ts](https://github.com/openclaw/openclaw/blob/06afb10d3272cc9deaf38ca6a3b7b839d5935638/extensions/discord/src/monitor/ingress.ts#L180),
wires it through the message handler, and implements the visible notice in
[message-dispatcher.ts](https://github.com/openclaw/openclaw/blob/06afb10d3272cc9deaf38ca6a3b7b839d5935638/extensions/discord/src/monitor/message-dispatcher.ts#L384).
It reruns preflight, suppresses notices when policy/authority no longer permits
them, respects `message_tool_only`, rechecks authority at the REST boundary, and
avoids mention notifications. Its
[ingress-recovery test](https://github.com/openclaw/openclaw/blob/06afb10d3272cc9deaf38ca6a3b7b839d5935638/extensions/discord/src/monitor/message-handler.ingress-recovery.test.ts#L262)
exercises current-policy authorization.

The shared
[dead-letter notifier](https://github.com/openclaw/openclaw/blob/06afb10d3272cc9deaf38ca6a3b7b839d5935638/src/channels/message/ingress-dead-letter-notice.ts#L11)
runs after the committed failure, bounds notification delivery to 15 seconds,
and logs notification errors without retrying the original inbound event.
This is best-effort failure reporting, not a durable exactly-once notice contract.

Current downstream
[`monitor-ingress.ts`](../src/mattermost/monitor-ingress.ts) supplies drain policy
and logging but no `onDeadLetter`. Its Mattermost transport already supports an
abort signal and request-authority assertion through
[`send.ts`](../src/mattermost/send.ts) and
[`client.ts`](../src/mattermost/client.ts), so the new SDK hook is a plausible
plugin-owned integration point.

A future port should notify in the original authorized conversation/thread only
after a genuine committed terminal failure. It must recheck current sender,
account, source-reply and transport policy. Invalid or untrusted rows must not
become a reason to send to an arbitrary target, and the notice must not rerun the
task, resolve a question or mark an unrelated progress card completed. Wording
should distinguish retry exhaustion from a first non-retryable rejection.

Do not copy Discord's zero minimum-age retry policy: Mattermost has its own
durable retry/adoption contract. A delayed running task, a stale physical card,
and a never-received WebSocket event are different cases; this hook does not
repair those cases.

Acceptance should cover committed failure versus ordinary retry, exact
channel/root routing, revoked/disabled account and denied sender, shutdown,
source-reply suppression, notification timeout/failure, and no repeated notice
on normal subsequent polling. Crash-window delivery guarantees need an explicit
decision rather than an assumed exactly-once claim.

### 2. Preserve disabled semantics at the Mattermost presentation boundary

Telegram's
[inline keyboard builder](https://github.com/openclaw/openclaw/blob/06afb10d3272cc9deaf38ca6a3b7b839d5935638/extensions/telegram/src/inline-keyboard.ts#L16)
checks `disabled` before URL/callback routing and emits a native inert control.
Its
[HTTP adapter regression](https://github.com/openclaw/openclaw/blob/06afb10d3272cc9deaf38ca6a3b7b839d5935638/extensions/telegram/src/outbound-adapter.telegram-http.test.ts#L615)
explicitly covers send, edit and payload send, including replacing an old keyboard
with all-disabled controls and text fallback for plain accounts.

The 11.6 SDK preserves `disabled` in normalized presentation buttons and also
provides shared capability adaptation that can turn disabled buttons into text
when the channel does not advertise native disabled support. That shared layer
must be considered before asserting a defect in every send route.

Downstream
[`resolveMattermostPresentation`](../src/normalize.ts) converts buttons without
testing `button.disabled`; its local button representation does not carry that
flag. [`buildButtonProps`](../src/mattermost/interactions.ts) then constructs
active integrations from those converted buttons. The explicit message edit
owner in [`message-actions.ts`](../src/mattermost/message-actions.ts) calls the
local converter directly, as does
[`reply-delivery.ts`](../src/mattermost/reply-delivery.ts). These are concrete
source-backed entry points to test. No claim is made that all send paths bypass
shared adaptation or that a live disabled click has been observed.

The smallest portable behavior is: preserve the visible label/fallback while
producing no actionable callback for a disabled item. Do not assume Mattermost's
legacy attachment API accepts Telegram's native disabled object. A compatible
inert text fallback is preferable to inventing unsupported server fields.
Editing to an all-disabled presentation must retire the old controls through
the existing replacement/readback mechanism.

Acceptance should enter through actual message-tool send/edit and normal reply
delivery, covering legacy attachments and Blocks/fallback, mixed enabled/disabled
buttons, typed callbacks, question options and old-control rejection. Preserve
native question/approval/secret ownership; slash-valued callbacks remain data.

### 3. Add explicit bot cooperation policy and shared pair-loop protection

Telegram adds
[bot-loop-protection.ts](https://github.com/openclaw/openclaw/blob/06afb10d3272cc9deaf38ca6a3b7b839d5935638/extensions/telegram/src/bot-loop-protection.ts#L24):
the channel identifies another actual bot author and supplies account,
conversation, sender/receiver and event identity to the shared turn guard.
Core enforces the budget before session recording/dispatch, and replaying the
same event does not spend the budget twice. Telegram's anonymous/chat-author
exceptions are platform-specific and should not be copied into Mattermost.

Official Mattermost supplies a direct platform-specific reference:
[monitor-posts.ts](https://github.com/openclaw/openclaw/blob/06afb10d3272cc9deaf38ca6a3b7b839d5935638/extensions/mattermost/src/mattermost/monitor-posts.ts#L117)
adds `allowBots: true | false | "mentions"` with account/wildcard/channel
overrides and forwards bot-pair facts. `"mentions"` does not accept mere thread
participation as permission for bots to wake each other. The public configuration
is declared in
[config-schema-core.ts](https://github.com/openclaw/openclaw/blob/06afb10d3272cc9deaf38ca6a3b7b839d5935638/extensions/mattermost/src/config-schema-core.ts#L19).

The current custom
[`monitor-posts.ts`](../src/mattermost/monitor-posts.ts) rejects its own sender
and system posts, but has no equivalent configurable other-bot policy or
bot-loop facts. Its schema lacks those fields, and
[`monitor-turn.ts`](../src/mattermost/monitor-turn.ts) does not forward the facts
to shared turn resolution. Source establishes missing feature wiring; it does
not establish that a loop occurred in this deployment.

A port must verify Mattermost's trusted bot-author signal rather than treating
arbitrary text, callback data or a claimed owner as authority. Keep existing
sender access and command authorization, self filtering, human input, task-card
continuation fences and account/thread isolation. Prefer the existing shared
guard over a second plugin-owned counter/database. Preserve the current
compatibility default unless a separate policy change is explicitly chosen.

Acceptance should cover all three allow modes and override precedence, explicit
mention versus implicit thread engagement, two bots exceeding the guard budget,
same-event durable replay, independent accounts/conversations and unaffected
human/new-task input.

### 4. Match canonically equivalent Unicode names

Matrix normalizes both the query and local room-name filter to NFC in
[directory-live.ts](https://github.com/openclaw/openclaw/blob/06afb10d3272cc9deaf38ca6a3b7b839d5935638/extensions/matrix/src/directory-live.ts#L135).
Its
[directory test](https://github.com/openclaw/openclaw/blob/06afb10d3272cc9deaf38ca6a3b7b839d5935638/extensions/matrix/src/directory-live.test.ts#L63)
checks both NFD and NFC inputs. Official Mattermost does the same in
[directory.ts](https://github.com/openclaw/openclaw/blob/06afb10d3272cc9deaf38ca6a3b7b839d5935638/extensions/mattermost/src/mattermost/directory.ts#L54).

The custom [`directory.ts`](../src/mattermost/directory.ts) still uses lowercase
substring comparison without canonical normalization. For example, precomposed
`Ö` and `O` plus a combining diaeresis can look the same but fail that comparison.
This is a narrow local group-directory candidate, not evidence of a failure in
server-side user search.

Normalize only comparison operands. Keep returned display spelling, stable IDs,
account/private-channel scope, dedupe and public/private kind unchanged. Do not
expand this into accent removal or change the server-side user-search request
without separate evidence. Cover both query/name normalization directions and
an actually different-name negative control.

## Larger option: stateful widgets

Telegram 11.5/11.6 introduces a channel widget presenter:
[widget-presenter.ts](https://github.com/openclaw/openclaw/blob/06afb10d3272cc9deaf38ca6a3b7b839d5935638/extensions/telegram/src/widgets/widget-presenter.ts#L52).
It is opt-in for private bot chats, including their supported topics. It validates
code/state, binds taps to the sent widget, updates that message when its source is
unchanged, and sends a new message when code changes. Existing
[presenter tests](https://github.com/openclaw/openclaw/blob/06afb10d3272cc9deaf38ca6a3b7b839d5935638/extensions/telegram/src/widgets/widget-presenter.test.ts#L147)
cover availability, in-place updates and state-only rejection outside a tap turn.

This could support dashboards or richer review/selection tools in Mattermost.
It is **not** equivalent to passing Telegram HTML to a Mattermost post.
Current Custom has signed buttons, selects, native question/forms and the
companion's task/work projection, but no generic registered widget presenter.
[`channel.test.ts`](../src/channel.test.ts) intentionally rejects a hosted
web-app action without a usable Mattermost URL.

A Mattermost product would need a renderer/presenter and explicit state,
post/account/thread/user binding, replay/staleness and web/mobile fallback
contracts. The existing companion might supply a renderer, but that is only an
option; arbitrary HTML execution is not an established requirement or approved
design. Since many selection workflows are already covered by `mattermost_form`,
this belongs after the bounded items above and only with a concrete use case.

## Changes that should not be ported again

- Slack's [multiline command preservation](https://github.com/openclaw/openclaw/blob/06afb10d3272cc9deaf38ca6a3b7b839d5935638/extensions/slack/src/monitor/commands.ts#L6)
  fixes newline collapse. The custom mention normalizer already splits/joins
  lines and its slash mapper preserves internal newlines. Keep that behavior;
  add a focused contract only if a real entry demonstrates a gap.
- Discord's mention changes include URL/email protection and trailing
  punctuation. Code-span/fence preservation already existed before this
  comparison. Mattermost does not have the same outbound handle-to-snowflake
  rewriter; do not label Discord's exact issue a reproduced Mattermost defect.
- Telegram session-key hook correlation and Async approval adoption were already
  investigated and ported in this downstream's 11.4 work. The current normal
  thread turn supplies `thread.sessionKey`; preserve it.
- Binary attachment prompt handling and general final-delivery/restart recovery
  are host-owned. Mattermost supplies saved media paths/MIME facts rather than
  decoding arbitrary file bytes directly into prompt text. No equivalent
  plugin-owned binary-text defect was established here.
- Other providers' preview relocation and Telegram numeric topic rules must not
  replace the existing durable task-card/result identity handoff.

Separate maintenance remains for the supported-but-deprecated session read/write
and agent-start contracts observed during 11.6 validation. The retained SDK
warnings state final compatibility day **2026-12-31**, with removal in the first
January 2027 stable release. This is not a new channel feature or a present 11.6
adaptation failure. Awaiting session reads can alter lifecycle ordering, so it
must not be treated as a blind mechanical rename.

## Delivery boundary

No runtime code, lock, installed dependencies, dist, release artifact, original
validation receipt, live service, configuration or database was changed by this
research. No tests/build/review were started and no new feature was committed or
pushed. This dated note remains separate from the frozen adaptation candidate.
Each selected implementation needs its own actual-boundary proof, candidate,
normal gates and review; deployment/fresh inbound acceptance remains separately
authorized.
