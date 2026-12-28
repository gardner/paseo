export interface MediaHandlers {
  event(data: string): void;
  failed(message: string): void;
}
export interface LiveMedia {
  offer(): Promise<string>;
  answer(sdp: string): Promise<void>;
  mute(muted: boolean): void;
  send(message: object): void;
  close(): void;
}

export async function gatheredOffer(peer: {
  iceGatheringState: string;
  localDescription: { sdp: string } | null;
  connectionState: string;
}) {
  const deadline = Date.now() + 5000;
  while (
    peer.iceGatheringState !== "complete" &&
    Date.now() < deadline &&
    peer.connectionState !== "closed"
  ) {
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  if (!peer.localDescription?.sdp || peer.iceGatheringState !== "complete")
    throw new Error("WebRTC could not establish a media route.");
  return peer.localDescription.sdp;
}

// Stop local media immediately. Give the server a bounded window to finalize the session.
export function liveChannel(
  channel: { readyState: string; send(data: string): void; close(): void },
  peer: { close(): void },
  handlers: MediaHandlers,
) {
  let closing = false;
  let closed = false;
  let timer: ReturnType<typeof setTimeout>;
  function dispose() {
    if (closed) return;
    closed = true;
    clearTimeout(timer);
    channel.close();
    peer.close();
  }
  return {
    receive(data: string) {
      if (!closing) {
        handlers.event(data);
        return;
      }
      try {
        if (JSON.parse(data).type === "session.closed") dispose();
      } catch {
        dispose();
      }
    },
    close() {
      if (closing) return;
      closing = true;
      if (channel.readyState !== "open") {
        dispose();
        return;
      }
      timer = setTimeout(dispose, 1500);
      try {
        channel.send(JSON.stringify({ type: "session.close" }));
      } catch {
        dispose();
      }
    },
  };
}
