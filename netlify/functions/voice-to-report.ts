/**
 * Voice-to-Report Netlify Function
 *
 * Accepts two input modes:
 *  1. JSON body: { projectId, transcript } — pre-transcribed text (from Web Speech API)
 *  2. JSON body: { projectId, audio, mimeType } — base64-encoded audio,
 *     transcribed server-side via the free-first Whisper router (Groq Whisper
 *     when GROQ_API_KEY is set; legacy OpenAI Whisper only as a fallback)
 *
 * Generates a structured field report via the free-tier LLM router and saves to field_reports table.
 */
import { requireSupabaseAdmin } from "../../server/_core/supabase";
import { authorUuid } from "../../server/_core/identity";
import { transcribeAudio } from "../../server/_core/voiceTranscription";
import { invokeLLM, parseLlmJson } from "../../server/_core/llm";
import { checkRateLimit, rateLimitHeaders } from "./_utils/rateLimiter";
import { withGuards } from "./_lib/http";
import { routeAi } from "../../server/_core/ai/router";
import { specialistPrompt } from "../../server/_core/ai/specialists";
import { PROMPTS, isLLMConfigError } from "./_lib/llm/prompts";
import { z } from "zod";

const voiceInputSchema = z.object({
  projectId: z.number().int().positive(),
  transcript: z.string().optional(),
  audio: z.string().optional(), // base64-encoded audio data
  mimeType: z.string().max(100).optional(),
});

export type FieldReportData = {
  summary: string;
  tasksCompleted: string[];
  materialsUsed: string[];
  issuesFlagged: string[];
  materialShortages: string[];
};

const MAX_SUMMARY_CHARS = 2_000;
const MAX_LIST_ITEMS = 50;
const MAX_ITEM_CHARS = 300;

/** Keep only non-empty strings, bounded in count and length. */
function stringList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value
    .filter((v): v is string => typeof v === "string" && v.trim() !== "")
    .slice(0, MAX_LIST_ITEMS)
    .map(v => v.trim().slice(0, MAX_ITEM_CHARS));
}

/**
 * Coerce the model's JSON into a field report. Never throws: anything that
 * isn't the expected shape falls back field by field, and the summary falls
 * back to the transcript itself — the deterministic record of what was said.
 */
export function toFieldReport(
  raw: unknown,
  transcript: string
): FieldReportData {
  const r =
    raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  const summary =
    typeof r.summary === "string" && r.summary.trim()
      ? r.summary.trim().slice(0, MAX_SUMMARY_CHARS)
      : transcript.slice(0, 500);
  return {
    summary,
    tasksCompleted: stringList(r.tasksCompleted),
    materialsUsed: stringList(r.materialsUsed),
    issuesFlagged: stringList(r.issuesFlagged),
    materialShortages: stringList(r.materialShortages),
  };
}

