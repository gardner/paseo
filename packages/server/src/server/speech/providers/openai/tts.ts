import type pino from "pino";
import { OpenAI } from "openai";
import { Readable } from "node:stream";
import { parsePcmRateFromFormat } from "../../audio.js";
import type { SpeechStreamResult, TextToSpeechProvider } from "../../speech-provider.js";

export type { SpeechStreamResult };

function resolveResponseFormat(
  requestedFormat: string,
  contentType: string | null | undefined,
): string {
  if (requestedFormat === "pcm" && contentType) {
    const sampleRate = parsePcmRateFromFormat(contentType);
    if (sampleRate !== null) {
      return `pcm;rate=${sampleRate}`;
    }
  }
  return requestedFormat;
}

export interface TTSConfig {
  apiKey: string;
  baseUrl?: string;
  model?: "tts-1" | "tts-1-hd" | (string & {});
  voice?: "alloy" | "echo" | "fable" | "onyx" | "nova" | "shimmer" | (string & {});
  responseFormat?: "mp3" | "opus" | "aac" | "flac" | "wav" | "pcm";
}

export class OpenAITTS implements TextToSpeechProvider {
  private readonly openaiClient: OpenAI;
  private readonly config: TTSConfig;
  private readonly logger: pino.Logger;

  constructor(ttsConfig: TTSConfig, parentLogger: pino.Logger) {
    this.config = {
      model: "tts-1",
      voice: "alloy",
      responseFormat: "pcm",
      ...ttsConfig,
    };
    this.logger = parentLogger.child({ module: "agent", provider: "openai", component: "tts" });
    this.openaiClient = new OpenAI({
      apiKey: ttsConfig.apiKey,
      ...(ttsConfig.baseUrl ? { baseURL: ttsConfig.baseUrl } : {}),
    });

    this.logger.info(
      { voice: this.config.voice, model: this.config.model, format: this.config.responseFormat },
      "TTS (OpenAI) initialized",
    );
  }

  public getConfig(): TTSConfig {
    return this.config;
  }

  public async synthesizeSpeech(
    text: string,
    options?: { signal?: AbortSignal; streamPcm?: boolean },
  ): Promise<SpeechStreamResult> {
    if (!text || text.trim().length === 0) {
      throw new Error("Cannot synthesize empty text");
    }

    const startTime = Date.now();

    try {
      this.logger.debug({ textLength: text.length }, "Synthesizing speech");

      const response = await this.openaiClient.audio.speech.create(
        {
          model: this.config.model!,
          voice: this.config.voice!,
          input: text,
          response_format: this.config.responseFormat as
            | "mp3"
            | "opus"
            | "aac"
            | "flac"
            | "wav"
            | "pcm",
        },
        { signal: options?.signal },
      );

      const requestedFormat = this.config.responseFormat || "mp3";
      const contentType = response.headers?.get("content-type");
      const incremental = options?.streamPcm && requestedFormat === "pcm";
      if (
        incremental &&
        (!response.body ||
          (contentType &&
            !/^(?:audio\/(?:x-)?pcm|application\/octet-stream)(?:;|$)/i.test(contentType)))
      ) {
        await response.body?.cancel();
        throw new Error("Expected a PCM speech response");
      }
      // Legacy requests may sit prefetched until earlier playback completes.
      const audioStream =
        incremental && response.body
          ? Readable.fromWeb(
              response.body as import("node:stream/web").ReadableStream<Uint8Array>,
              { signal: options?.signal, highWaterMark: 1920 },
            )
          : Readable.from([Buffer.from(await response.arrayBuffer())]);
      const format = resolveResponseFormat(requestedFormat, contentType);

      const duration = Date.now() - startTime;
      this.logger.debug({ duration, format }, "Speech synthesis stream ready");

      return {
        stream: audioStream,
        format,
      };
    } catch (error) {
      this.logger.error({ err: error }, "Speech synthesis error");
      const message = error instanceof Error ? error.message : String(error);
      throw new Error(`TTS synthesis failed: ${message}`, { cause: error });
    }
  }
}
