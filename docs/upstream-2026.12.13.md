# OpenClaw 2026.12.13 upstream review

Compared `v2026.12.12` (`7ee53dbe2ecd10dd503a769da5d1395b4fa25e36`) with
`v2026.12.13` (`f3484c090a2a9d18b6ab08360751fb5777898882`) from downstream
base `d5eded36f42174fb20a19b27f0d1ff0356c6fb1e`. The base includes the
scheduled delivery and restart progress-card fixes. GitHub published the
stable release on December 16, 2026 at 09:43:38 UTC and verified the tag
signature. The installed `openclaw@2026.12.13` SDK names the same peeled
commit in `dist/build-info.json`. Its 377 exports require Node
`>=24.16.0 <25 || >=26.1.0`. The npm registry and lockfile agree on
`sha512-VZ68nIhFMUZyaABdaCT4Th8ptJwcQEyoHiirrOnWn/wELty20HLeHTm/yQGm2wZJlxn+fzViNia4yfriLkSkaA==`.

## Mattermost ports

The bundled Mattermost diff advances release metadata. The standalone
package updates its version, exact SDK pin, peer range, minimum host,
plugin API, and build stamp to 2026.12.13.

Core carries `record.updateLastRoute.mainDmOwnerPin` through inbound recording
and reply initialization (`f1bf466ccb6`). Ordinary Mattermost DM turns already
send this pin from the selected account's configured allowlist. Both handlers
now require the list to identify a single native user ID.
Usernames, access groups, and wildcards do not become pinned recipients.
The native slash callback passes the pin when another authorized sender targets
the main DM session. The callback resolves the current account and configuration
on each dispatch attempt. Slash replies go to their command conversation, and
separate thread sessions retain their own routes.

## Cross-channel audit

| Shipped change | Mattermost boundary |
| --- | --- |
| Slack stops inferring the owner from pairing approvals and resolves team-qualified entries (`f1bf466ccb6`, `95f90445421`) | Mattermost derives the owner from the receiving account's configured list and applies its existing identity normalization. Its slash callback now uses the shared Core pin. |
| Core resumes missed Codex tool results and accepts steering in the default workspace (`a090b822471`, `faa30093c2a`) | The downstream progress-card observer continues to use Core's restart source, committed transcript rows, and lifecycle events. These changes execute in the host. |
| Shared named-session automation placement, separated repeated replies, and retained cron history (`47c8e7af645`, `bf3a63aaba9`, `ad78da275cb`) | Mattermost retains its selected-route delivery receipts and sends to the host-supplied destination. Core owns scheduling, reply identity, and retention. |
| Model speed selection and Persistent follow-ups (`8fac4dd9fb0`, `0f3b725f029`, `869237175b0`) | The picker uses published model and route capability resolution and submits the selection to the host for validation. |
| Workboard filters session references through viewer visibility (`0af4d789750`) | The new SDK visibility exports support the Workboard tools. Mattermost keeps its existing sender-bound authorization for native thread and task actions. |
| Telegram polling qualification and channel release metadata | The Telegram change is a release test. The other audited chat transports advance metadata or changelogs. Mattermost uses its own WebSocket and callback ingress. |

## Verification

The native DM regression reproduced the missing pin before the port. After
the port the callback passes the exact pin and reply destination to the
published Core dispatch contract. The configured owner, normalized wildcard,
username, access-group, and threaded DM cases exercise the same boundary.

The release is validated offline with a packed plugin and the published host.
Actual owner reminder routing and fresh Mattermost lifecycle behavior require
paired-host verification after an authorized deployment.
