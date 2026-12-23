# OpenClaw 2026.12.18 upstream review

The downstream base is `7dd2e63efe11112baa511138369e4f618919f309`.
The official comparison runs from `db01929db97d6f868691ec17d4c3dd99125ca9da`
to `1cb84450d50ab14ed2bc8cdb3833eebf3a4d0da9`. The latter matches the peeled
`v2026.12.18` tag (`6bf33e45c75557baa25a9bad7c630b67c8bd0728`) and the published
SDK build stamp. Registry and lockfile integrity match at
`sha512-owbcqPP3Elnyk5Uj/aMMAKTKTv/LTa/18nzYGK5/JkrGpfICEGf4s/nQ2rUNOLBR1TnZj4I3izrLtJ63A4gOeA==`.

## Mattermost

- The queue receives a cancellable reader for a single non-command DM through
  the existing adoption lifecycle. The reader checks the original post ID,
  sender, channel, thread, type, deletion state and ordered attachment IDs.
  A failed lookup or changed identity yields no replacement text.
- The durable mutation handler also updates pending group history. Only live,
  single plain-text posts with a matching sender, channel, root and revision
  qualify. The queue can retain these rows until its abort signal fires.
  Recovered history and batched messages keep their original snapshots.
- UI hints use the dedicated `channel-config-ui-hints` SDK export.
- The upstream conditional plan callback serves a streaming draft. The custom
  callback owns a durable task card even with previews off. Its lifecycle and
  optional private pending-exec receipt lookup remain independent of streaming.

## Other channels

Telegram DM corrections share the queue contract above. Slack thread roots
and Discord or WhatsApp quotes use their own source references. Mattermost
hydrates its thread and permalink context separately from the sender's text.
Telegram and Feishu forward metadata has no equivalent in the current
Mattermost post parser. Approval text already comes from the SDK approval
payload builder. Discord sticker routing and WhatsApp socket retries depend
on transport-specific APIs. Mattermost keeps its existing thread-aware HTTP
attachment batching and partial delivery receipts.
