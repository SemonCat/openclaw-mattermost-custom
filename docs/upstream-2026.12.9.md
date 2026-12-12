# OpenClaw 2026.12.9 upstream review

Compared the shipped trees of `v2026.12.8`
(`d62c5728597f6dd708ac856b25befb3f62b1fca1`) and `v2026.12.9`
(`1ffc7c24dd1d7def70742d88cb6137c91f8f2d39`) from downstream base
`2b592fc5a359cbee8778a6c6c2844d465527e34a`. The 12.9 release history contains
changes already present in the 12.8 tree, so the shipped diff governs the port.

The standalone package, minimum host, plugin API and build stamp advance to
2026.12.9. `openclaw@2026.12.9` retains 376 npm export entries and requires
Node `>=24.16.0 <25 || >=26.1.0`. The SDK's packed and installed build info
identifies the peeled tag. The npm registry, lockfile and tarball bytes agree on
`sha512-ThFIudZz8Br7H8ZG4gXlN0oft2yU/ltVXom3O1zEBnFlI8i+L1TkZrCCDMviwm7UNMzmnkRvJJHW9fCbipj/Rg==`.

## Ports

| Official change | Standalone implementation |
| --- | --- |
| Mattermost conversation-team routing (`c8fdb5ac758`) | Slash dispatch and picker clicks route by the fetched channel's `team_id`. Teamless conversations have no team binding. The verified callback's team still scopes registered slash-command lookup, and `/fork` retains its separate validation. |
| Mattermost session titles (`c948c0b9ded`) | Project the channel display name through `GroupSubject`, falling back to the channel name. Routing still uses the native room ID. |
| Model provider names (`68517e15d3d`) | Render the SDK catalog name in the provider button and model heading. Signed callbacks and model references use the same provider IDs. |
| Account-qualified command owners (`41baedb2f2e`) | Apply the public `resolveCommandOwnerEntries` helper, as Slack, Telegram and Discord do for native exec approvals. Match the resolved Mattermost account, retain stable user ID validation and keep the configured approval precedence. |
| Public `AgentRunTerminalOutcome` and queue settlement | Map `aborted` to `Cancelled` on task cards and clear activity reactions even if a stop reply was delivered. Actual dispatch and delivery failures retain the error reaction. The standard queued settlement callback consumes the same terminal outcome after Core drains delivery. |

The bundled Mattermost prompt-hint change relaxes a test assertion. The
standalone runtime already delegates that hint to the SDK. The existing
reconnect/replay, signed callbacks, requester-bound forms, planless Work details
and task-card/result post handoff remain in the downstream baseline.

## Cross-channel decisions

| Area | Decision |
| --- | --- |
| Slack | Keep the native Mattermost `root_id` across result, preview, and task-card writes. Slack's first-reply-slot bookkeeping, `thread_ts` response adoption, and native stream closeout own Slack-specific message identities. Mattermost already has fan-in for debounced ingress and separate durable progress and result identities. Slack's forwarded quotes and attached images are Slack payload projections. Mattermost reference media comes from authorized native posts. |
| Discord | Auto-created threads have a different native ID from their starter message. Mattermost replies use the root post's ID and carry it through dispatch. Discord's thread creation, delivery limits, component and voice changes stay with Discord. Its hosted question ownership remains a shared Core contract. |
| Telegram | Topic target formatting for scheduled and outbound delivery, callback routing and Mini App ownership use Telegram chat IDs and topics. Keep the Mattermost adapter's existing native post-ID checks for schedule sources. Use the shared approvals selector described above. |
| WhatsApp | The queued history transfer reserves unread entries from a mutable group buffer and can carry them to the next eligible queued turn after overflow. It depends on the channel's own snapshot owner and sender-visibility filter. Mattermost builds context from a bounded turn-local snapshot and native thread backfill, with channel participation and sender checks before projection. No equivalent reservation owner exists here. Phone ID normalization, personal-device setup and ad reply context are WhatsApp-specific. |
| Feishu and shared progress | Feishu's retained final captures a per-message prefix length when editing a single card. Mattermost keeps separate result generations and uses confirmed visible parts for final projection. The updated shared reasoning compositor is supplied by the SDK, and the existing companion renderer handles terminal status and restored snapshots. |
| A2A, Buzz, ClickClack, iMessage, LINE, Signal and QA Channel | Follow the shared migration to `runtime.channel.inbound.buildContext` on trusted Mattermost ingress. Keep the exported fallback builders for paths without hosted ingress evidence. A2A's advertised HTTPS origin and QA Channel's media batch path have their own transport contracts. |
| Teams, Nextcloud Talk, TLON, X, Zalo and Zalouser | The shipped changes cover Teams activity and callback handling, Nextcloud configured-account detection, TLON formatting, X identity and notice formatting, Zalo's polling queue and direct Stop, and Zalouser's group address and policy keys. Mattermost keeps its provider-verified callbacks, WebSocket replay queue, native conversation IDs and shared terminal outcome. |
| Matrix and remaining channel packages | Matrix ships changelog and test changes in this comparison. Google Chat, IRC, Nostr, Raft, Reef, SMS, Synology Chat, Team Reports and Twitch ship package or test changes. Shared Core delivery deduplication and source retention stay in the host. Mattermost continues to emit native receipts and handles provider-accepted sends without retrying them into duplicates. |

