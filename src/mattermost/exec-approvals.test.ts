import { describe, expect, it } from "vitest";
import {
  getMattermostExecApprovalApprovers,
  isMattermostExecApprovalClientEnabled,
  normalizeMattermostApproverId,
  resolveMattermostExecApprovalTarget,
} from "./exec-approvals.js";

const ownerId = "abcdefghijklmnopqrstuvwxyz";

describe("Mattermost exec approval profile", () => {
  it("normalizes only stable Mattermost user ids", () => {
    expect(normalizeMattermostApproverId(`user:${ownerId}`)).toBe(ownerId);
    expect(normalizeMattermostApproverId("@mutable-name")).toBeUndefined();
  });

  it("auto-enables with an allowlisted stable owner and defaults to origin delivery", () => {
    const cfg = {
      channels: {
        mattermost: {
          botToken: "token",
          baseUrl: "https://mattermost.example.com",
          allowFrom: [ownerId],
        },
      },
    };
    expect(getMattermostExecApprovalApprovers({ cfg })).toEqual([ownerId]);
    expect(isMattermostExecApprovalClientEnabled({ cfg })).toBe(true);
    expect(resolveMattermostExecApprovalTarget({ cfg })).toBe("channel");
  });

  it("uses a qualified command owner only for the matching Mattermost account", () => {
    const globalOwnerId = "abcdefghijklmnopqrstuvwxyz".replace("z", "0");
    const foreignOwnerId = "abcdefghijklmnopqrstuvwxyz".replace("z", "1");
    const cfg = {
      commands: {
        ownerAllowFrom: [
          `account:mattermost:work:${ownerId}`,
          `account:slack:work:${foreignOwnerId}`,
          `mattermost:${globalOwnerId}`,
        ],
      },
      channels: { mattermost: { accounts: { work: {}, personal: {} } } },
    };

    expect(getMattermostExecApprovalApprovers({ cfg, accountId: "work" })).toEqual([
      ownerId,
      globalOwnerId,
    ]);
    expect(getMattermostExecApprovalApprovers({ cfg, accountId: "personal" })).toEqual([
      globalOwnerId,
    ]);
  });

  it("does not enable without a stable approver", () => {
    const cfg = {
      channels: {
        mattermost: {
          botToken: "token",
          baseUrl: "https://mattermost.example.com",
          allowFrom: ["@mutable-name"],
        },
      },
    };
    expect(getMattermostExecApprovalApprovers({ cfg })).toEqual([]);
    expect(isMattermostExecApprovalClientEnabled({ cfg })).toBe(false);
  });
});
