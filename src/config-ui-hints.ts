import { createChannelConfigUiHints } from "openclaw/plugin-sdk/channel-config-ui-hints";
import type { ChannelConfigUiHint } from "openclaw/plugin-sdk/channel-core";

export const mattermostChannelConfigUiHints = {
  "": {
    label: "Mattermost",
    help: "Mattermost channel provider configuration for bot auth, access policy, slash commands, and preview streaming.",
  },
  requireMentionInBotThreads: {
    label: "Mention in Bot Threads",
    help: "Require an explicit mention or configured trigger in threads rooted in this bot's own posts. Set false to accept unmentioned follow-ups; omit to preserve existing mention and participation behavior.",
  },
  "groups.*.requireMentionInBotThreads": {
    label: "Mention in Bot Threads",
    help: "Override bot-created thread mention policy for this Mattermost channel. Exact channel settings override the wildcard, then the account setting.",
  },
  ...createChannelConfigUiHints({
    channelLabel: "Mattermost",
    dmPolicy: { channelKey: "mattermost" },
    implicitMentions: true,
    streaming: {
      "": 'Unified Mattermost stream preview mode: "off" | "partial" | "block" | "progress". "progress" keeps a single editable progress draft until final delivery.',
      mode: 'Canonical Mattermost preview mode: "off" | "partial" | "block" | "progress".',
      "block.enabled":
        'Enable chunked block-style Mattermost preview delivery when channels.mattermost.streaming.mode="block".',
      "block.coalesce": "Merge streamed Mattermost block replies before final delivery.",
      "preview.toolProgress":
        "Show tool/progress activity in the live draft preview post (default: true). Set false to hide interim tool updates while the draft preview stays active.",
      "preview.commandText":
        'Command/exec detail in preview tool-progress lines: "raw" preserves released behavior; "status" shows only the tool label.',
    },
    progress: {},
  }),
  "execApprovals.enabled": {
    label: "Native approval cards",
    help: '"auto" enables Mattermost approval cards when at least one stable approver id is configured.',
  },
  "streaming.transport": {
    label: "Preview transport",
    help: '"rest" preserves ordinary post previews. "companion" adds faster web previews through the separate openclaw-stream Mattermost plugin, retaining REST checkpoints for mobile and fallback. Default: "rest".',
  },
  "execApprovals.approvers": {
    label: "Approval users",
    help: "Stable 26-character Mattermost user ids allowed to approve or deny requests.",
  },
  "execApprovals.target": {
    label: "Approval delivery",
    help: 'Deliver approval cards to the originating channel/thread, approver DMs, or both. Default: "channel".',
  },
} satisfies Record<string, ChannelConfigUiHint>;
