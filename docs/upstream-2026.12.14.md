# OpenClaw 2026.12.14 upstream review

Compared `v2026.12.13` (`f3484c090a2a9d18b6ab08360751fb5777898882`) with
`v2026.12.14` (`2b74bd89eaeb454340f892c909d8c50dba9dff15`) from downstream
base `174ad6289649cf90fef94377c0f17003df6edc69`. The GitHub release was
published on December 17, 2026 at 07:45:32 UTC. GitHub verifies annotated
tag `beeba50dfec70768ad760e7bfafbe2b32dc880db`, and the published npm package
records the same peeled commit in `dist/build-info.json`. The SDK declares
377 exports and Node `>=24.16.0 <25 || >=26.1.0`. Its published integrity is
`sha512-C4SOuomOGKb6cZmnQs0a2Vy1mrRu3+EUlpY5tHgnJUcMfwfb89RmeuZsVfAwGp/IgqO3K79tzcCYKQdFhbSbKQ==`.

## Mattermost adaptation

The bundled Mattermost diff updates only package metadata. The standalone
package advances its version, exact SDK pin, peer range, minimum host,
plugin API, and build stamp to 2026.12.14.

The local continuation fix retains the existing direct `progress_card` and
receipt-only completion behavior. An exec input naming an origin can open a
successor only for a card holding a pending receipt for that origin, agent,
and session incarnation. The initial run can discover its receipt when the
wake arrives before initial presentation finishes. An unmatched origin
closes an unbound candidate while leaving a previously admitted exec run
eligible to finish its writes. The private host supplies the optional
`getPendingExecContinuations` event API. The stock 2026.12.14 host can load
the plugin, and leaves named exec wakes unassociated when that API is absent.

A distinct prepared Mattermost run records that the prior card can finish
once pending exec work settles, even if the new run publishes no card.
Successful or skipped receipts end a stranded yielded card as Incomplete,
preserving its checklist. Failed or cancelled receipts preserve their
outcome. A proven successor can still complete the original card, and the
host-adopted draft retains its own custody.

## Cross-channel audit

| Released change | Mattermost boundary |
| --- | --- |
| Discord parent channel tool policy and attachment targets (`0b294832dc7`, `56fd553c9ac`) | Mattermost models replies as posts with `root_id` inside their original channel. It resolves its own mention policy and has no Discord-style thread tool-policy tree. The shared outbound policy now includes `upload-file` in the host's cross-context checks. |
| Telegram media reset retry and route fallback (`3eef0fd3280`, `6b0de3655e6`) | Telegram's Bot API lookup and multi-route downloader own those changes. Mattermost uses one configured server, the shared guarded media reader, header and idle deadlines, and per-file metadata fallback. It supplies no alternate download routes. |
| Telegram edited queued messages (`92e1de4b407`) | The change uses Telegram's ingress supersession and edit events. Mattermost retains its own WebSocket ingress and durable event identity. |
| Teams attachment and Graph token routing (`8bd97ce3d96`, `0b2205c398f`) | The Microsoft cloud and audience rules are provider-specific. Mattermost builds file API URLs from its configured server and uses the shared hostname guard. |
| WhatsApp scheduled media upload settlement (`ef3e98ddf70`) | The new evidence is Baileys-specific. Mattermost already separates its upload from post acceptance and keeps its provider-specific retry and delivery reconciliation. |
| SMS transcript receipts (`ab16563c3cb`) | SMS drops a synthetic thread identifier. Mattermost receipts use the provider's actual thread root when the delivery is threaded. |
| Join introductions, channel shutdown, and backed-up subagent requester (`6d9c71c8257`, `721eeeeb449`, `c8e82d04388`) | The host owns these behaviors. Mattermost has no join-introduction producer and uses the host lifecycle and restart contracts. |
| Throughput fallback, implicit thinking selection, and saved runtime compatibility (`56c9ff3ac38`, `290b3367e09`, `96fa998b81e`, `5c2456805ad`) | The Mattermost picker already delegates available values, runtime and selection validation to the SDK. The upstream behavior executes in the host. |
| Other package and changelog alignment | Slack, Matrix, Signal, IRC, Google Chat, Feishu, LINE, iMessage, Nostr, Zalo and the other reviewed transports have no comparable adapter change in this tag. |

## Verification

The dispatch regressions reproduce both findings on the 12.13 base. They
assert that an unrelated exec does not edit either post and that a card-free
turn still lets the old card settle. The same tests verify multiple yields,
Markdown and a 3-, 4-, then 5-step checklist on the original post, plus a
receipt-only 5/5 completion beside an independent card. The release is
validated with the published host in isolated state. Live Mattermost
verification requires a separate deployment and fresh inbound turn.
