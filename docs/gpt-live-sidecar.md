# GPT-Live as a Paseo sidecar

Use GPT-Live to ask about several coding agents, draft prompts for them, start independent work or stop a particular run. Each call gets its own voice conversation and a short-lived Node process beside the selected daemon. Closing the call leaves the agents running.

## Enable and use it

1. Set `PASEO_LIVE_OPENAI_API_KEY` in the environment that launches the Paseo daemon. Use a dedicated OpenAI project with access to [GPT-Live 1.2](https://developers.openai.com/api/docs/models/gpt-live-1.2) and [GPT-5.4 mini](https://developers.openai.com/api/docs/models/gpt-5.4-mini). Keep the key on the host. The daemon worker takes it out of its environment before launching agents. Set a project budget and monitor [Live duration and model usage](https://developers.openai.com/api/docs/pricing#live-session-duration).
2. Connect with a matching app and a principal with both `workspace.read` and `workspace.write`. In an existing chat, open the composer's attachment menu and choose **GPT-Live**. The feature appears when the host advertises `server_info.features.liveVoice` and regular voice mode is off.
3. Select up to eight agents in the same workspace, including the current one. Legacy agents without a workspace ID must share the same working directory. Review the disclosure, press **Start call** and allow microphone access.
4. Try “What's blocking Android?” and “Did the tests agent see the same failure?” Ask “Send Android a prompt to fix that without changing release signing.” Check the target and edit the draft before pressing **Send prompt**. You can dismiss it or speak a correction. A new request replaces the previous unsent proposal.
5. **End call** stops the microphone and playback and closes the sidecar. The app ends the call on host disconnect or mobile backgrounding. Muting keeps the session open and can still incur charges.

**Draft better prompts from chat history** is on by default. The switch applies to the next request and persists on this device. Turn it off to start with the current speech transcript verbatim. Recognition errors can still occur. Both paths require on-screen approval.

## Problem and ownership

A coding agent can produce thousands of lines while you're asking about a different task. Its private reasoning, tool arguments and logs should stay out of the conversation. [Reply narration](streaming-tts-plan.md) reads a single agent's prose. Existing [voice mode](../packages/server/src/server/session/voice/voice-session.ts) can reconfigure the selected agent and interrupt its run. GPT-Live has its own lifetime so you can interrupt speech without interrupting work.

```text
 Web / Desktop / Mobile  <=== WebRTC audio and data channel ===>  OpenAI GPT-Live
          |                                                             ^
          | existing authenticated Paseo connection                     | HTTPS session setup
          | SDP, questions, answers, drafts, normal agent requests      |
          v                                                             |
 Selected daemon  <=========== private IPC ============>  One sidecar per call
    |                                                        |
    +-- permissions, agent state and timelines               +-- HTTPS Responses
    +-- approved commands to existing agent services              planner, readers, writer
```

The device owns audio, captions and approval. The [sidecar](../packages/server/src/server/session/live/index.ts) owns model requests. The daemon binds it to the requesting connection and the original selection and checks [permissions](permissions.md) and scope. It serves bounded evidence over the child process pipe. The sidecar has no command execution interface, listening port or agent parent relationship. Process separation contains failures. Trusted code still runs under the daemon's OS account.

### Audio by platform

| Client  | Audio path                                                | Deployment checks                                                                                                                             |
| ------- | --------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| Web     | Browser WebRTC from HTTPS or localhost                    | Allow the microphone and playback. Check direct OpenAI connectivity even when Paseo uses the relay.                                           |
| Desktop | The same browser adapter in the trusted Electron renderer | The selected daemon runs the sidecar, even over SSH. Check OS microphone permissions and the packaged worker path.                            |
| Mobile  | Native `react-native-webrtc` audio on iOS and Android     | Rebuild the native app after adding the module. Test on physical devices with a headset, incoming calls, permission loss and network changes. |

The app uses OpenAI's [WebRTC setup](https://developers.openai.com/api/docs/guides/voice-webrtc?api=live). The sidecar posts the offer to `/v1/live/sessions` with client delegation and returns only the answer. Wait for `session.started` on the `oai-events` data channel before enabling input. The same channel carries transcripts, delegation events and replies. There is no additional OpenAI WebSocket. The normal app-to-daemon connection still uses Paseo's [existing transport](architecture.md#websocket-protocol).

## From speech to an action

OpenAI's [client delegation event](https://developers.openai.com/api/docs/guides/live-delegation?delegation-mode=client) identifies a request and gives a time offset. It omits the task text. The [call controller](../packages/app/src/voice/live/call.ts) keeps separate input and output fragments and waits briefly for late speech. A short gap can be a delivery delay. Preserve repeated words and spacing. Treat the transcript as a draft source, never as approval.

The [planner](../packages/server/src/server/session/live/planner.ts) receives the latest question, limited recent dialogue and selected agent metadata. It can answer status questions directly or make up to four [function calls](https://developers.openai.com/api/docs/guides/function-calling). Each specialist runs a separate Responses request without tools. Retrieved text is untrusted evidence.

| Request             | What happens                                                                                                                                                                                                     |
| ------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Summarize or search | A reader gets one agent's recent user and assistant messages or literal matches. The planner can compare separate summaries. The app displays source agent labels and timeline sequence numbers.                 |
| Send a prompt       | The prompt writer infers intent using recent conversation and the target transcript. It preserves constraints, resolves references and can ask for clarification. An approved prompt queues behind a busy turn.  |
| Start an agent      | The selected agent supplies the workspace, provider and context for a self-contained draft. Approval starts an independent agent with provider defaults. Choose it in a new call to include it in the selection. |
| Cancel a run        | Review the target on screen. The daemon verifies the exact turn again inside the serialized agent mutation so a newly started turn cannot be stopped by an old approval.                                         |

For example, if the Android chat reports that a debug build failed during signing, “Fix that, but leave release alone” could become “Investigate the debug build's signing failure. Keep release signing unchanged. Rebuild the debug variant and report what you verified.” Only the reviewed text goes to the coding agent. The sidecar never approves its own draft.

The app discards duplicate delegations, superseded results and approvals older than 90 seconds. It rechecks the target before dispatch through the existing daemon client. A queued prompt is still pending. If the connection fails during dispatch, check the agent before trying again. The app does not replay commands on reconnect.

## Context and privacy

- The device sends audio to OpenAI directly. The selected host receives the SDP, current question and recent dialogue. OpenAI also receives selected agent metadata and relevant excerpts for the reader or prompt writer. Disable enhancement to skip the writer. Explicit search and summary requests can still use excerpts.
- The device keeps up to ten minutes or 1,500 transcript fragments in memory. A question carries up to 4,000 characters of speech and 5,000 of prior context. The [history reader](../packages/server/src/server/session/live/history.ts) selects up to 12 messages from the last 100 rows or five matches from the last 500 rows, capped at 10,000 characters per read. An empty search says nothing about older history. A rewind during retrieval invalidates the result.
- Exclude tool and reasoning rows. Common secret patterns are masked in excerpts, but ordinary prose can still include sensitive data. Choose only chats you can share with OpenAI. Live receives short spoken answers and command status through `session.commentary.append`. Full coding transcripts and prompt drafts stay outside Live's context.
- Use `store: false` for Live and Responses. This still permits provider-side abuse monitoring under [OpenAI's data controls](https://developers.openai.com/api/docs/guides/your-data). Approved prompts become normal agent history. The call controller discards its transcript on hangup.
- Keep the [voice prompt](https://developers.openai.com/api/docs/guides/live-prompting) focused on listening, interruption, delegation and confirmation. [Live manages its own context](https://developers.openai.com/api/docs/guides/live-conversations#manage-longer-conversations) and can summarize away details. Recheck current facts on the host.

## Alternatives and way forward

| Option                                                                                                      | Trade-off                                                                                                                                                        |
| ----------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| OpenAI [sideband WebSocket](https://developers.openai.com/api/docs/guides/voice-server-controls?api=live)   | Gives the host direct visibility into events but also sends it copies of audio. The data channel keeps the primary media path entirely on the device and OpenAI. |
| [WebSocket audio through the host](https://developers.openai.com/api/docs/guides/voice-websockets?api=live) | Supports restricted device networks at the cost of a second audio hop, buffering and playback management.                                                        |
| Hosted Responses delegation                                                                                 | Reduces planner code. Client delegation lets Paseo control what the reader, writer and voice model each see.                                                     |
| Coding provider, plugin or persistent companion service                                                     | A provider couples call and agent lifetimes. Plugins have broader host access. A persistent service adds discovery and credential management.                    |

Before a wider rollout, exercise real OpenAI calls on each client with a dedicated test project. Use [voice evaluations](https://developers.openai.com/cookbook/examples/audio/voice_agent_evaluation) to measure time to a useful answer, interruption, intent preservation, command accuracy and spend. Compare edited drafts with verbatim transcripts. Test conflicting evidence, corrections during a lookup, grant revocation, a sidecar crash and reconnect after submission. Check actual agent history for duplicate actions. Longer-range search, durable call recovery and background mobile calls remain future work.
