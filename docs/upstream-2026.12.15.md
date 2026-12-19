# OpenClaw 2026.12.15 upstream review

The downstream base is `eb27e6e7f75807445e71ed8a342b1334c9be8742`.
The official comparison runs from `v2026.12.14` (`2b74bd89eaeb454340f892c909d8c50dba9dff15`)
to `v2026.12.15` (`5a832c27afe8ceb5d5b6b5c215d6f2199bf7d7a8`).
GitHub verified annotated tag `8afe98adcff4570041e95445fe69b608381fa5df`
and published the stable release on December 18, 2026 at 08:53:34 UTC.
The exact npm SDK's `dist/build-info.json` matches the peeled commit.
The registry and lockfile record
`sha512-8e/vK3xsGpHcLPp8Z8uU9LnukZPRVeAIt1qoe981jOQTRpbB/jp3/qm+9I6w6aqA8J5XcmuM3aidCrpjBPxAEA==`.

## Mattermost

- `816fb778078` adds selective history cleanup. The handler filters the turn
  by batch IDs, timestamp and history limit, then captures matching recordings
  from the live SDK window before dispatch. The host uses those identities
  when the turn settles. An empty capture preserves messages arriving after
  an empty selection. The regression uses the post handler and SDK cleanup
  to verify that a future-dated post and a later arrival reach the next
  mention while the earlier selected post is consumed.
- `5e61e4753d6` updates the DM retry tests for shared full jitter. With a
  100 ms initial delay and a 1000 ms cap, the first retry waits 100 ms and
  the second waits 100–200 ms. Fake timers check the actual fetch calls
  against the reported delays. The adapter already uses the SDK retry helper.
- `1c478b668cb` uses explicit `/stop` in the inbound test. The downstream
  suite also checks that ordinary `abort` and `stop` messages stay pending.
- `c290515bf03` changes upstream test database cleanup. The standalone gate
  excludes the ingress fixture that depends on monorepo test helpers.
  The two comment-removal commits carry no runtime behavior.

## Other channels

| Changes reviewed | Mattermost behavior |
| --- | --- |
| Discord, LINE, iMessage and WhatsApp pending edits (`b20dbb11469`, `d466b3d81b0`, `b9ec8ccb2d4`, `52903e8301c`) | The shared capture contract applies here. Mattermost routes edits and deletions as durable source notices. Rewriting queued bodies would change that separate policy. |
| Slack thread participation and media bounds (`85a37aafe9e`, `f5b14473503`) | Participation follows delivery. The file reader checks metadata size before downloading and enforces the byte limit while reading. |
| Discord retry floors and WhatsApp media deadlines (`6f31cd37713`, `f79012f682a`) | The REST client handles Mattermost retry headers within its request budget. Media reads use the configured limits and abort signal. |
| Telegram progress and Slack streaming (`a8af52db714`, `80db27a9a50`, `d5ff609a661`) | The adapter gates tool updates through the SDK preview setting and owns silent previews, task cards and final post identities. |
| Discord, Slack and Google Chat approval rendering (`731a0c8d292`, `a19482a5ced`) | Mattermost passes the command to the shared exec approval payload builder. Provider block and card limits belong to those renderers. |
| Feishu card routing, Matrix cancellation and Telegram topic edits (`fae9d4a7b86`, `af9d5f95251`, `a2a6292454a`) | The affected APIs are provider-specific. Mattermost uses signed callbacks, its WebSocket monitor and native thread roots. |
