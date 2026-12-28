import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { createLiveCall } from "./call";
import { liveChannel, type MediaHandlers } from "./media-types";

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

function setup() {
  const agent = {
    id: "a",
    title: "Android",
    provider: "codex",
    workspaceId: "w",
    cwd: "/app",
    activeTurn: { turnId: "t" },
  };
  const client = {
    isConnected: true,
    subscribeConnectionStatus: vi.fn(
      (_listener: (state: { status: "disconnected" }) => void) => () => undefined,
    ),
    exchangeLiveVoice: vi
      .fn()
      .mockResolvedValueOnce({ type: "opened", sdp: "answer" })
      .mockResolvedValue({
        type: "proposal",
        agentId: "a",
        action: "send",
        prompt: "Fix signing.",
        turnId: null,
      }),
    fetchAgent: vi.fn().mockResolvedValue({ agent }),
    sendAgentMessage: vi.fn().mockResolvedValue({ deliveryStatus: "queued" }),
    createAgent: vi.fn().mockResolvedValue({ id: "new" }),
    cancelAgent: vi.fn(),
  };
  let events: MediaHandlers;
  const link = {
    offer: vi.fn(async () => "offer"),
    answer: vi.fn(),
    mute: vi.fn(),
    close: vi.fn(),
    send: vi.fn(),
  };
  const media = async (handlers: MediaHandlers) => {
    events = handlers;
    return link;
  };
  const update = vi.fn();
  const call = createLiveCall({ client, agents: [agent], media, update });
  function emit(event: object) {
    events.event(JSON.stringify(event));
  }
  function ask(id = "one", offset = 1200) {
    emit({
      type: "session.delegation.created",
      delegation: { id, target: "client" },
      offset_ms: offset,
    });
  }
  function speech(delta: string, start = 300) {
    emit({ type: "session.input_transcript.delta", delta, start_ms: start, end_ms: start + 200 });
  }
  return { call, client, emit, ask, speech, link, update };
}
test("no command until review, one send with the edited text even after duplicate events and taps", async () => {
  const { call, client, emit, ask, speech, link } = setup();
  await call.start();
  emit({ type: "session.started" });
  speech("Fix");
  ask();
  ask();
  speech(" it", 700);
  await vi.advanceTimersByTimeAsync(450);
  expect(client.exchangeLiveVoice).toHaveBeenCalledTimes(2);
  expect(client.exchangeLiveVoice.mock.calls[1][0].operation).toMatchObject({
    user: "Fix it",
    enhance: true,
  });
  expect(client.sendAgentMessage).not.toHaveBeenCalled();
  const proposal = call.snapshot().pending!;
  expect(proposal.prompt).toBe("Fix signing.");
  await Promise.all([
    call.review(proposal, "Fix the debug build."),
    call.review(proposal, "duplicate"),
  ]);
  expect(client.sendAgentMessage).toHaveBeenCalledTimes(1);
  expect(client.sendAgentMessage).toHaveBeenCalledWith(
    "a",
    "Fix the debug build.",
    expect.objectContaining({ activeTurnBehavior: "queue" }),
  );
  expect(link.send).toHaveBeenCalledWith(
    expect.objectContaining({ delegation_id: "one", type: "session.commentary.append" }),
  );
  call.end();
  expect(link.close).toHaveBeenCalled();
  expect(client.cancelAgent).not.toHaveBeenCalled();
});
test("ending the call during validation blocks dispatch", async () => {
  const { call, client, emit, ask, speech } = setup();
  await call.start();
  emit({ type: "session.started" });
  speech("go");
  ask();
  await vi.advanceTimersByTimeAsync(450);
  const sent = call.review(call.snapshot().pending!, "go");
  call.end();
  await sent;
  expect(client.sendAgentMessage).not.toHaveBeenCalled();
});

