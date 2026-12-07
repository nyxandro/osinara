/**
 * Crash-safe orchestration for one native Telegram final message.
 *
 * Exports:
 * - `deliverTelegramFinalOutput`: sends plain or rich chunks once behind the durable outbox barrier.
 * - `TelegramFinalDeliveryOffered`: the send broke in the network, or a crash cut it, and the answer
 *   was kept for a resend a person asks for (#589); it is never sent again on its own.
 * - `TelegramAnswerResendOfferDraft`: what a caller hands in to have such an offer kept.
 *
 * Key construct:
 * - An answer without files is identified by its chunks, as before files existed, so a delivery
 *   started by an older release still matches. An answer that shows files is identified by the text
 *   the model wrote: a replay repeats it exactly, while a file on disk may have changed or gone, and
 *   a delivered answer must then still be recognized instead of failing the turn.
 */
import { createHash } from "node:crypto";

import { AppError } from "./app-error.js";
import { isTelegramTransportFailure } from "./error-cause.js";
import {
  presentTelegramAnswer,
  type PreparedTelegramAnswer,
  type TelegramAnswerChunk,
} from "./answer-files/answer-file-delivery.js";
import type { SentTelegramMessage } from "./telegram-rich-messages.js";
import { telegramFinalDeliveryRepository } from "./telegram-final-delivery-repository.js";

function hash(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

function chunkHash(chunk: TelegramAnswerChunk): string {
  return chunk.media.length === 0
    ? hash(chunk.text)
    : hash({ media: chunk.media.map((upload) => `${upload.id}:${upload.sha256}`), text: chunk.text });
}

export interface TelegramAnswerResendOfferDraft {
  /** The answer's delivery plan, as the resend reads it back. */
  readonly deliveryInput: unknown;
  readonly formatVersion: number;
  readonly messageThreadId: string | null;
  readonly telegramChatId: string;
}

/** The answer may or may not have arrived; the chat will be offered to have it sent again. */
export class TelegramFinalDeliveryOffered extends AppError {
  constructor(cause?: unknown) {
    super(
      "AGENT_TELEGRAM_FINAL_DELIVERY_AMBIGUOUS",
      "Связь с Telegram оборвалась при отправке ответа; его можно отправить ещё раз кнопкой",
      cause === undefined ? undefined : { cause },
    );
    this.name = "TelegramFinalDeliveryOffered";
  }
}

function terminalDeliveryError(code: string): AppError {
  return new AppError(
    code,
    "Доставка ответа Telegram уже начиналась и не будет повторена автоматически",
  );
}

export async function deliverTelegramFinalOutput(input: {
  /** Null only for a resend whose conversation session was erased meanwhile. */
  applicationSessionId: string | null;
  deliveryIdentity: unknown;
  agentSessionId: string;
  agentTurnId: string;
  /** The answer text with its files laid out (`prepareAnswerFiles`). */
  answer: PreparedTelegramAnswer;
  /** The answer carries reply buttons: its last message is rich, the only kind that holds them. */
  replyButtons: boolean;
  /**
   * Keeps the answer for a resend a person asks for when its send breaks in the network or a crash
   * cuts it; the delivery then ends in `TelegramFinalDeliveryOffered`. Without it an unclear end is
   * terminal, as for a failure notice, whose text nobody needs sent again.
   */
  resendOffer?: TelegramAnswerResendOfferDraft;
  /** `last` marks the final message of the answer, the one that carries reply buttons. */
  sendChunk(chunk: TelegramAnswerChunk, ordinal: number, last: boolean): Promise<SentTelegramMessage>;
}): Promise<SentTelegramMessage[]> {
  const chunks = presentTelegramAnswer(input.answer, { replyButtons: input.replyButtons });
  const outputHash = input.answer.source === null
    ? hash({ chunks: chunks.map(chunkHash), deliveryIdentity: input.deliveryIdentity })
    : hash({ answerSource: hash(input.answer.source), deliveryIdentity: input.deliveryIdentity });
  const start = await telegramFinalDeliveryRepository.start({
    applicationSessionId: input.applicationSessionId,
    chunkCount: chunks.length,
    agentSessionId: input.agentSessionId,
    agentTurnId: input.agentTurnId,
    outputHash,
    ...(input.resendOffer === undefined ? {} : { resendOffer: input.resendOffer }),
  });
  if (start.status === "delivered") return start.messages;
  // A crash cut this send, or an earlier attempt of the same answer already left the offer.
  if (start.status === "ambiguous" && start.offered && input.resendOffer !== undefined) throw new TelegramFinalDeliveryOffered();
  if (start.status !== "started") throw terminalDeliveryError(start.diagnosticCode);

  const sent: SentTelegramMessage[] = [];
  // Only the send itself can break in the network; a failed receipt after it is Telegram's yes.
  let sendFailure: unknown;
  try {
    for (const [ordinal, chunk] of chunks.entries()) {
      const message = await input.sendChunk(chunk, ordinal, ordinal === chunks.length - 1).catch((error: unknown) => {
        sendFailure = error;
        throw error;
      });
      await telegramFinalDeliveryRepository.confirmChunk({
        chatType: message.chatType,
        contentHash: chunkHash(chunk),
        deliveryId: start.deliveryId,
        deliveryToken: start.deliveryToken,
        messageId: message.messageId,
        ordinal,
      });
      sent.push(message);
    }
    await telegramFinalDeliveryRepository.complete(start.deliveryId, start.deliveryToken);
    return sent;
  } catch (error) {
    if (input.resendOffer !== undefined && error === sendFailure && isTelegramTransportFailure(error)) {
      await telegramFinalDeliveryRepository.failWithResendOffer(start.deliveryId, start.deliveryToken, input.resendOffer);
      throw new TelegramFinalDeliveryOffered(error);
    }
    const definitive = error instanceof AppError && error.code.endsWith("_DELIVERY_FAILED");
    await telegramFinalDeliveryRepository.fail(
      start.deliveryId,
      start.deliveryToken,
      definitive
        ? "AGENT_TELEGRAM_FINAL_DELIVERY_FAILED"
        : "AGENT_TELEGRAM_FINAL_DELIVERY_AMBIGUOUS",
      !definitive,
    );
    throw error;
  }
}
