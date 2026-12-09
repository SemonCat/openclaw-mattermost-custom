# OpenClaw 2026.12.5 upstream review

Compared the official `v2026.12.4` (`ba32dcf00fb71074f3e8bac94d14c1cb009430a0`)
and `v2026.12.5` (`7dea2a3e6a26f18ffb892546843155b42ca26fb5`) tags from
downstream baseline `1fa52b0e74d1171cc5183bb8eb90c24ce5fb6378`. The bundled
Mattermost delta is confined to `extensions/mattermost/package.json`. The
standalone package, minimum host, plugin API and build stamp advance to
2026.12.5. The published `openclaw@2026.12.5` export map matches 12.4, and the
Node range remains `>=24.16.0 <25 || >=26.1.0`.

The installed npm package's `dist/build-info.json` names the exact 12.5 tag
commit. The registry provenance records the `release-publish` workflow ref
at `ec99bb10f141`, and its subject SHA-512 matches the SDK integrity in the
lockfile.

## Downstream 12.4 patch

| Decision | What carries forward |
| --- | --- |
| Keep | Durable button revalidation, the current ingress command-access decision, the explicit empty command body, callback data in `BodyForAgent`, and the regression for both command-access decisions. Keep the bound post and slash ingress handoffs, callback fallback paths and custom control handlers. |
| Keep | The 12.3 carry-forward set, including native thread bindings, task card/result ordering and continuation, reactions, model controls and recovery. The standalone test boundary and plugin/channel identity stay in place. |
| Drop | Superseded 12.4 package and lockfile pins, minimum host/API and build stamp, and the old identity test expectations. The 12.4 review remains the historical record. |
| Merge | Apply the official 12.5 package contracts and adapt Telegram's native-message-ID projection using Mattermost's own identifier syntax. No 12.4 runtime patch is superseded by the official Mattermost diff. |

## Channel changes

| Official change | Mattermost decision |
| --- | --- |
| Telegram scheduled reply source (`39d7b794c1c`) | Port at the threading tool context boundary. Both adapters project `CurrentMessageId` from the shared host context, and Mattermost would otherwise pass the inherited synthetic ID as a post root. Accept a native 26-character alphanumeric post ID and return an own `currentMessageId: undefined` for other values. The host then skips the generic message-ID fallback. Keep explicit reply targets, the native ambient thread root and the existing reply-mode selection. |
| Slack system events and slash routing (`90991cf4419`) | Slack applies its binding-config normalization at both entry points. Mattermost already looks up the native room/sender and team in `resolveAgentRoute` for events and slash dispatch. Slack workspace-qualified binding keys have no Mattermost equivalent. |
| Discord thread destinations (`ec63a471fde`) | Keep the shared outbound argument normalization and destination-policy changes in Core. A Discord thread uses its own API destination. Mattermost delivers to the room with a separate post root and already matches tool context against the room target. Skip Discord's thread-as-destination adapter change. |
| Discord guild slash tool policy (`75e0476bfa2`) | The Discord command context adds the guild-channel slug to select policy. Mattermost post and slash contexts already carry the stable `NativeChannelId`, and the shared policy tree selects Mattermost groups by that ID. Keep the existing policy key. |
| Feishu scoped group routing and document comment command authorship (`2c43675922a`, `059b75e0cad`) | Mattermost resolves the parent room route first, then applies the native thread session and any explicit runtime binding. The post and verified slash command bodies come from the triggering sender. Durable button callback values stay in agent prose. Skip Feishu's synthetic group-peer fallback and document-comment-specific author lookup. |
| WhatsApp queued sender changes and group media gating (`df6afb0fa64`, `f7efe2aa2b1`) | Mattermost's drain/debounce passes the post to the handler for admission, and the handler pins current host config and resolves sender access before attachment download. Account policy edits use account-scoped monitor reload. Mattermost `groups` selects scoped settings and tools and does not act as WhatsApp's separate room allowlist. Skip the WhatsApp normalizer reload and group registry check. |
| WhatsApp action destinations and agent reaction approvals (`8224e84ef4b`, `ce90b4819a7`) | Mattermost owns its native target normalization and read/mutation scope, with no `chatJid` destination alias. Approval resolution uses authorized native interactions. Mattermost reactions feed their own event path. Skip both transport-specific changes. |
| Google Chat approval origin (`5da2b48430e`) | Google Chat intentionally persists space-level routes and compares them with live threaded routes. Mattermost records its native thread with the source route, and the approval resolver keeps the existing live/stored thread comparison and account selection. Skip the space-level comparison change. |
| Matrix unreadable room events (`57686d03af1`) | Matrix handles unreadable events inside ordered room catch-up. Mattermost's durable queue has its own lane lifecycle and bounded retries, with channel-validated post and thread-history reads. Skip the Matrix-specific catch-up change. |
| Buzz replay and queue pressure (`e9427b7dd62`) | Buzz has its own room-membership replay and event queue. Mattermost has separate durable ingress, debounce and settlement contracts. Skip Buzz replay dispatch. |
| Voice Call invocation and classic session policy (`38482dd0faa`, `4c10b9b36c8`, `090173d30c2`) | Voice Call session selection and permission propagation belong to that transport and the Gateway session-method policy. Mattermost reuses the shared ingress and reply paths. |
| Validation-only changes (`bd3be1bd095`, `ab1afa115ec`, `dd74aaa03d8`, `e4ab52ff9eb`) | Telegram voice-note timing, Slack auth fixtures, Google Chat transport fixtures and the Feishu Doctor upgrade-survivor harness have no standalone equivalent. Excluding package metadata, the remaining extension diffs concern the Codex launcher, Google Code Mode, MCP Relay and Workboard. |

## Core handoff

- Keep the shared outbound target normalization and cross-context destination
  policy from 12.5, shared channel/sender tool policy, and the new Gateway
  tool readiness and invocation-policy enforcement. Preserve the shared
  threading contract that an adapter's own `currentMessageId: undefined`
  suppresses the generic message-ID fallback.
- Carry forward the 12.4 managed ingress approval from Core `c7526a7c320` for
  the exact installed `mattermost-custom` package integrity and runtime
  fingerprint. Preserve context-bound sender/account/conversation/thread
  evidence for posts, verified slash callbacks and drained interactions, and
  the current-conversation authorization boundary for `download-file`.
- Preserve native `/fork` discovery, `questionGatewayRuntime.resolveSecret`,
  restart-channel recovery, pending exec continuation receipts, yield semantics
  and host usage footers. Keep prepared-run identity, structured error
  observations and queued source-bound lifecycle signals, including
  `queued-source-lifecycle-v1` where advertised. Keep the upstream 12.5
  admitted-turn plugin lease, deferred child result timing and closed
  child-wait behavior in the host.

Standalone checks cover the SDK package and adapter behavior. Managed ingress
trust, protected secret resolution, and fresh inbound lifecycle behavior on the
maintained Gateway require separate live verification.
