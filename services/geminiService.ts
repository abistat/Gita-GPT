export interface ChatHistoryItem {
  role: 'user' | 'model';
  content: string;
}

export interface AudioResponsePayload {
  data: Uint8Array;
  mimeType: string;
}

export const streamGitaMessage = async (
  message: string,
  history: ChatHistoryItem[],
  onChunk: (chunkText: string) => void
): Promise<void> => {
  const response = await fetch('/api/chat/stream', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ message, history }),
  });

  if (!response.ok) {
    let errorMessage = 'Failed to communicate with server.';
    try {
      const errorData = await response.json();
      if (typeof errorData?.error === 'string' && errorData.error) {
        errorMessage = errorData.error;
      }
    } catch {
      // Fall back to default message
    }
    throw new Error(errorMessage);
  }

  if (!response.body) {
    throw new Error('Streaming response body is unavailable.');
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';

  while (true) {
    const { value, done } = await reader.read();
    if (done) {
      break;
    }

    buffer += decoder.decode(value, { stream: true });
    const events = buffer.split('\n\n');
    buffer = events.pop() ?? '';

    for (const event of events) {
      const lines = event.split('\n');
      for (const line of lines) {
        if (!line.startsWith('data:')) {
          continue;
        }
        const rawPayload = line.slice(5).trim();
        if (!rawPayload) {
          continue;
        }
        const parsed = JSON.parse(rawPayload) as {
          text?: string;
          done?: boolean;
          error?: string;
        };
        if (parsed.error) {
          throw new Error(parsed.error);
        }
        if (parsed.text) {
          onChunk(parsed.text);
        }
      }
    }
  }
};

export const getAudioResponse = async (text: string): Promise<AudioResponsePayload | null> => {
  try {
    const response = await fetch('/api/audio', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text }),
    });

    if (!response.ok) {
      console.error('Audio generation request failed:', response.status);
      return null;
    }

    const data = (await response.json()) as { audio?: string; mimeType?: string };
    if (data.audio) {
      return {
        data: decodeBase64(data.audio),
        mimeType: data.mimeType || 'audio/L16;codec=pcm;rate=24000',
      };
    }
    return null;
  } catch (error) {
    console.error('Audio generation error:', error);
    return null;
  }
};

const decodeBase64 = (base64: string): Uint8Array => {
  const binaryString = atob(base64);
  const len = binaryString.length;
  const bytes = new Uint8Array(len);
  for (let i = 0; i < len; i++) {
    bytes[i] = binaryString.charCodeAt(i);
  }
  return bytes;
};

const isWavHeader = (data: Uint8Array): boolean => {
  return (
    data.byteLength >= 12 &&
    data[0] === 0x52 && // R
    data[1] === 0x49 && // I
    data[2] === 0x46 && // F
    data[3] === 0x46 && // F
    data[8] === 0x57 && // W
    data[9] === 0x41 && // A
    data[10] === 0x56 && // V
    data[11] === 0x45 // E
  );
};

export const decodeAudioData = async (
  data: Uint8Array,
  ctx: AudioContext,
  sampleRate: number = 24000,
  numChannels: number = 1,
  mimeType?: string
): Promise<AudioBuffer> => {
  if (mimeType?.toLowerCase().includes('wav') || isWavHeader(data)) {
    const wavCopy = data.slice().buffer;
    return ctx.decodeAudioData(wavCopy);
  }

  const dataInt16 = new Int16Array(data.buffer, data.byteOffset, Math.floor(data.byteLength / 2));
  const frameCount = Math.floor(dataInt16.length / numChannels);
  const buffer = ctx.createBuffer(numChannels, frameCount, sampleRate);

  for (let channel = 0; channel < numChannels; channel++) {
    const channelData = buffer.getChannelData(channel);
    for (let i = 0; i < frameCount; i++) {
      channelData[i] = dataInt16[i * numChannels + channel] / 32768.0;
    }
  }
  return buffer;
};