OpenClaw 12.9 shares tool definitions across a session and applies room,
sender and global policy at the execution gate for each turn. The standalone
policy fixture now uses the public async tool builder and checks successful
calls and explicit refusals in a temporary workspace. Mattermost still
delegates tool policy to the host.

## Core pairing

- Preserve hosted `questionGatewayRuntime.resolveOption` v2 and the maintained
  optional `resolveAnswers` and `resolveSecret` v2 methods. Core checks the
  original question owner against the verified Mattermost channel, account and
  sender. Whole-form submission carries the answers map and live `authorize`
  check. Stock 12.9 lacks the two optional methods, so the regular form and
  secret presentation fall back to the original question link. Separately
  authenticated `mattermost_form` remains bound to its exact requester.
- Keep managed ingress admission scoped to the exact `mattermost-custom`
  payload and its runtime fingerprint. Preserve post, slash and button
  identities, native `/fork`, and current-conversation `download-file`
  authorization. Use the host's `channel.inbound.buildContext` for verified
  ingress and retain its identity evidence in dispatch.
- Retain source-bound mailbox settlement, the public
  `onQueuedFollowupSettled(outcome?)` callback and the `aborted` terminal
  outcome. The deployed host follows the standard callback path. The preexisting
  optional `queued-source-lifecycle-v1` branch remains dormant there and
  requires no host capability change.
- Preserve `restartChannelSource`, `getPendingExecContinuations`,
  `adoptProgressDraft`, distinct completion receipts or batches, prepared run
  identity, async session reads and the explicit-undefined `currentMessageId`
  override for message-tool threading.

Standalone verification exercises the published SDK and mocked hosted
contracts. Paired-host managed ingress, live question ownership, and durable
progress/final post ordering require a fresh Mattermost turn after installation
of that host and artifact.

## Standalone verification

- Focused coverage includes native model/slash routing, room titles, approvals,
  task-card completion, and reaction settlement. One existing model-picker
  case timed out during the broader run. Its full 14-case file passed a focused
  rerun with the original timeout.
- During the first full attempt, `channel.test.ts` stopped at setup after
  60,159 ms with 90 cases skipped. `grouped-send.test.ts` reported 39 failures
  while cases reached the 10-second limit, and the large-envelope WebSocket
  case failed at 10,762 ms. The run was interrupted after these failures.
  The five affected suites, including the model-picker and slash-config
  suites, passed all 179 tests at the original limits after host load eased.
- A full run at lower parallelism reached 2,017 of 2,018 tests before the
  tool-policy fixture migration. The revised fixture passed 17 tests at the
  original limits and continues to verify room, sender and global deny.
- The final unmodified `vitest run` passed all 2,018 tests in 131 files.
- Companion web passed 37 tests and typecheck on Node `26.12.1`.
- The SDK build and prepack build verified 285 named exports across 88 public
  subpaths for 12 runtime entries.
- `npm pack --omit=dev` produced
  `.artifacts/releases/adapt-2026.12.9/openclaw-mattermost-custom-2026.12.9.tgz`.
  All 39 packaged files match the local bytes. The packed manifest matches the
  downstream base and both runtime entry points are present.
  - SHA-256 `3970a277da6b33e7546f26cc916a5f3a3b4919999b9088a43ea8f6a9972a4954`
  - SHA-512 `1661067526337737932453934e6ff51dc0f13942e92d20e7b5cc07b44495e37291ada91e4f5db9260e95a00de076a1e85e898ac79fc16f1739afa807c0248e89`
