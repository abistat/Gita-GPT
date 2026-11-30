import { Modality } from "@google/genai";
import { getAIClient } from "./gemini.ts";
import { SYSTEM_PROMPT } from "../constants.ts";

const CHAT_MODEL = "gemini-3-flash-preview";
const TTS_MODEL = "gemini-2.5-flash-preview-tts";
const MAX_BODY_BYTES = 1024 * 1024; // 1MB
const MAX_MESSAGE_LENGTH = 8000;
const MAX_AUDIO_TEXT_LENGTH = 10000;
const MAX_HISTORY_ITEMS = 100;

interface IncomingHistoryItem {
  role: "user" | "model";
  content: string;
}

function jsonResponse(body: Record<string, unknown>, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
    },
  });
}

function getErrorStatus(error: unknown): number {
  if (typeof error === "object" && error !== null) {
    const status = (error as { status?: unknown }).status;
    if (typeof status === "number" && status >= 400 && status < 600) {
      return status;
    }
  }
  return 500;
}

function getSafeErrorMessage(error: unknown, fallback: string): string {
  const status = getErrorStatus(error);
  if (status === 400) {
    return "The request could not be processed. Please verify your input and try again.";
  }
  if (status === 403) {
    return "API permission denied. Please verify your GEMINI_API_KEY configuration.";
  }
  if (status === 404) {
    return "The requested AI model is currently unavailable.";
  }
  if (status === 429) {
    return "Rate limit reached. Please wait a moment and try again.";
  }
  if (error instanceof Error && error.message.includes("GEMINI_API_KEY")) {
    return "GEMINI_API_KEY is not configured on the server.";
  }
  return fallback;
}

async function withRetry<T>(fn: () => Promise<T>, maxRetries = 2): Promise<T> {
  let lastError: unknown;
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    try {
      return await fn();
    } catch (error) {
      lastError = error;
      const status = getErrorStatus(error);
      const isRetryable =
        status === 500 || status === 502 || status === 503 || status === 504;
      if (!isRetryable || attempt === maxRetries) {
        throw error;
      }
      const delayMs = 300 * Math.pow(2, attempt);
      await new Promise((resolve) => setTimeout(resolve, delayMs));
    }
  }
  throw lastError;
}

async function readJsonBody(
  request: Request
): Promise<{ data?: Record<string, unknown>; errorResponse?: Response }> {
  const contentLengthHeader = request.headers.get("content-length");
  if (contentLengthHeader) {
    const contentLength = Number(contentLengthHeader);
    if (!Number.isNaN(contentLength) && contentLength > MAX_BODY_BYTES) {
      return {
        errorResponse: jsonResponse({ error: "Request body is too large." }, 413),
      };
    }
  }

  let rawText: string;
  try {
    rawText = await request.text();
  } catch {
    return {
      errorResponse: jsonResponse({ error: "Unable to read request body." }, 400),
    };
  }

  if (new TextEncoder().encode(rawText).byteLength > MAX_BODY_BYTES) {
    return {
      errorResponse: jsonResponse({ error: "Request body is too large." }, 413),
    };
  }

  if (!rawText.trim()) {
    return { data: {} };
  }

  try {
    const parsed: unknown = JSON.parse(rawText);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      return {
        errorResponse: jsonResponse({ error: "Request body must be a JSON object." }, 400),
      };
    }
    return { data: parsed as Record<string, unknown> };
  } catch {
    return {
      errorResponse: jsonResponse({ error: "Invalid JSON request body." }, 400),
    };
  }
}

function parseHistory(
  rawHistory: unknown
): Array<{ role: "user" | "model"; parts: Array<{ text: string }> }> {
  if (!Array.isArray(rawHistory)) {
    return [];
  }

  const sanitized: Array<{
    role: "user" | "model";
    parts: Array<{ text: string }>;
  }> = [];
  const slice = rawHistory.slice(-MAX_HISTORY_ITEMS);

  for (const item of slice) {
    if (
      typeof item === "object" &&
      item !== null &&
      ((item as IncomingHistoryItem).role === "user" ||
        (item as IncomingHistoryItem).role === "model") &&
      typeof (item as IncomingHistoryItem).content === "string"
    ) {
      const text = (item as IncomingHistoryItem).content.trim();
      if (text.length > 0 && text.length <= MAX_MESSAGE_LENGTH) {
        sanitized.push({
          role: (item as IncomingHistoryItem).role,
          parts: [{ text }],
        });
      }
    }
  }

  return sanitized;
}

