import { describe, expect, it, vi } from "vitest";
import type { MattermostClient, MattermostPost } from "./client.js";
import {
  buildMattermostPostIdentityProps,
  findMattermostAutomaticRestartTask,
  findMattermostRecoveryPostIdentity,
  hydrateMattermostRecoveryPostIdentity,
  renderMattermostRecoveredTaskTerminal,
} from "./post-identity.js";

const SCOPE = {
  accountId: "default",
  agentId: "main",
  channelId: "channel-1",
  threadId: "thread-root",
};

function post(params: Partial<MattermostPost> & Pick<MattermostPost, "id">): MattermostPost {
  return {
    channel_id: "channel-1",
    root_id: "thread-root",
    user_id: "bot-user",
    create_at: 1,
    message: "",
    ...params,
  };
}

describe("Mattermost durable post identity", () => {
  it.each(["cancelled", "in_progress"] as const)(
    "recovers only the bot-owned %s card for the authorized original request",
    async (status) => {
      const requester = { postId: "original-request", senderId: "requester" };
      const source = post({ id: requester.postId, user_id: requester.senderId, create_at: 10 });
      const makeCard = (id: string, scope = SCOPE, binding = requester, marker = "Gateway restart") => {
        const heading = status === "in_progress" ? "In progress" : "Cancelled";
        const explanation = status === "in_progress" ? "Saved plan" : `Saved plan\n\nTask cancelled: ${marker}.`;
        const message = `#### Task progress · ${heading}\n\n${explanation}\n\n##### Plan\n- [ ] Verify`;
        return post({ id, create_at: 20, message, props: {
          ...buildMattermostPostIdentityProps("task_progress", scope, binding),
          openclaw_task_progress: { version: 1, source_message: message, explanation, status,
            steps: [{ step: "Verify", status: "pending" }], work_sessions: [] },
        } });
      };
      const exact = makeCard("original-card");
      const posts = [
        makeCard("newer-foreign-request", SCOPE, { ...requester, postId: "other-request" }),
        makeCard("foreign-sender", SCOPE, { ...requester, senderId: "other" }),
        makeCard("foreign-account", { ...SCOPE, accountId: "other" }),
        makeCard("foreign-agent", { ...SCOPE, agentId: "other" }),
        makeCard("foreign-card-route", { ...SCOPE, threadId: "other" }),
        { ...makeCard("foreign-post-route"), root_id: "other" },
        { ...makeCard("foreign-bot"), user_id: "other" },
        { ...makeCard("missing-channel"), channel_id: undefined },
        { ...makeCard("deleted"), delete_at: 25 },
        exact,
      ];
      const lookup = async (found = posts, original = source) => {
        const request = vi.fn(async (path: string) => path === `/posts/${source.id}` ? original
          : { order: found.map((entry) => entry.id), posts: Object.fromEntries(found.map((entry) => [entry.id, entry])) });
        return await findMattermostAutomaticRestartTask({ ...SCOPE, to: `channel:${SCOPE.channelId}`, requester, botUserId: "bot-user",
          client: { request } as unknown as MattermostClient, log: vi.fn() });
      };
      await expect(lookup()).resolves.toMatchObject({
        postId: exact.id, plan: { explanation: "Saved plan", steps: [{ step: "Verify", status: "pending" }] },
      });
      await expect(lookup(posts.slice(0, -1))).resolves.toBeUndefined();
      await expect(lookup([exact, { ...exact, id: "ambiguous-duplicate" }])).resolves.toBeUndefined();
      if (status === "cancelled") {
        await expect(lookup([makeCard("manually-cancelled", SCOPE, requester, "reason unavailable")]))
          .resolves.toBeUndefined();
      }
      const projected = { ...exact, type: "custom_openclaw_task", message: exact.message.split("\n")[0],
        props: { ...exact.props, openclaw_task_mobile: { version: 1, source_message: exact.message } } };
      await expect(lookup([projected])).resolves.toMatchObject({ postId: exact.id });
      await expect(lookup([{ ...projected, message: "Edited task" }])).resolves.toBeUndefined();
      await expect(lookup(posts, { ...source, user_id: "other" })).resolves.toBeUndefined();
      await expect(lookup(posts, { ...source, root_id: "other" })).resolves.toBeUndefined();
    },
  );

  it.each(["unique", "duplicate", "stalled", "exhausted"])("checks the full requester window: %s", async (scenario) => {
    const requester = { postId: "input", senderId: "sender" };
    const source = post({ id: requester.postId, user_id: requester.senderId, create_at: 10 });
    const message = "#### Task progress · In progress\n\nSaved plan\n\n##### Plan\n- [ ] Verify";
    const card = post({ id: "card", create_at: 300, message, props: {
      ...buildMattermostPostIdentityProps("task_progress", SCOPE, requester),
      openclaw_task_progress: { version: 1, source_message: message, explanation: "Saved plan",
        status: "in_progress", steps: [{ step: "Verify", status: "pending" }], work_sessions: [] },
    } });
    const other = post({ ...card, id: "other-task", props: {
      ...card.props,
      ...buildMattermostPostIdentityProps("task_progress", SCOPE, { ...requester, postId: "other-input" }),
    } });
    let pages = 0;
    const request = vi.fn(async (path: string) => {
      if (path === "/posts/input") return source;
      pages++;
      // A full page can end in the original request's millisecond. Only a
      // strictly older timestamp rules out another binding on the next page.
      const offset = scenario === "exhausted" ? pages * 100 : 100;
      const replies = Array.from({ length: 100 }, (_, index) =>
        post({ id: `r${2000 - offset - index}`, create_at: 10 }));
      if (pages === 1 || scenario === "stalled") replies.splice(0, 2, other, card);
      const more = pages === 1 || scenario === "stalled" || scenario === "exhausted";
      const duplicate = { ...card, id: "duplicate", create_at: 10 };
      const rows = more ? replies : scenario === "duplicate" ? [source, duplicate] : [source];
      return { order: rows.map((row) => row.id), has_next: more,
        posts: Object.fromEntries(rows.map((row) => [row.id, row])) };
    });
    const result = await findMattermostAutomaticRestartTask({ ...SCOPE, requester,
      to: `channel:${SCOPE.channelId}`, botUserId: "bot-user",
      client: { request } as unknown as MattermostClient, log: vi.fn() });
    expect(result?.postId).toBe(scenario === "unique" ? card.id : undefined);
    expect(pages).toBe(scenario === "exhausted" ? 10 : 2);
  });

  it("prefers tagged in-progress task and result posts for the exact session", () => {
    const taskProps = buildMattermostPostIdentityProps("task_progress", SCOPE);
    const resultProps = buildMattermostPostIdentityProps("turn_result", SCOPE);
    const identity = findMattermostRecoveryPostIdentity({
      botUserId: "bot-user",
      channelId: "channel-1",
      threadId: "thread-root",
      accountId: "default",
      agentId: "main",
      posts: [
        post({
          id: "completed-card",
          create_at: 10,
          message: "#### Task progress · Completed\n\n- [x] Old",
          props: taskProps,
        }),
        post({
          id: "active-card",
          create_at: 20,
          message: "#### Task progress · In progress\n\n- [ ] **Work**",
          props: taskProps,
        }),
        post({
          id: "other-session-result",
          create_at: 25,
          message: "Wrong",
          props: buildMattermostPostIdentityProps("turn_result", {
            ...SCOPE,
            agentId: "other",
          }),
        }),
        post({
          id: "active-result",
          create_at: 30,
          message: "Running tool",
          props: resultProps,
        }),
      ],
    });

    expect(identity).toEqual({
      taskPost: expect.objectContaining({ id: "active-card" }),
      resultPost: expect.objectContaining({ id: "active-result" }),
      source: "metadata",
    });
  });

  it("uses a bounded legacy renderer fallback only inside the exact route", () => {
    const identity = findMattermostRecoveryPostIdentity({
      botUserId: "bot-user",
      channelId: "channel-1",
      threadId: "thread-root",
      accountId: "default",
      agentId: "main",
      posts: [
        post({
          id: "legacy-card",
          create_at: 10,
          message:
            "### Task progress\n**Status:** 🔄 In progress\n\n**Plan updated**\n\n✅ Inspect\n▸ Patch",
        }),
        post({ id: "legacy-result", create_at: 20, message: "Executing patch" }),
        post({
          id: "wrong-thread",
          root_id: "another-root",
          create_at: 30,
          message: "Executing elsewhere",
        }),
      ],
    });

    expect(identity).toEqual({
      taskPost: expect.objectContaining({ id: "legacy-card" }),
      resultPost: expect.objectContaining({ id: "legacy-result" }),
      source: "legacy",
    });
  });

  it("contains Mattermost lookup failures and emits one diagnostic", async () => {
    const log = vi.fn();
    const client = {
      request: vi.fn(async () => {
        throw new Error("Mattermost unavailable");
      }),
    } as unknown as MattermostClient;

    await expect(
      hydrateMattermostRecoveryPostIdentity({
        client,
        botUserId: "bot-user",
        channelId: "channel-1",
        threadId: "thread-root",
        accountId: "default",
        agentId: "main",
        log,
      }),
    ).resolves.toBeUndefined();
    expect(log).toHaveBeenCalledOnce();
    expect(String(log.mock.calls[0]?.[0])).toContain("identity hydration failed");
  });

  it.each([
    { status: "completed" as const, label: "Incomplete" },
    { status: "failed" as const, label: "Failed" },
    { status: "cancelled" as const, label: "Cancelled" },
  ])("converts compact and legacy cards to truthful $status state", ({ status, label }) => {
    const compact = renderMattermostRecoveredTaskTerminal(
      "#### Task progress · In progress\nDeploy\n\n- [x] Inspect\n- [ ] **Test**",
      status,
    );
    const legacy = renderMattermostRecoveredTaskTerminal(
      "### Task progress\n**Status:** 🔄 In progress\n\n**Plan updated**\n\n✅ Inspect\n▸ Test",
      status,
    );

    expect(compact).toContain(`#### Task progress · ${label}`);
    expect(compact).toContain("- [ ] **Test**");
    expect(legacy).toContain(`#### Task progress · ${label}`);
    expect(legacy).not.toContain("Status:");
    expect(legacy).not.toContain("Plan updated");
  });

  it("recovers a successful task as completed when every checklist item is checked", () => {
    const rendered = renderMattermostRecoveredTaskTerminal(
      "#### Task progress · In progress\nDeploy\n\n- [x] Inspect\n- [x] Test",
      "completed",
    );

    expect(rendered).toContain("#### Task progress · Completed");
  });
});
