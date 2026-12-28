import { z } from "zod";
import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import type { LiveExchange, LiveResult } from "@getpaseo/protocol/messages";
import type { LiveMedia, MediaHandlers } from "./media-types";

export interface Selection {
  id: string;
  title: string | null;
  provider: string;
  workspaceId?: string;
  cwd: string;
}
type Client = Pick<
  DaemonClient,
  | "isConnected"
  | "subscribeConnectionStatus"
  | "fetchAgent"
  | "exchangeLiveVoice"
  | "createAgent"
  | "sendAgentMessage"
  | "cancelAgent"
>;
type Pending = Extract<LiveResult, { type: "proposal" }> & {
  id: string;
  delegation: string;
  target: Selection;
};
export interface Snapshot {
  phase: "connecting" | "listening" | "working" | "review" | "sending" | "ended";
  muted: boolean;
  user: string;
  assistant: string;
  message: string;
  pending: Pending | null;
  sources: Extract<LiveResult, { type: "answer" }>["sources"];
}
const delta = z.object({ delta: z.string(), start_ms: z.number(), end_ms: z.number() });
const eventSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("session.started") }),
  z.object({ type: z.literal("session.closed") }),
  z.object({ type: z.literal("error") }),
  delta.extend({ type: z.literal("session.input_transcript.delta") }),
  delta.extend({ type: z.literal("session.output_transcript.delta") }),
  z.object({
    type: z.literal("session.delegation.created"),
    offset_ms: z.number(),
    delegation: z.object({ id: z.string(), target: z.literal("client") }),
  }),
]);
interface Fragment {
  speaker: "user" | "assistant";
  text: string;
  start: number;
  end: number;
}
interface CallOptions {
  client: Client;
  agents: Selection[];
  media: (handlers: MediaHandlers) => Promise<LiveMedia>;
  update: (state: Snapshot) => void;
  enhance?: boolean;
}
export function createLiveCall({ client, agents, media, update, enhance = true }: CallOptions) {
  const callId = crypto.randomUUID();
  const agentIds = agents.map((agent) => agent.id);
  const seen = new Set<string>();
  const history: Fragment[] = [];
  let state: Snapshot = {
    phase: "connecting",
    muted: false,
    user: "",
    assistant: "",
    message: "",
    pending: null,
    sources: [],
  };
  let link: LiveMedia | undefined;
  let disconnect: (() => void) | undefined;
  let opened = false;
  let ended = false;
  let latest = "";
  let lastOffset = -1;
  let setup: ReturnType<typeof setTimeout>;
  let delayed: ReturnType<typeof setTimeout>;
  let expiry: ReturnType<typeof setTimeout>;
  function patch(value: Partial<Snapshot>) {
    state = { ...state, ...value };
    update(state);
  }
  function exchange(operation: LiveExchange["operation"]) {
    return client.exchangeLiveVoice({ callId, agentIds, operation });
  }
  function end(message = "") {
    if (ended) return;
    ended = true;
    clearTimeout(setup);
    clearTimeout(delayed);
    clearTimeout(expiry);
    disconnect?.();
    link?.close();
    if (opened && client.isConnected) void exchange({ type: "close" }).catch(() => undefined);
    history.length = 0;
    patch({ phase: "ended", pending: null, message, user: "", assistant: "", sources: [] });
  }
  function append(id: string, content: string) {
    if (ended) return;
    try {
      link?.send({
        type: "session.commentary.append",
        event_id: crypto.randomUUID(),
        delegation_id: id,
        content: content.slice(0, 480),
      });
    } catch {
      end("The voice connection closed.");
    }
  }
  function finish(id: string, message: string, sources: Snapshot["sources"] = []) {
    if (ended || latest !== id) return;
    patch({ phase: "listening", pending: null, message, sources });
    append(id, message);
  }

  async function handle(id: string, offset: number) {
    if (ended || latest !== id) return;
    const recent = history.filter((item) => item.start <= offset + 250);
    const speech = recent.filter(
      (item) => item.speaker === "user" && item.end > lastOffset && item.end >= offset - 45000,
    );
    // Casual conversation may not have caused a delegation. Leave older speech in context.
    const boundary = speech.findLastIndex(
      (part, index) => index > 0 && part.start - speech[index - 1].end > 3500,
    );
    const fragments = boundary > 0 ? speech.slice(boundary) : speech;
    const user = fragments
      .map((item) => item.text)
      .join("")
      .trim();
    lastOffset = Math.max(offset, ...fragments.map((item) => item.end));
    if (!user || user.length > 4000) {
      finish(id, "Please repeat the request in a shorter phrase.");
      return;
    }
    const lines: string[] = [];
    let previous: Fragment["speaker"] | undefined;
    const current = new Set(fragments);
    for (const part of recent) {
      if (current.has(part)) continue;
      if (part.speaker !== previous) lines.push(part.speaker + " ");
      lines[lines.length - 1] += part.text;
      previous = part.speaker;
    }
    const context = lines.join("\n").slice(-5000);
    try {
      const result = await exchange({ type: "ask", user, context, delegationId: id, enhance });
      if (ended || latest !== id) return;
      if (result.type === "answer") {
        finish(id, result.text, result.sources);
        return;
      }
      if (result.type !== "proposal") throw new Error("No proposal");
      const target = agents.find((agent) => agent.id === result.agentId);
      if (!target) throw new Error("Agent unavailable");
      const pending = { ...result, id: crypto.randomUUID(), delegation: id, target };
      patch({ phase: "review", pending });
      append(id, "Please review the proposed action in Paseo. Nothing has been sent.");
      expiry = setTimeout(() => finish(id, "The approval expired. No command was sent."), 90000);
    } catch (error) {
      if (latest === id)
        end(error instanceof Error ? error.message : "The GPT-Live sidecar is unavailable.");
    }
  }
  async function verifyTarget(pending: Pending) {
    const { target, action } = pending;
    const fresh = (await client.fetchAgent(target.id))?.agent;
    if (ended) return;
    if (
      !client.isConnected ||
      !fresh ||
      fresh.archivedAt ||
      fresh.internal ||
      fresh.background ||
      fresh.workspaceId !== target.workspaceId ||
      fresh.cwd !== target.cwd ||
      fresh.provider !== target.provider ||
      (action === "cancel" && (!pending.turnId || fresh.activeTurn?.turnId !== pending.turnId))
    ) {
      return;
    }

    return fresh;
  }
  async function review(pending: Pending, edited: string | null) {
    if (ended || pending !== state.pending) return;
    clearTimeout(expiry);
    const { target, delegation: id, action } = pending;
    if (edited === null || (action !== "cancel" && !edited.trim())) {
      finish(id, "Discarded. No command was sent.");
      return;
    }
    patch({ phase: "sending", pending: null });
    let dispatched = false;
    try {
      const fresh = await verifyTarget(pending);
      if (ended || latest !== id) return;
      if (!fresh) {
        finish(id, "The target changed. No command was sent.");
        return;
      }
      dispatched = true;
      if (action === "send") {
        const receipt = await client.sendAgentMessage(target.id, edited, {
          messageId: pending.id,
          activeTurnBehavior: "queue",
        });
        finish(
          id,
          receipt.deliveryStatus === "queued"
            ? "Your prompt is queued."
            : "The agent accepted your prompt.",
        );
      } else if (action === "create") {
        const created = await client.createAgent({
          workspaceId: fresh.workspaceId,
          cwd: fresh.cwd,
          provider: fresh.provider,
          initialPrompt: edited,
          idempotencyKey: pending.id,
        });
        finish(id, "Created an independent agent. " + (created.title ?? created.provider));
      } else {
        if (!pending.turnId) throw new Error("Missing active turn");
        await client.cancelAgent(target.id, pending.turnId);
        finish(id, "Paseo accepted the cancellation request.");
      }
    } catch {
      finish(
        id,
        dispatched
          ? "I couldn't confirm the result. Check the agent before retrying."
          : "Could not verify the target. No command was sent.",
      );
    }
  }
  function transcript(e: Extract<z.infer<typeof eventSchema>, { delta: string }>) {
    const speaker = e.type === "session.input_transcript.delta" ? "user" : "assistant";
    if (speaker === "user" && e.delta.trim() && e.end_ms > lastOffset && state.pending) {
      // The caller can correct a target before Live delegates the new request.
      clearTimeout(expiry);
      patch({ phase: "listening", pending: null });
    }
    history.push({ speaker, text: e.delta, start: e.start_ms, end: e.end_ms });
    while (history.length > 1500 || (history.length > 1 && history[0].end < e.end_ms - 600000))
      history.shift();
    patch({ [speaker]: (state[speaker] + e.delta).slice(-420) });
  }
  function event(data: string) {
    if (ended) return;
    let raw: unknown;
    try {
      raw = JSON.parse(data);
    } catch {
      return;
    }
    const parsed = eventSchema.safeParse(raw);
    if (!parsed.success) return;
    const e = parsed.data;
    switch (e.type) {
      case "session.started":
        if (state.phase === "connecting") {
          clearTimeout(setup);
          link?.mute(false);
          patch({ phase: "listening" });
        }
        break;
      case "session.closed":
        end();
        break;
      case "error":
        end("GPT-Live returned an error.");
        break;
      case "session.input_transcript.delta":
      case "session.output_transcript.delta": {
        transcript(e);
        break;
      }
      case "session.delegation.created": {
        const id = e.delegation.id;
        if (seen.has(id)) return;
        seen.add(id);
        if (state.phase === "sending") {
          append(id, "A command is being submitted. Please wait.");
          return;
        }
        clearTimeout(delayed);
        clearTimeout(expiry);
        latest = id;
        patch({ phase: "working", pending: null, message: "", sources: [] });
        // The data channel has no end-of-turn event. Include late transcript fragments.
        delayed = setTimeout(() => void handle(id, e.offset_ms), 350);
        break;
      }
    }
  }
  async function start() {
    setup = setTimeout(() => end("GPT-Live connection timed out."), 40000);
    disconnect = client.subscribeConnectionStatus((status) => {
      if (status.status !== "connected") end("The Paseo host disconnected.");
    });
    if (ended) {
      disconnect();
      return;
    }
    try {
      link = await media({ event, failed: end });
      if (ended) {
        link.close();
        return;
      }
      const sdp = await link.offer();
      if (ended) return;
      opened = true;
      const answer = await exchange({ type: "open", sdp });
      if (ended) return;
      if (answer.type !== "opened") throw new Error("No voice session.");
      await link.answer(answer.sdp);
    } catch (error) {
      end(error instanceof Error ? error.message : "Unable to start GPT-Live.");
    }
  }
  return {
    start,
    end,
    review,
    snapshot: () => state,
    setEnhance(value: boolean) {
      enhance = value;
    },
    toggleMute() {
      if (ended) return;
      link?.mute(!state.muted);
      patch({ muted: !state.muted });
    },
  };
}
export type LiveCall = ReturnType<typeof createLiveCall>;
