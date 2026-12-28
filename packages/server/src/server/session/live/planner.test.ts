import { expect, test, vi } from "vitest";
import { runTurn, openSession } from "./planner.js";

const agents = [
  { id: "a", title: "Android", provider: "codex", status: "running", pendingPermissions: 0 },
  { id: "b", title: "Tests", provider: "claude", status: "idle", pendingPermissions: 0 },
];
const turn = {
  type: "ask" as const,
  user: "please fix that",
  context: "user: Why is Android red?",
  delegationId: "q",
};
const read = async () => [
  { seq: 9, text: "Signing failed", role: "assistant", timestamp: "2026-12-24" },
];
function tool(name: string, agent = "a", query = "") {
  return {
    output: [
      { type: "function_call", name, arguments: JSON.stringify({ agent, query }), call_id: "t" },
    ],
  };
}
function reply(text: string) {
  return { output: [{ type: "message", content: [{ type: "output_text", text }] }] };
}

test("a separate writer turns speech and the target transcript into a reviewable prompt by default", async () => {
  const post = vi
    .fn()
    .mockResolvedValueOnce(tool("send_prompt"))
    .mockResolvedValueOnce(reply("Investigate Android signing and fix the build."));
  const history = vi.fn(read);
  expect(await runTurn(turn, agents, history, post)).toMatchObject({
    type: "proposal",
    action: "send",
    agentId: "a",
    prompt: "Investigate Android signing and fix the build.",
  });
  expect(history).toHaveBeenCalledWith("a", "");
  expect(post).toHaveBeenCalledTimes(2);
  const writer = post.mock.calls[1][1];
  expect(writer.tools).toBeUndefined();
  expect(writer.store).toBe(false);
  expect(JSON.stringify(writer.input)).toContain("Signing failed");
  expect(JSON.stringify(writer.input)).not.toContain("Tests");
});
test("disabling enhancement uses the caller's exact words without a transcript read or a second model call", async () => {
  const post = vi.fn().mockResolvedValueOnce(tool("create_agent"));
  const history = vi.fn(read);
  expect(await runTurn({ ...turn, enhance: false }, agents, history, post)).toMatchObject({
    type: "proposal",
    action: "create",
    prompt: turn.user,
  });
  expect(history).not.toHaveBeenCalled();
  expect(post).toHaveBeenCalledTimes(1);
});

test("WebRTC carries delegation and results with no server attachment", async () => {
  const post = vi.fn().mockResolvedValue({ transport: { sdp: "answer" } });
  expect(await openSession("offer", post)).toEqual({ type: "opened", sdp: "answer" });
  expect(post).toHaveBeenCalledWith(
    "live/sessions",
    expect.objectContaining({
      transport: { type: "webrtc", sdp: "offer" },
      session: expect.objectContaining({
        model: "gpt-live-1.2",
        store: false,
        delegation: { type: "client" },
        client: {
          data_channel: expect.objectContaining({
            allowed_client_events: expect.arrayContaining(["session.commentary.append"]),
          }),
        },
      }),
    }),
  );
});
test("unselected agents cannot be read or targeted", async () => {
  const post = vi.fn().mockResolvedValueOnce(tool("send_prompt", "outside"));
  const history = vi.fn(read);
  expect((await runTurn(turn, agents, history, post)).type).toBe("answer");
  expect(history).not.toHaveBeenCalled();
});
test("only the reader sees raw search matches", async () => {
  const post = vi
    .fn()
    .mockResolvedValueOnce(tool("search_context", "b", "signing"))
    .mockResolvedValueOnce(reply("The agent reported an error."))
    .mockResolvedValueOnce(reply("There was an error."));
  const history = vi.fn(read);
  expect(await runTurn(turn, agents, history, post)).toEqual({
    type: "answer",
    text: "There was an error.",
    sources: [{ agentId: "b", seq: 9 }],
  });
  expect(history).toHaveBeenCalledWith("b", "signing");
  expect(JSON.stringify(post.mock.calls[2][1])).not.toContain("Signing failed");
});
