import { handleChatStreamRequest } from "../../server/gitaCore.ts";

export async function POST(request: Request): Promise<Response> {
  return handleChatStreamRequest(request);
}
