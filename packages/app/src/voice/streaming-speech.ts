import { Buffer } from "buffer";
import { create } from "zustand";
import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import type { SessionOutboundMessage } from "@getpaseo/protocol/messages";
import type { AudioEngine, AudioPlaybackSource } from "@/audio";
import { parsePcmSampleRate } from "@/audio/pcm";
import type { VoiceRuntime } from "./voice-runtime";

type Output = Extract<SessionOutboundMessage, { type: "audio_output" }>["payload"];
type Queue = Awaited<ReturnType<NonNullable<AudioEngine["createPcmQueue"]>>>;
interface Controls {
  stop: () => void;
}
export const useSpeechControls = create<Record<string, Controls | undefined>>(() => ({}));
let sequence = 0;
export function createSpeechSession(
  serverId: string,
  client: DaemonClient,
  engine: AudioEngine,
  runtime: VoiceRuntime,
  report: (message: string) => void,
) {
  let queue: Queue | undefined;
  let playbackId: string | undefined;
  let generation = new AbortController();
  let playing = false;
  let pending = 0;
  function finish() {
    if (playing) runtime.onAssistantAudioFinished(serverId);
    playing = false;
  }
  function interrupt() {
    generation.abort();
    generation = new AbortController();
    queue?.stop();
    pending = 0;
    finish();
  }
  function clear() {
    interrupt();
    playbackId = undefined;
    queue = undefined;
    useSpeechControls.setState({ [serverId]: undefined });
  }
  function stop() {
    if (!playbackId) return;
    interrupt();
    playbackId = String(++sequence);
    void client
      .setVoiceMode(false, undefined, playbackId, "stop")
      .catch((error) => report(error.message));
  }
  async function setVoiceMode(enabled: boolean, agentId?: string) {
    clear();
    if (
      enabled &&
      engine.createPcmQueue &&
      client.getLastServerInfoMessage()?.features?.streamingSpeech
    ) {
      queue = await engine.createPcmQueue();
      playbackId = String(++sequence);
      useSpeechControls.setState({ [serverId]: { stop } });
    }
    try {
      await client.setVoiceMode(enabled, agentId, playbackId);
    } catch (error) {
      clear();
      throw error;
    }
  }
  async function receive(frame: Output, file: () => AudioPlaybackSource) {
    if (!queue || frame.playbackId !== playbackId) return;
    if (frame.playbackStatus) {
      interrupt();
      if (frame.playbackStatus === "failed") report("Speech playback failed");
      return;
    }
    const signal = generation.signal;
    if (!runtime.shouldPlayVoiceAudio(serverId)) {
      await client.audioPlayed(frame.id);
      return;
    }
    if (!playing) {
      playing = true;
      runtime.onAssistantAudioStarted(serverId);
    }
    pending++;
    try {
      if (/^(audio\/)?pcm\b/i.test(frame.format)) {
        await queue.enqueue(
          Buffer.from(frame.audio, "base64"),
          parsePcmSampleRate(frame.format) ?? 24000,
          !!frame.isLastChunk,
        );
      } else await engine.play(file(), signal);
      if (signal.aborted) return;
      pending--;
      if (!pending && frame.isLastChunk) finish();
      await client.audioPlayed(frame.id);
    } catch {
      if (!signal.aborted) {
        stop();
        report("Speech playback failed");
      }
    }
  }
  return { receive, setVoiceMode, clear, interrupt };
}
