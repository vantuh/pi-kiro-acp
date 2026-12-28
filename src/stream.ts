import type {
  AssistantMessageEventStream,
  Model,
  SimpleStreamOptions,
  TranscriptContext,
} from '@earendil-works/pi-ai';

import {
  appendKiroMetadataDiagnostic,
  buildPromptParts,
  buildSteerBlock,
  buildToolResultRecoveryPrompt,
  createOutputMessage,
  estimateUsage,
  imagesFromToolResults,
  splitTrailingSteers,
} from './helpers.ts';
import { log, msSince } from './logging.ts';
import {
  rejectedMetaCallArgs,
  rejectedMetaToolName,
  toolUpdateInput,
} from './meta-tool-call.ts';
import { tagKiroContextOverflow } from './overflow.ts';
import { kiroToolIdentity } from './permissions.ts';
import {
  createAssistantMessageEventStream,
  getCurrentSystemPrompt,
  getCurrentTools,
} from './pi-ai.ts';
import { SessionManager } from './session-manager.ts';
import {
  clearPersistedKiroSession,
  historyFingerprintAfterAssistantTurn,
  historyFingerprintBeforeCurrentUser,
  loadPersistedKiroSession,
  savePersistedKiroSession,
} from './session-persistence.ts';
import { toKiroEffort, toKiroThinking, type AcpSession } from './session.ts';
import { hostToolCatalog, KIRO_BUILTIN_NAMES } from './tool-catalog.ts';
import { createSteerEchoFilter } from './v3/steer-echo.ts';

/**
 * How long to keep collecting tool calls before handing the batch to pi.
 *
 * Kiro does not emit a parallel batch in one I/O tick: measured gaps are 0ms
 * (several calls in the same millisecond) and 74ms. Flushing on the first call
 * strands its siblings — they land in `pendingToolCalls` with no stream to emit
 * them into, and Kiro drops them at its 120s deadline, which its model reports as
 * a transport error and then retries forever while the first tool still runs.
 *
 * Cost is this delay once per turn, before the first tool starts (model TTFT is
 * 5-10s for comparison). Override with PI_KIRO_ACP_TOOL_BATCH_MS; 0 restores the
 * old flush-immediately behaviour.
 */
const TOOL_CALL_DEBOUNCE_MS = (() => {
  const raw = Number(process.env.PI_KIRO_ACP_TOOL_BATCH_MS);
  return Number.isFinite(raw) && raw >= 0 ? raw : 250;
})();

/**
 * A recovery prompt that kiro-cli refuses without producing any content is a
 * broken handoff, not a finished turn. It is re-sent after this delay, at most
 * REFUSAL_RETRIES times, before falling back to ending the turn.
 */
const REFUSAL_RETRY_DELAY_MS =
  Number(process.env.PI_KIRO_ACP_REFUSAL_RETRY_MS) || 1500;
const REFUSAL_RETRIES = 1;

