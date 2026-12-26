import { expect, test, vi } from "vitest";
import type { LiveExchange, LiveResult } from "@getpaseo/protocol/messages";
import { SessionDelivery } from "../owned-subscriptions/index.js";
import { createTestPaseoDaemon } from "../../test-utils/paseo-daemon.js";
import { DaemonClient } from "../../test-utils/daemon-client.js";
import { LiveCalls } from "./index.js";

// Exercise the actual daemon child, IPC and HTTP request bodies with no paid model calls.
vi.mock("node:child_process", async (importOriginal) => {
  const original = await importOriginal<typeof import("node:child_process")>();
  const stub = `
 globalThis.fetch=async (url,options)=>{
   const body=JSON.parse(options.body);
   if(body.store===true)throw new Error("Unexpected storage");
   if(url.endsWith("/live/sessions") && body.transport.sdp==="offer")
     return Response.json({transport:{sdp:"answer"}});
   if(url.endsWith("/responses")&&body.tools)
     return Response.json({output:[{type:"function_call",call_id:"tool",name:"send_prompt",arguments:JSON.stringify({agent:JSON.parse(body.input[0].content).agents[0].id,query:""})}]});
   const context=JSON.parse(body.input);
   if(context.transcript.length!==1 || context.transcript[0].text!=="Review API_TOKEN=[redacted]")throw new Error("Unexpected history");
   return Response.json({output:[{type:"message",content:[{type:"output_text",text:"Review how the token is stored."}]}]});
 };`;
  return {
    ...original,
    fork: (url: URL, args: string[], options: import("node:child_process").ForkOptions) =>
      !String(url).endsWith("/live/worker.ts")
        ? original.fork(url, args, options)
        : original.fork(url, args, {
            ...options,
            execArgv: [
              ...(options.execArgv ?? []),
              "--import",
              "data:text/javascript," + encodeURIComponent(stub),
            ],
          }),
  };
});

test("only the initiating connection can use the sidecar and it only receives selected, filtered history", async () => {
  const delivery = new SessionDelivery(() => {});
  const source = {};
  const page = vi.fn().mockResolvedValue({
    epoch: "1",
    retirementCount: 0,
    rows: [
      { seqEnd: 1, item: { type: "reasoning", text: "private" } },
      { seqEnd: 2, item: { type: "tool_call", text: "raw" } },
      { seqEnd: 3, item: { type: "assistant_message", text: "Review API_TOKEN=supersecret" } },
    ],
  });
  const agent = vi.fn().mockResolvedValue({
    id: "a",
    provider: "codex",
    title: "Mobile",
    cwd: "/project",
    status: "idle",
    pendingPermissions: [],
  });
  const calls = new LiveCalls({ key: "test-only", delivery, agent, page });
  async function rpc(operation: LiveExchange["operation"], socket = source, agentIds = ["a"]) {
    const msg = {
      type: "voice.live.exchange.request" as const,
      requestId: "r",
      callId: "call",
      agentIds,
      operation,
    };
    let result: LiveResult | undefined;
    await delivery.request(socket, msg, async () => {
      result = await calls.exchange(msg);
    });
    return result;
  }
  const ask = { type: "ask" as const, user: "please check it", delegationId: "d", context: "" };
  try {
    expect(await rpc({ type: "open", sdp: "offer" })).toEqual({ type: "opened", sdp: "answer" });
    expect(await rpc(ask, {})).toMatchObject({ type: "error" });
    expect(await rpc(ask, source, ["b"])).toMatchObject({ type: "error" });
    expect(page).not.toHaveBeenCalled();
    expect(await rpc(ask)).toMatchObject({
      type: "proposal",
      action: "send",
      prompt: "Review how the token is stored.",
    });
    expect(await rpc(ask)).toMatchObject({ type: "error" });
    expect(page).toHaveBeenCalledTimes(2);
    page
      .mockResolvedValueOnce({
        epoch: "1",
        retirementCount: 0,
        rows: [{ seqEnd: 3, item: { type: "assistant_message", text: "Review API_TOKEN=test" } }],
      })
      .mockResolvedValueOnce({ epoch: "1", retirementCount: 1 });
    expect(await rpc({ ...ask, delegationId: "rewound" })).toMatchObject({ type: "error" });
    await delivery.detach(source);
    expect(await rpc({ ...ask, delegationId: "after" })).toMatchObject({ type: "error" });
  } finally {
    await delivery.detach(source);
  }
});

test("the authenticated SDK negotiates a call, receives a draft and sends an approved prompt without reloading the coding agent", async () => {
  const daemon = await createTestPaseoDaemon({ liveVoiceKey: "test-only", mcpEnabled: false });
  const client = new DaemonClient({ url: "ws://127.0.0.1:" + daemon.port + "/ws" });
  try {
    await client.connect();
    const agent = await client.createAgent({ provider: "codex", cwd: daemon.workDir });
    const previous = daemon.daemon.agentManager.getAgent(agent.id)?.session;
    const base = { callId: "demo", agentIds: [agent.id] };
    const rpc = (operation: LiveExchange["operation"]) =>
      client.exchangeLiveVoice({ ...base, operation });
    expect(await rpc({ type: "open", sdp: "offer" })).toEqual({ type: "opened", sdp: "answer" });
    const draft = await rpc({
      type: "ask",
      enhance: false,
      context: "",
      user: "Inspect the build",
      delegationId: "q",
    });
    expect(draft).toMatchObject({
      type: "proposal",
      agentId: agent.id,
      action: "send",
      prompt: "Inspect the build",
    });
    if (draft.type !== "proposal") throw new Error("No draft");
    await client.sendAgentMessage(agent.id, draft.prompt, { activeTurnBehavior: "queue" });
    expect(await rpc({ type: "close" })).toEqual({ type: "closed" });
    expect(daemon.daemon.agentManager.getAgent(agent.id)?.session).toBe(previous);
  } finally {
    await client.close();
    await daemon.close();
  }
}, 25000);
