import { fork } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  LiveResultSchema,
  type LiveResult,
  type LiveExchange,
  type AgentSnapshotPayload,
} from "@getpaseo/protocol/messages";
import type { SessionDelivery, OwnedOperation } from "../owned-subscriptions/index.js";
import type { FromWorker, FromDaemon } from "./worker.js";
import type { AgentInfo, ReadHistory } from "./planner.js";
import { readHistory, verifyHistory, redact, type ReadPage } from "./history.js";

interface Host {
  key?: string;
  agent(id: string): Promise<AgentSnapshotPayload | null>;
  page: ReadPage;
  delivery: SessionDelivery;
}
interface Call {
  id: string;
  agents: string[];
  owner: OwnedOperation;
  process: LiveProcess;
  ready: boolean;
  seen: Set<string>;
  revision: number;
}
function spawnSidecar() {
  const source = import.meta.url.endsWith(".ts");
  const env: NodeJS.ProcessEnv = {};
  for (const name of [
    "PATH",
    "SystemRoot",
    "HTTP_PROXY",
    "HTTPS_PROXY",
    "NO_PROXY",
    "http_proxy",
    "https_proxy",
    "no_proxy",
    "NODE_EXTRA_CA_CERTS",
    "ELECTRON_RUN_AS_NODE",
  ]) {
    if (process.env[name]) env[name] = process.env[name];
  }
  return fork(new URL(source ? "./worker.ts" : "./worker.js", import.meta.url), [], {
    env,
    execArgv: source ? ["--import", import.meta.resolve("tsx")] : [],
    stdio: ["ignore", "ignore", "ignore", "ipc"],
    windowsHide: true,
  });
}

class LiveProcess {
  private readonly child = spawnSidecar();
  private cancel?: () => void;
  constructor(onStop: () => void) {
    this.child.once("exit", onStop);
    this.child.once("error", onStop);
  }
  close() {
    this.cancel?.();
    this.child.kill();
  }
  run(message: Exclude<FromDaemon, { type: "history" }>, read: ReadHistory): Promise<LiveResult> {
    this.cancel?.();
    return new Promise((resolve, reject) => {
      const finish = (value?: LiveResult) => {
        clearTimeout(timer);
        this.child.off("message", receive);
        this.cancel = undefined;
        if (value) resolve(value);
        else reject(new Error("Live request stopped"));
      };
      const cancel = () => finish();
      const timer = setTimeout(() => {
        cancel();
        this.child.kill();
      }, 55000);
      this.cancel = cancel;
      const receive = (reply: FromWorker) => {
        if (reply.id !== message.id) return;
        if (reply.type === "read") {
          void read(reply.agentId, reply.query)
            .catch(() => null)
            .then((rows) => {
              if (this.child.connected && this.cancel === cancel) {
                const response: FromDaemon = { type: "history", id: message.id, rows };
                this.child.send(response);
              }
              return undefined;
            });
          return;
        }
        if (reply.type === "result") {
          const parsed = LiveResultSchema.safeParse(reply.result);
          finish(parsed.data);
        }
      };
      this.child.on("message", receive);
      this.child.send(message);
    });
  }
}

export class LiveCalls {
  private readonly calls = new Map<object, Call>();
  private readonly host: Host;
  constructor(host: Host) {
    this.host = host;
  }
  get configured(): boolean {
    return Boolean(this.host.key);
  }

  private async describe(ids: string[]): Promise<AgentInfo[]> {
    const agents = await Promise.all(ids.map((id) => this.host.agent(id)));
    const primary = agents[0];
    return agents.map((agent) => {
      if (
        !primary ||
        !agent ||
        agent.archivedAt ||
        agent.internal ||
        agent.background ||
        agent.workspaceId !== primary.workspaceId ||
        (!primary.workspaceId && agent.cwd !== primary.cwd)
      ) {
        throw new Error("Selection unavailable");
      }
      return {
        id: agent.id,
        title: redact(agent.title ?? agent.provider).slice(0, 150),
        provider: agent.provider,
        status: agent.status,
        pendingPermissions: agent.pendingPermissions.length,
        turnId: agent.activeTurn?.turnId,
      };
    });
  }
  async exchange({ callId, agentIds, operation }: LiveExchange): Promise<LiveResult> {
    const source = this.host.delivery.currentSource;
    const key = this.host.key;
    if (!source || !key) return { type: "error", message: "GPT-Live is disabled on this host." };
    const current = this.calls.get(source);
    if (operation.type === "open") {
      if (current) return { type: "error", message: "End the current call first." };
      const owner = this.host.delivery.operation(
        () => false,
        () => {
          const call = this.calls.get(source);
          if (call?.owner === owner) {
            this.calls.delete(source);
            call.process.close();
          }
        },
      );
      try {
        const worker = new LiveProcess(() => void owner.release());
        const call: Call = {
          id: callId,
          agents: agentIds,
          owner,
          process: worker,
          ready: false,
          seen: new Set(),
          revision: 0,
        };
        this.calls.set(source, call);
        await this.describe(agentIds);
        if (owner.signal.aborted) throw new Error("Closed");
        const result = await worker.run(
          { type: "open", id: randomUUID(), key, sdp: operation.sdp },
          async () => [],
        );
        call.ready = result.type === "opened";
        if (!call.ready) await owner.release();
        return result;
      } catch {
        await owner.release();
        return {
          type: "error",
          message: "Unable to start GPT-Live. Check the selected agents and host configuration.",
        };
      }
    }
    if (!current || current.id !== callId)
      return { type: "error", message: "This call has ended." };
    if (operation.type === "close") {
      await current.owner.release();
      return { type: "closed" };
    }
    if (
      !current.ready ||
      JSON.stringify(current.agents) !== JSON.stringify(agentIds) ||
      current.seen.has(operation.delegationId)
    ) {
      return { type: "error", message: "This request is no longer valid." };
    }
    current.seen.add(operation.delegationId);
    const revision = ++current.revision;
    const active = () => revision === current.revision && !current.owner.signal.aborted;
    try {
      const agents = await this.describe(agentIds);
      if (!active()) throw new Error("Superseded");
      const versions = new Map<string, string>();
      const result = await current.process.run(
        { type: "ask", id: randomUUID(), question: operation, agents },
        async (id, query) => {
          if (!active() || !agentIds.includes(id)) throw new Error("Selection changed");
          await this.describe([id]);
          return readHistory(this.host.page, id, query, versions);
        },
      );
      await verifyHistory(this.host.page, versions);
      await this.describe(agentIds);
      if (!active() || (result.type === "proposal" && !agentIds.includes(result.agentId)))
        throw new Error("Selection changed");
      return result;
    } catch {
      return { type: "error", message: "Could not verify this request. Please ask again." };
    }
  }
}
