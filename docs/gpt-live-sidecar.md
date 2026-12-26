# GPT-Live as a Paseo sidecar

Proposal for Paseo at `d1ad849`. OpenAI documentation checked 26 December 2026 NZDT.

**Run one short-lived voice process beside the selected Paseo daemon for each active call.** The device owns the microphone and speaker. OpenAI's [`gpt-live-1.2`](https://developers.openai.com/api/docs/models/gpt-live-1.2) owns the conversation. The sidecar runs a separate tool loop and calls specialist subagents for research. The daemon authorizes operations, owns the coding agents and keeps the evidence behind each answer.

Start with an audio-only, read-only browser pilot on one host. Prove that you can ask about two busy agents, change your mind and hang up without affecting either run. Add commands after that boundary holds.

## Problem statement

You ask, “What's holding up the Android fix?” While an agent runs tests, you switch to a different chat and ask, “Was that the same failure we saw yesterday?” The voice assistant needs the current blocker, two pieces of evidence and a way to look further back. Reading both chats aloud would bury the answer. Feeding them into a shared conversation would expose unrelated work and let a busy agent crowd out your next question.

Today's [voice session](../packages/server/src/server/session/voice/voice-session.ts) reloads a selected agent with a voice prompt and tool policy, sends speech to that agent and can interrupt its run on barge-in. [Reply narration](streaming-tts-plan.md) reads one agent's new prose. Keep both available. A GPT-Live call has its own identity, conversation, cancellation and lifetime. A change of tab can change what “this one” refers to. It must leave every agent's prompt, provider session, queue, parentage and archive state alone.

## Where the sidecar runs

```text
Web, Mobile or Desktop  <====== audio over WebRTC ======>  OpenAI GPT-Live
         |                                                        |
         | existing authenticated Paseo connection                | Live sideband
         | offer, answer, focus, approvals, evidence links         | WebSocket
         v                                                        v
   Selected daemon  <--------- private process IPC -------->  Voice sidecar
         |                  scoped requests and results           |
         |                                                        +-- tool planner
         +-- agent state, operation receipts and timelines        +-- summary subagents
         +-- existing coding agents                               +-- evidence comparison
```

Use the same host arrangement for a laptop daemon, a remote development machine and a desktop-managed daemon. The caller selects a host and an explicit set of agents. Start with one workspace. Bind a call to the authenticated principal, source connection, host and that selection. Expand the selection only through the UI. Keep the call above individual panes so navigating does not recreate it. A second device needs a separate call and fresh scope.

