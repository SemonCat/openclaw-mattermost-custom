# OpenClaw 2026.12.7 upstream review

Official comparison from `v2026.12.6` (`d2bdde99bd3e4ff2907e70c001901982f83492ce`)
to `v2026.12.7` (`717efdcffbbea0a66b5c6113889e1d0562550e3c`), starting at the
published downstream commit `d2f738e1011c3f35ae120b7b553ee6f8386a77a2`.
The bundled Mattermost diff updates `extensions/mattermost/package.json`.
The downstream package, minimum host, plugin API and build stamp move to
2026.12.7. The registry tarball and the installed SDK report the peeled
commit. The Node contract is `>=24.16.0 <25 || >=26.1.0`.

## Mattermost cut

- The published `questionGatewayRuntime` still exposes single-choice
  `resolveOption` v2. Each signed control sends the verified Mattermost
  channel, account and clicker and runs the current Mattermost access check.
  The upstream SDK surface lives in `src/plugin-sdk/question-gateway-runtime.ts`
  and `src/infra/question-reaction-runtime.ts` at the pinned tag.
- Ordinary multi-question and multi-select controls still use the optional
  hosted `resolveAnswers` v2 with the complete `Record<string, string[]>`
  and live access/route check. Native credential entry uses optional
  `resolveSecret` v2 with the verified caller, signed opener and stable
  approver checks. On stock 12.7 the original text/Web UI or protected
  credential link provides the fallback. The separately created
  `mattermost_form` remains bound to the host-provided requester at open
  and submit.
- The 12.6 source carries forward intact, with `13f67a0feaa` in its ancestry.
  It includes durable WebSocket replay, bounded read/search author enrichment,
  quotes with verified same-channel source posts, bound command buttons,
  async exec continuation session reads and planless **Work details**
  continuation. The companion projection comes from the same downstream
  commit. See the [12.6 upstream review](upstream-2026.12.6.md) and
  [reconnect evidence](mattermost-websocket-reconnect.md).

## Cross-channel changes

| Official change | Mattermost review |
| --- | --- |
| Slack Agent View batching, admission before ACP setup, rich DM content, forwarded thread images (`49809c8ba15`, `133aca4bb26`, `085d773b53e`, `afdcc655bd3`, `4f052cd7ea2`) | Mattermost groups debounced input by sender, channel and native root and validates the triggering post before a turn. Slack Agent View, rich-text blocks, forwarded image payloads and subteam admission are Slack-specific. |
| Discord slash chunk and attachment fallback (`c60bcdc6454`, `9336d92fc13`, `d18a806e242`, `5fddb801d71`) | Mattermost slash replies go through the existing Mattermost delivery pipeline, which uses Mattermost post text limits and file IDs. Keep the provider-specific send and partial-delivery behavior. |
| Telegram album, cross-chat quote and cron reply-target fixes (`4c82b0b41fc`, `fb899c8e71b`, `ee96821ccb6`) | Keep Mattermost's native root and reply mapping, same-channel quote visibility, and the existing synthetic current-message-ID filter for scheduled sends. |
| Feishu and Google Chat DM route fixes (`5afe575f28b`, `b78145e45cf`) | Mattermost already uses the sender as the direct-message route peer and preserves the native channel for delivery. |
| WhatsApp approval sender restriction (`116d81b29d9`) | Core adds optional conversation identity to the shared approval call. Mattermost keeps its stable approver policy, signed native controls and canonical Gateway settlement. |
| Matrix unreadable event recovery (`39e2654a3ce`) | Mattermost has its own permanent-invalid event handling and durable post-ID queue. Server replay and its retention are transport-specific. |
| Steer interrupts foreground waits and exec completions coalesce (`b757f96dcbf`, `d36cbcd0dec`) | Core owns wait interruption, a one-second completion batching window and the wake budget. Mattermost continues to use continuation receipts and the existing post identity. |

## Core pairing

- Keep hosted `resolveAnswers` and `resolveSecret` v2 on the public runtime
  object when using the maintained host. Validate channel/account/sender
  against the pending question's frozen owner policy. Whole-form submission
  passes the live `authorize` callback and plain answers map to canonical
  settlement. Preserve public `resolveOption` v2 and hosted request context.
- Keep exact managed standalone ingress admission, bound post/slash/button
  identity and existing queued source lifecycle.
- Preserve maintained exec custody, including `restartChannelSource`,
  `getPendingExecContinuations`, `adoptProgressDraft`, continuation receipts,
  batch source provenance and async session reads. Pair verification covers
  the new completion batching together with fresh routed Mattermost
  progress/final post identity and hosted question ownership.

## Standalone verification

- The downloaded SDK tarball matched registry and lockfile SHA-512 integrity
  `sha512-2PIeN4XoEa9xzHh+mg2XX54uxaLUzpnbSysDePqxVC1Cipr+T3/lRWMNNlmlQDjZEhKHbHtrU7l3NBMo4i6CVQ==`.
- The focused suite passed 437 tests in 18 files. The full standalone suite
  passed 2,008 tests in 131 files. The companion webapp passed its 37 tests
  and typecheck.
- The runtime build verified 284 named SDK exports across 88 public
  subpaths. Comparing standalone `tsc --noEmit` with 12.6 produced the same
  74 existing diagnostics. Remaining calls to `getSessionEntry` and
  `patchSessionEntry` emit SDK warnings that schedule removal for the first
  January 2027 stable release.
- `.artifacts/releases/adapt-2026.12.7/openclaw-mattermost-custom-2026.12.7.tgz`
  contains 39 files that byte-match the local inputs and build outputs.
  SHA-256 is
  `7a27b88accb9a9fb6314a128fc135d85f06f43d1ac728cea70e04987bca62549`.
