import { liveChannel, gatheredOffer, type LiveMedia, type MediaHandlers } from "./media-types";

export async function createMedia({ event, failed }: MediaHandlers): Promise<LiveMedia> {
  if (!navigator.mediaDevices?.getUserMedia || typeof RTCPeerConnection === "undefined")
    throw new Error("GPT-Live requires WebRTC and microphone access on HTTPS or localhost.");
  const peer = new RTCPeerConnection();
  const channel = peer.createDataChannel("oai-events");
  const output = new Audio();
  const stream = await navigator.mediaDevices
    .getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true } })
    .catch((error) => {
      peer.close();
      throw error;
    });
  const [mic] = stream.getAudioTracks();
  const session = liveChannel(channel, peer, { event, failed });
  mic.enabled = false;
  const lost = () => failed("The voice connection closed.");
  mic.addEventListener("ended", lost);
  channel.addEventListener("message", (e) => {
    if (typeof e.data === "string") session.receive(e.data);
  });
  channel.addEventListener("close", lost);
  channel.addEventListener("error", lost);
  peer.addEventListener("connectionstatechange", () => {
    if (peer.connectionState === "failed" || peer.connectionState === "disconnected") lost();
  });
  peer.addEventListener("track", (e) => {
    output.srcObject = e.streams[0] ?? new MediaStream([e.track]);
    void output.play().catch(() => failed("Allow audio playback and try again."));
  });
  window.addEventListener("pagehide", lost);
  return {
    async offer() {
      peer.addTrack(mic, stream);
      await peer.setLocalDescription(await peer.createOffer());
      return gatheredOffer(peer);
    },
    answer: (sdp) => peer.setRemoteDescription({ type: "answer", sdp }),
    mute: (value) => {
      mic.enabled = !value;
    },
    send: (message) => channel.send(JSON.stringify(message)),
    close() {
      window.removeEventListener("pagehide", lost);
      mic.stop();
      output.muted = true;
      output.pause();
      output.srcObject = null;
      session.close();
    },
  };
}