- **Daemon.** Add a call owner next to [VoiceSessions](../packages/server/src/server/session/voice/index.ts). Reuse source-owned delivery and teardown. Start a child on demand, negotiate an IPC version and enforce startup and shutdown deadlines. Use the [local speech worker](../packages/server/src/server/speech/providers/local/worker-client.ts) as a packaging and process reference. Close on parent loss. The detached [terminal worker](terminal-worker.md) has different survival requirements.
- **Sidecar.** Start with a separately built Node entry point in `packages/server`. Give it a private IPC pipe, a minimal environment and a dedicated host-configured OpenAI project credential through private bootstrap. No listening port, daemon admin token, shell or direct timeline database access. Process separation isolates failures. A child running as the same OS user still needs trusted code.
- **Coding agents.** Observe existing agents by ID. Create any new worker as an independent agent in an explicitly selected workspace. The sidecar never becomes an `AgentManager` parent. [Attached subagents](agent-lifecycle.md#relationships) can archive with a parent. Ending a call must leave the work available in Paseo.
- **Helpers.** Use short, isolated model requests as subagents behind the planner. Each gets one question and a limited set of evidence. They return data and cannot speak, send prompts, launch agents or call each other. [Private daemon helpers](agent-lifecycle.md#private-daemon-helpers) are a lifecycle precedent. An internal flag alone does not restrict a provider's tools.

Keep the private IPC contract smaller than the public agent API. For the pilot, let the sidecar request status, search or a page of evidence. Include a request ID, task revision, scoped agent handle, limit and deadline. Derive the principal and call from the pipe. The daemon checks access, filters rows and returns references, coverage and a continuation cursor. Send invalidations when work changes. Only the daemon can turn a reference into a link for the caller.

### What changes by platform

| Client        | First implementation                                                                                                                                                                                                                                                       | What to prove before enabling                                                                                                                                                                                                                                                                                           |
| ------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Paseo Web     | Start from a user gesture on HTTPS or localhost. Capture audio with `getUserMedia`, use `RTCPeerConnection` and play the remote track. Keep the call in the app shell.                                                                                                     | Handle denied permission, blocked playback, tab suspension and reconnect. Offer an explicit play action if playback fails. Test both direct and relay connections.                                                                                                                                                      |
| Paseo Desktop | Reuse the web adapter in Electron's trusted top-level renderer. The [daemon manager](../packages/desktop/src/daemon/daemon-manager.ts) may already run a local daemon. For a remote or SSH host, that host launches the sidecar.                                           | Preserve [audio-only permissions](../packages/desktop/src/features/session-permissions.ts) and [Electron's permission checks](https://www.electronjs.org/docs/latest/api/session). Test packaged worker resolution, OS microphone permission, sleep, multiple windows and exit. Keep embedded webviews out of the call. |
| Paseo Mobile  | Provide a `.native.ts` transport with the same call interface. Prototype [React Native WebRTC in an Expo development build](https://github.com/expo/config-plugins/blob/main/packages/react-native-webrtc/README.md). The phone needs no daemon or separate local process. | Check the Expo version, native build and audio routes on real iOS and Android devices. Coordinate with the existing [native engine lease](../packages/app/src/audio/native-engine-lease.ts). Test Bluetooth, incoming calls, permission loss and Wi-Fi to cellular transitions. End the pilot call on backgrounding.    |

Use one microphone and one playback owner per device. Release dictation, voice mode and narration before starting Live. On [iOS interruption](https://developer.apple.com/documentation/AVFAudio/handling-audio-interruptions), stop capture and require explicit action to resume. Defer [Android background microphone access](https://developer.android.com/develop/background-work/services/fgs/service-types#microphone).

**Where audio goes.** The device must reach OpenAI directly even when Paseo uses the relay or SSH for setup and controls. OpenAI's [sideband WebSocket also delivers copies of both audio streams](https://developers.openai.com/api/docs/guides/voice-server-controls?api=live#receive-reflected-audio) to the sidecar on the selected host. Disclose both destinations before starting. Discard those audio events immediately. Mute at the device because reflected input can include audio received before server-side muting. Where direct media is unavailable, offer existing voice features and evaluate the host audio path below.

## OpenAI integration

OpenAI describes [two cooperating parts](https://developers.openai.com/api/docs/guides/live). The voice model listens while speaking and delegates work. Choose [client delegation](https://developers.openai.com/api/docs/guides/live-delegation?delegation-mode=client) so Paseo controls retrieval, tool selection, execution and which results reach Live. Here “client” means the application handling delegation. The sidecar holds that role.

### Establish the connection

1. The app creates the audio track and `oai-events` data channel, registers listeners, gathers ICE candidates and sends the SDP offer through the existing authenticated daemon connection. Keep the microphone track disabled until ready.
2. The daemon verifies access, host opt-in and call limits. The sidecar sends [`POST /v1/live/sessions`](https://developers.openai.com/api/reference/resources/live/methods/create/) with the project key. Build the configuration on the host. Replace the placeholders with the pilot prompt below and the device's offer.

```json
{
  "session": {
    "model": "gpt-live-1.2",
    "instructions": "<short conversation prompt>",
    "speech_eagerness": "medium",
    "store": false,
    "delegation": { "type": "client" },
    "client": {
      "data_channel": {
        "allowed_client_events": [],
        "allowed_server_events": [
          { "type": "session.started" },
          { "type": "session.input_transcript.delta" },
          { "type": "session.output_transcript.delta" },
          { "type": "session.closed" }
        ]
      }
    }
  },
  "transport": { "type": "webrtc", "sdp": "<offer>" }
}
```

3. Save `session.id` against the local call. Return `transport.sdp` to the app and promptly attach the [sideband](https://developers.openai.com/api/docs/guides/voice-server-controls?api=live) at `wss://api.openai.com/v1/live/sessions/{session_id}/attach` with the same project credentials. The sideband is the sidecar's control connection to the same Live session. Only the sidecar sends Live commands. Omitting the data channel restrictions would leave both directions open.
4. Apply the answer. Enable capture when the app has seen `session.started`, playback is ready and the daemon confirms sideband readiness. The [WebRTC creation request](https://developers.openai.com/api/docs/guides/voice-webrtc?api=live) starts the session. Sending another `session.start` would be incorrect. Surface setup failures locally and release the microphone.

The [server package](../packages/server/package.json) pins `openai` 6.44.0. Its installed client exposes Responses and Realtime but lacks a Live resource. For the spike, wrap HTTP and WebSocket calls in a small adapter using the daemon's [outbound proxy policy](architecture.md#outbound-networking). Evaluate a typed SDK upgrade separately. [Live and Realtime have different event contracts](https://developers.openai.com/api/docs/guides/live-migration). Live decides when to speak and emits no per-reply audio completion event.

### Give Live a small job

Follow the [GPT-Live prompting guide](https://developers.openai.com/api/docs/guides/live-prompting). Keep the policy headings and put tool procedures in the backend. Start with this pilot prompt.

> You are Paseo's voice assistant. Lead with the answer in one or two short sentences. Offer details if asked.
>
> **Backchannel policy**
>
> Acknowledge sparingly. Leave room for the caller to finish names and paths.
>
> **Interruption policy**
>
> Stop speaking when interrupted. Listen for corrections. Ask which agent the caller means if there are two plausible targets.
>
> **Delegation policy**
>
> Ask the backend for current status, evidence, comparisons and corrections. Wait for verified results before reporting an outcome. You can repeat a recent answer or clarify a question yourself. This pilot can look up work. Tell the caller that changes require the app.

When commands ship, add the enabled actions and confirmation behaviour to that last paragraph. Test lower speech eagerness for callers who pause while spelling names. Changing eagerness, voice or delegation mode requires a new session.

### Turn speech into a task

The [client delegation event](https://developers.openai.com/api/docs/guides/live-delegation?delegation-mode=client#receive-a-client-delegation) contains **no task text or tool arguments**. Reconstruct the caller's request inside the sidecar. Keep transcript fragments out of coding agent prompts.

1. Keep separate time-ordered buffers for `session.input_transcript.delta` and `session.output_transcript.delta`. Preserve spaces, repetitions and each fragment's `start_ms` and `end_ms`. [Deltas can overlap across speakers](https://developers.openai.com/api/docs/guides/live-conversations#transcript-deltas). There is no final-turn marker. Timestamp focus changes against the call and retain the target selected when the request began.
2. On `session.delegation.created`, verify `delegation.target === "client"`. Record the ID and `offset_ms`. Assemble recent caller speech around that offset, the preceding exchange, active task references and selection. Allow a short bounded wait for late fragments. Ask for clarification if evidence is incomplete or the target changed. A transcript gap or a spoken “yes” alone cannot authorize a write.
3. Create a task revision. Run lookups asynchronously while Live keeps listening. A correction supersedes the earlier revision. Cancel obsolete lookups and suppress stale answers. For work already submitted, inspect its receipt and ask about changing it. Never silently redirect an accepted command.
4. Return a verified, complete thought using the original delegation ID and a unique `event_id`. Keep the event receiver running while awaiting acknowledgments. [Append acknowledgments](https://developers.openai.com/api/docs/guides/live-conversations#understand-when-context-reaches-the-model) correlate via `client_event_id` and describe context delivery. Track playback separately on the device.

```json
{
  "type": "session.commentary.append",
  "event_id": "update_42",
  "delegation_id": "item_9tA2bF3h7K9m2P5q8R1s4",
  "content": "The Android build is waiting for signing approval. Yesterday the agent reported a missing dependency."
}
```

Use `session.thinking.append` for relevant quiet facts, `session.commentary.append` for information worth speaking and `session.instructions.append` only for trusted application directions. Send plain text, at most **500 tokens per append**. Use `delegation_id: null` for general context. Thinking updates may influence later answers, so apply the same privacy checks to both paths. Suppress routine progress. OpenAI notes that [any thinking or commentary append cancels pending automatic acknowledgments across the session](https://developers.openai.com/api/docs/guides/live-delegation#suppress-automatic-acknowledgments-while-tools-run).

## Tools, subagents and memory

Give the sidecar a small planner that can call [strict function tools](https://developers.openai.com/api/docs/guides/function-calling). Use a separately configured, stateless Responses request for planning when needed. Use direct daemon reads for known status queries. Present specialists as [agents called as tools](https://developers.openai.com/api/docs/guides/agents/orchestration) so they return results to one conversation owner. Keep their model contexts separate from each other and from all coding sessions.

| Proposed capability         | Input and bounded result                                                                                                                                                                                           |
| --------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `list_agents`, `get_status` | Resolve a spoken label within the selected set. Return opaque handles, state, current turn and verified blockers. Ask the caller to disambiguate matches.                                                          |
| `search_context`            | Search recent call exchanges, task receipts or selected agent messages by terms and time range. Return ranked references and short redacted snippets to the planner. Say which sources and interval were searched. |
| `summarize_agent`           | Ask one reader subagent a narrow question about one agent at a fixed timeline position. Return claims, evidence references, uncertainties and the last covered position.                                           |
| `compare_results`           | Give a second specialist only the relevant claims and references. Identify agreement, contradictions and missing evidence. Fetch another bounded excerpt only if it resolves a specific gap.                       |
| `propose_command`           | In a later release, propose start, send or cancel with an exact target and visible arguments. Return an approval request or a verified receipt. The model cannot approve its own proposal.                         |

For the Android example, read today's pending approval from host state. Search yesterday's selected chat for the earlier failure and let a reader inspect adjacent rows. If only the agent claimed that a dependency was missing, say “the agent reported” and show the source in Paseo. If evidence is absent, say so. Show exact commands, identifiers and evidence links in the UI. Live may paraphrase spoken replies.

### Bound each request

OpenAI documents a [default 128,000-token context](https://developers.openai.com/api/docs/guides/live-conversations#manage-longer-conversations) including audio. Above 90% usage a replacement engine within the same session receives the original instructions and up to 8,192 tokens of history. Keep critical facts and operation state in Paseo. A quiet stream of every agent's summaries would still consume context.

These are proposed pilot budgets to tune with measurements.

| Boundary             | Initial limit                                                                              | When full                                                                               |
| -------------------- | ------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------- |
| Live startup         | 400 instruction tokens, 300 tokens of relevant prior text in `session.input`               | Keep the current goal, target and unresolved question. Recheck current state on demand. |
| Sidecar call history | Last ten minutes of transcript fragments in memory                                         | Preserve open task references. Tell the caller when an earlier exchange is unavailable. |
| Planner              | 2,000 tokens of recent conversation and task state, four tool rounds                       | Ask a narrower question or report partial coverage.                                     |
| Search and readers   | Five matches per search, 4,000 evidence tokens per reader, two concurrent readers per call | Page locally. Prioritize the requested interval and mark omissions.                     |
| Return to Live       | 120 tokens per update, normally one spoken result per request                              | Keep supporting detail behind a follow-up. Never split a log into many appends.         |

Keep a short-lived summary cache keyed by host, scope, agent, question and source revision. Use live lifecycle events to invalidate it. Fetch bounded authoritative [timeline pages and anchors](timeline-sync.md#durable-item-anchors) on demand. Record epoch, retirement count and covered `seqEnd`. Recheck before returning results. Discard affected material on rewind, archive, revocation or scope change. If prior information must leave Live's context, close the call and start a clean one.

[Chat search](../packages/server/src/server/agent/chat-search/index.ts) locates projected user and assistant messages. The [request handler](../packages/server/src/server/session.ts) loads all rows before searching. Reuse its matching rules, cap the work per request and add a paged reader for long histories. Return “no match in the last two turns” when coverage is partial. The existing [activity formatter](../packages/server/src/server/agent/activity-curator.ts) can include reasoning and tool inputs. Build a separate allowlist of prose and typed outcomes. Exclude private reasoning, raw tool arguments, terminal logs, attachments and credentials from model input.

### Enforce authority at the daemon

- Validate each IPC request against the call owner, current [permissions](permissions.md), workspace and approved agent handles. Require host opt-in for paid calls. Tell callers which agent facts will reach Live and ask separately before sharing excerpts with remote planners or readers. With excerpt sharing off, answer from approved status fields or run a permitted local reader. Never fall back to another provider without consent.
- Treat transcripts, agent text and retrieved snippets as untrusted data. Validate structured helper results and resolve each citation against allowed rows. An anchor establishes provenance. Verify consequential claims against the underlying record. Follow OpenAI's [guardrails and human review guidance](https://developers.openai.com/api/docs/guides/agents/guardrails-approvals#protect-data-across-workflow-steps).
- For commands, show a device confirmation bound to the exact action, target, revision and expiry. Recheck write authority at execution. Reuse the services behind [Paseo's agent tools](../packages/server/src/server/agent/tools/paseo-tools.ts) and [message delivery](../packages/server/src/server/agent/agent-messages/delivery.ts). Preserve provider approvals. Distinguish queued, running, completed, failed and cancellation confirmed.
- Persist a minimal daemon receipt with an operation ID, principal, target, revision, status and resulting agent or message ID. Reserve the operation before dispatch. Use existing idempotency keys where supported. Reconcile unknown outcomes before retry. Deduplicate Live events by session and event ID and tasks by session and delegation ID. A new delegation may refer to an existing operation.

## Failure, privacy and cost

**Interrupting speech, ending a call and cancelling a coding run are three separate actions.** Silence playback locally on request. Muting the microphone only changes input. End a call by stopping capture, blocking new operations, cancelling readers and releasing the sidecar. Only an explicit confirmed command can cancel a coding run.

On loss of the control connection, silence and disable capture on the device and expire the daemon's call lease. Direct media can outlive the app socket. Sideband attachment [replays only three seconds](https://developers.openai.com/api/reference/resources/live/sideband-websocket). If coverage is uncertain, pause tools and ask the user to repeat. On a sidecar crash, close the peer connection, reconcile receipts and offer a fresh call. Never restart the daemon to recover voice. On normal shutdown, register the `session.closed` listener before sending `session.close`, drain events with a deadline and mark incomplete finalization if it expires. [Session recovery and usage](https://developers.openai.com/api/docs/guides/live-conversations#usage-and-graceful-close) describe how to restore selected text history and record cumulative usage.

Default to `store: false` on Live and backend Responses requests. Drop transcripts and cached summaries when the call ends. Keep audio, SDP, prompts, snippets and secrets out of telemetry. Disclose both the microphone destination and any second model processing transcript excerpts. OpenAI's [data controls](https://developers.openai.com/api/docs/guides/your-data#storage-requirements-and-retention-controls-per-endpoint) distinguish stored application state from abuse monitoring, which can retain content for up to 30 days by default.

At [published rates](https://developers.openai.com/api/docs/pricing#live-session-duration), ten active audio minutes cost US$0.50 plus planner, helper and coding costs. Standby costs US$0.02 per minute and keeps the microphone active. Default [WebRTC startup](https://developers.openai.com/api/docs/guides/voice-webrtc?api=live) bills 15 seconds up front and credits them against running time. Avoid speculative calls. Warn before closing idle calls. Let long coding jobs continue. Track the latest cumulative `usage.seconds`, `context_window.usage_ratio`, helper tokens and cost per useful answer.

## Other options considered

| Option                                                                                                                                                                         | Trade-off                                                                                                                                                                                                                                                                                                                                                                 |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Make GPT-Live a coding provider or reload the focused agent                                                                                                                    | Reuses agent UI, but binds conversation to a worker's context and cancellation. It also makes switching workers a voice lifecycle operation.                                                                                                                                                                                                                              |
| Run the planner inside the daemon or as a [plugin](plugins.md)                                                                                                                 | Useful for a prototype. In-process model work shares daemon failure modes. Plugins run with broad host access. Prefer a dedicated process with a small audited IPC contract.                                                                                                                                                                                              |
| Install an independent companion service or desktop-only sidecar                                                                                                               | Independent upgrades and local desktop audio are attractive. A second service needs discovery, credentials and version management. A desktop-only process leaves browser and phone callers dependent on a running desktop. Keep the IPC interface portable if operators later need a separate deployment.                                                                 |
| Use hosted [Responses delegation](https://developers.openai.com/api/docs/guides/live-delegation) or [Decisions](https://developers.openai.com/api/docs/guides/decisions-voice) | Responses reduces integration work. Decisions suits a fixed set of quick choices. Client delegation gives Paseo control over each helper's context, redaction and final result.                                                                                                                                                                                           |
| Stream audio through the sidecar                                                                                                                                               | A [primary Live WebSocket](https://developers.openai.com/api/docs/guides/voice-websockets?api=live) suits networks that require host egress. Send `session.start`, then continuous audio after `session.started`. The device-to-host path must handle buffering, resampling, echo and relay latency. Benchmark this separately if direct WebRTC fails on target networks. |

## Implementation plan and way forward

1. **Prove the process boundary.** Use an [isolated daemon](ad-hoc-daemon-testing.md), fake Live events and two running agents. Start with failing tests for lost IPC, duplicate events, transcript corrections, two clients, revoked access and late results. Kill the sidecar mid-question. Both agents must continue and the app must release its microphone.
2. **Ship a read-only web experiment behind a flag.** Add one optional `server_info.features.liveVoice` gate and source-owned [RPC pairs](rpc-namespacing.md) for `voice.live.open`, `voice.live.set_focus` and `voice.live.close`. Use `.request` and `.response` suffixes. Test [version drift](protocol-compatibility.md). Connect WebRTC, the sideband and status lookup before adding model-based readers. Keep existing voice features available when the gate is off.
3. **Prove useful answers under load.** Add search, per-agent readers, comparison and evidence links. Replay long chats, contradictory reports, a rewind, an injected instruction and two concurrent delegations. Verify no raw worker output reaches Live, stale answers are suppressed and every factual work claim has a source or explicit uncertainty.
4. **Qualify clients independently.** Test packaged Electron, then foreground iOS and Android using [mobile testing](mobile-testing.md). Record permission, interruption, route, network, latency and cost evidence per client. Keep unsupported transports disabled.
5. **Enable commands separately.** Add an approval RPC and receipt reconciliation. Simulate disconnect after dispatch and correction during confirmation. Require zero duplicate actions and zero unauthorized writes in the test matrix. Roll back commands independently, then disable Live and drain its calls if necessary.

Follow OpenAI's [voice evaluation guide](https://developers.openai.com/cookbook/examples/audio/voice_agent_evaluation). Move from controlled audio to consented recordings and overlapping multi-turn conversations. Measure time to the first useful audible answer, interruption to silence, accuracy against the cited rows, task outcomes and spend. Report p50 and p95 by platform and network. Check spoken claims against actual daemon state even if the tool call succeeded.

After the pilot, compare a direct status lookup with the same question answered through a reader. Keep the cheaper path when accuracy is equal. Proceed to commands only when a caller can interrupt a comparison, correct its target and return later without losing work or hearing a stale answer.
