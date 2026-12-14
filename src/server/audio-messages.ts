import { createHash } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { PoolClient } from 'pg';
import type { AppDependencies } from './app.ts';
import { pool } from './db.ts';
import { ownerId, configuration } from './config.ts';
import { artifactView, localArtifacts } from './artifacts.ts';
import { lockThread, messageIntakeSignal, stopSignal, submitUserMessage } from './thread.ts';
import { transaction } from './transaction.ts';
import { refresh } from './events.ts';
import { SpeechSetupError } from './speech.ts';
import type { SubmitMessageResponse } from '../shared/contracts.ts';
import { appPages } from '../shared/app-links.ts';
import { classifyVerificationReply, securityCodeIn } from '../shared/verification-code.ts';
import { questionAnswerSchema } from '../shared/answer-choices.ts';
import { messageTextLimit, messageTooLongError } from '../shared/message-limits.ts';
import { validateRequestText } from './request-text.ts';

const audioMessageOptions = { config: { rateLimit: { max: 120, timeWindow: '1 minute' } } };

export const messageInput = z
  .object({
    text: z
      .string()
      .max(messageTextLimit)
      .transform((value) => (value.trim() ? value : ''))
      .default(''),
    displayText: z.string().max(1_000_000).optional(),
    attachmentIds: z.array(z.uuid()).default([]),
    replyToMessageId: z.uuid().optional(),
    questionAnswer: questionAnswerSchema.optional(),
    cardChoice: z.literal(true).optional(),
    approvalAnswer: z.object({ approvalId: z.uuid(), approved: z.boolean() }).strict().optional(),
    replyQuote: z.string().trim().min(1).max(4000).optional(),
    seenMessageId: z.uuid().optional(),
    botId: z.uuid().optional(),
    clientMessageId: z.uuid().optional(),
    threadId: z.uuid().optional(),
    chatClearedAt: z.iso.datetime().nullable().optional(),
    verificationRequestId: z.uuid().optional(),
  })
  .strict();

const conflict = () =>
  Object.assign(
    new Error(
      'This recording may already be in the conversation. Check before sending a new recording.',
    ),
    { statusCode: 409, retryable: false },
  );
const invalid = (message: string) => Object.assign(new Error(message), { statusCode: 400 });
const privateConflict = (message: string) =>
  Object.assign(new Error(message), { statusCode: 409, retryable: false });

