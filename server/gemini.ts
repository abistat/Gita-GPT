import { GoogleGenAI } from "@google/genai";

let cachedKey: string | null = null;
let cachedClient: GoogleGenAI | null = null;

export function getAIClient(apiKeyOverride?: string): GoogleGenAI {
  const envKey =
    typeof process !== "undefined" && process.env
      ? process.env.GEMINI_API_KEY
      : undefined;
  const apiKey = (apiKeyOverride || envKey || "").trim();

  if (!apiKey) {
    throw new Error("GEMINI_API_KEY is not configured on the server.");
  }

  if (!cachedClient || cachedKey !== apiKey) {
    cachedKey = apiKey;
    cachedClient = new GoogleGenAI({
      apiKey,
      httpOptions: {
        headers: {
          "User-Agent": "aistudio-build",
        },
      },
    });
  }

  return cachedClient;
}
