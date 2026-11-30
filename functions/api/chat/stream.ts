import { handleChatStreamRequest } from "../../../server/gitaCore.ts";

interface CloudflarePagesContext {
  request: Request;
  env: {
    GEMINI_API_KEY?: string;
  };
}

export async function onRequestPost(
  context: CloudflarePagesContext
): Promise<Response> {
  return handleChatStreamRequest(context.request, context.env?.GEMINI_API_KEY);
}
