# OpenClaw 2026.12.3 upstream review

Compared `v2026.12.1` (`6a27c358fd6ccffdaa274b0760eb99085835b588`) with
`v2026.12.3` (`c690870c055d6fa0c7b421b5e95ed207b2f79704`). The only upstream
Mattermost behavior change in this range is the bound command-ingress refactor
(`d2863d1b2e4285a05d1e363782675b63f5b6eac0`). It reuses existing public SDK
entry points.

| Patch group | Decision |
| --- | --- |
| Package and SDK | Replace the 12.1 package version, exact SDK and lockfile, minimum host, plugin API and build stamp with 12.3. The Node engine, Zod dependency and `mattermost-custom` manifest stay unchanged. |
| Prepared run identity | Keep `reply-runtime` and `onPreparedAgentRunStart`. Use the prepared transcript's session ID only when its agent and session key match the route. |
| Model controls | Keep nullable `resolvedDefault` handling, explicit model pins, and `/channel_model`. The upstream model picker builds an agent command turn, while the downstream picker applies the selection locally and records the command exchange. It remains local. |
| Task-card lifecycle | Keep the late-plan ordering, Incomplete state after tracking is lost, prepared transcript ownership, native restart and exec continuation observation, and card finalization. Upstream's command ingress does not replace these paths. |
| Waiting and final delivery | Keep silent-preview promotion on a matching status with the same post identity, final receipt deduplication, and the commentary option and its strict schema. Keep the 12.1 gate that lets commentary-off turns preview a preamble without opting into a durable preamble recovery. |
| Provider failures | Carry the newer 11.13 working patch. Use only recognized lifecycle `errorObservation` codes, never raw exception details. The host controls which observations it emits. |
| Post and slash ingress | Keep the existing bound post admission. For a verified native slash trigger, pass bound admission to the host context builder even when command processing is disabled. Keep the existing source-thread `/fork` path and reauthorization on session-admission retry. The synthetic trigger path does not claim host sender evidence. |
| Interactive ingress | Bind the authenticated button to its message and dispatch thread at drain time, then reuse that decision through dispatch. Keep HTTP admission, durable replay revalidation, and the special approval, stop and form handlers. Do not serialize host-owned ingress decisions. |
| Standalone tests | Keep the published-SDK test boundary and the 12.1 silent-send fixture fix. Do not copy monorepo-only helpers or test infrastructure. |

The published SDK is sufficient to build and pack. The full maintained behavior
also needs the Core overlay for managed ingress for `mattermost-custom`,
restart-channel and pending exec continuation events, yield and usage-footer
handling, native `/fork` discovery, secret question resolution, and
current-conversation authorization for `download-file`. The standalone tests
do not prove those contracts on a running Gateway. Managed ingress approval
remains specific to the installed package integrity and runtime fingerprint.
