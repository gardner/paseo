import { randomUUID } from "node:crypto";
import type { Readable } from "node:stream";
import type { SessionOutboundMessage } from "../messages.js";
import { parsePcmRateFromFormat } from "../speech/audio.js";
import type { TextToSpeechProvider } from "../speech/speech-provider.js";

const FRAMES_PER_SECOND = 25;

type Emit = (message: SessionOutboundMessage) => void;

// One producer per socket. Defer the next HTTP request until the current body has
// drained, so no unread prefetched response can compete for playback credit.
export class StreamingSpeech {
  private readonly outstanding = new Set<string>();
  private wake?: () => void;
  private readonly controller = new AbortController();
  private timer?: ReturnType<typeof setTimeout>;
  constructor(
    private readonly playbackId: string,
    private readonly voice: boolean,
    private readonly emit: Emit,
  ) {}
  confirm(id: string) {
    if (this.outstanding.delete(id)) this.wake?.();
  }
  cancel() {
    this.controller.abort();
  }
  private armTimeout() {
    clearTimeout(this.timer);
    this.timer = setTimeout(
      () => this.controller.abort(new Error("Speech playback timed out")),
      30000,
    );
  }
  private async waitForCredit(limit: number, signal: AbortSignal) {
    while (this.outstanding.size >= limit) {
      signal.throwIfAborted();
      await new Promise<void>((resolve) => {
        this.wake = () => {
          signal.removeEventListener("abort", this.wake!);
          resolve();
        };
        signal.addEventListener("abort", this.wake, { once: true });
      });
      this.wake = undefined;
    }
    signal.throwIfAborted();
  }
  async play(provider: TextToSpeechProvider, segments: string[], parent: AbortSignal) {
    const signal = AbortSignal.any([parent, this.controller.signal]);
    try {
      for (const text of segments) {
        await this.waitForCredit(FRAMES_PER_SECOND, signal);
        this.armTimeout();
        const result = await provider.synthesizeSpeech(text, { signal, streamPcm: true });
        const { stream, format } = result;
        await this.sendGroup(stream, format, signal);
      }
      await this.waitForCredit(1, signal);
    } catch (error) {
      const cancelled =
        parent.aborted ||
        (this.controller.signal.aborted && this.controller.signal.reason?.name === "AbortError");
      this.emit({
        type: "audio_output",
        payload: {
          playbackId: this.playbackId,
          playbackStatus: cancelled ? "cancelled" : "failed",
          id: randomUUID(),
          format: "pcm",
          audio: "",
          isVoiceMode: this.voice,
        },
      });
      if (!cancelled) throw error;
    } finally {
      clearTimeout(this.timer);
      this.outstanding.clear();
    }
  }
  private async sendGroup(stream: Readable, format: string, signal: AbortSignal) {
    const destroy = () => {
      stream.destroy();
    };
    signal.addEventListener("abort", destroy, { once: true });
    try {
      signal.throwIfAborted();
      const groupId = randomUUID();
      let index = 0;
      const send = async (bytes: Buffer, last: boolean) => {
        await this.waitForCredit(FRAMES_PER_SECOND, signal);
        const id = groupId + ":" + index;
        this.outstanding.add(id);
        this.emit({
          type: "audio_output",
          payload: {
            playbackId: this.playbackId,
            groupId,
            id,
            chunkIndex: index++,
            isLastChunk: last,
            format,
            isVoiceMode: this.voice,
            audio: bytes.toString("base64"),
          },
        });
      };
      if (/^(audio\/)?pcm\b/i.test(format)) {
        const rate = parsePcmRateFromFormat(format) ?? 24000;
        if (rate < 8000 || rate > 96000) throw new Error("Unsupported PCM rate");
        await this.frames(stream, 2 * Math.floor(rate / FRAMES_PER_SECOND), send, signal);
      } else {
        await this.waitForCredit(1, signal);
        const buffers: Buffer[] = [];
        for await (const chunk of stream) buffers.push(Buffer.from(chunk));
        if (buffers.length) await send(Buffer.concat(buffers), true);
        await this.waitForCredit(1, signal);
      }
    } finally {
      signal.removeEventListener("abort", destroy);
      destroy();
    }
  }
  private async frames(
    stream: Readable,
    size: number,
    send: (bytes: Buffer, last: boolean) => Promise<void>,
    signal: AbortSignal,
  ) {
    let frame = Buffer.alloc(size),
      used = 0;
    for await (const chunk of stream) {
      this.armTimeout();
      const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      for (let offset = 0; offset < bytes.length; ) {
        if (used === size) {
          await send(frame, false);
          frame = Buffer.alloc(size);
          used = 0;
          this.armTimeout();
          await this.waitForCredit(FRAMES_PER_SECOND, signal);
        }
        const count = bytes.copy(frame, used, offset);
        used += count;
        offset += count;
      }
    }
    signal.throwIfAborted();
    if (used % 2) throw new Error("Incomplete PCM sample");
    if (used) await send(frame.subarray(0, used), true);
  }
}
