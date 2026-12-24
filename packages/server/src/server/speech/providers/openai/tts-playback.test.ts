import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { expect, test, vi } from "vitest";

test("prefetched speech survives garbage collection until its playback turn", () => {
  const fixture = fileURLToPath(new URL("./test-utils/prefetched-playback.ts", import.meta.url));
  const output = execFileSync(process.execPath, ["--expose-gc", "--import", "tsx", fixture], {
    encoding: "utf8",
    timeout: 15_000,
  });

  const result = JSON.parse(output);
  expect(result.requests.sort()).toEqual(
    ["First sentence.", "Second sentence.", "Third sentence."].sort(),
  );
  expect(result.emitted).toEqual([
    { bytes: 192_000, value: 1, format: "pcm" },
    { bytes: 192_000, value: 2, format: "pcm" },
    { bytes: 192_000, value: 3, format: "pcm" },
  ]);
});

import { createServer } from "node:http";
import pino from "pino";
import { OpenAITTS } from "./tts.js";
import { TTSManager } from "../../../agent/tts-manager.js";

test("streams exact PCM before EOF and waits for the final rendered frame", async () => {
  const first = Buffer.alloc(19200, 1),
    last = Buffer.alloc(19302, 2);
  let release!: () => void;
  const server = createServer((req, res) => {
    req.resume();
    res.writeHead(200, { "Content-Type": "audio/pcm" });
    res.write(first);
    release = () => res.end(last);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("No address");
  const logger = pino({ level: "silent" });
  const manager = new TTSManager(
    "test",
    logger,
    new OpenAITTS({ apiKey: "test", baseUrl: `http://127.0.0.1:${address.port}/v1` }, logger),
  );
  const frames: Buffer[] = [];
  const abort = new AbortController();
  let finalId = "",
    done = false;
  const task = manager
    .generateAndWaitForPlayback(
      "One sentence.",
      (msg) => {
        if (msg.type !== "audio_output") return;
        const frame = msg.payload;
        frames.push(Buffer.from(frame.audio, "base64"));
        if (frame.isLastChunk) finalId = frame.id;
        else manager.confirmAudioPlayed(frame.id);
      },
      abort.signal,
      true,
      "stream",
    )
    .then(() => {
      done = true;
      return undefined;
    });
  try {
    await vi.waitFor(() => expect(frames.length).toBeGreaterThan(0));
    release();
    await vi.waitFor(() => expect(finalId).toBeTruthy());
    expect(done).toBe(false);
    manager.confirmAudioPlayed(finalId);
    await task;
    expect(Buffer.concat(frames).equals(Buffer.concat([first, last]))).toBe(true);
  } finally {
    abort.abort();
    server.closeAllConnections();
    server.close();
    await task.catch(() => undefined);
  }
});
