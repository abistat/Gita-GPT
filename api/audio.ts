import { handleAudioRequest } from "../server/gitaCore.ts";

export async function POST(request: Request): Promise<Response> {
  return handleAudioRequest(request);
}
