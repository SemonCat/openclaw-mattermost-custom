# OpenClaw 2026.12.4 upstream review

Compared upstream `v2026.12.3` (`c690870c055d6fa0c7b421b5e95ed207b2f79704`)
with `v2026.12.4` (`ba32dcf00fb71074f3e8bac94d14c1cb009430a0`) from downstream
baseline `822c7f9cfa20923f478a37f17c2287270966ebc1`. The standalone package,
minimum host, plugin API and build stamp move to 12.4. The development SDK is
pinned to `openclaw@2026.12.4`. The SDK export map and Node engine range are
unchanged.

| Upstream change | Mattermost decision |
| --- | --- |
| Bundled Mattermost button continuation (`a2d700bc28d`) | Port the command-access decision and empty command text. This supersedes the hardcoded `false` for bound callbacks. The durable drain still revalidates the live control and binds the click once. Dispatch uses that decision, while callback data stays in the agent-facing prose. The downstream authorization fallback, signed controls, menus, and special handlers retain their own paths. |
| Host ingress context construction (`fe5887e004b`) | The host now supplies sender, conversation, route and message facts from the admission binding for trusted registrations. The downstream post, verified slash and durable callback paths already pass their bound decision via `core.channel.inbound.buildContext`. Keep that handoff and let the host own evidence and participant binding. |
| Slack replies to compact progress (`6cd065dd597`) | Slack retains a live top-level draft when a human replies to it and routes that reply into the draft's running session. Mattermost already keeps posts inside an existing native thread. Matching Slack in flat mode would change Mattermost's independent-thread routing for new reply roots. There is no tracked Mattermost regression calling for that change here. |
| Slack cancelled thread-starter lookup (`996146cdf4f`) | Slack retires a cancelled shared-cache wait so a retry can start a fresh lookup. Mattermost history recovery uses its own per-session state and a request signal and deadline, with existing tests for cancellation and stale history publication. The Slack cache change has no caller in that path. |
| Discord thread-bound controls (`8957f5cd22d`) | The downstream event plan already resolves public/private native thread bindings before callback admission and uses the same route for the event and dispatch. The native-root and bound-session regression is covered in `monitor-event-plan.test.ts`. Discord's component acknowledgment changes are transport-specific. |
| Discord picker literal model IDs (`b578d686068`) | The downstream picker calls `applySessionModelSelection` with the chosen catalog data. Discord's fix quotes model IDs while assembling slash-command text. |
| Slack qualified channel tool policy and IRC sender policy (`a75850b436e`, `7bfa3bf9ea9`) | Mattermost already uses stable native channel IDs and declares channel and sender policy through its shared config pipeline. Slack's qualified workspace key and IRC's local policy resolver are channel-specific. |
| Restart requester and child-result custody (`4633eca876b`, `0d4aee5de93`, `51d5ba32a5d`), batched sends and tool allowance (`bada200b0a8`, `3bcfa440e8c`) | Core owns restart authority, queued chat redelivery, child result replay, terminal send classification, and tool allowance. Mattermost continues to observe the public lifecycle and to own native delivery, reactions and durable card rendering, including late-plan ordering. |

## Host dependencies

The published SDK covers the build and standalone tests. The upstream
registration gate still grants host-owned ingress evidence to bundled plugins
and trusted official installs. The maintained Core overlay must authorize the
exact standalone `mattermost-custom` payload and runtime fingerprint for that
evidence. The published `questionGatewayRuntime` also still lacks
`resolveSecret`. The other maintained overlay contracts carried forward from
the [12.3 review](upstream-2026.12.3.md) are restart-channel and pending exec
continuations, yield and usage-footer handling, native `/fork` discovery, and
current-conversation authorization for `download-file`.

The callback regression exercises the real durable interaction processor and the
published SDK's ingress resolver and context builder. It checks current-control
readback, the exact admitted message/thread binding, both command-access
decisions, and an empty command projection with intact agent text. A live
callback check on the maintained Gateway is a separate deployment step.
