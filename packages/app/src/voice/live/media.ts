import { liveChannel, gatheredOffer, type LiveMedia, type MediaHandlers } from "./media-types";

// A native WebRTC audio receiver plays through the platform audio session.
export async function createMedia({ event, failed }: MediaHandlers): Promise<LiveMedia> {
  const { mediaDevices, RTCPeerConnection } = await import("react-native-webrtc");
  const peer = new RTCPeerConnection();
  const channel = peer.createDataChannel("oai-events");
  const stream = await mediaDevices.getUserMedia({ audio: true, video: false }).catch((error) => {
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
      for (const receiver of peer.getReceivers()) {
        if (receiver.track) receiver.track.enabled = false;
      }
      mic.stop();
      stream.release();
      session.close();
    },
  };
}