test("a cancellation targets the reviewed turn after an explicit approval", async () => {
  const { call, client, emit, ask, speech } = setup();
  await call.start();
  emit({ type: "session.started" });
  client.exchangeLiveVoice.mockResolvedValueOnce({
    type: "proposal",
    action: "cancel",
    turnId: "t",
    agentId: "a",
    prompt: "",
  });
  speech("Stop the run");
  ask();
  await vi.advanceTimersByTimeAsync(450);
  expect(client.cancelAgent).not.toHaveBeenCalled();
  await call.review(call.snapshot().pending!, "");
  expect(client.cancelAgent).toHaveBeenCalledWith("a", "t");
  call.end();
});
test("corrections invalidate the old draft and expired approvals cannot be replayed", async () => {
  const { call, client, emit, ask, speech } = setup();
  await call.start();
  emit({ type: "session.started" });
  speech("Fix it");
  ask();
  await vi.advanceTimersByTimeAsync(450);
  const first = call.snapshot().pending!;
  speech("Actually wait", 1600);
  ask("two", 2200);
  await call.review(first, first.prompt);
  await vi.advanceTimersByTimeAsync(450);
  const corrected = call.snapshot().pending!;
  expect(client.exchangeLiveVoice.mock.calls[2][0].operation.user).toBe("Actually wait");
  await vi.advanceTimersByTimeAsync(90100);
  await call.review(corrected, corrected.prompt);
  expect(client.sendAgentMessage).not.toHaveBeenCalled();
  call.end();
});
test("new work is independent and takes the selected workspace, provider and approved prompt", async () => {
  const { call, client, emit, ask, speech } = setup();
  await call.start();
  emit({ type: "session.started" });
  client.exchangeLiveVoice.mockResolvedValueOnce({
    type: "proposal",
    action: "create",
    turnId: null,
    agentId: "a",
    prompt: "Write tests.",
  });
  speech("Start a new test agent");
  ask();
  await vi.advanceTimersByTimeAsync(450);
  const request = call.snapshot().pending!;
  await call.review(request, "Add regression tests.");
  expect(client.createAgent).toHaveBeenCalledWith({
    provider: "codex",
    cwd: "/app",
    workspaceId: "w",
    idempotencyKey: request.id,
    initialPrompt: "Add regression tests.",
  });
  call.end();
  expect(client.cancelAgent).not.toHaveBeenCalled();
});

test("a spoken correction retires the old approval before the next delegation arrives", async () => {
  const { call, client, emit, ask, speech } = setup();
  await call.start();
  emit({ type: "session.started" });
  speech("Fix it");
  ask();
  await vi.advanceTimersByTimeAsync(450);
  const old = call.snapshot().pending!;
  speech("Actually don't", 1900);
  await call.review(old, old.prompt);
  expect(client.sendAgentMessage).not.toHaveBeenCalled();
  expect(call.snapshot().pending).toBeNull();
  call.end();
});
test("the microphone stays off until session start and a disconnected host ends the call", async () => {
  const { call, client, emit, link } = setup();
  await call.start();
  expect(link.mute).not.toHaveBeenCalledWith(false);
  emit({ type: "session.started" });
  expect(link.mute).toHaveBeenCalledWith(false);
  call.toggleMute();
  expect(link.mute).toHaveBeenLastCalledWith(true);
  const [[notify]] = client.subscribeConnectionStatus.mock.calls;
  notify({ status: "disconnected" });
  expect(link.close).toHaveBeenCalledTimes(1);
  expect(call.snapshot().phase).toBe("ended");
});

test("hangup waits for the session receipt or a bounded deadline", async () => {
  const channel = { readyState: "open", send: vi.fn(), close: vi.fn() };
  const peer = { close: vi.fn() };
  const handlers = { event: vi.fn(), failed: vi.fn() };
  const session = liveChannel(channel, peer, handlers);
  session.close();
  expect(channel.send).toHaveBeenCalledWith(JSON.stringify({ type: "session.close" }));
  expect(peer.close).not.toHaveBeenCalled();
  session.receive(JSON.stringify({ type: "session.closed" }));
  expect(peer.close).toHaveBeenCalledTimes(1);
  const second = liveChannel(channel, peer, handlers);
  second.close();
  await vi.advanceTimersByTimeAsync(2000);
  expect(peer.close).toHaveBeenCalledTimes(2);
});

test("an unreachable sidecar releases direct audio instead of leaving a paid call open", async () => {
  const { call, client, emit, ask, speech, link } = setup();
  await call.start();
  emit({ type: "session.started" });
  client.exchangeLiveVoice.mockRejectedValueOnce(new Error("This call has ended."));
  speech("Tell me about the build");
  ask();
  await vi.advanceTimersByTimeAsync(450);
  expect(link.close).toHaveBeenCalled();
  expect(call.snapshot().phase).toBe("ended");
});
