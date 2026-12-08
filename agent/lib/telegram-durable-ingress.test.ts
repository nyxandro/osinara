/**
 * Durable Telegram ingress coordinator tests.
 *
 * Constructs covered:
 * - Webhook ACK waits only for persistence, never voice transcription or turn execution.
 * - External media is acknowledged without entering the durable queue or dispatch.
 * - Voice results persist once before dispatch.
 * - Captionless attachments receive a non-empty factual model message after durable storage.
 * - An update completes only after its turn ran to the end, with the session it ran in.
 * - A restarted update that already created its turn lets that turn finish; one interrupted before
 *   its turn existed is prepared again under its own attempt, never dispatched twice.
 * - A preparation that outlives the admission window creates no turn.
 * - An unknown non-HITL callback is never dispatched when no application handler claims it.
 * - One failed item releases its own record and the drain keeps going.
 * - A private chat still receiving a burst is claimed the moment its quiet window ends, not at the
 *   next poll, with the configured window.
 * - A claimed burst is dispatched as one message carrying every part in chat order.
 * - A reply-button press continues as the message its handler built, with the buttons' message in
 *   the turn's attributes; an answered press dispatches nothing.
 * - A person's message first dismisses their earlier buttons, and a failed dismissal does not stop it.
 * - Reply buttons react on arrival, as soon as the update is stored and before its place in the
 *   chat queue comes: the queue may be busy with a turn of minutes.
 */
import { AppError } from "./app-error.js";
import { NO_PRIVATE_QUESTIONS } from "./telegram-ingress.test-fixtures.js";
import { parseTelegramUpdate } from "../runtime/telegram/inbound.js";
import type { RouteContext } from "../runtime/server.js";
import type { JsonObject } from "../runtime/json.js";
import { describe, expect, it, vi } from "vitest";

import type { TelegramIngressClaim, TelegramIngressRepository } from "./telegram-ingress-contract.js";
import { createTelegramDurableIngress, type DurableIngressDependencies } from "./telegram-durable-ingress.js";
import { UNRECEIVED_VOICE_FIELD } from "./unreceived-telegram-files.js";

function voicePayload(): Record<string, unknown> {
  return {
    message: {
      chat: { id: 101, type: "private" },
      date: 1_700_000_000,
      from: { first_name: "Анна", id: 101, is_bot: false },
      message_id: 77,
      voice: {
        file_id: "voice-file-1",
        file_size: 512,
        mime_type: "audio/ogg",
      },
    },
    update_id: 1001,
  };
}

function callbackPayload(): Record<string, unknown> {
  return {
    callback_query: {
      chat_instance: "-100",
      data: "su:x:0123456789abcdef",
      from: { first_name: "Анна", id: 101, is_bot: false },
      id: "callback-1",
      message: {
        chat: { id: 101, type: "private" },
        date: 1_700_000_000,
        from: { first_name: "Osinara", id: 900, is_bot: true },
        message_id: 78,
      },
    },
    update_id: 1002,
  };
}

const DISPATCHED = { sessionId: "wrun_session", status: "dispatched", turnId: "turn_one" } as const;

function ingress(
  storage: ReturnType<typeof repository>,
  overrides: Partial<DurableIngressDependencies> = {},
) {
  const dependencies = {
    reportFailure: vi.fn(),
    acceptChatUpdate: vi.fn().mockResolvedValue(true),
    answerCallbackQuietly: vi.fn(async () => undefined),
    authorizeVoice: vi.fn().mockResolvedValue(true),
    captureMessage: vi.fn().mockResolvedValue({ kind: "forwarded" }),
    botUsername: "osinara_bot",
    dispatch: vi.fn().mockResolvedValue(DISPATCHED),
    dismissReplyButtons: vi.fn(async () => undefined), handleReplyButtonPress: vi.fn(), handleSoftwareUpdateCallback: vi.fn().mockResolvedValue(false),
    replyButtonsOnArrival: vi.fn(async () => undefined), answerResendOnArrival: vi.fn(async () => undefined), handleAnswerResendCallback: vi.fn(async () => false),
    leaseMilliseconds: 60_000,

    privateQuestions: NO_PRIVATE_QUESTIONS,
    admissionMilliseconds: 60_000,
    repository: storage.value,
    runTurn: vi.fn().mockResolvedValue({ status: "completed", text: "готово" }),
    transcribeVoice: vi.fn().mockResolvedValue("Купи молоко"),
    ...overrides,
  };
  return { dependencies, handle: createTelegramDurableIngress(dependencies) };
}

async function deliver(handle: ReturnType<typeof createTelegramDurableIngress>, raw: Record<string, unknown>) {
  const update = parseTelegramUpdate(raw);
  if (!update) throw new Error("AGENT_TEST_TELEGRAM_UPDATE_INVALID: Не создано тестовое обновление");
  // The drain is scheduled last; earlier tasks run alongside it.
  const tasks: Promise<unknown>[] = [];
  const context: RouteContext = { waitUntil(task) { tasks.push(task); } };
  const response = await handle({ ...context, raw: raw as JsonObject, update });
  return { background: tasks.at(-1), response, tasks, update };
}