export async function handleChatStreamRequest(
  request: Request,
  apiKeyOverride?: string
): Promise<Response> {
  if (request.method !== "POST") {
    return jsonResponse({ error: "Method not allowed." }, 405);
  }

  const { data: body, errorResponse } = await readJsonBody(request);
  if (errorResponse || !body) {
    return errorResponse ?? jsonResponse({ error: "Invalid request." }, 400);
  }

  const rawMessage = body.message;
  if (typeof rawMessage !== "string" || rawMessage.trim().length === 0) {
    return jsonResponse({ error: "A non-empty message is required." }, 400);
  }

  const message = rawMessage.trim();
  if (message.length > MAX_MESSAGE_LENGTH) {
    return jsonResponse({ error: "Message exceeds maximum allowed length." }, 400);
  }

  const history = parseHistory(body.history);

  try {
    const ai = getAIClient(apiKeyOverride);
    const chat = ai.chats.create({
      model: CHAT_MODEL,
      history,
      config: {
        systemInstruction: SYSTEM_PROMPT,
        temperature: 0.7,
        topP: 0.9,
      },
    });

    const responseStream = await withRetry(() =>
      chat.sendMessageStream({ message })
    );

    const encoder = new TextEncoder();
    let cancelled = false;

    const stream = new ReadableStream<Uint8Array>({
      async start(controller) {
        try {
          for await (const chunk of responseStream) {
            if (cancelled) {
              break;
            }
            const chunkText = chunk.text || "";
            if (chunkText) {
              controller.enqueue(
                encoder.encode(`data: ${JSON.stringify({ text: chunkText })}\n\n`)
              );
            }
          }
          if (!cancelled) {
            controller.enqueue(
              encoder.encode(`data: ${JSON.stringify({ done: true })}\n\n`)
            );
            controller.close();
          }
        } catch (error) {
          console.error(
            "Chat stream error:",
            error instanceof Error ? error.message : "Unknown error"
          );
          if (!cancelled) {
            const safeMessage = getSafeErrorMessage(
              error,
              "Unable to generate a response right now."
            );
            controller.enqueue(
              encoder.encode(`data: ${JSON.stringify({ error: safeMessage })}\n\n`)
            );
            controller.close();
          }
        }
      },
      cancel() {
        cancelled = true;
      },
    });

    return new Response(stream, {
      status: 200,
      headers: {
        "Content-Type": "text/event-stream; charset=utf-8",
        "Cache-Control": "no-cache, no-transform",
        "X-Accel-Buffering": "no",
      },
    });
  } catch (error) {
    console.error(
      "Chat request error:",
      error instanceof Error ? error.message : "Unknown error"
    );
    const safeMessage = getSafeErrorMessage(
      error,
      "Unable to generate a response right now."
    );
    return jsonResponse({ error: safeMessage }, getErrorStatus(error));
  }
}

export async function handleAudioRequest(
  request: Request,
  apiKeyOverride?: string
): Promise<Response> {
  if (request.method !== "POST") {
    return jsonResponse({ error: "Method not allowed." }, 405);
  }

  const { data: body, errorResponse } = await readJsonBody(request);
  if (errorResponse || !body) {
    return errorResponse ?? jsonResponse({ error: "Invalid request." }, 400);
  }

  const rawText = body.text;
  if (typeof rawText !== "string" || rawText.trim().length === 0) {
    return jsonResponse({ error: "A non-empty text string is required." }, 400);
  }

  const text = rawText.trim();
  if (text.length > MAX_AUDIO_TEXT_LENGTH) {
    return jsonResponse(
      { error: "Text exceeds maximum allowed length for audio generation." },
      400
    );
  }

  try {
    const ai = getAIClient(apiKeyOverride);
    const response = await withRetry(() =>
      ai.models.generateContent({
        model: TTS_MODEL,
        contents: [
          {
            parts: [
              { text: `Recite with deep, calm, divine authority: ${text}` },
            ],
          },
        ],
        config: {
          responseModalities: [Modality.AUDIO],
          speechConfig: {
            voiceConfig: {
              prebuiltVoiceConfig: { voiceName: "Kore" },
            },
          },
        },
      })
    );

    const inlineData = response.candidates?.[0]?.content?.parts?.[0]?.inlineData;
    if (inlineData?.data) {
      return jsonResponse({
        audio: inlineData.data,
        mimeType: inlineData.mimeType || "audio/L16;codec=pcm;rate=24000",
      });
    }

    return jsonResponse({ error: "No audio data was returned." }, 502);
  } catch (error) {
    console.error(
      "Audio generation error:",
      error instanceof Error ? error.message : "Unknown error"
    );
    const safeMessage = getSafeErrorMessage(
      error,
      "Unable to generate audio right now."
    );
    return jsonResponse({ error: safeMessage }, getErrorStatus(error));
  }
}
