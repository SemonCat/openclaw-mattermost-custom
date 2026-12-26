# OpenClaw 2026.12.21 upstream review

The downstream base is `d75257f6eade24ab5884ae6ee82091d87a1de8f8`, including
the December 25 question menus and custom answers. The official comparison
runs from `1cb84450d50ab14ed2bc8cdb3833eebf3a4d0da9` to
`65b513ad40242d1357f02104f3d2a30d1681f6d6`. The latter matches the peeled
`v2026.12.21` tag and the published SDK build stamp. The npm registry and
lockfile agree on
`sha512-+Yx0FFD8/CSCXBvWAU6N4GCFBD1w7L0tQYNkcWv0u7vsW2CzVFXrcsRVI7HdeLxSYA4rhm/M/apg41J0r+bCjQ==`.

## Mattermost

- The configured target resolver checks explicit channel and group IDs
  against the channel endpoint. Private channels and group DMs resolve to
  group sessions with a channel wire address. Public channels, disabled
  accounts and unavailable lookups defer to normal routing. Explicit room
  lookups have a separate cache from bare IDs. The host owns remembered
  thread selection and account matching.
- Directory searches match full printed and bare IDs exactly. Channel names
  and display names still support substring search.
- The setup wizard links to the channel guide. The package uses the upstream
  512-pixel icon. The local timeout test already checks the final fetch count.
- The private host supplies pending exec receipts and verifies managed
  channel ingress. A replacement package needs its own archive integrity and
  selected runtime fingerprint. The plugin cannot approve its own identity.

## Other channels

The shared ingress SDK propagates pairing-store read failures for inbound
DMs. Mattermost already passes its scoped pairing reader to that API.
Discord's native plugin command path differs from Mattermost's inbound
slash dispatch. Slack's thread opener and quoted DM edits use provider
message records. Mattermost reads queued post corrections by post ID.
Telegram's rejected album items and button-only draft edits use Bot API
operations. Mattermost keeps its ordered upload batches, partial delivery
receipts and independently managed question controls. Feishu Bitable events
and WhatsApp hidden identifiers have no Mattermost counterpart.
