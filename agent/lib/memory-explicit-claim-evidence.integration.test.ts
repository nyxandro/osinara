/**
 * Explicit remember provenance integration tests.
 *
 * Constructs covered:
 * - Opaque subject refs resolve only for the exact current turn and viewer.
 * - A verified author statement about another member is persisted as reported with exact provenance.
 * - A message a former member wrote while in the family is still a source.
 */
import { afterAll, beforeEach, describe, expect, it } from "vitest";

import { closeDatabase, database } from "./database.js";
import type { MemoryAuthorization } from "./memory-context.js";
import { memoryRepository } from "./memory-repository.js";

const describeWithDatabase = process.env.RUN_DATABASE_INTEGRATION_TESTS === "true"
  ? describe
  : describe.skip;

describeWithDatabase("explicit claim evidence", () => {
  beforeEach(async () => {
    await database().query("TRUNCATE users, families CASCADE");
  });

  afterAll(closeDatabase);

  it("binds a reported claim to a conversation-local opaque subject ref", async () => {
    const family = await database().query<{ id: string }>(
      "INSERT INTO families (name) VALUES ('Explicit evidence') RETURNING id",
    );
    const users = await database().query<{ id: string; telegram_user_id: string }>(
      `INSERT INTO users (telegram_user_id, display_name)
       VALUES ('explicit-author', 'Анна'), ('explicit-subject', 'Пётр')
       RETURNING id, telegram_user_id`,
    );
    const author = users.rows.find((row) => row.telegram_user_id === "explicit-author")!;
    const subject = users.rows.find((row) => row.telegram_user_id === "explicit-subject")!;
    await database().query(
      `INSERT INTO family_memberships (family_id, user_id, role)
       VALUES ($1, $2, 'owner'), ($1, $3, 'member')`,
      [family.rows[0]!.id, author.id, subject.id],
    );
    const group = await database().query<{ id: string }>(
      `INSERT INTO telegram_groups (family_id, telegram_chat_id, title, type, message_mode)
       VALUES ($1, '-100-explicit-evidence', 'Семья', 'family_private', 'addressed_only')
       RETURNING id`,
      [family.rows[0]!.id],
    );
    const conversation = await database().query<{ id: string }>(
      "SELECT id FROM application_conversations WHERE telegram_group_id = $1",
      [group.rows[0]!.id],
    );
    await database().query(
      `INSERT INTO conversation_participants
         (conversation_id, family_id, scope, scope_partition_key, telegram_user_id,
          linked_user_id, display_name_snapshot, first_observed_at, last_observed_at)
       VALUES ($1, $2, 'family', $2, 'explicit-author', $3, 'Анна', now(), now()),
              ($1, $2, 'family', $2, 'explicit-subject', $4, 'Пётр', now(), now())`,
      [conversation.rows[0]!.id, family.rows[0]!.id, author.id, subject.id],
    );
    const subjectRef = await database().query<{ id: string; subject_ref: string }>(
      `SELECT id, subject_ref FROM profile_subjects
       WHERE conversation_id = $1 AND subject_user_id = $2`,
      [conversation.rows[0]!.id, subject.id],
    );
    const view = await database().query<{ id: string }>(
      `INSERT INTO profile_views
         (family_id, viewer_conversation_id, viewer_user_id, subject_count,
          claim_count, total_characters, agent_session_id, agent_turn_id)
       VALUES ($1, $2, $3, 1, 0, 0, 'explicit-session', 'explicit-turn') RETURNING id`,
      [family.rows[0]!.id, conversation.rows[0]!.id, author.id],
    );
    await database().query(
      `INSERT INTO profile_view_subjects
         (profile_view_id, ordinal, profile_subject_id, subject_ref_snapshot,
          subject_label_snapshot, priority_reason, total_characters)
       VALUES ($1, 0, $2, $3, 'Пётр', 'explicit_mention', 0)`,
      [view.rows[0]!.id, subjectRef.rows[0]!.id, subjectRef.rows[0]!.subject_ref],
    );
    const timeline = await database().query<{ id: string }>(
      `INSERT INTO telegram_group_messages
         (conversation_id, group_id, telegram_message_id, sequence_id, actor_kind, actor_id,
          telegram_user_id, sender_display_name, sender_is_bot, message_kind, content_text, sent_at)
       VALUES ($1, $2, 801, 1, 'user', 'telegram:explicit-author', 'explicit-author',
               'Анна', false, 'text', 'Запомни: Пётр предпочитает улун', now()) RETURNING id`,
      [conversation.rows[0]!.id, group.rows[0]!.id],
    );
    const auth: MemoryAuthorization = {
      familyId: family.rows[0]!.id,
      groupId: group.rows[0]!.id,
      role: "owner",
      scopes: ["family"],
      telegramActorId: "explicit-author",
      telegramActorKind: "telegram_user",
      telegramUserId: "explicit-author",
      userId: author.id,
    };

    const memory = await memoryRepository.create(auth, {
      confirmation: "user_confirmed",
      content: "Пётр предпочитает улун",
      explicitSource: {
        conversationId: conversation.rows[0]!.id,
        subject: {
          kind: "verified_ref",
          subjectRef: subjectRef.rows[0]!.subject_ref,
        },
        timelineEntryId: timeline.rows[0]!.id,
      },
      kind: "preference",
      operationKey: "explicit-reported-claim",
      provenance: { sessionId: "explicit-session", turnId: "explicit-turn" },
      scope: "family",
      sensitivity: "normal",
      source: "turn:test-explicit",
    });

    await expect(database().query(
      `SELECT item.subject_user_id, item.provenance_state::text, item.profile_eligible,
              evidence.evidence_kind, evidence.author_label_snapshot,
              evidence.timeline_entry_id, evidence.origin_conversation_id
       FROM memory_items AS item
       JOIN claim_evidence AS evidence ON evidence.claim_id = item.id
       WHERE item.id = $1`,
      [memory.id],
    )).resolves.toMatchObject({
      rows: [{
        author_label_snapshot: "Анна",
        evidence_kind: "reported",
        origin_conversation_id: conversation.rows[0]!.id,
        profile_eligible: true,
        provenance_state: "evidenced",
        subject_user_id: subject.id,
        timeline_entry_id: timeline.rows[0]!.id,
      }],
    });

    await expect(memoryRepository.create(auth, {
      confirmation: "user_confirmed",
      content: "Пётр предпочитает улун",
      explicitSource: {
        conversationId: conversation.rows[0]!.id,
        subject: {
          kind: "verified_ref",
          subjectRef: subjectRef.rows[0]!.subject_ref,
        },
        timelineEntryId: timeline.rows[0]!.id,
      },
      kind: "preference",
      operationKey: "stale-view-reported-claim",
      provenance: { sessionId: "explicit-session", turnId: "another-turn" },
      scope: "family",
      sensitivity: "normal",
      source: "turn:test-explicit-stale",
    })).rejects.toMatchObject({ code: "AGENT_MEMORY_SUBJECT_REF_INVALID" });

    const otherViewer = await database().query<{ id: string }>(
      `INSERT INTO profile_views
         (family_id, viewer_conversation_id, viewer_user_id, subject_count,
          claim_count, total_characters, agent_session_id, agent_turn_id)
       VALUES ($1, $2, $3, 1, 0, 0, 'other-viewer-session', 'other-viewer-turn') RETURNING id`,
      [family.rows[0]!.id, conversation.rows[0]!.id, subject.id],
    );
    await database().query(
      `INSERT INTO profile_view_subjects
         (profile_view_id, ordinal, profile_subject_id, subject_ref_snapshot,
          subject_label_snapshot, priority_reason, total_characters)
       VALUES ($1, 0, $2, $3, 'Пётр', 'current_author', 0)`,
      [otherViewer.rows[0]!.id, subjectRef.rows[0]!.id, subjectRef.rows[0]!.subject_ref],
    );
    await expect(memoryRepository.create(auth, {
      confirmation: "user_confirmed",
      content: "Пётр предпочитает улун",
      explicitSource: {
        conversationId: conversation.rows[0]!.id,
        subject: {
          kind: "verified_ref",
          subjectRef: subjectRef.rows[0]!.subject_ref,
        },
        timelineEntryId: timeline.rows[0]!.id,
      },
      kind: "preference",
      operationKey: "other-viewer-reported-claim",
      provenance: { sessionId: "other-viewer-session", turnId: "other-viewer-turn" },
      scope: "family",
      sensitivity: "normal",
      source: "turn:test-explicit-other-viewer",
    })).rejects.toMatchObject({ code: "AGENT_MEMORY_SUBJECT_REF_INVALID" });

    const firstPersonSource = await database().query<{ id: string }>(
      `INSERT INTO telegram_group_messages
         (conversation_id, group_id, telegram_message_id, sequence_id, actor_kind, actor_id,
          telegram_user_id, sender_display_name, sender_is_bot, message_kind, content_text, sent_at)
       VALUES ($1, $2, 802, 2, 'user', 'telegram:explicit-author', 'explicit-author',
               'Анна', false, 'text', 'Я предпочитаю сенчу', now()) RETURNING id`,
      [conversation.rows[0]!.id, group.rows[0]!.id],
    );
    const firstPerson = await memoryRepository.create(auth, {
      confirmation: "user_confirmed",
      content: "Анна предпочитает сенчу",
      explicitSource: {
        conversationId: conversation.rows[0]!.id,
        subject: { kind: "current_author" },
        timelineEntryId: firstPersonSource.rows[0]!.id,
      },
      kind: "preference",
      operationKey: "current-author-claim",
      provenance: { sessionId: "explicit-session", turnId: "explicit-turn" },
      scope: "family",
      sensitivity: "normal",
      source: "turn:test-current-author",
    });
    await expect(database().query(
      "SELECT subject_user_id, profile_eligible FROM memory_items WHERE id = $1",
      [firstPerson.id],
    )).resolves.toMatchObject({
      rows: [{ profile_eligible: true, subject_user_id: author.id }],
    });
  });

  // A group is reviewed hours later: what a person wrote as a member must not be lost with their access (#642).
  it("takes a message a former member wrote while they were in the family, and not an outsider's", async () => {
    const one = async (sql: string, values: unknown[] = []) => (await database().query<{ id: string }>(sql, values)).rows[0]!.id;
    const familyId = await one("INSERT INTO families (name) VALUES ('Семья') RETURNING id");
    const [ownerId, mashaId, strangerId] = await Promise.all(["owner", "masha", "stranger"].map((name) =>
      one("INSERT INTO users (telegram_user_id, display_name) VALUES ($1, $1) RETURNING id", [name])));
    await database().query("INSERT INTO family_memberships (family_id, user_id, role) VALUES ($1, $2, 'owner'), ($1, $3, 'member')", [familyId, ownerId, mashaId]);
    const groupId = await one(
      `INSERT INTO telegram_groups (family_id, telegram_chat_id, title, type, message_mode) VALUES ($1, '-100642', 'Дом', 'family_private', 'all') RETURNING id`, [familyId],
    );
    const conversationId = await one("SELECT id FROM application_conversations WHERE telegram_group_id = $1", [groupId]);
    const sessionId = await one(
      `INSERT INTO conversation_sessions (thread_id, generation, family_id, group_id, scope, conversation_key, continuation_token, started_at, last_activity_at, kind)
       VALUES (gen_random_uuid(), 0, $1, $2, 'family', 'former', '-100642::', now(), now(), 'canonical') RETURNING id`, [familyId, groupId],
    );
    const messages: Record<string, string> = {};
    for (const [index, [name, userId]] of ([["masha", mashaId], ["stranger", strangerId]] as const).entries()) {
      await database().query(
        `INSERT INTO conversation_participants (conversation_id, family_id, scope, scope_partition_key, telegram_user_id, linked_user_id,
                                                display_name_snapshot, first_observed_at, last_observed_at)
         VALUES ($1, $2, 'family', $2, $3, $4, $3, now(), now())`, [conversationId, familyId, name, userId],
      );
      messages[name] = await one(
        `INSERT INTO telegram_group_messages (conversation_id, group_id, telegram_message_id, sequence_id, actor_kind, actor_id, telegram_user_id,
                                              sender_display_name, sender_is_bot, message_kind, content_text, sent_at)
         VALUES ($1, $2, $3, $3, 'user', 'telegram:' || $4::text, $4, $4, false, 'text', 'У Пети 5 марта операция', now()) RETURNING id`,
        [conversationId, groupId, index + 1, name],
      );
    }
    await database().query(
      `INSERT INTO memory_turn_source_sets (agent_session_id, agent_turn_id, application_session_id, conversation_id, current_timeline_entry_id,
                                            invoking_actor_id, binding_hash, invoking_actor_kind)
       VALUES ('former-session', 'former-turn', $1, $2, $3, 'owner', repeat('a', 64), 'telegram_user')`, [sessionId, conversationId, messages.masha],
    );
    await database().query(
      `INSERT INTO memory_turn_sources (agent_session_id, agent_turn_id, conversation_id, timeline_entry_id, timeline_sequence, is_current)
       SELECT 'former-session', 'former-turn', conversation_id, id, sequence_id, id = $2 FROM telegram_group_messages WHERE conversation_id = $1`,
      [conversationId, messages.masha],
    );
    await database().query("DELETE FROM family_memberships WHERE user_id = $1", [mashaId]);
    await database().query("INSERT INTO former_family_members (family_id, user_id, removed_by) VALUES ($1, $2, $3)", [familyId, mashaId, ownerId]);

    const auth: MemoryAuthorization = {
      familyId, groupId, role: "owner", scopes: ["family"], telegramActorId: "owner", telegramActorKind: "telegram_user", telegramUserId: "owner", userId: ownerId!,
    };
    const save = async (from: string) => await memoryRepository.create(auth, {
      confirmation: "user_confirmed", content: "5 марта у Пети операция", kind: "fact", operationKey: `former-${from}`,
      explicitSource: { conversationId, subject: { kind: "label", label: "Петя" }, timelineEntryId: messages[from]! },
      provenance: { sessionId: "former-session", turnId: "former-turn" }, scope: "family", sensitivity: "normal", source: `turn:${from}`,
    });

    await expect(save("masha")).resolves.toMatchObject({ content: "5 марта у Пети операция" });
    await expect(save("stranger")).rejects.toMatchObject({ code: "AGENT_MEMORY_EXPLICIT_SOURCE_INVALID" });
  });
});
