# OpenClaw 2026.12.11 upstream review

The standalone base is `66e384750fc700adde7b495a875fcb33dc450574`.
The published SDK's `dist/build-info.json` identifies the same commit as
`v2026.12.11` (`15f856ab7c63f5817ca790b51c387292725127cb`).

Between `v2026.12.10` and `v2026.12.11`, the only change under
`extensions/mattermost` is the package metadata. The standalone package
advances its version, SDK pin, peer range, minimum host, plugin API and
build stamp together. The plugin ID remains `mattermost-custom` and the
channel ID remains `mattermost`.

The change to `agent-harness-runtime` documents exec review behavior.
The entry point still exports `projectProgressCardChannelUpdate` for task
card continuation and `projectAgentToolActivity` for inbound event tests.
The standalone build checks runtime imports against the published SDK.

## Cross-channel review

Slack and Discord (`d71c490205c`) reserve skill shortcuts when preparing a
shared native menu. If two agents map `/code_review` to different skills,
the SDK omits that shortcut from the shared menu. Mattermost now supplies
the collected names to `mergeNativeCommandSpecs` so a plugin cannot take
the omitted shortcut, even with different capitalization. Core and skill
entries keep precedence. Mattermost still applies its own trigger limits,
`oc_` fallback and per-team registration rules after the merge.

| Other change | Mattermost decision |
| --- | --- |
| Slack DM final after acknowledgment (`20340d95514`) | `resolveMattermostReplyRootId` already keeps flat DMs flat and preserves an inbound thread root. A preview does not supply a new root. |
| Discord detach and rebind (`8a0f4ee2b27`) | `monitor-event-plan.ts` resolves bindings through the host. There is no Discord-style local persistence manager to migrate. |
| Discord, Feishu, Telegram and WhatsApp audio scope (`dd094044fa7`) | The plugin has no separate transcription preflight. It supplies provider, surface, chat type and session key to the host in the inbound context. |
| WhatsApp group sender fallback (`b1753eb3566`) | `monitor-posts.ts` already uses the native user ID from the post or broadcast. No phone mapping is required. |
| Matrix and voice-call | The Matrix change is a changelog entry. The voice-call fix concerns Tailscale route cleanup, which this plugin does not own. |

## Core pairing

OpenClaw 2026.12.11 forwards `adoptProgressDraft` through
`toCoreManagedDeliveryInfo`. The private host uses that upstream handoff.
`monitor-turn.ts` can retain the waiting reply's draft for task card updates.

## Standalone verification

- The new regression reproduced a plugin claiming `/code_review` before
  the port. All 49 focused command tests passed after the change.
- On Node 26.12.1, the configured standalone suite passed all 2,031 tests
  in 131 files with its default worker limit. The existing `getSessionEntry`
  and `patchSessionEntry` deprecation warnings remain.
- `tsc --noEmit` reports the same 74 diagnostics as the 2026.12.10 checkout
  with its matching published SDK after normalizing checkout paths.
- The build verified 286 named SDK exports across 89 subpaths. All 39
  archived files matched the checkout. The extracted runtime identified
  `mattermost-custom`, and the setup entry loaded the `mattermost` channel
  and its secrets contract.
- `openclaw-mattermost-custom-2026.12.11.tgz` has SHA-256
  `4d392b24d8e456a46532caf76d4739806b0443085de4be60c11c199676b707f7`.
