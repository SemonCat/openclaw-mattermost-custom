# OpenClaw 2026.12.8 upstream review

Compared official `v2026.12.7` (`717efdcffbbea0a66b5c6113889e1d0562550e3c`)
with `v2026.12.8` (`d62c5728597f6dd708ac856b25befb3f62b1fca1`) from the
downstream baseline `23174cb8213`. The bundled Mattermost diff updates only
`extensions/mattermost/package.json`. The standalone package, minimum host,
plugin API and build stamp advance to 2026.12.8. The installed npm SDK reports
the peeled tag commit, retains the 376-entry npm export map, and requires
Node `>=24.16.0 <25 || >=26.1.0`. The lockfile and registry agree on SDK
integrity `sha512-2UpieT7ZfK0gd+hOV25iZeLU1m2+UN0DR0CZyZx28GfTdMK0Wel8326LGniwFp7bao5O+y1xQDCf6570oEB6EA==`.

## Channel review

| Official change | Mattermost decision |
| --- | --- |
| Slack first reply after an acknowledgement (`66ecb59b0b9`) | Slack propagates consumption of its first-reply slot and drops an implicit payload reference in that mode. Mattermost chooses its native `root_id` when it prepares the inbound route and keeps that route across task cards, previews and final delivery. Its message-tool adapter already distinguishes a new root from an existing thread and reads `hasRepliedRef` for implicit first-reply selection. Copying the Slack rule would change the Mattermost turn's selected thread. The separate Slack queued first-reply patch is reverted in the final tag (`e0d4be2b3d0`). |
| Slack interactive channel users (`72fffe0cd52`) | Slack adds an owner check when a channel has its own `users` list. Mattermost's `groupAllowFrom` sender policy goes through stable ingress for posts, slash commands and durable button callbacks. Mattermost groups supply scoped settings and tool policy by room ID. The signed controls retain their sender, account and route checks. |
| iMessage background-task announcements (`7bbae393175`) | iMessage resolves native message GUIDs and chat resources for persistent announcements. Mattermost already takes a channel and post root through its outbound adapter. Keep the existing thread route and delivery receipt. |
| Discord voice worker (`03c2b867576`) and Matrix CLI-send fix | Discord's worker moves voice processing off the Gateway. The Matrix change is reverted in the shipped tag (`c05876daa1c`). Neither affects Mattermost transport. |
| Core stream retention (`76dd26ead62`) and HTTP callback routing (`e9cfb0bb003`) | Keep the host fixes at their owning boundaries. Mattermost receives the projected reply text through the SDK and retains its REST/companion post identities. Callback paths remain registered with the existing Mattermost verification. |
| Stale main-session automation results (`8d30474a79e`, `3e77ff9823d`), background-command wake tools (`d4a8ead85ce`) and exec cleanup (`00ddd600027`) | Core decides whether a scheduled result is still current, which tools a resumed agent receives, and when background commands settle. Mattermost retains the native post-ID filter for synthetic schedule sources and consumes the host's delivery and continuation outcomes. Reconcile these upstream Core changes with the maintained session-event and exec handoff behavior. |

There is no downstream runtime change in this adaptation. The 12.7 source
retains durable ingress and reconnect replay, signed callbacks, requester-bound
forms, planless exec **Work details**, and the task-card/result identity handoff.

## Core pairing

- Preserve public hosted `questionGatewayRuntime.resolveOption` v2 and the
  optional `resolveAnswers` and `resolveSecret` v2 extensions from the maintained
  host. They receive the verified Mattermost channel/account/sender and enforce
  the original question's ownership policy. Whole-form submission passes a plain
  answers map and the live `authorize` check. Stock npm 12.8 still lacks the
  two optional hooks, so native multi-form and credential controls fall back
  to the original question link.
- Preserve admission for the exact managed `mattermost-custom` payload and
  runtime fingerprint, bound post/slash/button identity, native `/fork`,
  current-conversation file authorization and source-bound queued lifecycle.
- Retain `restartChannelSource`, `getPendingExecContinuations`,
  `adoptProgressDraft`, separate completion receipts or batches, prepared run
  identity and async session reads. Keep the shared threading override that
  treats an explicitly undefined `currentMessageId` as no implicit reply ID.

The standalone verification covers the stock SDK and mocked hosted contracts.
Managed ingress, hosted question ownership and a fresh Mattermost turn's
progress/final post identities still require verification with the paired Core.

## Standalone verification

- Focused Vitest passed 593 tests in 19 files. The final standalone run passed
  2,008 tests in 131 files. The first full run observed two unexpected `/`
  requests in the unknown-send reconciliation loopback test. The 7-case
  file passed two focused reruns and the final full run with the original
  assertions. The extra requests did not recur and their source is unconfirmed.
- Companion web passed 37 tests and typecheck. The build checked 284 named
  exports across 88 public SDK subpaths using the exact 12.8 dependency.
- `.artifacts/releases/adapt-2026.12.8/openclaw-mattermost-custom-2026.12.8.tgz`
  contains 39 files verified byte-for-byte. SHA-256 is
  `fd2cd44bff3b9888b38076cd1c90128a2d994339f37db5b176d388db8c8e51af`.
