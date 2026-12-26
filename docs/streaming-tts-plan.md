# Streaming speech and live agent narration

Implementation proposal for Paseo, based on `a104cda`. Ship the two changes independently.

For a voice conversation that coordinates several coding agents, see the [GPT-Live sidecar proposal](gpt-live-sidecar.md).

1. **Stream audio from an existing `speak` call.** Start playback while the speech provider is still generating the first sentence. Preserve the tool's promise to wait for playback.
2. **Offer live narration of ordinary assistant replies.** Let a listener hear the first complete thought while Codex, Claude Code or Antigravity (Agy) continues writing. Keep narration off by default.

The first change helps every existing voice session that uses streaming PCM. It cannot reduce the time an agent takes to submit a complete tool call. The second change removes that wait for ordinary chat. Neither requires a new speech server, agent plugin or model-specific API.

## What to measure first

Use an isolated [development daemon](development.md) and the browser client. Select an OpenAI-compatible Speaking provider that streams raw PCM from `POST /v1/audio/speech`. Set the base URL through `/v1`, use a voice registered on that server, and keep credentials on the daemon. A Breeze TTS 2 deployment with a saved voice works. A controlled HTTP fixture is sufficient for development.

Record two baselines with the same voice, text and device. Use a single sentence that produces at least five seconds of audio, then a three-sentence answer. Record model warmup separately. Measure the following intervals with monotonic clocks on each side. Correlate events by opaque IDs. Never subtract timestamps from different machines.

| Interval                                                               | What it isolates                          |
| ---------------------------------------------------------------------- | ----------------------------------------- |
| First eligible agent text to first speech request                      | Time spent waiting for a speakable phrase |
| Speech request to first PCM byte, first emitted frame and response end | Provider delay and daemon buffering       |
| First frame received to first rendered sample                          | Client buffering and audio scheduling     |
| Local stop to silence                                                  | Interruption latency                      |

For an end-to-end number, trigger a fixed utterance from a test client and measure trigger to first rendered sample on that client. Report network path, sample rate, cold and warm runs, p50 and p95, underruns, and peak queued audio duration. Keep text, audio, headers and credentials out of telemetry.

## First release — stream PCM through the existing voice path

### Prove early playback

Start with a failing integration test. Have an HTTP fixture accept a normal speech request and return 400 ms of non-silent, mono, signed 16-bit little-endian PCM at 24 kHz. Hold the rest behind a test-controlled gate. Wait for playback to start **before** releasing the gate. Use a bounded test timeout. Then release a distinguishable second tone and verify that both tones play once, in order, without losing samples. A provider that buffers the whole response will fail deterministically.

Extend [OpenAI playback tests](../packages/server/src/server/speech/providers/openai/tts-playback.test.ts), [manager tests](../packages/server/src/server/agent/tts-manager.test.ts) and [client runtime tests](../packages/app/src/voice/voice-runtime.test.ts) as you implement each step.

### Deliver audio without waiting for the response to end

1. In the [OpenAI adapter](../packages/server/src/server/speech/providers/openai/tts.ts), replace the PCM `response.arrayBuffer()` path with incremental consumption of the SDK response body. Carry the cancellation signal through the request and reader. Preserve the declared sample rate and existing default for plain PCM. Keep complete-file handling for compressed and container formats. Reject missing bodies and incompatible media types before sending audio.
2. In [TTSManager](../packages/server/src/server/agent/tts-manager.ts), remove whole-segment collection for streaming PCM. Start with 40 ms frames, or 1,920 bytes at 24 kHz mono. HTTP reads can split a sample or contain many frames. Retain partial samples across reads. Hold at most one complete frame for finality, flush a short final frame at EOF and reject a dangling half-sample. Handle empty output without leaving an acknowledgement pending.
3. Reuse [`audio_output`](../packages/protocol/src/messages.ts). Keep one group per segment, a unique ID per frame, zero-based contiguous indexes, stable format and exactly one final flag on the last frame. Serialize groups in speech order even when later synthesis finishes first. Preserve sentence prefetch only within the memory budget. A prefetched response must have an active reader or a deferred request.
4. Track outstanding frame IDs in a set. Register before sending, retire each once and ignore duplicate, unknown and late confirmations. Resolve `speak` only after EOF and all applicable playback confirmations. Bound both prefetched and unconfirmed audio by duration. Start with one second total per session, reserve capacity for the current group, and pause upstream reads when full. Time out stalled readers and confirmations. Never block agent event delivery on the audio queue.

### Keep playback continuous

