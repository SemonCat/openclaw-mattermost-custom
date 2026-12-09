# Mattermost WebSocket reconnect recovery

During one account monitor's lifetime, the plugin asks Mattermost to replay
retained WebSocket events after a disconnect. Replayed posts, edits, and
deletions use the same durable ingress queue and current authorization as live
events. The queue deduplicates posts by post ID and mutations by revision
within its existing retention window.

## Replay protocol

The source check used Mattermost `v12.0.0` at
`1f5e0e9ba40da7ba0741659346e0a385a623d6a4`. The six implementation files linked
below are byte-identical in `v12.0.1` at
`987e57120dca630dadbcd2638064ab66a02bb81e`.

- A fresh stream sends `hello` at `seq: 0` with its `connection_id`. On
  reconnect the client supplies that ID and `sequence_number`, the **next
  expected server event**. Replies with `seq_reply` use a separate request
  sequence and do not advance the event cursor. The server resolves the replay
  request against the account authenticated at HTTP upgrade.
  [Upgrade handler][upgrade], [web client request][client-request],
  [web client cursor][client-cursor]
- The plugin sends the bot token in the reconnect upgrade's `Authorization`
  header. Mattermost ignores the authentication challenge when the upgrade
  already authenticated the connection, so a WebSocket API `ping` confirms
  readiness even when the stream is idle. If a proxy strips the header, the
  regular challenge can authenticate a fresh stream.
  [WebSocket router][router], [ping handler][ping]
- The server can replay from its retained sent-event ring and continue from
  the old connection's active queue. If it cannot reuse the stream or find
  the requested event, it sends a new `hello` at zero. The plugin logs the
  loss of replay and adopts that stream. A forward gap on the same stream
  triggers reconnect from the last safe sequence.
  [Connection and replay queues][conn], [connection hub][hub],
  [web client cursor][client-cursor]

## Persistence and limits

For posts and mutations, the cursor advances only after the existing ingress
receiver has durably accepted the event or rejected it as permanently invalid.
An append failure stops processing later frames and reconnects from the failed
sequence. If the socket closes during a write, the reconnect waits for the
append result. Other sequenced frames count toward the cursor, including
unhandled events. Reaction processing remains best effort.

Mattermost v12.0's sent-event ring holds 128 events, its active queue holds
256 entries, and its hub periodically reaps stale disconnected streams.
Replay depends on retained server state and can fail after a server restart,
server-side eviction, a reconnect to a node without the retained stream, or
when a proxy strips upgrade authentication. The plugin keeps the cursor in
memory. After a Gateway or monitor restart, SQLite still drains work it
already owns. Gaps outside native replay and the spool stay unrecovered.

The isolated tests used a loopback WebSocket fixture and the plugin-owned
SQLite spool. They exercised reconnect from a failed append, a close during
an append, duplicate deliveries, sender denial through the normal access
resolver, mutation routing, a sequence gap, and a replacement stream. The
standalone provider smoke used the checksum-verified Mattermost Team 12.0.1
binary, a temporary PostgreSQL database, and a bot token on loopback. After
the plugin lost its authenticated socket, a message posted through the
Mattermost REST API while disconnected arrived exactly once on the resumed
WebSocket stream. This did not use the production Gateway or test an outage
longer than the native replay window.

[upgrade]: https://github.com/mattermost/mattermost/blob/1f5e0e9ba40da7ba0741659346e0a385a623d6a4/server/channels/api4/websocket.go#L71-L119
[client-request]: https://github.com/mattermost/mattermost/blob/1f5e0e9ba40da7ba0741659346e0a385a623d6a4/webapp/platform/client/src/websocket.ts#L205-L208
[client-cursor]: https://github.com/mattermost/mattermost/blob/1f5e0e9ba40da7ba0741659346e0a385a623d6a4/webapp/platform/client/src/websocket.ts#L350-L419
[router]: https://github.com/mattermost/mattermost/blob/1f5e0e9ba40da7ba0741659346e0a385a623d6a4/server/channels/app/platform/websocket_router.go#L39-L122
[ping]: https://github.com/mattermost/mattermost/blob/1f5e0e9ba40da7ba0741659346e0a385a623d6a4/server/channels/wsapi/system.go#L11-L23
[conn]: https://github.com/mattermost/mattermost/blob/1f5e0e9ba40da7ba0741659346e0a385a623d6a4/server/channels/app/platform/web_conn.go#L526-L558
[hub]: https://github.com/mattermost/mattermost/blob/1f5e0e9ba40da7ba0741659346e0a385a623d6a4/server/channels/app/platform/web_hub.go#L611-L649