async function runDrain(handle: ReturnType<typeof createTelegramDurableIngress>, raw: Record<string, unknown>): Promise<void> {
  const { background, tasks } = await deliver(handle, raw);
  if (!background) throw new Error("AGENT_TEST_BACKGROUND_TASK_MISSING: Durable ingress did not schedule a drain");
  await Promise.all(tasks);
}

function repository() {
  const claim: TelegramIngressClaim = {
    dispatchStarted: false,
    dispatchBinding: null,
    attemptCount: 1,
    deliveryContinuationKey: "101::",
    ingressContinuationKey: "101::",
    leaseExpiresAt: new Date(Date.now() + 60_000),
    leaseToken: "123e4567-e89b-42d3-a456-426614174000",
    payload: voicePayload(),
    queueId: "123e4567-e89b-42d3-a456-426614174001",
    transcript: null,
    updateId: "1001",
    voice: { fileId: "voice-file-1", fileSize: 512, mimeType: "audio/ogg" },
  };
  return {
    claim,
    value: {
      acceptChatUpdate: vi.fn().mockResolvedValue(true),
      beginDispatch: vi.fn(),
      beginVoiceTranscription: vi.fn().mockResolvedValue("started"),
      claimNext: vi.fn().mockResolvedValueOnce(claim).mockResolvedValueOnce(null),
      complete: vi.fn(),
      enqueue: vi.fn().mockResolvedValue("inserted"),
      fail: vi.fn(),
      rekeyQueue: vi.fn(),
      release: vi.fn(),
      renewLease: vi.fn(),
      saveVoiceTranscript: vi.fn(),
      privateBurstReadyIn: vi.fn().mockResolvedValue(null),
    } satisfies TelegramIngressRepository,
  };
}

