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
  disable: () => void;
  agentId?: string;
  paused?: boolean;
  toggle: (agentId: string) => void;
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
  let focusedAgent: string | null = null;
  let narrator: string | undefined;
  let paused = false;
  let connected = false;
  function publish() {
    const available = connected && !!engine.createPcmQueue;
    useSpeechControls.setState({
      [serverId]: available ? { stop, disable, agentId: narrator, paused, toggle } : undefined,
    });
  }
  function connect(enabled: boolean) {
    connected = enabled;
    if (!enabled) clear();
    else publish();
  }
  function disable() {
    if (!narrator || !playbackId) return;
    const id = playbackId;
    const agent = narrator;
    clear();
    void client
      .setVoiceMode(false, agent, id, "disableNarration")
      .catch((error) => report(error.message));
  }
  async function enable(agentId: string) {
    if (!connected || !engine.createPcmQueue || (focusedAgent && focusedAgent !== agentId)) return;
    interrupt();
    if (narrator !== agentId) disable();
    const id = String(++sequence);
    playbackId = id;
    narrator = agentId;
    paused = false;
    publish();
    try {
      const pcm = await engine.createPcmQueue();
      if (playbackId !== id) return;
      queue = pcm;
      await client.setVoiceMode(false, agentId, id, "narrate");
    } catch (error) {
      if (playbackId === id) {
        clear();
        report(error instanceof Error ? error.message : "Speech unavailable");
      }
    }
  }
  function toggle(agentId: string) {
    if (narrator === agentId && !paused) disable();
    else void enable(agentId);
  }
  function focus(agentId: string | null) {
    focusedAgent = agentId;
    if (narrator && narrator !== agentId) disable();
  }
  let playbackId: string | undefined;
  let generation = new AbortController();
  let playing = false;
  let pending = 0;
  function finish() {
    if (playing && !narrator) runtime.onAssistantAudioFinished(serverId);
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
    narrator = undefined;
    paused = false;
    publish();
  }
  function stop() {
    if (!playbackId) return;
    if (narrator) {
      paused = true;
      publish();
    }
    interrupt();
    playbackId = String(++sequence);
    void client
      .setVoiceMode(false, narrator, playbackId, "stop")
      .catch((error) => report(error.message));
  }
  async function setVoiceMode(enabled: boolean, agentId?: string) {
    disable();
    clear();
    if (
      enabled &&
      engine.createPcmQueue &&
      client.getLastServerInfoMessage()?.features?.streamingSpeech
    ) {
      queue = await engine.createPcmQueue();
      playbackId = String(++sequence);
      publish();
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
      if (frame.playbackStatus === "paused") {
        interrupt();
        paused = true;
        publish();
        return;
      }
      interrupt();
      if (frame.playbackStatus === "failed") report("Speech playback failed");
      return;
    }
    const signal = generation.signal;
    if (frame.isVoiceMode && !runtime.shouldPlayVoiceAudio(serverId)) {
      await client.audioPlayed(frame.id);
      return;
    }
    if (!playing) {
      playing = true;
      if (frame.isVoiceMode) runtime.onAssistantAudioStarted(serverId);
      if (paused) {
        paused = false;
        publish();
      }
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
  return { receive, setVoiceMode, connect, focus, interrupt, disable };
}
