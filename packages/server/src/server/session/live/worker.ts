import { initializeEnvironmentProxy } from "../../network/index.js";
import {
  openSession,
  runTurn,
  type Post,
  type Excerpt,
  type AgentInfo,
  type Question,
} from "./planner.js";
import type { LiveResult } from "@getpaseo/protocol/messages";

export type FromDaemon =
  | { type: "open"; id: string; key: string; sdp: string }
  | { type: "ask"; id: string; question: Question; agents: AgentInfo[] }
  | { type: "history"; id: string; rows: Excerpt[] | null };
export type FromWorker =
  | { type: "read"; id: string; agentId: string; query: string }
  | { type: "result"; id: string; result: LiveResult };

initializeEnvironmentProxy();
let key = "";
let job: AbortController | undefined;
let history: { id: string; finish: (rows: Excerpt[] | null) => void } | undefined;
function send(message: FromWorker) {
  if (process.connected) process.send?.(message);
}

async function handle(message: FromDaemon) {
  const { id } = message;
  if (message.type === "history") {
    if (history?.id === id) history.finish(message.rows);
    return;
  }
  job?.abort();
  history?.finish(null);
  const controller = new AbortController();
  job = controller;
  const post: Post = async (endpoint, body) => {
    const response = await fetch("https://api.openai.com/v1/" + endpoint, {
      method: "POST",
      headers: { Authorization: "Bearer " + key, "Content-Type": "application/json" },
      body: JSON.stringify(body),
      signal: controller.signal,
    });
    if (!response.ok) throw new Error("OpenAI request failed (" + response.status + ")");
    return response.json();
  };
  function read(agentId: string, query: string) {
    return new Promise<Excerpt[]>((resolve, reject) => {
      if (controller.signal.aborted) return reject(new Error("Cancelled"));
      history = {
        id,
        finish: (rows) => {
          history = undefined;
          if (rows) resolve(rows);
          else reject(new Error("History unavailable"));
        },
      };
      send({ type: "read", id, agentId, query });
    });
  }
  try {
    if (message.type === "open") key = message.key;
    const result =
      message.type === "open"
        ? await openSession(message.sdp, post)
        : await runTurn(message.question, message.agents, read, post);
    if (!controller.signal.aborted) send({ type: "result", id, result });
  } catch (error) {
    // Neither provider bodies nor validation errors may cross the IPC boundary.
    if (!controller.signal.aborted)
      send({
        type: "result",
        id,
        result: {
          type: "error",
          message:
            error instanceof Error && /^OpenAI request failed \(\d+\)$/.test(error.message)
              ? error.message
              : "GPT-Live could not complete this request.",
        },
      });
  }
}
process.on("message", handle);
process.on("disconnect", () => process.exit(0));
