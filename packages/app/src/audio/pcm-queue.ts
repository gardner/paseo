// Keep a fractional source position across packets. Interpolate from the last
// sample of the preceding packet when the output clock falls between packets.
export function createPcmQueue(context: AudioContext) {
  let position = 0,
    previous: number | undefined,
    nextStart = 0,
    buffered = 0;
  const pending: Array<() => void> = [];
  const started = new WeakSet<AudioBufferSourceNode>();
  const active = new Map<AudioBufferSourceNode, () => void>();
  function enqueue(bytes: Uint8Array, rate: number, last: boolean): Promise<void> {
    const input = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const count = bytes.length / 2;
    const step = rate / context.sampleRate;
    const sample = (i: number) =>
      i < 0 ? (previous ?? input.getInt16(0, true) / 32768) : input.getInt16(2 * i, true) / 32768;
    const length = Math.max(1, Math.ceil((count - position) / step - 1e-8));
    const buffer = context.createBuffer(1, length, context.sampleRate);
    const channel = buffer.getChannelData(0);
    for (let i = 0; i < length; i++) {
      const x = Math.min(count - 1, position + (i + 1) * step - 1);
      const left = Math.floor(x);
      const fraction = x - left;
      channel[i] =
        fraction === 0 ? sample(left) : sample(left) * (1 - fraction) + sample(left + 1) * fraction;
    }
    previous = last ? undefined : sample(count - 1);
    position = last ? 0 : Math.max(0, position + length * step - count);
    return new Promise<void>((resolve, reject) => {
      const source = context.createBufferSource();
      source.buffer = buffer;
      source.connect(context.destination);
      const finish = () => {
        active.delete(source);
        source.disconnect();
        resolve();
      };
      active.set(source, finish);
      source.addEventListener("ended", finish, { once: true });
      pending.push(() => {
        const start = Math.max(context.currentTime + 0.005, nextStart);
        try {
          source.start(start);
          started.add(source);
          nextStart = start + buffer.duration;
        } catch (error) {
          active.delete(source);
          source.disconnect();
          reject(error);
        }
      });
      buffered += buffer.duration;
      if (last || nextStart > context.currentTime || buffered >= 0.079) {
        for (const start of pending.splice(0)) start();
        buffered = 0;
      }
    });
  }
  function stop() {
    pending.length = 0;
    for (const [source, finish] of active) {
      source.removeEventListener("ended", finish);
      if (started.has(source)) source.stop();
      finish();
    }
    nextStart = buffered = position = 0;
    previous = undefined;
  }
  return { enqueue, stop };
}
