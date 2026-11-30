import { handleAudioRequest } from "../../server/gitaCore.ts";

export default async function handler(request: Request): Promise<Response> {
  return handleAudioRequest(request);
}

export const config = {
  path: "/api/audio",
};