export function streamKiroAcp(
  sessionManager: SessionManager,
  model: Model<any>,
  context: TranscriptContext,
  options?: SimpleStreamOptions,
): AssistantMessageEventStream {
  const turnStartedAt = Date.now();
  log('streamKiroAcp entry', {
    modelId: model.id,
    toolsCount: getCurrentTools(context.messages).length,
    messagesCount: context.messages?.length ?? 0,
    systemPromptLen: getCurrentSystemPrompt(context.messages).length,
    sessionId: options?.sessionId,
  });
  const stream = createAssistantMessageEventStream();

  (async () => {
    const output = createOutputMessage(model);
    // Set once the turn bumps streamGen so the finally below can clear the
    // turn's handlers without clobbering a newer turn's assignments.
    let turnGen: number | null = null;
    // The session this turn routed to. The turn body binds it to a `const`
    // below, so the closures it defines see a non-null session.
    let activeSession: AcpSession | null = null;
    let releaseRoute: (() => void) | null = null;
    // Durable aborts a turn's signal when its request phase ends; a listener
    // that outlives the stream would cancel Kiro while pi runs its tool.
    let removeAbortListener: (() => void) | null = null;

    const releaseTerminalAnonymous = (
      terminal: 'stop' | 'error' | 'toolUse',
    ) => {
      const session = activeSession;
      if (!session || terminal === 'toolUse') return;
      // A newer turn owns the handlers and the session.
      if (turnGen !== null && turnGen !== session.streamGen) return;
      if (session.persistenceKey !== null) return;
      if (session.pendingToolCalls.size > 0) return;
      sessionManager.releaseSession(session);
    };

    try {
      sessionManager.pruneIdleSessions();
      const routed = await sessionManager.routeSession(context, options);
      releaseRoute = routed.release;
      const session = routed.session;
      activeSession = session;
      session.lastUsedAt = Date.now();
      // Capture before ensureStarted: a cold/parallel process gets an acpSessionId
      // for an empty conversation, which must not look like in-place recovery.
      const hadLiveConversation = !!session.acpSessionId;
      const catalogProvider = () => hostToolCatalog(context);
      await sessionManager.startSession(
        session,
        catalogProvider,
        toKiroEffort(options?.reasoning),
        toKiroThinking(options?.reasoning),
      );
      const ensuredAt = Date.now();

      log('streamSimple called', {
        session: session.id,
        routeKind: routed.kind,
        toolResults: routed.toolResults.length,
        pendingToolCalls: session.pendingToolCalls.size,
        hasActivePrompt: !!session.activePromptDone,
        hadLiveConversation,
        cwd: session.cwd,
        optionSessionId: options?.sessionId,
        ensureStartedMs: ensuredAt - turnStartedAt,
      });

      // User messages Pi placed after the tool results: Kiro's live turn cannot
      // be sent a new user message, so they travel with the results.
      const { steers, task } = splitTrailingSteers(context);

      const prefixFingerprint = historyFingerprintBeforeCurrentUser(context);
      let recoverInPlace = false;
      // Kept for the empty-refusal retry below: the exact recovery prompt that was
      // sent, so it can be re-sent without rebuilding the routing decision.
      let recoveryPrompt: {
        systemPrompt: string;
        text: string;
        images: ReturnType<typeof imagesFromToolResults>;
      } | null = null;

      if (routed.kind !== 'resumption') {
        const currentPrompt = buildPromptParts(context, false);
        const replayPrompt = buildPromptParts(context, true);
        // Kiro abandoned its own tools/call for these results, so they can no
        // longer be answered into that MCP request. Re-asking the user's question
        // would make Kiro redo whatever the tool just did (e.g. relaunch the same
        // subagent), so hand the result back instead: as its own turn when the ACP
        // session still holds the conversation, otherwise as a full replay that
        // now carries the completed work.
        recoverInPlace = routed.kind === 'orphaned' && hadLiveConversation;
        // Steers this ACP session already queued natively must not be handed
        // to the model a second time by the recovery prompt.
        const recoveryText = recoverInPlace
          ? buildToolResultRecoveryPrompt(
              routed.toolResults,
              session.steerBlockId,
              session.steersNotQueuedNatively(steers),
            )
          : null;
        log('prompt parts', {
          session: session.id,
          promptChars: currentPrompt.userMessage.length,
          replayPromptChars: replayPrompt.userMessage.length,
          routeKind: routed.kind,
          recoverInPlace,
          hadLiveConversation,
          sessionBusy: session.busy,
          hasActivePrompt: !!session.activePromptDone,
          persistenceKey: session.persistenceKey,
        });
        if (recoveryText) {
          // Kiro is often still running the original session/prompt (it dropped
          // only the tools/call). A second prompt without cancel is "Internal
          // error" in ~1ms. Keep abandoned-call records until this turn lands
          // so a retry of the same tool is answered, not dispatched again.
          recoveryPrompt = {
            systemPrompt: currentPrompt.systemPrompt,
            text: recoveryText,
            images: imagesFromToolResults(routed.toolResults),
          };
          await session.cancelAndStartFollowUp(
            model.id,
            recoveryPrompt.systemPrompt,
            recoveryPrompt.text,
            recoveryPrompt.images,
            30000,
            undefined,
            'orphaned tool result',
          );
        } else {
          await session.startPrompt(
            model.id,
            currentPrompt.systemPrompt,
            currentPrompt.userMessage,
            currentPrompt.images,
            routed.kind === 'orphaned'
              ? // No live ACP session to recover into: force the replay path so the
                // completed tool call cannot be dropped by resuming a persisted
                // session from before it (the fingerprint ignores trailing results).
                {
                  replayUserMessage: replayPrompt.userMessage,
                  replayImages: replayPrompt.images,
                }
              : {
                  expectedHistoryFingerprint: prefixFingerprint,
                  checkWarmHistory: true,
                  replayUserMessage: replayPrompt.userMessage,
                  replayImages: replayPrompt.images,
                },
          );
        }
      }
      const promptReadyAt = Date.now();

      if (options?.signal) {
        const signal = options.signal;
        const handler = () =>
          session.rpcNotify('session/cancel', {
            sessionId: session.acpSessionId,
          });
        if (signal.aborted) handler();
        else {
          signal.addEventListener('abort', handler, { once: true });
          removeAbortListener = () =>
            signal.removeEventListener('abort', handler);
        }
      }

      stream.push({ type: 'start', partial: output });

      let suppressUpdates = false;
      let firstThinkingAt: number | null = null;
      let firstTextAt: number | null = null;
      let firstToolAt: number | null = null;
      let thinkingChars = 0;
      let textChars = 0;
      let thinkingChunks = 0;
      let textChunks = 0;
      // Tool starts can reach Kiro's history before the bridge sees them.
      let sawToolCallStart = false;
      // ACP splits a tool call over two updates: the start carries the name and
      // the input, the failed one may carry neither. A rejected meta call must
      // still reach pi exactly once, with what the start reported.
      const kiroToolCalls = new Map<
        string,
        { name?: string; input?: Record<string, any> }
      >();
      const surfacedRejections = new Set<string>();

      /** Streams one kind of assistant content block (text or thinking): opens
       * it on the first delta, appends, and closes it on demand. A changed
       * messageId closes the block so the next delta opens a new one; a text
       * delta always closes an open thinking block and vice versa. */
      const createBlockWriter = (
        kind: 'text' | 'thinking',
        endOther: () => void,
      ) => {
        const startType = kind === 'text' ? 'text_start' : 'thinking_start';
        const deltaType = kind === 'text' ? 'text_delta' : 'thinking_delta';
        const endType = kind === 'text' ? 'text_end' : 'thinking_end';
        let started = false;
        let idx = -1;
        let messageId: string | undefined;

        const end = () => {
          if (!started) return;
          const block = output.content[idx] as any;
          stream.push({
            type: endType,
            contentIndex: idx,
            content: kind === 'text' ? block.text : block.thinking,
            partial: output,
          });
          started = false;
        };

        const delta = (text: string, id?: string) => {
          if (!text) return;
          endOther();
          if (started && id && messageId && id !== messageId) end();
          if (!started) {
            output.content.push(
              kind === 'text'
                ? { type: 'text', text: '' }
                : ({ type: 'thinking', thinking: '' } as any),
            );
            idx = output.content.length - 1;
            stream.push({
              type: startType,
              contentIndex: idx,
              partial: output,
            });
            started = true;
            messageId = id;
          } else if (!messageId && id) {
            messageId = id;
          }
          const block = output.content[idx] as any;
          if (kind === 'text') block.text += text;
          else block.thinking += text;
          stream.push({
            type: deltaType,
            contentIndex: idx,
            delta: text,
            partial: output,
          });
        };

        return { end, delta, messageId: () => messageId };
      };

      let endTextBlock: () => void = () => {};
      let endThinkingBlock: () => void = () => {};
      // V3 models repeat their steers back as `[STEERING <id>: …]` notes. Only
      // ids this session queued are stripped; the filter holds no text until
      // one exists, and its hold is released when the block ends.
      const steerEcho = createSteerEchoFilter(() => session.steerMessageIds);
      const textWriter = createBlockWriter('text', () => endThinkingBlock());
      const thinkingWriter = createBlockWriter('thinking', () =>
        endTextBlock(),
      );
      // Text the filter was still holding belongs to the block that is
      // ending, so it is counted and sent before the next one opens.
      const releaseHeldText = () => {
        const held = steerEcho.flush();
        if (!held) return;
        textChars += held.length;
        textChunks += 1;
        textWriter.delta(held, textWriter.messageId());
      };
      endTextBlock = () => {
        releaseHeldText();
        textWriter.end();
      };
      endThinkingBlock = () => thinkingWriter.end();

      // Streaming usage: Kiro reports metadata periodically, so refresh the
      // estimate on each update instead of only at stream end — partial
      // frames carry it and live counters (e.g. the subagent fleet) tick.
      session.onMetadata = (m) => {
        if (suppressUpdates) return;
        output.usage = estimateUsage(output, model.contextWindow, m);
      };

      session.updateHandler = (update) => {
        if (suppressUpdates) return;
        if (update.sessionUpdate === 'agent_thought_chunk') {
          const text = (update.content as any)?.text;
          const messageId =
            typeof update.messageId === 'string' ? update.messageId : undefined;
          if (text) {
            if (firstThinkingAt == null) {
              firstThinkingAt = Date.now();
              log('timing first thinking', {
                session: session.id,
                ttftMs: firstThinkingAt - turnStartedAt,
                sincePromptMs: firstThinkingAt - promptReadyAt,
              });
            }
            thinkingChars += text.length;
            thinkingChunks += 1;
            thinkingWriter.delta(text, messageId);
          }
        } else if (update.sessionUpdate === 'agent_message_chunk') {
          const text = (update.content as any)?.text;
          const messageId =
            typeof update.messageId === 'string' ? update.messageId : undefined;
          if (text) {
            if (firstTextAt == null) {
              firstTextAt = Date.now();
              log('timing first text', {
                session: session.id,
                ttftMs: firstTextAt - turnStartedAt,
                sincePromptMs: firstTextAt - promptReadyAt,
                sinceThinkingMs:
                  firstThinkingAt != null
                    ? firstTextAt - firstThinkingAt
                    : null,
              });
            }
            // A new kiro message ends the block: whatever the filter still
            // holds must not be glued onto the next message's first delta.
            const openId = textWriter.messageId();
            if (messageId && openId && messageId !== openId) releaseHeldText();
            const visible = steerEcho.push(text);
            if (visible) {
              textChars += visible.length;
              textChunks += 1;
              textWriter.delta(visible, messageId);
            }
          }
        } else if (
          update.sessionUpdate === 'tool_call' ||
          update.sessionUpdate === 'tool_call_update'
        ) {
          if (update.sessionUpdate === 'tool_call') sawToolCallStart = true;
          const { mcpServer, toolName: metaToolName } =
            kiroToolIdentity(update);
          const kiroToolName =
            metaToolName ??
            (typeof (update as any).title === 'string'
              ? (update as any).title
              : null);
          // Untagged updates (no mcpServer) are not native by default — missing
          // `_meta` used to mark every tool_call as native. Treat as native only
          // when mcpServer is set and not pi_host, or the name is a Kiro builtin
          // (subagent/read/…) without a pi_ prefix.
          const native =
            (typeof mcpServer === 'string' && mcpServer !== 'pi_host') ||
            (mcpServer == null &&
              typeof kiroToolName === 'string' &&
              KIRO_BUILTIN_NAMES.has(kiroToolName) &&
              !kiroToolName.startsWith('pi_'));
          log(
            native
              ? 'native ACP tool update (not forwarded to pi)'
              : 'ACP tool update',
            {
              session: session.id,
              sessionUpdate: update.sessionUpdate,
              native,
              mcpServer: mcpServer ?? null,
              kiroToolName,
              toolCallId:
                (update as any).toolCallId ?? (update as any).id ?? null,
              status: (update as any).status ?? null,
              kind: (update as any).kind ?? null,
            },
          );
          const kiroCallId =
            typeof update.toolCallId === 'string'
              ? update.toolCallId
              : typeof update.id === 'string'
                ? update.id
                : null;
          if (kiroCallId) {
            const seen = kiroToolCalls.get(kiroCallId) ?? {};
            const name = kiroToolName ?? seen.name;
            const input = toolUpdateInput(update) ?? seen.input;
            kiroToolCalls.set(kiroCallId, { name, input });
            // Kiro validates its own meta tools, so a call it rejects never
            // reaches the bridge and the model only ever apologises for it in
            // text. Hand it to pi as a tool call anyway: pi answers an unknown
            // tool with an error result, which is the failed line the apology
            // cannot show.
            const rejectedName = surfacedRejections.has(kiroCallId)
              ? null
              : rejectedMetaToolName(update, { toolName: name, mcpServer });
            if (rejectedName) {
              surfacedRejections.add(kiroCallId);
              const pending = session.addRejectedMetaToolCall(
                rejectedName,
                rejectedMetaCallArgs(update, input),
              );
              log('rejected kiro meta tool call → stream', {
                session: session.id,
                kiroCallId,
                callId: pending.callId,
                toolName: pending.toolName,
              });
              // Same path as a bridge call: it joins the pending batch, or the
              // attach sweep picks it up when nothing is listening.
              session.onToolCallFromBridge?.(pending);
            }
          }
        } else if (update.sessionUpdate) {
          log('unhandled ACP sessionUpdate', {
            session: session.id,
            sessionUpdate: update.sessionUpdate,
          });
        }
      };

      // Set when the turn's tool results answer nothing but Kiro-rejected meta
      // calls: no prompt waits on those, so a settled prompt leaves nothing to
      // read.
      let rejectedOnly = false;
      if (routed.kind === 'resumption') {
        rejectedOnly =
          routed.toolResults.length > 0 &&
          routed.toolResults.every(
            (tr) => session.pendingToolCalls.get(tr.toolCallId)?.rejected,
          );
        const imageBlocks = imagesFromToolResults(routed.toolResults);
        // A steer kiro already queued must not be handed to the model again by
        // a recovery prompt or an image follow-up.
        const pendingSteers = session.steersNotQueuedNatively(steers);

        if (imageBlocks.length > 0) {
          log('image FUP: detected images in tool results', {
            session: session.id,
            imageCount: imageBlocks.length,
            tools: routed.toolResults.map((tr) => tr.toolName),
          });
          suppressUpdates = true;
          await session.deliverToolResults(routed.toolResults, {
            textOnly: true,
          });

          const imageTools = routed.toolResults.filter((tr) =>
            (tr.content ?? []).some((b) => b.type === 'image'),
          );
          const toolNames = [
            ...new Set(imageTools.map((tr) => tr.toolName)),
          ].join(', ');
          const textSummaries = imageTools
            .map((tr) => {
              const txt = tr.text.trim();
              return txt
                ? `[${tr.toolName}]: ${txt}`
                : `[${tr.toolName}]: (image result)`;
            })
            .join('\n');
          const followupText =
            `The user asked: ${task}\n\n` +
            `Tool(s) ${toolNames} returned image(s) attached to this message.` +
            (textSummaries
              ? `\n\nText summaries from tools:\n${textSummaries}`
              : '') +
            `\n\nPlease answer the user's question based on the attached image(s). ` +
            `Do not guess or describe what you think the image might show if you cannot see it — say so explicitly instead.` +
            (pendingSteers.length > 0
              ? `\n\n${buildSteerBlock(pendingSteers, session.steerBlockId)}`
              : '');

          const { systemPrompt } = buildPromptParts(context, false);
          try {
            await session.cancelAndStartFollowUp(
              model.id,
              systemPrompt,
              followupText,
              imageBlocks,
              15000,
              () => {
                suppressUpdates = false;
              },
            );
          } finally {
            suppressUpdates = false;
          }
        } else {
          // V3 queues the steer natively right after the result; v2 has no such
          // RPC, so the session appends the synthetic block to the result.
          // A cancelled turn queues nothing: a steer left on the ACP session
          // would ride into the next, unrelated prompt.
          await session.deliverToolResults(routed.toolResults, {
            steers,
            nativeSteer: !options?.signal?.aborted,
          });
        }
      }

      const gen = ++session.streamGen;
      turnGen = gen;
      let promptError: Error | null = null;
      // The error is recorded inside the settle callbacks below, which the
      // outer flow cannot see; read it through a call so its type stays open.
      const promptFailure = () => promptError;
      // Kiro answers a cancelled prompt with a normal result, so the terminal
      // branch cannot tell an abandoned turn from a finished one.
      let acpCancelled = false;
      let toolFlushTimer: ReturnType<typeof setTimeout> | null = null;

      const outcome = await new Promise<'toolUse' | 'stop' | 'error'>(
        (resolve) => {
          let settled = false;
          const finish = (value: 'toolUse' | 'stop' | 'error') => {
            if (settled) return;
            settled = true;
            if (toolFlushTimer) clearTimeout(toolFlushTimer);
            toolFlushTimer = null;
            session.onToolCallFromBridge = null;
            // From here on a tools/call from Kiro cannot reach pi, so the session
            // answers it instead of letting it hang until Kiro's own deadline.
            session.toolIntakeClosed = true;
            resolve(value);
          };

          const unemittedToolCalls = () =>
            [...session.pendingToolCalls.values()].filter(
              (call) => !call.emitted,
            );
          const closeOpenBlocks = () => {
            endThinkingBlock();
            endTextBlock();
          };

          const flushToolCalls = () => {
            const calls = unemittedToolCalls();
            if (calls.length === 0) return false;
            log('tool calls → stream', {
              session: session.id,
              count: calls.length,
              callIds: calls.map((c) => c.callId),
            });

            closeOpenBlocks();

            for (const call of calls) {
              call.emitted = true;
              const tc = {
                type: 'toolCall' as const,
                id: call.callId,
                name: call.toolName,
                arguments: call.args,
              };
              output.content.push(tc);
              const idx = output.content.length - 1;
              stream.push({
                type: 'toolcall_start',
                contentIndex: idx,
                partial: output,
              });
              stream.push({
                type: 'toolcall_end',
                contentIndex: idx,
                toolCall: tc,
                partial: output,
              });
            }

            finish('toolUse');
            return true;
          };

          const scheduleToolFlush = () => {
            if (toolFlushTimer) clearTimeout(toolFlushTimer);
            toolFlushTimer = setTimeout(() => {
              toolFlushTimer = null;
              flushToolCalls();
            }, TOOL_CALL_DEBOUNCE_MS);
          };

          session.onToolCallFromBridge = (call) => {
            if (firstToolAt == null) {
              firstToolAt = Date.now();
              log('timing first tool', {
                session: session.id,
                sinceTurnMs: firstToolAt - turnStartedAt,
                sincePromptMs: firstToolAt - promptReadyAt,
                toolName: call.toolName,
              });
            }
            log('tool call queued', {
              session: session.id,
              callId: call.callId,
              toolName: call.toolName,
            });
            scheduleToolFlush();
          };
          if (unemittedToolCalls().length > 0) scheduleToolFlush();

          // kiro-cli answers a prompt sent while its own conversation still holds an
          // unanswered tool_use with an instant, contentless `refusal` (measured
          // 4-20ms, 7 of 14 recoveries on 2026-08-26). Reporting that as a finished
          // turn is what left the orchestrator stopped right after its subagent
          // returned, waiting for the user to say "continue". A second prompt on the
          // same session goes through — that is exactly what the manual nudge did.
          const isEmptyRefusal = (stopReason: string | undefined) =>
            stopReason === 'refusal' &&
            thinkingChars === 0 &&
            textChars === 0 &&
            output.content.length === 0;

          let refusalRetries = 0;

          const retryAfterRefusal = () => {
            if (!recoveryPrompt || refusalRetries >= REFUSAL_RETRIES) {
              log('empty refusal → stop', {
                session: session.id,
                retried: refusalRetries,
                recoverable: !!recoveryPrompt,
              });
              finish('stop');
              return;
            }
            refusalRetries += 1;
            log('empty refusal → resending recovery prompt', {
              session: session.id,
              attempt: refusalRetries,
              delayMs: REFUSAL_RETRY_DELAY_MS,
              promptChars: recoveryPrompt.text.length,
            });
            setTimeout(() => {
              if (settled || gen !== session.streamGen) return;
              session
                .startPrompt(
                  model.id,
                  recoveryPrompt!.systemPrompt,
                  recoveryPrompt!.text,
                  recoveryPrompt!.images,
                )
                .then(attachPromptSettle, (e: Error) => {
                  if (settled || gen !== session.streamGen) return;
                  promptError = e;
                  log('empty refusal retry failed → error', {
                    session: session.id,
                    error: e?.message,
                  });
                  finish('error');
                });
            }, REFUSAL_RETRY_DELAY_MS);
          };

          function attachPromptSettle(): void {
            session.activePromptDone?.then(
              (result) => {
                if (gen === session.streamGen && !settled) {
                  acpCancelled ||= result?.stopReason === 'cancelled';
                  if (!flushToolCalls()) {
                    if (isEmptyRefusal(result?.stopReason)) {
                      retryAfterRefusal();
                      return;
                    }
                    log('prompt done → stop', { session: session.id });
                    finish('stop');
                  }
                }
              },
              (e) => {
                if (gen === session.streamGen && !settled) {
                  promptError = e;
                  if (!flushToolCalls()) {
                    log('prompt error → error', {
                      session: session.id,
                      error: e?.message,
                    });
                    finish('error');
                  }
                }
              },
            );

            // No prompt in flight: settle now instead of awaiting a promise that never arrives.
            if (!session.activePromptDone && !settled) {
              if (!flushToolCalls()) {
                if (rejectedOnly) {
                  log('rejected meta tool call: prompt already ended', {
                    session: session.id,
                  });
                  finish('stop');
                  return;
                }
                promptError =
                  session.lastPromptError ??
                  new Error('Kiro ACP session has no active prompt');
                log('no active prompt → error', {
                  session: session.id,
                  error: promptError.message,
                });
                finish('error');
              }
            }
          }

          attachPromptSettle();
        },
      );

      endThinkingBlock();
      endTextBlock();

      const turnMs = msSince(turnStartedAt);
      const streamMs = Math.max(0, turnMs - (promptReadyAt - turnStartedAt));
      log('outcome', {
        session: session.id,
        outcome,
        gen,
        streamGen: session.streamGen,
        timing: {
          turnMs,
          ensureStartedMs: ensuredAt - turnStartedAt,
          promptReadyMs: promptReadyAt - turnStartedAt,
          ttftThinkingMs:
            firstThinkingAt != null ? firstThinkingAt - turnStartedAt : null,
          ttftTextMs: firstTextAt != null ? firstTextAt - turnStartedAt : null,
          firstToolMs: firstToolAt != null ? firstToolAt - turnStartedAt : null,
          thinkingChars,
          textChars,
          thinkingChunks,
          textChunks,
          avgThinkingChunkChars: thinkingChunks
            ? Math.round(thinkingChars / thinkingChunks)
            : null,
          avgTextChunkChars: textChunks
            ? Math.round(textChars / textChunks)
            : null,
          streamMs,
        },
      });

      if (recoverInPlace && outcome !== 'error') {
        session.clearAbandonedToolCalls(routed.toolResults);
      }

      output.usage = estimateUsage(
        output,
        model.contextWindow,
        session.metadata,
      );
      appendKiroMetadataDiagnostic(output, session.metadata);

      if (outcome === 'toolUse') {
        session.conversationFingerprint = historyFingerprintAfterAssistantTurn(
          context,
          output,
        );
        output.stopReason = 'toolUse';
        stream.push({ type: 'done', reason: 'toolUse', message: output });
      } else if (outcome === 'error') {
        session.activePromptDone = null;
        session.conversationFingerprint = null;
        output.stopReason = 'error';
        output.errorMessage = tagKiroContextOverflow(
          promptFailure()?.message || 'Kiro ACP prompt failed',
        );
        stream.push({ type: 'error', reason: 'error', error: output });
      } else {
        session.activePromptDone = null;
        const aborted = acpCancelled || !!options?.signal?.aborted;
        output.stopReason = aborted ? 'aborted' : 'stop';
        // Confirmed cancellation bounds the streamed partial; the next
        // context must still pass the history fingerprint gate.
        const resumable =
          !aborted ||
          (acpCancelled &&
            routed.toolResults.length === 0 &&
            session.pendingToolCalls.size === 0 &&
            !sawToolCallStart &&
            thinkingChars + textChars > 0);
        if (resumable) {
          const turnFingerprint = historyFingerprintAfterAssistantTurn(
            context,
            output,
          );
          session.conversationFingerprint = turnFingerprint;
          if (session.backendQuarantined) {
            // The backend's snapshot leaked Kiro builtins; persisting it would
            // re-resume the leak next turn (config fingerprint matches). The
            // record was already cleared; the next turn restarts fresh.
            log('skip persisting kiro session (backend quarantined)', {
              session: session.id,
              acpSessionId: session.acpSessionId,
            });
          } else if (session.persistenceKey && session.acpSessionId) {
            const now = Date.now();
            const existingPersisted = loadPersistedKiroSession(
              session.persistenceKey,
            );
            savePersistedKiroSession(session.persistenceKey, {
              version: 1,
              kiroSessionId: session.acpSessionId,
              historyFingerprint: turnFingerprint,
              agentConfigFingerprint:
                session.agentConfigFingerprint ?? undefined,
              modelId: session.currentModelId,
              createdAt: existingPersisted?.createdAt ?? now,
              lastUsed: now,
            });
          }
        } else {
          // Without a safe cancellation boundary, backend history is unknown.
          session.conversationFingerprint = null;
          if (session.persistenceKey) {
            clearPersistedKiroSession(session.persistenceKey);
          }
        }
        if (aborted) {
          log('cancelled turn → aborted', {
            session: session.id,
            acpCancelled,
            signalAborted: !!options?.signal?.aborted,
            resumable,
            thinkingChars,
            textChars,
            toolResults: routed.toolResults.length,
            pendingToolCalls: session.pendingToolCalls.size,
            sawToolCallStart,
          });
          stream.push({ type: 'error', reason: 'aborted', error: output });
        } else {
          stream.push({ type: 'done', reason: 'stop', message: output });
        }
      }

      releaseTerminalAnonymous(outcome);
      stream.end();
    } catch (error) {
      if (activeSession) activeSession.conversationFingerprint = null;
      log('streamKiroAcp FATAL error', {
        error:
          error instanceof Error ? error.stack || error.message : String(error),
      });
      output.stopReason = 'error';
      output.errorMessage = tagKiroContextOverflow(
        error instanceof Error ? error.message : String(error),
      );
      stream.push({ type: 'error', reason: 'error', error: output });
      releaseTerminalAnonymous('error');
      stream.end();
    } finally {
      removeAbortListener?.();
      releaseRoute?.();
      // Clear the handlers on every exit path (normal end and fatal catch),
      // but only if no newer turn has already reassigned them.
      const session = activeSession;
      if (session && turnGen !== null && turnGen === session.streamGen) {
        session.updateHandler = null;
        session.onMetadata = null;
      }
    }
  })();

  return stream;
}
