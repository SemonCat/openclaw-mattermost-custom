# OpenClaw 2026.12.17 upstream review

The downstream base is `bff8677301333d9d3b282a052db5500ef5c39044`.
The official comparison runs from `012a4574c4f1eb233ebdcdf75fc0b4fcd9786c76`
to `db01929db97d6f868691ec17d4c3dd99125ca9da`. The latter matches both the
peeled `v2026.12.17` tag (`152152455d5f0292bded0aea49c245309e572be1`) and
`dist/build-info.json` in the published SDK. The registry and npm lock agree on
`sha512-UnEfFQuaYms7DV8h7JqOp11KeHwE+UB/4SQ9OhVjkpTs9ENOcRTYL5CMfA9urCJ8zCv7ymj174O63U52RzyXJg==`.

## Mattermost

The [release notes](https://docs.openclaw.ai/releases/2026.12.17) and the
bundled channel cover two changes.

- Peer listings page through each team accessible to the selected bot and
  deduplicate member IDs before profile lookup. Search sends the normalized
  term to each team and keeps the first result for each user. Both paths skip
  a team's 403 or 404 response, exclude the bot and apply the caller's limit
  after combining results. Other failures follow the directory error path.
- `onchar` chat carries `CommandInterpretationSuppressed` into the SDK context.
  The inbound tests exercise an authorized sender with `! hello team` and
  `?? /reset`, plus an explicit `/reset` overlapping a configured prefix and
  `/bash help` following a mention.

## Other channels

- IRC and Teams respect disabled accounts. The shared Mattermost send context
  now checks the resolved account before target lookup or posting. Local HTTP
  tests cover both a disabled channel and a disabled named account.
- Slack's direct user fallback depends on Slack's API scopes. Mattermost
  resolves a DM channel before posting. Tlon's reply identity change is already
  covered by Mattermost receipts carrying channel and thread IDs.
- WhatsApp can defer dispatch until its sending socket reconnects. Mattermost
  posts over HTTP and tracks partial delivery and reconciliation independently
  of the inbound WebSocket.
- Feishu resolves parent conversation policies using its own group ID syntax.
  Mattermost supplies its native channel and thread route to the host policy
  pipeline. Matrix's decryption retry, Discord's audio output timing, Signal's
  SSE framing and iMessage's local attachment staging depend on those transports.
