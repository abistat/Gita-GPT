import path from "path";
import { fileURLToPath } from "url";
import dotenv from "dotenv";
import express from "express";
import type { Request, Response } from "express";
import { Modality } from "@google/genai";
import { getAIClient } from "./server/gemini.ts";
import { SYSTEM_PROMPT } from "./constants.ts";

// Load local env files without overriding already-set server environment variables
dotenv.config({ path: ".env.local" });
dotenv.config();

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const CHAT_MODEL = "gemini-3-flash-preview";
const TTS_MODEL = "gemini-2.5-flash-preview-tts";
const MAX_MESSAGE_LENGTH = 8000;
const MAX_AUDIO_TEXT_LENGTH = 10000;
const MAX_HISTORY_ITEMS = 100;

interface IncomingHistoryItem {
  role: "user" | "model";
  content: string;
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
    return "API permission denied. Please verify your GEMINI_API_KEY in Settings > Secrets.";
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
      const isRetryable = status === 500 || status === 502 || status === 503 || status === 504;
      if (!isRetryable || attempt === maxRetries) {
        throw error;
      }
      const delayMs = 300 * Math.pow(2, attempt);
      await new Promise((resolve) => setTimeout(resolve, delayMs));
    }
  }
  throw lastError;
}

function parseHistory(rawHistory: unknown): Array<{ role: "user" | "model"; parts: Array<{ text: string }> }> {
  if (!Array.isArray(rawHistory)) {
    return [];
  }

  const sanitized: Array<{ role: "user" | "model"; parts: Array<{ text: string }> }> = [];
  const slice = rawHistory.slice(-MAX_HISTORY_ITEMS);

  for (const item of slice) {
    if (
      typeof item === "object" &&
      item !== null &&
      ((item as IncomingHistoryItem).role === "user" || (item as IncomingHistoryItem).role === "model") &&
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

async function startServer() {
  const app = express();
  app.use(express.json({ limit: "1mb" }));

  app.post("/api/chat/stream", async (req: Request, res: Response) => {
    const rawMessage = req.body?.message;
    if (typeof rawMessage !== "string" || rawMessage.trim().length === 0) {
      res.status(400).json({ error: "A non-empty message is required." });
      return;
    }

    const message = rawMessage.trim();
    if (message.length > MAX_MESSAGE_LENGTH) {
      res.status(400).json({ error: "Message exceeds maximum allowed length." });
      return;
    }

    const history = parseHistory(req.body?.history);

    let clientDisconnected = false;
    res.on("close", () => {
      if (!res.writableEnded) {
        clientDisconnected = true;
      }
    });

    try {
      const ai = getAIClient();
      const chat = ai.chats.create({
        model: CHAT_MODEL,
        history,
        config: {
          systemInstruction: SYSTEM_PROMPT,
          temperature: 0.7,
          topP: 0.9,
        },
      });

      const responseStream = await withRetry(() => chat.sendMessageStream({ message }));

      res.setHeader("Content-Type", "text/event-stream; charset=utf-8");
      res.setHeader("Cache-Control", "no-cache, no-transform");
      res.setHeader("Connection", "keep-alive");
      res.setHeader("X-Accel-Buffering", "no");
      res.flushHeaders();

      for await (const chunk of responseStream) {
        if (clientDisconnected) {
          break;
        }
        const chunkText = chunk.text || "";
        if (chunkText) {
          res.write(`data: ${JSON.stringify({ text: chunkText })}\n\n`);
        }
      }

      if (!clientDisconnected) {
        res.write(`data: ${JSON.stringify({ done: true })}\n\n`);
        res.end();
      }
    } catch (error) {
      console.error("Chat stream error:", error instanceof Error ? error.message : "Unknown error");
      const safeMessage = getSafeErrorMessage(error, "Unable to generate a response right now.");
      if (res.headersSent) {
        if (!clientDisconnected) {
          res.write(`data: ${JSON.stringify({ error: safeMessage })}\n\n`);
          res.end();
        }
      } else {
        res.status(getErrorStatus(error)).json({ error: safeMessage });
      }
    }
  });

  app.post("/api/audio", async (req: Request, res: Response) => {
    const rawText = req.body?.text;
    if (typeof rawText !== "string" || rawText.trim().length === 0) {
      res.status(400).json({ error: "A non-empty text string is required." });
      return;
    }

    const text = rawText.trim();
    if (text.length > MAX_AUDIO_TEXT_LENGTH) {
      res.status(400).json({ error: "Text exceeds maximum allowed length for audio generation." });
      return;
    }

    try {
      const ai = getAIClient();
      const response = await withRetry(() =>
        ai.models.generateContent({
          model: TTS_MODEL,
          contents: [{ parts: [{ text: `Recite with deep, calm, divine authority: ${text}` }] }],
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
        res.json({
          audio: inlineData.data,
          mimeType: inlineData.mimeType || "audio/L16;codec=pcm;rate=24000",
        });
        return;
      }

      res.status(502).json({ error: "No audio data was returned." });
    } catch (error) {
      console.error("Audio generation error:", error instanceof Error ? error.message : "Unknown error");
      const safeMessage = getSafeErrorMessage(error, "Unable to generate audio right now.");
      res.status(getErrorStatus(error)).json({ error: safeMessage });
    }
  });

  const isProd = process.env.NODE_ENV === "production";
  if (!isProd) {
    const { createServer: createViteServer } = await import("vite");
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: "spa",
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(__dirname, "dist");
    app.use(express.static(distDir));
    app.use((req: Request, res: Response, next) => {
      if (req.method !== "GET") {
        next();
        return;
      }
      if (req.path.startsWith("/api/")) {
        res.status(404).json({ error: "API route not found." });
        return;
      }
      res.sendFile(path.join(distDir, "index.html"));
    });
  }

  const port = Number(process.env.PORT) || 3000;
  app.listen(port, "0.0.0.0", () => {
    console.log(`Server listening on http://0.0.0.0:${port}`);
  });
}

startServer().catch((error) => {
  console.error("Failed to start server:", error);
  process.exit(1);
});
