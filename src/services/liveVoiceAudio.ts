/**
 * @file liveVoiceAudio.ts
 * Pure PCM-16 audio utilities (16kHz mic capture resampling & 24kHz playback decoding)
 * shared by the real-time phone-call voice UI and unit tests.
 */

export const LIVE_INPUT_SAMPLE_RATE = 16000;
export const LIVE_OUTPUT_SAMPLE_RATE = 24000;

export function float32ToInt16(float32: Float32Array): Int16Array {
  const out = new Int16Array(float32.length);
  for (let i = 0; i < float32.length; i++) {
    const s = Math.max(-1, Math.min(1, float32[i]));
    out[i] = s < 0 ? Math.round(s * 0x8000) : Math.round(s * 0x7fff);
  }
  return out;
}

/**
 * Downsamples (or copies if already 16kHz) mono Float32 microphone frames
 * into 16kHz 16-bit signed PCM. Guarantees 16kHz rate even on iOS/Safari/macOS
 * hardware AudioContexts that run at 44.1kHz or 48kHz.
 */
export function downsampleFloat32To16kPcm16(
  input: Float32Array,
  inputSampleRate: number
): Int16Array {
  if (!inputSampleRate || inputSampleRate <= LIVE_INPUT_SAMPLE_RATE) {
    return float32ToInt16(input);
  }
  const ratio = inputSampleRate / LIVE_INPUT_SAMPLE_RATE;
  const outputLength = Math.max(1, Math.floor(input.length / ratio));
  const out = new Int16Array(outputLength);
  for (let i = 0; i < outputLength; i++) {
    const start = Math.floor(i * ratio);
    const end = Math.min(input.length, Math.floor((i + 1) * ratio));
    let sum = 0;
    let count = 0;
    for (let j = start; j < end; j++) {
      sum += input[j];
      count += 1;
    }
    const avg = count > 0 ? sum / count : input[Math.min(start, input.length - 1)] || 0;
    const clamped = Math.max(-1, Math.min(1, avg));
    out[i] = clamped < 0 ? Math.round(clamped * 0x8000) : Math.round(clamped * 0x7fff);
  }
  return out;
}

export function int16ToBase64(pcm: Int16Array): string {
  const bytes = new Uint8Array(pcm.buffer, pcm.byteOffset, pcm.byteLength);
  let binary = '';
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const slice = bytes.subarray(i, i + chunkSize);
    binary += String.fromCharCode(...slice);
  }
  return btoa(binary);
}

export function base64ToInt16(base64: string): Int16Array {
  if (!base64) return new Int16Array(0);
  const binary = atob(base64);
  const byteLen = binary.length - (binary.length % 2);
  const bytes = new Uint8Array(byteLen);
  for (let i = 0; i < byteLen; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return new Int16Array(bytes.buffer);
}

export function pcm16ToFloat32(pcm: Int16Array): Float32Array {
  const out = new Float32Array(pcm.length);
  for (let i = 0; i < pcm.length; i++) {
    out[i] = pcm[i] / 32768;
  }
  return out;
}

export function computeAudioLevel(samples: Float32Array): number {
  if (!samples || samples.length === 0) return 0;
  let sumSq = 0;
  for (let i = 0; i < samples.length; i++) {
    const v = samples[i];
    sumSq += v * v;
  }
  const rms = Math.sqrt(sumSq / samples.length);
  return Math.min(1, rms * 3.5);
}

export const AUDIO_RECORDER_MIME_CANDIDATES = [
  'audio/webm;codecs=opus',
  'audio/webm',
  'audio/mp4;codecs=mp4a.40.2',
  'audio/mp4',
  'audio/aac',
  'audio/ogg;codecs=opus',
  'audio/ogg',
] as const;

export function pickSupportedAudioMimeType(
  mediaRecorderApi: { isTypeSupported?: (mime: string) => boolean } | undefined =
    typeof MediaRecorder !== 'undefined' ? MediaRecorder : undefined
): string {
  if (!mediaRecorderApi || typeof mediaRecorderApi.isTypeSupported !== 'function') {
    return '';
  }
  for (const candidate of AUDIO_RECORDER_MIME_CANDIDATES) {
    try {
      if (mediaRecorderApi.isTypeSupported(candidate)) {
        return candidate;
      }
    } catch {
      /* ignore unsupported probe */
    }
  }
  return '';
}

export function normalizeAudioMimeType(rawMimeType?: string, fallbackMime = 'audio/webm'): string {
  const base = String(rawMimeType || '').split(';')[0].trim().toLowerCase();
  if (!base) return fallbackMime;
  if (base === 'video/mp4' || base === 'audio/x-m4a' || base === 'audio/m4a' || base === 'audio/mp4a-latm') {
    return 'audio/mp4';
  }
  if (base === 'audio/x-aac') {
    return 'audio/aac';
  }
  if (base === 'audio/x-wav' || base === 'audio/wave') {
    return 'audio/wav';
  }
  if (base === 'audio/mp3' || base === 'audio/x-mpeg') {
    return 'audio/mpeg';
  }
  if (base === 'video/webm') {
    return 'audio/webm';
  }
  if (base.startsWith('audio/')) {
    return base;
  }
  return fallbackMime;
}

export function resolveRecordedAudioMimeType(params: {
  chunkMimeType?: string;
  recorderMimeType?: string;
  selectedMimeType?: string;
  fallbackMime?: string;
}): { blobMimeType: string; uploadMimeType: string } {
  const fallback = params.fallbackMime || 'audio/webm';
  const raw =
    String(params.chunkMimeType || '').trim() ||
    String(params.recorderMimeType || '').trim() ||
    String(params.selectedMimeType || '').trim() ||
    fallback;
  return {
    blobMimeType: raw,
    uploadMimeType: normalizeAudioMimeType(raw, fallback),
  };
}

export function createCompatibleMediaRecorder(
  stream: MediaStream,
  preferredMimeType?: string
): MediaRecorder {
  if (preferredMimeType) {
    try {
      return new MediaRecorder(stream, { mimeType: preferredMimeType });
    } catch {
      /* fallback to browser default container/codec */
    }
  }
  return new MediaRecorder(stream);
}

const PROVIDER_LEAK_RE = /gemini|generativelanguage|googleapis|google\.ai|_api_key/i;

export function sanitizeAssistantErrorMessage(
  rawMessage: unknown,
  fallbackMessage: string
): string {
  const text = typeof rawMessage === 'string' ? rawMessage.trim() : '';
  if (!text) return fallbackMessage;
  if (PROVIDER_LEAK_RE.test(text)) {
    return fallbackMessage;
  }
  if (/^[A-Z0-9_]{5,}$/.test(text)) {
    return fallbackMessage;
  }
  return text;
}

