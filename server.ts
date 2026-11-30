import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
import dotenv from "dotenv";
import express from "express";
import type { Request as ExpressRequest, Response as ExpressResponse } from "express";
import { handleAudioRequest, handleChatStreamRequest } from "./server/gitaCore.ts";

// Load local env files without overriding already-set server environment variables
dotenv.config({ path: ".env.local" });
dotenv.config();

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

async function pipeWebHandler(
  req: ExpressRequest,
  res: ExpressResponse,
  handler: (request: Request) => Promise<Response>
): Promise<void> {
  const headers = new Headers();
  const skippedHeaders = new Set([
    "host",
    "content-length",
    "content-encoding",
    "transfer-encoding",
  ]);
  for (const [key, value] of Object.entries(req.headers)) {
    if (skippedHeaders.has(key.toLowerCase())) {
      continue;
    }
    if (Array.isArray(value)) {
      headers.set(key, value.join(", "));
    } else if (typeof value === "string") {
      headers.set(key, value);
    }
  }

  const hasBody = req.method !== "GET" && req.method !== "HEAD";
  const body = hasBody ? JSON.stringify(req.body ?? {}) : undefined;

  const webRequest = new Request(`http://localhost${req.originalUrl}`, {
    method: req.method,
    headers,
    body,
  });

  const webResponse = await handler(webRequest);

  res.status(webResponse.status);
  webResponse.headers.forEach((value, key) => {
    if (key.toLowerCase() !== "transfer-encoding") {
      res.setHeader(key, value);
    }
  });

  if (!webResponse.body) {
    res.end();
    return;
  }

  res.flushHeaders();

  const reader = webResponse.body.getReader();
  let clientDisconnected = false;

  res.on("close", () => {
    if (!res.writableEnded) {
      clientDisconnected = true;
      void reader.cancel();
    }
  });

  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done || clientDisconnected) {
        break;
      }
      if (value) {
        res.write(Buffer.from(value));
      }
    }
  } finally {
    if (!res.writableEnded) {
      res.end();
    }
  }
}

async function startServer() {
  const app = express();
  app.set("trust proxy", 1);
  app.use(express.json({ limit: "1mb" }));

  app.get("/api/health", (_req: ExpressRequest, res: ExpressResponse) => {
    res.json({ status: "ok" });
  });

  app.post("/api/chat/stream", async (req: ExpressRequest, res: ExpressResponse) => {
    await pipeWebHandler(req, res, handleChatStreamRequest);
  });

  app.post("/api/audio", async (req: ExpressRequest, res: ExpressResponse) => {
    await pipeWebHandler(req, res, handleAudioRequest);
  });

  const distDir = path.resolve(__dirname, "dist");
  const hasBuiltDist = fs.existsSync(path.join(distDir, "index.html"));
  const isDevMode =
    process.argv.includes("--dev") ||
    (process.env.NODE_ENV !== "production" && !hasBuiltDist);

  if (isDevMode) {
    const { createServer: createViteServer } = await import("vite");
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: "spa",
    });
    app.use(vite.middlewares);
  } else {
    app.use(express.static(distDir));
    app.use((req: ExpressRequest, res: ExpressResponse, next) => {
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
