import { createHash } from "node:crypto";
import { NextRequest, NextResponse } from "next/server";
import {
  isAllowedAudioUpload,
  isValidAudioMagicBytes,
} from "@/server/media-safety";
import { checkEndpointRateLimit } from "@/server/rate-limit";

const NO_STORE_HEADERS = { "Cache-Control": "no-store" };
const MAX_AUDIO_BYTES = 25 * 1024 * 1024;

export async function POST(request: NextRequest) {
  const byokProvider = request.headers.get("x-byok-provider")?.trim().toLowerCase();
  const byokKey = request.headers.get("x-byok-key")?.trim();
  const usingByok = byokProvider === "groq" && Boolean(byokKey);

  if (!usingByok) {
    const rate = await checkEndpointRateLimit(
      request.headers,
      "transcribe",
      10,
      60_000,
      { failClosedOnRedisError: true }
    );
    if (!rate.allowed) {
      return NextResponse.json(
        {
          error:
            "Audio transcription rate limit reached. Wait a minute, use Live Dictation, or add your own Groq key in Settings.",
        },
        { status: 429, headers: NO_STORE_HEADERS }
      );
    }
  }

  const groqKey =
    (usingByok ? byokKey : undefined) || process.env.GROQ_API_KEY?.trim();

  if (!groqKey) {
    return NextResponse.json(
      {
        error:
          "Audio transcription requires a Groq API key. Add your free Groq key in Settings -> AI & Keys, or use Live Dictation right inside your browser.",
      },
      { status: 400, headers: NO_STORE_HEADERS }
    );
  }

  let formData: FormData;
  try {
    formData = await request.formData();
  } catch {
    return NextResponse.json(
      { error: "Invalid multipart upload payload." },
      { status: 400, headers: NO_STORE_HEADERS }
    );
  }

  const file = formData.get("file");
  if (!(file instanceof File)) {
    return NextResponse.json(
      { error: "Missing audio file." },
      { status: 400, headers: NO_STORE_HEADERS }
    );
  }

  if (file.size === 0 || file.size > MAX_AUDIO_BYTES) {
    return NextResponse.json(
      { error: "Audio file must be between 1 byte and 25 MB." },
      { status: 400, headers: NO_STORE_HEADERS }
    );
  }

  if (!isAllowedAudioUpload(file.name || "", file.type || "")) {
    return NextResponse.json(
      { error: "Supported audio formats: MP3, WAV, M4A, OGG, WebM, FLAC." },
      { status: 415, headers: NO_STORE_HEADERS }
    );
  }

  try {
    const arrayBuffer = await file.arrayBuffer();
    const bytes = new Uint8Array(arrayBuffer);
    if (!isValidAudioMagicBytes(bytes, file.name || "", file.type || "")) {
      return NextResponse.json(
        { error: "Audio file signature does not match a supported audio format." },
        { status: 415, headers: NO_STORE_HEADERS }
      );
    }

    const idempotencyKey = createHash("sha256")
      .update(bytes)
      .digest("hex")
      .slice(0, 32);
    const verifiedBlob = new Blob([arrayBuffer], {
      type: file.type || "audio/webm",
    });

    const upstreamForm = new FormData();
    upstreamForm.append("file", verifiedBlob, file.name || "voice-note.webm");
    upstreamForm.append("model", "whisper-large-v3-turbo");
    upstreamForm.append("response_format", "json");

    const res = await fetch(
      "https://api.groq.com/openai/v1/audio/transcriptions",
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${groqKey}`,
          "Idempotency-Key": idempotencyKey,
        },
        signal: AbortSignal.timeout(30_000),
        body: upstreamForm,
      }
    );

    if (!res.ok) {
      const status = res.status === 401 ? 401 : res.status === 429 ? 429 : 502;
      return NextResponse.json(
        {
          error:
            status === 401
              ? "Invalid Groq API key. Verify it in Settings."
              : status === 429
                ? "Groq transcription rate limit reached. Try again shortly or use Live Dictation."
                : "Audio transcription failed upstream.",
        },
        { status, headers: NO_STORE_HEADERS }
      );
    }

    const data = (await res.json()) as { text?: unknown };
    const text = typeof data.text === "string" ? data.text.trim() : "";
    if (!text) {
      return NextResponse.json(
        { error: "No speech detected in the uploaded audio." },
        { status: 422, headers: NO_STORE_HEADERS }
      );
    }

    return NextResponse.json(
      { text: text.slice(0, 8000), engine: "whisper-large-v3-turbo" },
      { status: 200, headers: NO_STORE_HEADERS }
    );
  } catch (err) {
    const isTimeout =
      err instanceof Error &&
      (err.name === "TimeoutError" || err.name === "AbortError");
    if (isTimeout) {
      return NextResponse.json(
        {
          error:
            "Transcription timed out while awaiting upstream completion. Avoid immediately resubmitting the same recording to prevent duplicate processing, or use Live Dictation.",
        },
        { status: 504, headers: NO_STORE_HEADERS }
      );
    }
    return NextResponse.json(
      { error: "Unable to reach transcription service." },
      { status: 502, headers: NO_STORE_HEADERS }
    );
  }
}
