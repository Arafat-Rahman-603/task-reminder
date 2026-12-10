export const MAX_RINGTONE_BYTES = 3 * 1024 * 1024; // 3 MB

const ALLOWED_AUDIO_EXT = /\.(mp3|wav|ogg|m4a|webm|aac|opus)$/i;
const ALLOWED_AUDIO_MIME = [
  "audio/mpeg",
  "audio/mp3",
  "audio/wav",
  "audio/x-wav",
  "audio/wave",
  "audio/ogg",
  "audio/mp4",
  "audio/x-m4a",
  "audio/m4a",
  "audio/webm",
  "audio/aac",
  "audio/opus",
  "video/webm", // some browsers label recorded webm audio containers as video/webm
];

export function isValidRingtoneFile(file: {
  name?: string;
  type?: string;
  size: number;
}): {
  ok: boolean;
  error?: string;
} {
  if (file.size <= 0) {
    return { ok: false, error: "Ringtone file is empty" };
  }
  if (file.size > MAX_RINGTONE_BYTES) {
    return { ok: false, error: "Custom ringtone must be 3 MB or smaller" };
  }
  const mime = (file.type || "").toLowerCase().split(";")[0].trim();
  const name = (file.name || "").trim();
  const mimeOk = Boolean(mime && ALLOWED_AUDIO_MIME.includes(mime));
  const extOk = ALLOWED_AUDIO_EXT.test(name);
  if (!mimeOk && !extOk) {
    return {
      ok: false,
      error: "Please upload an audio file (MP3, WAV, OGG, M4A, AAC, or WEBM)",
    };
  }
  if (mime && !mime.startsWith("audio/") && mime !== "video/webm") {
    return {
      ok: false,
      error: "Only audio files are allowed for custom ringtones",
    };
  }
  return { ok: true };
}
