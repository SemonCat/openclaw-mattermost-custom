# OpenClaw 2026.12.12 upstream review

Compared the shipped tags `v2026.12.11`
(`15f856ab7c63f5817ca790b51c387292725127cb`) and `v2026.12.12`
(`7ee53dbe2ecd10dd503a769da5d1395b4fa25e36`) from downstream base
`f07cd8e7a3c3553c5fb73cf9ea6824ea14830d6c`. GitHub published the stable release on
December 15, 2026 at 13:08:53 UTC and reports the tag signature as verified.
The packed and installed npm SDK identify the same peeled commit in
`dist/build-info.json`. `openclaw@2026.12.12` has
377 export entries and requires Node `>=24.16.0 <25 || >=26.1.0`. The npm
registry, tarball and lockfile agree on
`sha512-fpkRbk1bUZhC4sZEOLn6um01Jvrp7rylwTLWS2FPFmOY6cV+R/uwB1r0AmwCgSS7sVGDoNJebOZheTJXJG4Qfg==`.

## Mattermost ports

- The bundled Mattermost diff updates package metadata and the `/stop`
  regression. The standalone plugin advances its version, exact SDK pin,
  peer range, minimum host, plugin API and build stamp to 2026.12.12.
- The shared command recognizer now treats plain `stop` and `abort` as chat
  (`2bb9dc23ecc`). Mattermost already delegates command recognition and
  authorization to the host. The WebSocket regression uses the published
  recognizers and checks that an authorized unmentioned `/stop` works while
  unmentioned plain stop words stay on the normal group mention path.
- The shared draft loop allows newer work after a failed edit (`5f2171d4af5`).
  Mattermost now consumes a failed edit against a known post without advancing
  its confirmed text. A newer preview can update that same post. A failed
  create still stops the preview to avoid duplicate posts. Provider-accepted
  delivery errors retain their terminal behavior, including handoff and
  boundary failures. The new regression queues a second update while the
  first edit is in flight and checks the actual Mattermost request sequence.

## Cross-channel audit

| Shipped change | Mattermost boundary |
| --- | --- |
| Selective group participation (`a209782ad19`) | Core assesses eligible unmentioned turns using the configured Decision model. Mattermost already forwards room type, mention facts and the authorized conversation through the host inbound context. Room and thread admission stay in the adapter. |
| Matrix and Teams room tool policies (`d0896a2b66b`) | Their ports carry a room policy resolved inside each transport. Mattermost already uses the shared host group policy and passes the native channel and sender to the host. |
| Twitch and ClickClack open-access audit (`422ff196049`) | Mattermost already publishes its DM and group-policy warnings through `createRestrictSendersChannelSecurity`. ClickClack's nested thread target and access settings belong to its transport. |
| Telegram ingress retries, polling, preview throttling, file limits and forum topics | Mattermost uses durable WebSocket and HTTP callback ingress, native post roots, and its own attachment limits. Its preview consumes the shared draft loop update described above. |
| Discord missing attachments (`7bfaa5d08d2`) and slash upload limits | Discord can send text with a missing-file notice. Mattermost preflights each attachment group and reports partial delivery after earlier posts were accepted. Changing first-batch failure behavior needs a Mattermost-specific delivery policy. The existing 6+6 ordered split remains covered. |
| Slack Agent View, thread history de-duplication, reply media and final placement | Mattermost uses native `root_id`, an authorized thread-history projection and confirmed post identities. Slack's Agent View cursors and first-reply slots are transport-specific. |
| Discord and Slack audio preflight, Feishu pairing, voice and streaming cards | Mattermost uses host media policy and its own pairing and companion delivery. Task-card progress handoff still delegates `adoptProgressDraft` to the published SDK and the paired host. |
| WhatsApp group edits, sender/contact fallback and media metadata | WhatsApp mutates its group buffer and resolves phone identities. Mattermost uses provider post/user IDs and its existing post-mutation admission policy. |
| LINE hosted files, Teams charts and consent, Matrix crypto, TLON owner queues, A2A pause recovery, Google Chat labeled links, iMessage setup, and Nostr profile UI | These use channel-specific payloads, lifecycle or setup surfaces. Mattermost keeps its existing attachment, routing and authorization implementations. |
| Shared scheduled-action ownership and legacy WebSocket keepalive | Scheduled writes still revalidate through the host. The SDK keeps the existing legacy keepalive adapter contract and supplies its compatibility fix. |

## Verification

- The preview regression failed before the port and passed after it. The
  focused gate passed 200 tests in six files.
- The initial full run under sustained host load timed out in existing
  standalone fixtures. All 30 tests in the three affected suites subsequently
  passed with one worker and the original timeouts. The serial full-run log is
  under `.artifacts/releases/adapt-2026.12.12/test-full-serial.log`.
- `tsc --noEmit` exits 2 on both releases. After normalizing source line
  numbers and the checkout path, both runs report the same 74 diagnostics.
- Build and prepack verified 286 named SDK exports across 89 subpaths.
  All 39 packed files match the checkout's build output and package files.
  Both extracted entry points loaded against the exact published SDK.
- The packed `openclaw-mattermost-custom-2026.12.12.tgz` has SHA-256
  `d7f86d8f2c09295aa9bc64b17bc956faf696779eda325e7c6092f305f0ceedb3`.
- Standalone tests exercise the published SDK. Live preview recovery, Core
  Decision-model participation and Mattermost post ordering still require
  a paired-host test with a fresh inbound turn after authorized deployment.