[Voice runtime](../packages/app/src/voice/voice-runtime.ts) orders chunks but currently awaits each `engine.play()`. Starting a player for each short frame risks audible gaps. Add a continuous PCM queue under the [audio engine](../packages/app/src/audio/) with enqueue, drain and immediate stop. Start with 80–120 ms of audio, play shorter finished groups immediately and schedule adjacent buffers against the same audio clock. Preserve sample-rate conversion across frame boundaries. Confirm frames after rendering, not on receipt. Keep existing handling for muted or intentionally discarded groups.

Prove this on web first. Check the Electron, native and GPUI backends before enabling each one. Follow [protocol compatibility](protocol-compatibility.md). If the new scheduling contract requires negotiation, advertise it on `server_info.features` and require explicit client opt-in before sending short frames. Keep existing complete-segment sessions working. Test both directions of app and daemon version drift.

### Handle interruption and failure

Route barge-in, Stop speaking, voice exit, agent switch and disconnect through the [voice session](../packages/server/src/server/session/voice/voice-session.ts) cancellation path. Invalidate the playback generation, abort active and prefetched requests, discard queued audio on both sides and settle pending promises. Verify the client can retire a partially played group without a final frame. Add a negotiated group-cancel signal if existing controls cannot do this. Ignore stale callbacks after a new utterance starts.

Test errors before the first byte, midstream disconnect, slow consumers, a missing confirmation and a provider returning a complete file. Never replay a partially heard sentence automatically. Surface a recoverable speech error and allow the next utterance to play. Stopping speech must leave the coding task running.

**Release gate.** The gated fixture plays before EOF. Captured PCM matches the source sample sequence. A steady stream faster than playback has no gaps, and a stalled client stays within the queue budget. Target p95 under 300 ms from first frame received to first sample and under 150 ms from local stop to silence on a warm browser over 30 runs. These are proposed targets. Report measured results and device limitations.

## Second release — narrate live assistant text

Add a per-session **Read replies aloud** control and a separate **Stop speaking** action. Explain that enabling narration sends eligible assistant prose to the configured speech provider. Keep one playback owner per session. Start at the current live position when enabled and clear the subscription on disconnect.

Use mutually exclusive sources. In voice mode keep the existing [`speak` instructions](../packages/server/src/server/voice-config.ts) and tool playback. In narration mode use ordinary assistant messages and omit voice-specific tool instructions. Never send the same reply down both paths. Test switching modes mid-turn.

### Select and segment the text

- Subscribe on the daemon to the active agent's [coalesced live assistant stream](agent-stream-performance.md) before UI reveal. Use the shared stream for Codex, Claude Code and ACP, including Agy. Exclude reasoning, tools, terminal output, user messages, subagents and history loads. Do not parse rendered UI text.
- Keep a cursor per session, agent, turn and message. Append deltas once. For cumulative snapshots, accept only the unseen suffix of a matching prefix. If an edit touches already spoken text, stop narration for that message. Discard pending text on cancellation, rewind or reconnect. Never replay history.
- Parse Markdown incrementally across event boundaries. Omit fenced and inline code, raw URLs and link destinations. Keep readable link labels and ordinary prose. Preserve inline vocal cues such as `(clears throat)` with the following phrase. Hold ambiguous markup until resolved. Drop unsafe unfinished fragments at turn end.
- Flush at a stable sentence boundary, including Chinese punctuation. Protect decimal points and abbreviations. For long replies use a clause boundary after about 500 ms of waiting, then the existing 260-character segment limit at a safe word boundary. Flush remaining safe prose once on completion. Never submit a cue on its own.
- Feed phrases into the first release's playback queue. Bound unsent text separately. If narration falls more than two segments behind, pause narration for that turn and offer resume from the live position. Keep the full chat visible and the coding task responsive.

### Verify the handoff from text to speech

Replay equivalent provider events for all three agents. Split this input at different character boundaries, including inside the cue, backticks and decimal. Hold the second sentence until the first starts playing.

> (clears throat) Version 2.5 is ready. I ran `npm run lint` and the checks passed.

Expect exactly two requests in order. The first retains the cue and version number. The second omits the command. Repeat with a final cumulative snapshot, a tool event, a fenced block split across updates and a reconnect. Confirm excluded content never reaches the HTTP fixture. Interrupt during the first phrase and verify the agent finishes its task silently.

**Release gate.** Speech starts before turn completion, each eligible phrase plays once, and disabled narration makes zero additional requests. Verify with one real session each for Codex, Claude Code and Antigravity. Record any untested provider or platform in the [QA evidence](qa.md).

## Rollout and recovery

Ship PCM playback and narration in separate pull requests. Include baseline and post-change timings, a playback recording using synthetic text, cancellation results, and the compatibility matrix. Update the [voice guide](../public-docs/voice.md) when controls ship. To roll back, disable narration first. Withdraw streaming negotiation to return existing voice sessions to complete-segment playback on their next connection. Keep provider settings and saved voices intact.