describe("createTelegramDurableIngress", () => {
  it("routes a private question (/me, #467) to its own queue and turn, past the group's reply-button steps", async () => {
    const storage = repository();
    const privatePayload = {
      message: {
        chat: { id: -1001, type: "supergroup" }, date: 1_793_982_106,
        entities: [{ length: 15, offset: 0, type: "bot_command" }], ephemeral_message_id: 77,
        from: { first_name: "Ирина", id: 111, is_bot: false }, message_id: 0, text: "/me@osinara_bot вопрос",
      },
      update_id: 1001,
    };
    storage.claim.payload = privatePayload;
    storage.claim.voice = null;
    const privateQuestions = {
      arrive: vi.fn(async () => undefined),
      fail: vi.fn(async () => undefined),
      isPrivate: vi.fn((raw: Record<string, unknown>) => (raw.message as { message_id?: number } | undefined)?.message_id === 0),
      process: vi.fn(async () => "wrun_private"),
      queueKey: vi.fn(() => "-1001::private-question-111"),
    };
    const { dependencies, handle } = ingress(storage, { privateQuestions });

    await runDrain(handle, privatePayload);

    expect(storage.value.enqueue).toHaveBeenCalledWith({ continuationKey: "-1001::private-question-111", payload: privatePayload, updateId: "1001" });
    expect(privateQuestions.arrive).toHaveBeenCalledWith(privatePayload, "1001");
    expect(privateQuestions.process).toHaveBeenCalledWith(privatePayload, "1001");
    expect(dependencies.replyButtonsOnArrival).not.toHaveBeenCalled();
    expect(dependencies.dismissReplyButtons).not.toHaveBeenCalled();
    expect(dependencies.dispatch).not.toHaveBeenCalled();
    expect(storage.value.complete).toHaveBeenCalledWith("1001", storage.claim.leaseToken, "wrun_private");
  });

  it("turns a private question's «Думаю…» into the failure text when its processing breaks", async () => {
    const storage = repository();
    storage.claim.payload = { message: { chat: { id: -1001, type: "supergroup" }, message_id: 0, ephemeral_message_id: 77, date: 1, text: "/me x", from: { id: 111, is_bot: false } }, update_id: 1001 };
    storage.claim.voice = null;
    const privateQuestions = {
      arrive: vi.fn(async () => undefined),
      fail: vi.fn(async () => undefined),
      isPrivate: vi.fn(() => true),
      process: vi.fn(async () => { throw new Error("boom"); }),
      queueKey: vi.fn(() => "-1001::private-question-111"),
    };
    const { handle } = ingress(storage, { privateQuestions });
    vi.spyOn(console, "error").mockImplementation(() => undefined);

    await runDrain(handle, storage.claim.payload);

    expect(storage.value.fail).toHaveBeenCalled();
    expect(privateQuestions.fail).toHaveBeenCalledWith("1001", "AGENT_TELEGRAM_INGRESS_FAILED");
  });

  it("acknowledges after enqueue, then transcribes the voice once and runs its turn to the end", async () => {
    const storage = repository();
    const order: string[] = [];
    const { dependencies, handle } = ingress(storage, {
      dispatch: vi.fn(async () => { order.push("dispatch"); return DISPATCHED; }),
      runTurn: vi.fn(async () => { order.push("turn"); return { status: "completed" as const, text: "готово" }; }),
    });
    storage.value.complete.mockImplementation(async () => { order.push("complete"); });

    const { background, response } = await deliver(handle, voicePayload());

    expect(response.status).toBe(200);
    expect(storage.value.enqueue).toHaveBeenCalledTimes(1);
    expect(dependencies.transcribeVoice).not.toHaveBeenCalled();
    await background;
    expect(dependencies.transcribeVoice).toHaveBeenCalledTimes(1);
    expect(storage.value.beginVoiceTranscription).toHaveBeenCalledWith("1001", storage.claim.leaseToken);
    expect(storage.value.saveVoiceTranscript).toHaveBeenCalledWith("1001", storage.claim.leaseToken, "Купи молоко");
    const [update, control] = vi.mocked(dependencies.dispatch).mock.calls[0]!;
    expect(update).toMatchObject({ message: { text: "Купи молоко" } });
    expect(control.attributes).toEqual({
      osinaraTelegramDeadlineAt: expect.any(String),
      osinaraTelegramIngressId: vi.mocked(storage.value.beginDispatch).mock.calls[0]![2],
      osinaraTelegramUpdateId: "1001",
    });
    expect(dependencies.runTurn).toHaveBeenCalledWith("turn_one");
    expect(order).toEqual(["dispatch", "turn", "complete"]);
    expect(storage.value.complete).toHaveBeenCalledWith("1001", storage.claim.leaseToken, "wrun_session");
  });

  it("tells voice authorization whether a voice addresses the agent, so a group decides by it", async () => {
    const groupVoice = {
      message: {
        chat: { id: -1001, title: "Группа", type: "supergroup" },
        date: 1_700_000_000,
        from: { first_name: "Анна", id: 101, is_bot: false },
        message_id: 78,
        voice: { duration: 3, file_id: "voice-file-1", file_size: 512, mime_type: "audio/ogg" },
      },
      update_id: 1001,
    };
    for (const [raw, addressed] of [[voicePayload(), true], [groupVoice, false]] as const) {
      const storage = repository();
      storage.claim.payload = raw;
      const authorizeVoice = vi.fn().mockResolvedValue(false);
      const { handle } = ingress(storage, { authorizeVoice });

      await runDrain(handle, raw);

      const messageId = (raw.message as { message_id: number }).message_id;
      expect(authorizeVoice).toHaveBeenCalledWith(expect.objectContaining({ messageId: String(messageId) }), { addressed });
    }
  });

  it("keeps an overheard group voice and a silent video note in the conversation when their words cannot be read", async () => {
    const groupVoice = {
      message: {
        chat: { id: -1001, title: "Семья", type: "supergroup" },
        date: 1_700_000_000,
        from: { first_name: "Анна", id: 101, is_bot: false },
        message_id: 80,
        voice: { duration: 5, file_id: "voice-file-1", file_size: 512, mime_type: "audio/ogg" },
      },
      update_id: 1004,
    };
    const videoNote = {
      message: {
        chat: { id: 101, type: "private" },
        date: 1_700_000_000,
        from: { first_name: "Анна", id: 101, is_bot: false },
        message_id: 81,
        video_note: { duration: 20, file_id: "note-file-1", file_size: 4_096, file_unique_id: "n1", length: 240 },
      },
      update_id: 1005,
    };
    for (const [raw, transcribeVoice] of [
      [groupVoice, vi.fn().mockRejectedValue(new Error("provider rate limit"))],
      [videoNote, vi.fn().mockResolvedValue("  ")],
    ] as const) {
      const storage = repository();
      storage.claim.payload = raw;
      const { dependencies, handle } = ingress(storage, { transcribeVoice });

      await runDrain(handle, raw);

      expect(transcribeVoice).toHaveBeenCalledTimes(1);
      expect(storage.value.saveVoiceTranscript).not.toHaveBeenCalled();
      expect(storage.value.fail).not.toHaveBeenCalled();
      expect(dependencies.reportFailure).not.toHaveBeenCalled();
      const [update] = vi.mocked(dependencies.dispatch).mock.calls[0]!;
      expect(update).toMatchObject({ message: { messageId: String(raw.message.message_id), text: "" } });
    }
  });

  // The person hears from the agent what happened to their voice message, in its own words; nothing
  // goes to the owner and the log keeps it (owner's decision of 16.11.2026).
  it.each([
    ["no speech is made out", vi.fn().mockResolvedValue(""), "speech_unrecognized", "warn"],
    ["Telegram does not hand the recording over", vi.fn().mockRejectedValue(new AppError("AGENT_VOICE_DOWNLOAD_FAILED", "Не удалось скачать голосовое сообщение из Telegram. Попробуйте отправить его снова")), "telegram_failure", "warn"],
    ["the recording is over 20 MB", vi.fn().mockRejectedValue(new AppError("AGENT_VOICE_FILE_TOO_LARGE", "Голосовое сообщение превышает допустимый размер")), "too_large", "warn"],
    ["speech recognition fails", vi.fn().mockRejectedValue(new Error("provider rate limit")), "recognition_unavailable", "error"],
    ["speech recognition is switched off here", vi.fn().mockRejectedValue(new AppError("AGENT_VOICE_NOT_CONFIGURED", "Распознавание голосовых сообщений не настроено")), "recognition_off", "warn"],
  ] as const)("hands a voice addressed to the agent to its turn with the reason when %s", async (_case, transcribeVoice, reason, level) => {
    const storage = repository();
    const logged = vi.spyOn(console, level).mockImplementation(() => undefined);
    const { dependencies, handle } = ingress(storage, { transcribeVoice });

    await runDrain(handle, voicePayload());

    expect(storage.value.fail).not.toHaveBeenCalled();
    expect(dependencies.reportFailure).not.toHaveBeenCalled();
    expect(storage.value.saveVoiceTranscript).not.toHaveBeenCalled();
    const [update] = vi.mocked(dependencies.dispatch).mock.calls[0]!;
    expect(update).toMatchObject({ message: { raw: { [UNRECEIVED_VOICE_FIELD]: reason }, text: "" } });
    expect(storage.value.complete).toHaveBeenCalled();
    const line = logged.mock.calls.map(([entry]) => JSON.parse(String(entry))).find((entry) => entry.code === "AGENT_VOICE_UNRECEIVED");
    expect(line).toMatchObject({ reason, updateId: "1001" });
    logged.mockRestore();
  });

  // An attempt that began and left no words is not repeated, to never pay recognition twice: after a
  // restart, a lost lease or a try made while the previous turn ran.
  it("hands a voice whose recognition was interrupted to its turn instead of failing it", async () => {
    const storage = repository();
    storage.value.beginVoiceTranscription.mockRejectedValue(new AppError(
      "AGENT_VOICE_TRANSCRIPTION_RECOVERY_REQUIRED", "Распознавание голосового сообщения было прервано. Отправьте запись повторно",
    ));
    vi.spyOn(console, "warn").mockImplementationOnce(() => undefined);
    const { dependencies, handle } = ingress(storage);

    await runDrain(handle, voicePayload());

    expect(dependencies.transcribeVoice).not.toHaveBeenCalled();
    expect(storage.value.fail).not.toHaveBeenCalled();
    expect(dependencies.reportFailure).not.toHaveBeenCalled();
    const [update] = vi.mocked(dependencies.dispatch).mock.calls[0]!;
    expect(update).toMatchObject({ message: { raw: { [UNRECEIVED_VOICE_FIELD]: "interrupted" }, text: "" } });
  });

  it("leaves a voice whose lease was lost to the processor that took it over", async () => {
    const storage = repository();
    storage.value.beginVoiceTranscription.mockRejectedValue(new AppError(
      "AGENT_TELEGRAM_LEASE_LOST", "Срок обработки голосового сообщения истёк. Операция остановлена",
    ));
    vi.spyOn(console, "info").mockImplementationOnce(() => undefined);
    const { dependencies, handle } = ingress(storage);

    await runDrain(handle, voicePayload());

    expect(dependencies.transcribeVoice).not.toHaveBeenCalled();
    expect(dependencies.dispatch).not.toHaveBeenCalled();
    expect(storage.value.fail).not.toHaveBeenCalled();
    expect(dependencies.reportFailure).not.toHaveBeenCalled();
  });

  it.each([
    ["thrown as it is", new TypeError("voice.fileId is not a function"), "AGENT_TELEGRAM_INGRESS_FAILED"],
    ["wrapped by the download as its cause", new AppError("AGENT_VOICE_DOWNLOAD_FAILED", "Не удалось скачать голосовое сообщение из Telegram", {
      cause: new TypeError("Cannot read properties of undefined (reading 'file_path')"),
    }), "AGENT_VOICE_DOWNLOAD_FAILED"],
  ])("still fails a voice whose recognition stopped on a fault of the server's own code %s", async (_case, failure, code) => {
    const storage = repository();
    const { dependencies, handle } = ingress(storage, { transcribeVoice: vi.fn().mockRejectedValue(failure) });

    await runDrain(handle, voicePayload());

    expect(dependencies.dispatch).not.toHaveBeenCalled();
    expect(storage.value.fail).toHaveBeenCalledWith("1001", storage.claim.leaseToken,
      expect.objectContaining({ code }), undefined);
  });

  it("stores a video note for transcription like a voice note", async () => {
    const storage = repository();
    const { handle } = ingress(storage);
    const videoNote = {
      message: {
        chat: { id: 101, type: "private" },
        date: 1_700_000_000,
        from: { first_name: "Анна", id: 101, is_bot: false },
        message_id: 79,
        video_note: { duration: 20, file_id: "note-file-1", file_size: 4_096, file_unique_id: "n1", length: 240 },
      },
      update_id: 1003,
    };

    await deliver(handle, videoNote);

    expect(storage.value.enqueue).toHaveBeenCalledWith(expect.objectContaining({
      voice: { fileId: "note-file-1", fileSize: 4_096, mimeType: "video/mp4" },
    }));
  });

  it("lets the turn of a restarted update finish without dispatching the update again", async () => {
    const storage = repository();
    storage.value.claimNext = vi.fn()
      .mockResolvedValueOnce({
        ...storage.claim, dispatchAttemptId: "attempt-1", dispatchBinding: { id: "attempt-1", sessionId: "wrun_session", turnId: "turn_bound" },
        dispatchStarted: true, recoveryProtocol: 1, transcript: "Купи молоко",
      })
      .mockResolvedValueOnce(null);
    const { dependencies, handle } = ingress(storage);

    await runDrain(handle, voicePayload());

    expect(dependencies.runTurn).toHaveBeenCalledWith("turn_bound");
    expect(dependencies.dispatch).not.toHaveBeenCalled();
    expect(dependencies.transcribeVoice).not.toHaveBeenCalled();
    expect(storage.value.beginDispatch).not.toHaveBeenCalled();
    expect(storage.value.complete).toHaveBeenCalledWith("1001", storage.claim.leaseToken, "wrun_session");
  });

  it("prepares again, under its own attempt, an update interrupted before its turn existed", async () => {
    const storage = repository();
    storage.value.claimNext = vi.fn()
      .mockResolvedValueOnce({ ...storage.claim, dispatchAttemptId: "attempt-1", dispatchStarted: true, recoveryProtocol: 1, transcript: "Купи молоко" })
      .mockResolvedValueOnce(null);
    const { dependencies, handle } = ingress(storage);

    await runDrain(handle, voicePayload());

    expect(storage.value.beginDispatch).not.toHaveBeenCalled();
    expect(dependencies.transcribeVoice).not.toHaveBeenCalled();
    const [, control] = vi.mocked(dependencies.dispatch).mock.calls[0]!;
    expect(control.attributes?.osinaraTelegramIngressId).toBe("attempt-1");
    expect(dependencies.runTurn).toHaveBeenCalledWith("turn_one");
  });

  it("creates no turn when the preparation outlives the admission window", async () => {
    const storage = repository();
    const { dependencies, handle } = ingress(storage, {
      admissionMilliseconds: 20,
      dispatch: vi.fn(async (_update, control) => {
        await new Promise((resolve) => setTimeout(resolve, 60));
        control.signal?.throwIfAborted();
        return DISPATCHED;
      }),
    });
    vi.spyOn(console, "error").mockImplementation(() => {});

    await runDrain(handle, voicePayload());

    expect(dependencies.runTurn).not.toHaveBeenCalled();
    expect(storage.value.fail.mock.calls[0]?.[2]).toMatchObject({ code: "AGENT_TELEGRAM_PROCESSING_TIMEOUT" });
    vi.restoreAllMocks();
  });

  it("never dispatches an unknown non-HITL callback when no handler claims it", async () => {
    const storage = repository();
    storage.value.claimNext = vi.fn()
      .mockResolvedValueOnce({ ...storage.claim, payload: callbackPayload(), updateId: "1002", voice: null })
      .mockResolvedValueOnce(null);
    const handleSoftwareUpdateCallback = vi.fn().mockResolvedValue(false);
    const { dependencies, handle } = ingress(storage, { handleSoftwareUpdateCallback });
    vi.spyOn(console, "error").mockImplementation(() => {});

    await runDrain(handle, callbackPayload());

    expect(handleSoftwareUpdateCallback).toHaveBeenCalledTimes(1);
    expect(dependencies.dispatch).not.toHaveBeenCalled();
    expect(storage.value.beginDispatch).not.toHaveBeenCalled();
    expect(storage.value.complete).toHaveBeenCalledWith("1002", storage.claim.leaseToken, undefined);
    vi.restoreAllMocks();
  });

  // #589: "send again" under the notice of a broken answer.
  it("decides a resend press on arrival and in the queue, without a turn", async () => {
    const storage = repository();
    const pressPayload = { ...callbackPayload(), callback_query: { ...(callbackPayload().callback_query as object), data: `rs:${"A".repeat(22)}` } };
    storage.value.claimNext = vi.fn()
      .mockResolvedValueOnce({ ...storage.claim, payload: pressPayload, updateId: "1002", voice: null })
      .mockResolvedValueOnce(null);
    const handleAnswerResendCallback = vi.fn(async () => true);
    const { dependencies, handle } = ingress(storage, { handleAnswerResendCallback });

    const { tasks, update } = await deliver(handle, pressPayload);
    await Promise.all(tasks);
    await runDrain(handle, pressPayload);

    expect(dependencies.answerResendOnArrival).toHaveBeenCalledWith(update, "1002");
    expect(handleAnswerResendCallback).toHaveBeenCalledWith(expect.objectContaining({ data: `rs:${"A".repeat(22)}` }), "1002");
    expect(dependencies.handleSoftwareUpdateCallback).not.toHaveBeenCalled();
    expect(dependencies.dispatch).not.toHaveBeenCalled();
    expect(storage.value.beginDispatch).not.toHaveBeenCalled();
  });

  it("continues a reply-button press as the message its handler built", async () => {
    const storage = repository();
    const pressPayload = { ...callbackPayload(), callback_query: { ...(callbackPayload().callback_query as object), data: `rb:${"A".repeat(22)}:0` } };
    storage.value.claimNext = vi.fn()
      .mockResolvedValueOnce({ ...storage.claim, payload: pressPayload, updateId: "1002", voice: null })
      .mockResolvedValueOnce(null);
    const pressed = parseTelegramUpdate({ message: { chat: { id: 101, type: "private" }, date: 1_700_000_001,
      from: { first_name: "Анна", id: 101, is_bot: false }, message_id: 2 ** 40 + 1002, text: "[Tapped button «Да» under your message: «Берём?»]" }, update_id: 1002 });
    if (pressed?.kind !== "message") throw new Error("TEST_MESSAGE_INVALID");
    const handleReplyButtonPress = vi.fn().mockResolvedValue({ buttonMessageId: "78", message: pressed.message, status: "message" });
    const { dependencies, handle } = ingress(storage, { handleReplyButtonPress });

    await runDrain(handle, pressPayload);

    expect(handleReplyButtonPress).toHaveBeenCalledWith(expect.objectContaining({ id: "callback-1" }), "1002");
    expect(dependencies.handleSoftwareUpdateCallback).not.toHaveBeenCalled();
    expect(dependencies.dismissReplyButtons).not.toHaveBeenCalled();
    const [update, control] = vi.mocked(dependencies.dispatch).mock.calls[0]!;
    expect(update).toEqual({ kind: "message", message: pressed.message });
    expect(control.attributes).toMatchObject({ telegramReplyButtonMessageId: "78" });
    expect(dependencies.runTurn).toHaveBeenCalledWith("turn_one");
  });

  it("lets reply buttons react on arrival, before the busy chat queue reaches the press", async () => {
    const storage = repository();
    storage.value.claimNext.mockReset().mockResolvedValue(null);
    const pressPayload = { ...callbackPayload(), callback_query: { ...(callbackPayload().callback_query as object), data: `rb:${"A".repeat(22)}:0` } };
    const { dependencies, handle } = ingress(storage);

    const { tasks, update } = await deliver(handle, pressPayload);
    await Promise.all(tasks);

    expect(storage.value.enqueue).toHaveBeenCalledTimes(1);
    expect(dependencies.replyButtonsOnArrival).toHaveBeenCalledWith(update, "1002");
    expect(vi.mocked(storage.value.enqueue).mock.invocationCallOrder[0])
      .toBeLessThan(vi.mocked(dependencies.replyButtonsOnArrival).mock.invocationCallOrder[0]!);
    expect(dependencies.handleReplyButtonPress).not.toHaveBeenCalled();
  });

  it("dispatches nothing for a press its handler already answered", async () => {
    const storage = repository();
    const pressPayload = { ...callbackPayload(), callback_query: { ...(callbackPayload().callback_query as object), data: `rb:${"A".repeat(22)}:0` } };
    storage.value.claimNext = vi.fn()
      .mockResolvedValueOnce({ ...storage.claim, payload: pressPayload, updateId: "1002", voice: null })
      .mockResolvedValueOnce(null);
    const { dependencies, handle } = ingress(storage, { handleReplyButtonPress: vi.fn().mockResolvedValue({ status: "answered" }) });

    await runDrain(handle, pressPayload);

    expect(dependencies.dispatch).not.toHaveBeenCalled();
    expect(storage.value.beginDispatch).not.toHaveBeenCalled();
    expect(storage.value.complete).toHaveBeenCalledWith("1002", storage.claim.leaseToken, undefined);
  });

  it("dismisses the author's buttons before their message, and goes on when that fails", async () => {
    const storage = repository();
    const order: string[] = [];
    const dismissReplyButtons = vi.fn(async () => {
      order.push("dismiss");
      throw new Error("database busy");
    });
    const dispatch = vi.fn(async () => {
      order.push("dispatch");
      return DISPATCHED;
    });
    const { handle } = ingress(storage, { dismissReplyButtons, dispatch });
    vi.spyOn(console, "error").mockImplementation(() => {});

    await runDrain(handle, voicePayload());

    expect(dismissReplyButtons).toHaveBeenCalledWith(expect.objectContaining({ messageId: "77" }), "1001");
    expect(order).toEqual(["dismiss", "dispatch"]);
    vi.restoreAllMocks();
  });

  it("claims a private chat the moment its burst window ends", async () => {
    const storage = repository();
    storage.value.claimNext = vi.fn()
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(storage.claim)
      .mockResolvedValueOnce(null);
    storage.value.privateBurstReadyIn = vi.fn().mockResolvedValueOnce(30).mockResolvedValue(null);
    const { dependencies, handle } = ingress(storage);

    await runDrain(handle, voicePayload());

    expect(dependencies.dispatch).toHaveBeenCalledTimes(1);
    expect(storage.value.claimNext).toHaveBeenCalledWith(60_000, { maxCharacters: 6_000, maxMessages: 10, maxWaitMilliseconds: 20_000, quietMilliseconds: 2_000 });
    expect(storage.value.privateBurstReadyIn).toHaveBeenCalledWith({ maxCharacters: 6_000, maxMessages: 10, maxWaitMilliseconds: 20_000, quietMilliseconds: 2_000 });
  });

  it("dispatches a claimed burst as one message with every part in order", async () => {
    const storage = repository();
    const part = (id: number, text: string) => ({
      message: { chat: { id: 101, type: "private" }, date: 1_700_000_000, from: { first_name: "Анна", id: 101, is_bot: false }, message_id: id, text },
      update_id: id,
    });
    const burst = [part(1101, "напомни завтра в 9 позвонить маме"), part(1102, "и добавь молоко в список"), part(1103, "спасибо")];
    storage.value.claimNext = vi.fn()
      .mockResolvedValueOnce({ ...storage.claim, burstPayloads: burst, payload: burst[0], updateId: "1101", voice: null })
      .mockResolvedValueOnce(null);
    const { dependencies, handle } = ingress(storage);

    await runDrain(handle, voicePayload());

    const [update] = vi.mocked(dependencies.dispatch).mock.calls[0]!;
    if (update.kind !== "message") throw new Error("TEST_EXPECTED_MESSAGE");
    expect(update.message.messageId).toBe("1101");
    expect(update.message.text).toBe("напомни завтра в 9 позвонить маме\n\nи добавь молоко в список\n\nспасибо");
  });

  it("keeps draining the queue after one item fails", async () => {
    const storage = repository();
    const second = { ...storage.claim, updateId: "1003" };
    storage.value.claimNext = vi.fn()
      .mockResolvedValueOnce(storage.claim)
      .mockResolvedValueOnce(second)
      .mockResolvedValueOnce(null);
    const { dependencies, handle } = ingress(storage, {
      dispatch: vi.fn().mockRejectedValueOnce(new Error("dispatch exploded")).mockResolvedValueOnce({ ...DISPATCHED, sessionId: "wrun_second" }),
    });
    vi.spyOn(console, "error").mockImplementation(() => {});

    await runDrain(handle, voicePayload());

    expect(storage.value.fail).toHaveBeenCalledTimes(1);
    expect(storage.value.fail.mock.calls[0]?.[0]).toBe("1001");
    expect(dependencies.dispatch).toHaveBeenCalledTimes(2);
    expect(storage.value.complete).toHaveBeenCalledWith("1003", second.leaseToken, "wrun_second");
    vi.restoreAllMocks();
  });

  it("acknowledges rejected external media without enqueue, download, or dispatch", async () => {
    const storage = repository();
    storage.value.claimNext.mockReset().mockResolvedValue(null);
    const acceptChatUpdate = vi.fn().mockResolvedValue(false);
    const { dependencies, handle } = ingress(storage, { acceptChatUpdate });
    const raw = voicePayload();
    (raw.message as Record<string, unknown>).chat = { id: -1001, type: "supergroup" };

    const { background, response, update } = await deliver(handle, raw);

    expect(response.status).toBe(200);
    if (update.kind !== "message") throw new Error("TEST_EXPECTED_MESSAGE");
    expect(acceptChatUpdate).toHaveBeenCalledWith({ chat: update.message.chat }, "1001");
    expect(storage.value.enqueue).not.toHaveBeenCalled();
    expect(dependencies.transcribeVoice).not.toHaveBeenCalled();
    expect(dependencies.dispatch).not.toHaveBeenCalled();
    expect(dependencies.replyButtonsOnArrival).not.toHaveBeenCalled();
    expect(background).toBeUndefined();
  });

  // An unregistered or disconnected group keeps nothing of what is written there (#465).
  it("acknowledges a text of a group it does not take without storing it", async () => {
    const storage = repository();
    storage.value.claimNext.mockReset().mockResolvedValue(null);
    const acceptChatUpdate = vi.fn().mockResolvedValue(false);
    const { dependencies, handle } = ingress(storage, { acceptChatUpdate });
    const raw = {
      message: { chat: { id: -1001, type: "supergroup" }, date: 1_700_000_000, from: { first_name: "Гость", id: 202, is_bot: false },
        message_id: 81, text: "@osinara_bot привет" },
      update_id: 1004,
    };

    const { background, response } = await deliver(handle, raw);

    expect(response.status).toBe(200);
    expect(acceptChatUpdate).toHaveBeenCalledWith({ chat: { id: "-1001", type: "supergroup" } }, "1004");
    expect(storage.value.enqueue).not.toHaveBeenCalled();
    expect(dependencies.replyButtonsOnArrival).not.toHaveBeenCalled();
    expect(background).toBeUndefined();
  });

  it("puts out a button pressed in a group it does not take, quietly, and stores nothing", async () => {
    const storage = repository();
    storage.value.claimNext.mockReset().mockResolvedValue(null);
    const acceptChatUpdate = vi.fn().mockResolvedValue(false);
    const { dependencies, handle } = ingress(storage, { acceptChatUpdate });
    const raw = callbackPayload();
    ((raw.callback_query as Record<string, unknown>).message as Record<string, unknown>).chat = { id: -1001, type: "supergroup" };

    const { response, tasks } = await deliver(handle, raw);
    await Promise.all(tasks);

    expect(response.status).toBe(200);
    expect(dependencies.answerCallbackQuietly).toHaveBeenCalledWith("callback-1");
    expect(storage.value.enqueue).not.toHaveBeenCalled();
  });

  it("does not ask about a private chat", async () => {
    const storage = repository();
    storage.value.claimNext.mockReset().mockResolvedValue(null);
    const acceptChatUpdate = vi.fn().mockResolvedValue(false);
    const { handle } = ingress(storage, { acceptChatUpdate });
    const raw = {
      message: { chat: { id: 101, type: "private" }, date: 1_700_000_000, from: { first_name: "Анна", id: 101, is_bot: false },
        message_id: 82, text: "привет" },
      update_id: 1005,
    };

    await deliver(handle, raw);

    expect(acceptChatUpdate).not.toHaveBeenCalled();
    expect(storage.value.enqueue).toHaveBeenCalledTimes(1);
  });

  it("stores nothing and dispatches nothing for a message the API key intake consumed", async () => {
    const storage = repository();
    storage.value.claimNext.mockReset().mockResolvedValue(null);
    const captureMessage = vi.fn().mockResolvedValue({ kind: "consumed" });
    const { dependencies, handle } = ingress(storage, { captureMessage });
    const raw = {
      message: { chat: { id: 101, type: "private" }, date: 1_700_000_000, from: { first_name: "Owner", id: 101, is_bot: false },
        message_id: 80, text: "sk-live-1234567890abcdefghij" },
      update_id: 1003,
    };

    const { background, response, update } = await deliver(handle, raw);

    expect(response.status).toBe(200);
    expect(captureMessage).toHaveBeenCalledWith(update, "1003", expect.any(Function));
    expect(storage.value.enqueue).not.toHaveBeenCalled();
    expect(dependencies.dispatch).not.toHaveBeenCalled();
    expect(dependencies.replyButtonsOnArrival).not.toHaveBeenCalled();
    expect(background).toBeUndefined();
  });

  it("stores the application's notice in place of an API key the intake kept, never the key", async () => {
    const storage = repository();
    storage.value.claimNext.mockReset().mockResolvedValue(null);
    const key = "sk-live-1234567890abcdefghij";
    const notice = {
      message: { chat: { id: 101, type: "private" }, date: 1_700_000_000, from: { first_name: "Owner", id: 101, is_bot: false },
        message_id: 80, text: "[Application notice in place of the owner's message] The owner sent the API key \"groq\"." },
      update_id: 1003,
    };
    const noticeUpdate = parseTelegramUpdate(notice)!;
    const captureMessage = vi.fn().mockResolvedValue({ kind: "replaced", raw: notice, update: noticeUpdate });
    const { dependencies, handle } = ingress(storage, { captureMessage });
    const raw = {
      message: { chat: { id: 101, type: "private" }, date: 1_700_000_000, from: { first_name: "Owner", id: 101, is_bot: false },
        message_id: 80, text: key },
      update_id: 1003,
    };

    const { background, response } = await deliver(handle, raw);

    expect(response.status).toBe(200);
    expect(storage.value.enqueue).toHaveBeenCalledWith(expect.objectContaining({ payload: notice, updateId: "1003" }));
    expect(JSON.stringify(storage.value.enqueue.mock.calls)).not.toContain(key);
    expect(dependencies.replyButtonsOnArrival).toHaveBeenCalledWith(noticeUpdate, "1003");
    expect(background).toBeDefined();
  });

  it("dispatches a captionless photo with a non-empty factual model message", async () => {
    const storage = repository();
    const raw = {
      message: {
        chat: { id: 101, type: "private" },
        date: 1_700_000_000,
        from: { first_name: "Анна", id: 101, is_bot: false },
        message_id: 78,
        photo: [{ file_id: "photo-file-1", file_size: 1_024, file_unique_id: "photo-unique-1", height: 640, width: 640 }],
      },
      update_id: 1002,
    };
    Object.assign(storage.claim, { payload: raw, updateId: "1002", voice: null });
    const { dependencies, handle } = ingress(storage, { dispatch: vi.fn().mockResolvedValue({ status: "dropped" }) });

    await runDrain(handle, raw);

    expect(vi.mocked(dependencies.dispatch).mock.calls[0]?.[0]).toMatchObject({
      kind: "message",
      message: {
        attachments: [expect.objectContaining({ fileId: "photo-file-1", kind: "photo" })],
        text: "Пользователь отправил файл без подписи.",
      },
    });
    expect((raw.message as Record<string, unknown>).text).toBeUndefined();
    expect(dependencies.runTurn).not.toHaveBeenCalled();
  });
});
