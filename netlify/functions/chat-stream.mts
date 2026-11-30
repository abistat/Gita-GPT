import { handleChatStreamRequest } from "../../server/gitaCore.ts";

export default async function handler(request: Request): Promise<Response> {
  return handleChatStreamRequest(request);
}

export const config = {
  path: "/api/chat/stream",
};
