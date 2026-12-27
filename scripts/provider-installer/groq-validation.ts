/**
 * Groq voice credential validation boundary.
 *
 * Exports:
 * - `validateGroqVoiceCredential`: confirms that the key works and may use the transcription model.
 *
 * Key construct:
 * - Only the entry of our model is read: the rest of Groq's list is not our business, and its format
 *   changes must not switch voice messages off.
 */
import { z } from "zod";

import { requestProviderJson } from "../../agent/lib/provider-catalog/provider-http.js";
import { InstallerError } from "./errors.js";
import { explainProviderError } from "./provider-guide.js";

const GROQ_MODELS_URL = "https://api.groq.com/openai/v1/models";
const TRANSCRIPTION_MODEL_ID = "whisper-large-v3-turbo";

const modelListSchema = z.object({ data: z.array(z.unknown()) });
const transcriptionModelSchema = z.object({
  active: z.unknown().optional(),
  id: z.literal(TRANSCRIPTION_MODEL_ID),
});

export async function validateGroqVoiceCredential(options: {
  readonly apiKey: string;
  readonly fetch: typeof globalThis.fetch;
  readonly timeoutMs: number;
}): Promise<void> {
  let body: unknown;
  try {
    body = await requestProviderJson({ ...options, source: "groq", url: GROQ_MODELS_URL });
  } catch (error) {
    throw explainProviderError(error, "groq", {
      code: "OSINARA_INSTALL_GROQ_VALIDATION_FAILED",
      message: "Проверка ключа Groq прервалась из-за непредвиденной ошибки",
    });
  }

  const models = modelListSchema.safeParse(body).data?.data;
  if (models === undefined) {
    throw new InstallerError(
      "OSINARA_INSTALL_GROQ_VALIDATION_FAILED",
      "Groq ответил, но вместо списка моделей прислал что-то другое",
      { hint: "Попробуйте ещё раз через пару минут или продолжайте без голосовых сообщений." },
    );
  }
  // The list is made for this key, so being in it means access; `active: false` marks a retired model.
  const model = models.map((entry) => transcriptionModelSchema.safeParse(entry).data).find(Boolean);
  if (model === undefined || model.active === false) {
    throw new InstallerError(
      "OSINARA_INSTALL_GROQ_MODEL_UNAVAILABLE",
      `Ключ Groq подошёл, но модель для распознавания речи ${TRANSCRIPTION_MODEL_ID} ему недоступна`,
      { hint: "Проверьте в кабинете Groq, что модель не запрещена, или создайте другой ключ: https://console.groq.com/keys" },
    );
  }
}
