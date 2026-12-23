// OpenClaw 2026.12.18 ships the narrow runtime entry as JS only.
// Both SDK entry points export the same function.
declare module "openclaw/plugin-sdk/channel-config-ui-hints" {
  export { createChannelConfigUiHints } from "openclaw/plugin-sdk/channel-core";
}