export const handler = withGuards(
  // Voice reports are admin-submitted. This writes through the service-role DB
  // to an arbitrary projectId, so a mere "signed-in user" (any portal client)
  // must not be able to reach it.
  { methods: ["POST"], auth: "admin" },
  async ({ event, user, json, error }) => {
    // Rate limit: 5 transcriptions per hour per authenticated user.
    const rl = checkRateLimit(`voice:${user!.id}`, {
      maxRequests: 5,
      windowMs: 60 * 60_000,
    });
    if (!rl.allowed) {
      return error(
        429,
        "Voice report limit reached. Please wait before submitting again.",
        rateLimitHeaders(rl)
      );
    }

    try {
      if (!event.body) {
        return error(400, "No body");
      }

      // Parse JSON body — all input modes use JSON. The shape is checked, not
      // cast: a non-string transcript used to throw a TypeError (500), and a
      // non-integer projectId went straight to the insert.
      let parsedJson: unknown;
      try {
        parsedJson = JSON.parse(event.body);
      } catch {
        return error(400, "Invalid JSON body");
      }
      const parsedInput = voiceInputSchema.safeParse(parsedJson);
      if (!parsedInput.success) {
        return error(400, "Invalid request body.");
      }
      const input = parsedInput.data;

      // Bound both input modes before they're decoded/sent to an LLM or
      // transcription API — even authenticated + rate-limited callers
      // shouldn't be able to submit an unbounded payload.
      if (input.transcript && input.transcript.length > 20_000) {
        return error(400, "Transcript is too long (max 20,000 characters).");
      }
      if (input.audio) {
        // Base64 is ~4/3 the size of the decoded bytes; 25MB decoded is a
        // generous cap for a single voice field report.
        const approxDecodedBytes = (input.audio.length * 3) / 4;
        if (approxDecodedBytes > 25 * 1024 * 1024) {
          return error(400, "Audio file is too large (max 25MB).");
        }
      }

      const projectId = input.projectId;

      // Confirm the project before spending a transcription and a model call
      // on it. An unknown id used to fail only at the insert, after both, and
      // the raw foreign-key error went back to the browser.
      const db = requireSupabaseAdmin();
      const { data: project, error: projectError } = await db
        .from("projects")
        .select("id")
        .eq("id", projectId)
        .maybeSingle();
      if (projectError) throw new Error(projectError.message);
      if (!project) {
        return error(404, "Project not found.");
      }

      // ── 1. Get transcription text ─────────────────────────────────────────────
      let transcriptionText: string;

      if (input.transcript && input.transcript.trim().length > 0) {
        // Fast path: client already transcribed via Web Speech API (free)
        transcriptionText = input.transcript.trim();
      } else if (input.audio) {
        // Server-side transcription via OpenAI Whisper
        // input.audio is a base64 string; convert to a properly-bounded ArrayBuffer
        const audioBuffer = Buffer.from(input.audio, "base64");
        // Safely slice to avoid exposing the full shared Buffer pool
        const safeArrayBuffer = audioBuffer.buffer.slice(
          audioBuffer.byteOffset,
          audioBuffer.byteOffset + audioBuffer.byteLength
        );
        const mimeType = input.mimeType ?? "audio/webm";
        const result = await transcribeAudio(safeArrayBuffer, mimeType);
        transcriptionText = result.text;
      } else {
        return error(
          400,
          "Either 'transcript' (text) or 'audio' (base64) is required"
        );
      }

      // ── 2. Generate structured report with the free-tier LLM router ───────────
      const llmResult = await invokeLLM({
        feature: "voice-to-report",
        messages: [
          {
            role: "system",
            // The job is known here, so the specialist is pinned rather than
            // pattern-matched from a transcription. The pin is still checked
            // against the internal surface's allow-list by the router.
            content: [
              PROMPTS.fieldReport,
              specialistPrompt(
                routeAi({ surface: "internal", specialist: "field-reporter" })
                  .id
              ),
            ].join("\n\n"),
          },
          {
            role: "user",
            content: `Field memo transcription:\n\n${transcriptionText}`,
          },
        ],
        jsonMode: true,
        maxTokens: 1000,
        temperature: 0.2,
      });

      // Output validation (contract §8) before anything is persisted: the
      // model's JSON is parsed against the report shape, not cast to it. A
      // field of the wrong type is dropped (lists) or replaced by the
      // transcript (summary), so a malformed answer degrades to the
      // deterministic fallback instead of writing junk into the record.
      const reportData = toFieldReport(
        (() => {
          try {
            return parseLlmJson(llmResult.text);
          } catch {
            return null;
          }
        })(),
        transcriptionText
      );

      // ── 3. Save to field_reports table ────────────────────────────────────────
      const { data: report, error: dbError } = await db
        .from("field_reports")
        .insert({
          project_id: projectId,
          // Synthetic admin-session ids aren't UUIDs; store a null author then.
          author_id: authorUuid(user),
          report_date: new Date().toISOString(),
          transcription: transcriptionText,
          summary: reportData.summary,
          tasks_completed: JSON.stringify(reportData.tasksCompleted),
          materials_used: JSON.stringify(reportData.materialsUsed),
          issues_flagged: JSON.stringify(reportData.issuesFlagged),
          material_shortages: JSON.stringify(reportData.materialShortages),
          published_to_client: false,
        })
        .select()
        .single();

      if (dbError) throw new Error(dbError.message);

      return json(200, { success: true, report });
    } catch (err) {
      console.error("[voice-to-report]", err);
      return error(
        500,
        isLLMConfigError(err)
          ? "AI service is not configured. Please contact the site administrator."
          : err instanceof Error
            ? err.message
            : "Report generation failed. Please try again."
      );
    }
  }
);
