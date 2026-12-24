import MarkdownIt from "markdown-it";
import type { AgentStreamEvent } from "../../agent/agent-sdk-types.js";

export interface NarrationContext {
  text: string;
  messageId?: string;
  seq: number;
}

const markdown = new MarkdownIt({ html: false });
const MAX_MESSAGE = 16384;
const MAX_PHRASE = 260;

// Markdown can reinterpret earlier text as a link or code span when a closing
// delimiter arrives. Only commit a prefix whose markup has been resolved.
function prose(source: string) {
  let result = "";
  for (const block of markdown.parse(source, {})) {
    if (block.type !== "inline") continue;
    for (const token of block.children ?? []) {
      if (token.type === "text") result += token.content;
      if (["code_inline", "softbreak", "hardbreak"].includes(token.type)) result += " ";
    }
    result += " ";
  }
  const safe = result.split(/[`[<]|~~~|\]\(/, 1)[0];
  return safe
    .replace(/(?:\b[a-z]+:\/\/|\bwww\.)\S*/gi, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function phraseLength(text: string, final: boolean, clause: boolean, trailingSpace: boolean) {
  const limit = text.slice(0, MAX_PHRASE);
  for (const match of limit.matchAll(/[。！？]|[.!?](?=\s|$)/gu)) {
    const end = match.index + 1;
    if (end === text.length && !final && !trailingSpace && !/[。！？]/u.test(match[0])) {
      if (!clause || /\d\.$/.test(text)) continue;
    }
    if (/\b(?:mr|mrs|ms|dr|prof|vs|etc|e\.g|i\.e|[A-Z])\.$/i.test(text.slice(0, end))) continue;
    return end;
  }
  if (text.length > MAX_PHRASE) {
    const space = limit.lastIndexOf(" ");
    return space > 0 ? space : Array.from(limit).slice(0, -1).join("").length;
  }
  if (final) return text.length;
  if (clause) return ([...limit.matchAll(/[,;:，；：](?:\s|$)/gu)].at(-1)?.index ?? -1) + 1;
  return 0;
}

export class Narration {
  private raw = "";
  private committed = "";
  private messageId?: string;
  private turnId?: string;
  private timer?: ReturnType<typeof setTimeout>;
  private pending: string[] = [];
  private busy = false;
  private paused = false;
  private skipMessage = false;
  private seq = -1;
  constructor(
    readonly agentId: string,
    private readonly speak: (phrase: string) => Promise<void>,
    private readonly onPause: () => void,
    private readonly cancel: () => void,
    context: NarrationContext | null | undefined,
  ) {
    // Seed the parser at the live boundary. Never submit the existing prefix.
    this.skipMessage = context === undefined;
    if (context) {
      this.messageId = context.messageId;
      this.seq = context.seq;
      this.skipMessage = context.text.length > MAX_MESSAGE;
      if (!this.skipMessage) {
        this.raw = context.text;
        this.committed = prose(this.raw);
      }
    }
  }
  private resetMessage() {
    clearTimeout(this.timer);
    this.timer = undefined;
    this.raw = "";
    this.committed = "";
    this.messageId = undefined;
    this.skipMessage = false;
  }
  stop() {
    this.paused = true;
    this.pending = [];
    this.resetMessage();
    this.cancel();
  }
  handle(event: AgentStreamEvent, seq?: number) {
    if (event.type === "turn_started") {
      this.resetMessage();
      this.turnId = event.turnId;
      this.paused = false;
      return;
    }
    if ("turnId" in event && this.turnId && event.turnId && event.turnId !== this.turnId) return;
    if (event.type === "turn_failed" || event.type === "turn_canceled") {
      this.stop();
      return;
    }
    if (event.type === "turn_completed") {
      this.flush(true);
      this.resetMessage();
      this.turnId = undefined;
      return;
    }
    if (this.paused || event.type !== "timeline") return;
    if (seq !== undefined) {
      if (seq <= this.seq) return;
      this.seq = seq;
    }
    if (event.item.type !== "assistant_message") {
      if (event.item.type === "tool_call" || event.item.type === "reasoning") {
        this.flush(true);
        this.resetMessage();
      }
      return;
    }
    // Provider adapters emit append-only deltas, including for final snapshots.
    // Sequence numbers distinguish duplicate delivery from repeated words.
    this.append(event.item.text, event.item.messageId);
  }
  private append(text: string, messageId?: string) {
    if (this.messageId && messageId && messageId !== this.messageId) {
      this.flush(true);
      this.resetMessage();
    }
    this.messageId = messageId;
    if (this.skipMessage) return;
    if (this.raw.length + text.length > MAX_MESSAGE) {
      this.skipMessage = true;
      return;
    }
    this.raw += text;
    if (/[\s。！？]/u.test(text)) this.flush(false);
    if (!this.timer)
      this.timer = setTimeout(() => {
        this.timer = undefined;
        this.flush(false, true);
      }, 500);
  }
  private flush(final: boolean, clause = false) {
    if (this.paused || this.skipMessage || !this.raw) return;
    const plain = prose(this.raw);
    if (!plain.startsWith(this.committed)) {
      this.skipMessage = true;
      return;
    }
    let rest = plain.slice(this.committed.length).trimStart();
    while (rest) {
      const end = phraseLength(rest, final, clause, /\s$/.test(this.raw));
      if (!end) return;
      const phrase = rest.slice(0, end).trim();
      if (/^\([^)]*\)$/.test(phrase)) return;
      if (this.pending.length >= 2) {
        this.paused = true;
        this.pending = [];
        this.cancel();
        this.onPause();
        return;
      }
      this.pending.push(phrase);
      void this.drain();
      rest = rest.slice(end).trimStart();
      this.committed = plain.slice(0, plain.length - rest.length).trimEnd();
    }
  }
  private async drain() {
    if (this.busy) return;
    this.busy = true;
    try {
      while (this.pending.length) await this.speak(this.pending.shift()!);
    } catch {
      // The streaming transport already sent the recoverable failure to this listener.
      this.pending = [];
      this.paused = true;
    } finally {
      this.busy = false;
    }
  }
}
