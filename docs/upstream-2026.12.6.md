# OpenClaw 2026.12.6 upstream review

Compared official `v2026.12.5` (`7dea2a3e6a26f18ffb892546843155b42ca26fb5`)
with `v2026.12.6` (`d2bdde99bd3e4ff2907e70c001901982f83492ce`) from downstream
`daa5c1c2d0636751fe2b511fcde50db1975ca9d1`. The package, minimum host, plugin
API and build stamp target 2026.12.6. The exact npm SDK has the same build
commit as the peeled tag and uses `>=24.16.0 <25 || >=26.1.0` for Node.

## Mattermost decisions

| Change | Decision |
| --- | --- |
| Strict question answer ownership (`2e42bcad508`) | Use public `questionGatewayRuntime.resolveOption` v2 for signed native choices. Pass the Mattermost channel, account and verified clicker. Preserve the existing Mattermost access recheck and leave the control pending on denial. |
| Authorized button command (`4bcdd891b41`) and bound commands (`c6cef5a075f`) | Already in the downstream base. Durable drain revalidates the current control and reuses the bound command decision with empty command text and callback values in agent prose. |
| Routable button IDs and lookup recovery coverage (`be5d9a0a44d`, `f2097847277`, `4ccad1d5cd6`) | Keep the existing downstream ID normalization and transient lookup recovery. Remaining Mattermost diffs concern comments, fixtures or package metadata. |
| Ordinary multi-question and multi-select forms | Use optional hosted `resolveAnswers` v2 with a plain question-ID-to-values map and a live channel access/route guard. Preserve the source post, signature, account, session, schema and expiry checks. When absent, new prompts keep their existing text/Web UI fallback, and existing buttons/dialogs direct the user to the original question link. Ambiguous submissions use readback without replay. |
| `mattermost_form` | The signed control now binds the original host-provided requester. Opening and submission require the exact requester and the current channel/session checks. This separately created operator question retains its narrow loopback RPC lifecycle. Older controls without a requester fail closed. |
| Secret dialog | `resolveSecret` uses v2 verified caller identity. Keep the stable approver allowlist, signed opener/account/channel binding, password field and generic failure text. Stock 12.6 has no hook and retains the protected Web UI link. The maintained host owns store-bound validation and strict answer ownership. |
| Maintained progress | Retain planless **Work details** during exec handoff and use async session reads. Regression coverage includes an existing card with two exec completions. |
| Companion | Existing companion projection keeps one visible **Work details** body, follows the persisted generation and falls back to persisted text. Mattermost REST and companion regression tests exercise first and successive work handoffs, including the path with no existing preview. The companion webapp build, rendering suite and typecheck cover the existing projection. |

## Cross-channel review

| Upstream change | Mattermost impact |
| --- | --- |
| Slack thread clarification/final ordering and compact-progress routing (`35b265da6a9`, `49c6d08bb11`) | Preserve the Mattermost order check for visible finals and its native thread route and post handoff. Slack's compact top-level draft becomes a thread destination through Slack-specific routing. |
| Discord queued thread and component routing (`83b24b12148`, `286453d426f`, `4733e8e797e`, `a6da05e65a1`) | Mattermost delivers to the room with a separate post root and binds incoming events before dispatch. Shared outbound destination checks remain Core-owned. Discord's own thread destination and guild slug policy stay in Discord. |
| Slack binding normalization and Feishu scoped groups and authorship (`d6d0a23541f`, `7b79c3b18d1`, `90ce02edb3b`) | Mattermost resolves room/team bindings and then the native thread session. Command text comes from the triggering sender; quoted and button context stay in agent prose. |
| Feishu explicit final tool delivery (`8313e8c4f0e`) | The fix is a Feishu card-finalization handoff with a provider receipt. Mattermost's REST/companion preview lifecycle and host progress custody use their own post identity and receipt paths. |
| Telegram rich quote/topic and scheduled source behavior (`8245f6231d5`, `347de7e8e36`) | Quote/topic APIs are transport-specific. Keep the downstream 12.5 synthetic-ID filter even though the 12.6 Telegram branch lacks that adapter projection. Core 12.6 still honors explicit `currentMessageId: undefined`. |
| WhatsApp queued sender, action destinations, history/media and setup (`b148c53cd1f`, `0644cdbc14c`, `1d209f51acf`, `e1ee1f8e1d2`, `50a4c8b64cd`) | Mattermost pins current config when a queued post enters the handler and checks ingress before attachment download. Its room settings, native message targets, debounce lanes and setup flow have their own provider contracts. |
| Signal approval reactions, Google Chat approval origin, Matrix account/room lifecycle, Buzz queue (`35426834577`, `59989d6b641`, `4fd705b925d`, `d1f129b669b`, `714f2a42d64`) | Mattermost keeps typed approval controls, native thread origins and its durable event queue. Transport-specific approval buttons, encryption setup, room catch-up and membership replay have no Mattermost dependency. |
| Shared ingress identity, queued typing, send receipts and restart recovery | The published host owns ingress evidence, active run authority and shared delivery/recovery. Mattermost retains the existing prepared run, queued-source and post/card identity contracts. |

## Core handoff

- Provide hosted `questionGatewayRuntime.resolveAnswers` and `resolveSecret`
  v2 on the existing runtime object. They must validate the caller's channel,
  account and sender against the pending question's frozen owner policy and
  submit through the canonical question manager. `resolveAnswers` accepts a
  plain `Record<string, string[]>` and runs the optional live `authorize`
  callback before submit. Return `answered`, `already-terminal` or `denied`.
  Preserve v2 `resolveOption` and hosted callback request context.
- Keep standalone plugin ingress eligibility tied to exact managed payload
  integrity and runtime fingerprint. Preserve trusted post/slash/button binding,
  `download-file` current-conversation authority, native `/fork`, structured
  observations, queued source lifecycle, yield, usage footers and restart
  continuation contracts from 12.5.
- Carry forward standalone exec custody, direct-delivery handoff and
  separate exec completion settlement. Preserve `adoptProgressDraft`,
  continuation receipts, prepared run identity and async session reads with
  PostgreSQL.

The standalone build and tests use the exact public npm SDK. Hosted multi-form
and secret ownership depend on the paired Core implementation. Fresh inbound
post identity/order and the hosted owner decision still need live verification
on that pair.