export function registerAudioMessages(app: FastifyInstance, dependencies: AppDependencies) {
  const artifacts = dependencies.artifacts ?? localArtifacts;
  const active = new Map<AbortController, string | undefined>();
  let suspensions = 0;
  const cancel = (threadId?: string) => {
    for (const [controller, id] of active)
      if (!threadId || !id || id === threadId)
        controller.abort(privateConflict('This voice message was cancelled.'));
  };
  const pause = async <T>(operation: () => Promise<T>, threadId?: string) => {
    suspensions++;
    cancel(threadId);
    try {
      return await operation();
    } finally {
      suspensions--;
    }
  };
  app.addHook('preClose', async () => {
    suspensions++;
    cancel();
  });
  app.post('/api/messages/audio', audioMessageOptions, async (request, reply) => {
    if (suspensions)
      throw privateConflict('Work is stopping. Send the recording again when it finishes.');
    const arrival = stopSignal();
    const controller = new AbortController();
    let signal = AbortSignal.any([controller.signal, AbortSignal.timeout(120_000)]);
    active.set(controller, undefined);
    const abort = () => controller.abort();
    request.raw.once('aborted', abort);
    reply.raw.once('close', abort);
    const cleanup: Array<() => Promise<void>> = [];
    let submitting = false;
    try {
      const verificationRequests = (await dependencies.verification?.pending('web')) ?? [];
      signal.throwIfAborted();
      let recording: { bytes: Buffer; mimeType: string; name: string } | undefined;
      let rawMessage: unknown;
      for await (const part of request.parts({
        limits: {
          fileSize: 25 * 1024 * 1024,
          files: 1,
          fields: 1,
          parts: 2,
          fieldSize: 8 * 1024 * 1024,
        },
      })) {
        signal.throwIfAborted();
        if (part.type === 'file') {
          if (part.fieldname !== 'file' || !part.mimetype.startsWith('audio/'))
            throw invalid('Choose an audio recording.');
          const bytes = await part.toBuffer();
          if (part.file.truncated || !bytes.length || bytes.length > 25 * 1024 * 1024)
            throw invalid('Choose an audio recording smaller than 25 MB.');
          recording = { bytes, mimeType: part.mimetype, name: part.filename || 'voice.webm' };
        } else {
          if (part.fieldname !== 'message' || part.valueTruncated || typeof part.value !== 'string')
            throw invalid('Check the voice message details.');
          try {
            rawMessage = JSON.parse(part.value);
          } catch {
            throw invalid('Check the voice message details.');
          }
        }
      }
      if (!recording) throw invalid('Choose an audio recording.');
      validateRequestText(rawMessage);
      const messageOrigin: 'floating_hud' | 'nod_window' =
        request.headers['x-nod-message-origin'] === 'floating_hud' ? 'floating_hud' : 'nod_window';
      const input = messageInput
        .extend({ clientMessageId: z.uuid(), threadId: z.uuid() })
        .refine((value) => !value.approvalAnswer && !value.cardChoice)
        .refine(
          (value) =>
            !value.questionAnswer ||
            (!('choiceIds' in value.questionAnswer) &&
              Boolean(value.replyToMessageId) &&
              !value.verificationRequestId),
        )
        .parse(rawMessage);
      active.set(controller, input.threadId);
      if (input.text.trim().toLowerCase() === '/clear')
        throw invalid('Send /clear as a text message without a recording.');
      const chatSignal = await messageIntakeSignal(arrival, input);
      if (chatSignal) signal = AbortSignal.any([signal, chatSignal]);
      signal.throwIfAborted();
      const speech = dependencies.speech;
      const fingerprint = createHash('sha256')
        .update(JSON.stringify({ input, mimeType: recording.mimeType, name: recording.name }))
        .update('\0')
        .update(recording.bytes)
        .digest('hex');
      const accepted = await transaction(async (client) => {
        const thread = await lockThread(client);
        if (thread.id !== input.threadId)
          throw Object.assign(
            new Error('This conversation has been reset. Reload it before continuing.'),
            { statusCode: 409 },
          );
        const stored = await client.query(
          'SELECT * FROM artifacts WHERE id=ANY($1::uuid[]) AND owner_id=$2 AND deleting_at IS NULL',
          [input.attachmentIds, ownerId],
        );
        if (stored.rowCount !== input.attachmentIds.length)
          throw invalid('An attachment is unavailable.');
        const replyTarget = input.replyToMessageId
          ? (
              await client.query<{ turn_id: string }>(
                'SELECT turn_id FROM messages WHERE id=$1 AND owner_id=$2 AND thread_id=$3',
                [input.replyToMessageId, ownerId, thread.id],
              )
            ).rows[0]
          : undefined;
        if (input.replyToMessageId && !replyTarget)
          throw invalid('The reply is unavailable in this conversation.');
        const claimed = await client.query(
          'INSERT INTO audio_messages(owner_id,message_id,thread_id,fingerprint) VALUES($1,$2,$3,$4) ON CONFLICT(owner_id,message_id) DO NOTHING RETURNING message_id',
          [ownerId, input.clientMessageId, thread.id, fingerprint],
        );
        if (!claimed.rowCount) {
          const receipt = (
            await client.query(
              'SELECT fingerprint,response FROM audio_messages WHERE owner_id=$1 AND message_id=$2 AND thread_id=$3',
              [ownerId, input.clientMessageId, thread.id],
            )
          ).rows[0];
          if (!receipt || receipt.fingerprint !== fingerprint || !receipt.response)
            throw conflict();
          return {
            response: receipt.response as SubmitMessageResponse,
            attachments: [],
            replyTurnId: replyTarget?.turn_id,
          };
        }
        const currentConfig = dependencies.configuration?.() ?? configuration();
        const allowRawAudioForExternal =
          !currentConfig.llmReady && currentConfig.externalAgentReady;
        if (!allowRawAudioForExternal && (!speech || !speech.transcriptionConfigured))
          throw new SpeechSetupError();
        if (
          !currentConfig.llmReady &&
          !currentConfig.externalAgentReady &&
          !verificationRequests.length
        )
          throw invalid(
            `Connect an AI provider in ${appPages['/settings/models']} before sending a message.`,
          );
        if (
          (await client.query('SELECT 1 FROM messages WHERE id=$1', [input.clientMessageId]))
            .rowCount
        )
          throw conflict();
        signal.throwIfAborted();
        return {
          response: undefined,
          attachments: input.attachmentIds.map((id) =>
            artifactView(stored.rows.find((file) => file.id === id)!),
          ),
          replyTurnId: replyTarget?.turn_id,
        };
      }, pool);
      if (accepted.response) return accepted.response;
      const usageIds = new Set<string>();
      const transcriptConfig = dependencies.configuration?.() ?? configuration();
      const rawExternalAudio = !transcriptConfig.llmReady && transcriptConfig.externalAgentReady;
      let transcript = '';
      if (speech && speech.transcriptionConfigured) {
        try {
          transcript = await speech.transcribe(recording, signal, (usage) =>
            usageIds.add(usage.id),
          );
        } catch (error) {
          if (!rawExternalAudio) throw error;
        }
      } else if (!rawExternalAudio) {
        throw new SpeechSetupError();
      }
      signal.throwIfAborted();
      const text =
        [input.text, transcript].filter(Boolean).join('\n\n') ||
        (rawExternalAudio ? '[Audio adjunto]' : '');
      const displayText = input.displayText;
      if (text.length > messageTextLimit)
        throw Object.assign(invalid(messageTooLongError), { code: 'message_too_long' });
      const codeLike =
        classifyVerificationReply(text).kind !== 'ordinary' || Boolean(securityCodeIn(text));
      let verificationRequestId = input.verificationRequestId;
      const chatRequests = verificationRequests.filter(
        (pending) => (pending.botId ?? null) === (input.botId ?? null),
      );
      if (!verificationRequestId && chatRequests.length) {
        const eligible = chatRequests.filter(
          (pending) => !accepted.replyTurnId || pending.turnId === accepted.replyTurnId,
        );
        if (eligible.length !== 1)
          throw privateConflict(
            'Reply to the verification request you want to complete and record the code again.',
          );
        verificationRequestId = eligible[0].id;
      }
      const persist = async (client: PoolClient, response: SubmitMessageResponse) => {
        signal.throwIfAborted();
        await client.query(
          'UPDATE audio_messages SET response=$3 WHERE owner_id=$1 AND message_id=$2',
          [ownerId, input.clientMessageId, JSON.stringify(response)],
        );
        if (usageIds.size)
          await dependencies.attributeAudioUsage?.(client, [...usageIds], response.turnId);
      };
      submitting = true;
      const verification = await dependencies.verification?.accept(text, {
        ...input,
        verificationRequestId,
        receiptOnly: codeLike && !verificationRequestId && !input.replyToMessageId,
        channel: 'web',
        signal,
        persistVerification: persist,
      });
      if (verification) return verification;
      submitting = false;
      if (verificationRequestId)
        throw privateConflict('This verification request is no longer available.');
      const submitConfig = dependencies.configuration?.() ?? configuration();
      if (!submitConfig.llmReady) {
        if (!submitConfig.externalAgentReady)
          throw invalid(
            `Connect an AI provider in ${appPages['/settings/models']} before sending a message.`,
          );
        signal.throwIfAborted();
        submitting = true;
        let storedAttachments = [...accepted.attachments];
        const response: SubmitMessageResponse = {
          threadId: input.threadId,
          turnId: input.clientMessageId,
          messageId: input.clientMessageId,
          messageText: text,
          displayText,
          audioCaption: input.text,
        };
        await transaction(async (client) => {
          const thread = await lockThread(client);
          if (thread.id !== input.threadId)
            throw Object.assign(
              new Error('This conversation has been reset. Reload it before continuing.'),
              { statusCode: 409 },
            );
          const clip = await artifacts.storeArtifact(
            recording.bytes,
            recording.name,
            recording.mimeType,
            thread.id,
            client,
            (remove) => cleanup.push(remove),
          );
          storedAttachments = [...accepted.attachments, clip];
          await client.query(
            "INSERT INTO messages(id,owner_id,role,text,display_text,thread_id,turn_id,attachments,reply_to_message_id,reply_quote,audio_caption,question_answer,bot_id,created_at) VALUES($1,$2,'user',$3,$4,$5,NULL,$6::jsonb,$7,$8,$9,$10::jsonb,$11,clock_timestamp()) ON CONFLICT (id) DO NOTHING",
            [
              input.clientMessageId,
              ownerId,
              text,
              displayText ?? null,
              thread.id,
              JSON.stringify(storedAttachments),
              input.replyToMessageId ?? null,
              input.replyQuote ?? null,
              input.text || null,
              input.questionAnswer ? JSON.stringify(input.questionAnswer) : null,
              input.botId ?? null,
            ],
          );
          await persist(client, response);
        }, pool);
        dependencies.recordMessageOrigin?.(input.clientMessageId, messageOrigin);
        refresh();
        void dependencies
          .onExternalMessage?.({
            threadId: input.threadId,
            messageId: input.clientMessageId,
            text,
            ...(input.botId ? { botId: input.botId } : {}),
            origin: messageOrigin,
            attachments: storedAttachments.map((item) => ({
              id: item.id,
              name: item.name,
              mimeType: item.mimeType,
              size: item.size,
            })),
          })
          .catch(() => {});
        return response;
      }
      signal.throwIfAborted();
      submitting = true;
      const submitted = await (dependencies.submitMessage ?? submitUserMessage)(
        text,
        accepted.attachments,
        {
          ...input,
          displayText,
          audioCaption: input.text,
          channel: 'web',
          stopSignal: arrival,
          prepareAttachments: async (client, threadId) => {
            signal.throwIfAborted();
            const clip = await artifacts.storeArtifact(
              recording.bytes,
              recording.name,
              recording.mimeType,
              threadId,
              client,
              (remove) => cleanup.push(remove),
            );
            signal.throwIfAborted();
            return [clip];
          },
          persistSubmission: (client, result) =>
            persist(client, {
              ...result,
              messageText: text,
              displayText,
              audioCaption: input.text,
            }),
        },
      );
      refresh();
      return { ...submitted, messageText: text, displayText, audioCaption: input.text };
    } catch (error) {
      if (!submitting && !signal.aborted && error instanceof Error && !('retryable' in error))
        Object.assign(error, { retryable: true });
      throw error;
    } finally {
      active.delete(controller);
      request.raw.off('aborted', abort);
      reply.raw.off('close', abort);
      await Promise.all(cleanup.map((remove) => remove().catch(() => {})));
    }
  });
  return { pause };
}
