import { DEFAULT_PERSONAL_AGENT_NAME } from '../../shared/personal-agent.ts';
import type {
  ChannelAdapter,
  ChannelReactionHandle,
  DecryptedChannel,
  InboundChannelEvent,
  OutboundChannelMessage,
  OutboundLinkItem,
} from './types.ts';

export function isChinesePrompt(text: string): boolean {
  return /[\u4e00-\u9fff]/.test(text);
}

function cleanNoteText(raw: string): string {
  return raw
    .replace(/!\[[^\]]*\]\([^)]+\)/g, '')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 160);
}

/**
 * Translates raw Work Agent messages (tool traces or interim assistant commentary)
 * into friendly, human-readable progress updates for IM channels.
 */
export function humanizeWorkerStep(
  msg: { role: string; text: string },
  isZh: boolean,
): { step?: string; note?: string } | null {
  const raw = (msg.text || '').trim();
  if (!raw) return null;

  if (msg.role === 'assistant') {
    const note = cleanNoteText(raw);
    return note ? { note } : null;
  }

  if (msg.role === 'tool') {
    const lower = raw.toLowerCase();
    if (lower.includes('opendesign_publish') || lower.includes('publish') || lower.includes('deploy')) {
      return { step: isZh ? '正在发布在线预览链接' : 'Publishing live preview link' };
    }
    if (lower.includes('opendesign_discover')) {
      return { step: isZh ? '正在匹配最合适的创作能力' : 'Selecting creative capabilities' };
    }
    if (lower.includes('opendesign_capability_run')) {
      if (lower.includes('dry run')) {
        return { step: isZh ? '正在校验生成参数' : 'Checking generation parameters' };
      }
      if (lower.includes('job queued')) {
        return { step: isZh ? '已提交内容生成任务' : 'Submitted generation job' };
      }
      return { step: isZh ? '正在准备内容生成' : 'Preparing generation' };
    }
    if (lower.includes('opendesign_job_read')) {
      if (lower.includes('failed') || lower.includes('error')) {
        return { step: isZh ? '生成任务失败' : 'Generation job failed' };
      }
      return { step: isZh ? '正在等待生成完成' : 'Waiting for generation to finish' };
    }
    if (lower.includes('opendesign_asset_read')) {
      return { step: isZh ? '正在检查成品细节' : 'Inspecting generated output' };
    }
    if (lower.includes('opendesign_asset_write')) {
      return { step: isZh ? '正在保存成品资源' : 'Saving output asset' };
    }
    if (lower.includes('opendesign_present')) {
      const idx = raw.indexOf(':');
      const title = idx >= 0 ? raw.slice(idx + 1).trim().slice(0, 48) : '';
      return {
        step: title
          ? (isZh ? `正在保存作品《${title}》` : `Saving "${title}"`)
          : (isZh ? '正在保存作品' : 'Saving output'),
      };
    }
    if (lower.includes('opendesign_studio_action')) {
      if (lower.includes('export')) {
        return { step: isZh ? '正在导出设计成品' : 'Exporting deliverable' };
      }
      return { step: isZh ? '正在执行工作区操作' : 'Running Studio action' };
    }
    if (lower.includes('opendesign_verify')) {
      return { step: isZh ? '正在校验画面与成品效果' : 'Verifying output quality' };
    }
    if (lower.includes('opendesign_project_read') || lower.includes('opendesign_file_read')) {
      return { step: isZh ? '正在查看项目文件' : 'Inspecting project files' };
    }
    if (lower.includes('opendesign_file_write')) {
      return { step: isZh ? '正在更新设计与项目文件' : 'Updating project files' };
    }
    if (lower.includes('openmotion_game_') || lower.includes('game_')) {
      return { step: isZh ? '正在构建并校验游戏项目' : 'Building and validating game' };
    }
    if (lower.includes('openmotion_design_') || lower.includes('design_')) {
      return { step: isZh ? '正在设计页面与视觉排版' : 'Designing layout and visuals' };
    }
    if (lower.includes('openmotion_motion_') || lower.includes('openmotion_export_') || lower.includes('video_render')) {
      return { step: isZh ? '正在剪辑与渲染视频' : 'Rendering video' };
    }
    if (lower.includes('commandexecution')) {
      return { step: isZh ? '正在检查导出文件与结果' : 'Checking exported files' };
    }
    return { step: isZh ? '正在处理中…' : 'Working on it…' };
  }

  return null;
}

export type ChannelInteractionOptions = {
  channel: DecryptedChannel;
  event: InboundChannelEvent;
  adapter: ChannelAdapter;
  fetchImpl: typeof fetch;
  dryRun: boolean;
  onOutboundRecorded?: (message: OutboundChannelMessage, status: 'sent' | 'failed', error?: string) => Promise<void>;
  ackDelayMs?: number;
  throttleMs?: number;
  typingIntervalMs?: number;
  assistantName?: string;
};

/**
 * Manages the full human-like IM interaction lifecycle for a single inbound turn:
 * 1. Immediate emoji reaction + typing indicator (+ keepalive)
 * 2. Fast ack / live progress card (for platforms supporting message PATCH/edit)
 * 3. Throttled in-place step checklist updates from Brain & Work Agent milestones
 * 4. Seamless background handoff keeping the progress card & reaction alive
 * 5. Final in-place card update (or bottom repost if superseded) + reaction swap
 */
export function createChannelInteraction(opts: ChannelInteractionOptions) {
  const {
    channel,
    event,
    adapter,
    fetchImpl,
    dryRun,
    onOutboundRecorded,
    throttleMs = 1500,
    typingIntervalMs = 5000,
    assistantName = DEFAULT_PERSONAL_AGENT_NAME,
  } = opts;

  const isZh = isChinesePrompt(event.text);
  const canEdit = !dryRun && typeof adapter.updateMessage === 'function';
  const ackDelayMs = opts.ackDelayMs ?? (canEdit && !adapter.sendTyping ? 0 : 450);
  const startedAt = Date.now();

  let workingReactionHandle: ChannelReactionHandle | null = null;
  let progressMessageId: string | null = null;
  let sendingInitialCard: Promise<void> | null = null;
  let finished = false;

  let ackTimer: ReturnType<typeof setTimeout> | null = null;
  let throttleTimer: ReturnType<typeof setTimeout> | null = null;
  let typingTimer: ReturnType<typeof setInterval> | null = null;
  let lastPatchAt = 0;

  let introText = '';
  let latestNote = '';
  let backgroundTitle: string | undefined;
  let backgroundLinks: OutboundLinkItem[] | undefined;
  const steps: Array<{ text: string; failed?: boolean }> = [];

  const clearTimer = (t: ReturnType<typeof setTimeout> | null) => {
    if (t) clearTimeout(t);
  };

  const clearAllTimers = () => {
    clearTimer(ackTimer);
    ackTimer = null;
    clearTimer(throttleTimer);
    throttleTimer = null;
    if (typingTimer) {
      clearInterval(typingTimer);
      typingTimer = null;
    }
  };

  const buildProgressBody = (): string => {
    const elapsedSec = Math.floor((Date.now() - startedAt) / 1000);
    const parts: string[] = [];
    if (introText) {
      parts.push(introText);
    }
    if (latestNote && latestNote !== introText) {
      parts.push(`> ${latestNote}`);
    }
    if (steps.length > 0) {
      const lines = steps.map((s, idx) => {
        const isLast = idx === steps.length - 1;
        if (isLast) {
          const suffix = elapsedSec >= 10 ? ` (${elapsedSec}s)` : '';
          return `${s.failed ? '⚠' : '🌱'} ${s.text}${suffix}`;
        }
        return `${s.failed ? '⚠' : '✓'} ${s.text}`;
      });
      parts.push(lines.join('\n'));
    } else if (!introText) {
      parts.push(isZh ? '🌱 正在认真看你的需求…' : '🌱 Reading your request…');
    }
    return parts.join('\n\n');
  };

  const buildProgressMessage = (): OutboundChannelMessage => ({
    chatId: event.chatId,
    threadId: event.threadId,
    replyToMessageId: event.messageId,
    title: backgroundTitle || (isZh ? `🌱 ${assistantName} · 正在看你的消息…` : `🌱 ${assistantName} · Working…`),
    text: buildProgressBody(),
    cardTone: 'working',
    forceCard: true,
    ...(backgroundLinks && backgroundLinks.length > 0 ? { links: backgroundLinks } : {}),
    contextMeta: event.contextMeta,
  });

  const ensureInitialCard = async (): Promise<void> => {
    if (!canEdit || finished || progressMessageId) return;
    if (sendingInitialCard) return sendingInitialCard;
    sendingInitialCard = (async () => {
      try {
        const res = await adapter.sendMessage(channel, buildProgressMessage(), fetchImpl);
        if (res?.messageId) {
          progressMessageId = res.messageId;
          lastPatchAt = Date.now();
        }
      } catch {
        // Non-fatal: final reply will still be sent via sendMessage.
      } finally {
        sendingInitialCard = null;
      }
    })();
    return sendingInitialCard;
  };

  const flushPatch = async (): Promise<void> => {
    if (!canEdit || finished) return;
    clearTimer(throttleTimer);
    throttleTimer = null;
    if (!progressMessageId) {
      await ensureInitialCard();
      return;
    }
    lastPatchAt = Date.now();
    try {
      await adapter.updateMessage!(channel, progressMessageId, buildProgressMessage(), fetchImpl);
    } catch {
      // Ignore transient edit failures; final finish() handles fallback cleanly.
    }
  };

  const schedulePatch = () => {
    if (!canEdit || finished) return;
    if (!progressMessageId) {
      clearTimer(ackTimer);
      ackTimer = null;
      void ensureInitialCard();
      return;
    }
    const elapsed = Date.now() - lastPatchAt;
    if (elapsed >= throttleMs) {
      void flushPatch();
      return;
    }
    if (!throttleTimer) {
      throttleTimer = setTimeout(() => {
        throttleTimer = null;
        void flushPatch();
      }, Math.max(100, throttleMs - elapsed));
      if (typeof (throttleTimer as unknown as { unref?: () => void }).unref === 'function') {
        (throttleTimer as unknown as { unref: () => void }).unref();
      }
    }
  };

  const sendSafeTyping = () => {
    if (dryRun || finished || !adapter.sendTyping) return;
    void adapter.sendTyping(
      channel,
      { chatId: event.chatId, threadId: event.threadId, contextMeta: event.contextMeta },
      fetchImpl,
    ).catch(() => {});
  };

  const swapReaction = async (tone: 'done' | 'error' | 'approval') => {
    if (dryRun || !event.messageId) return;
    const target = { chatId: event.chatId, messageId: event.messageId, threadId: event.threadId };
    if (workingReactionHandle && adapter.removeReaction) {
      const handle = workingReactionHandle;
      workingReactionHandle = null;
      await adapter.removeReaction(channel, target, handle, fetchImpl).catch(() => {});
    }
    if (adapter.addReaction) {
      const targetEmoji = tone === 'error' ? 'error' : tone === 'approval' ? 'waiting' : 'done';
      await adapter.addReaction(channel, target, targetEmoji, fetchImpl).catch(() => null);
    }
  };

  return {
    async start(): Promise<void> {
      if (dryRun || finished) return;
      if (event.messageId && adapter.addReaction) {
        void adapter
          .addReaction(channel, { chatId: event.chatId, messageId: event.messageId, threadId: event.threadId }, 'working', fetchImpl)
          .then((handle) => {
            if (!handle) return;
            if (finished && adapter.removeReaction && event.messageId) {
              void adapter.removeReaction(
                channel,
                { chatId: event.chatId, messageId: event.messageId, threadId: event.threadId },
                handle,
                fetchImpl,
              ).catch(() => {});
              return;
            }
            workingReactionHandle = handle;
          })
          .catch(() => {});
      }
      sendSafeTyping();
      if (adapter.sendTyping && typingIntervalMs > 0) {
        typingTimer = setInterval(sendSafeTyping, typingIntervalMs);
        if (typeof (typingTimer as unknown as { unref?: () => void }).unref === 'function') {
          (typingTimer as unknown as { unref: () => void }).unref();
        }
      }
      if (canEdit && ackDelayMs === 0) {
        void ensureInitialCard();
      } else if (canEdit && ackDelayMs > 0) {
        ackTimer = setTimeout(() => {
          ackTimer = null;
          void ensureInitialCard();
        }, ackDelayMs);
        if (typeof (ackTimer as unknown as { unref?: () => void }).unref === 'function') {
          (ackTimer as unknown as { unref: () => void }).unref();
        }
      }
    },

    async reportProgress(step?: string, note?: string): Promise<void> {
      if (dryRun || finished) return;
      let changed = false;
      const cleanStep = step?.trim();
      if (cleanStep && steps[steps.length - 1]?.text !== cleanStep) {
        const isFailedStep = /失败|异常|failed|error/i.test(cleanStep);
        steps.push({ text: cleanStep, ...(isFailedStep ? { failed: true } : {}) });
        if (steps.length > 6) steps.shift();
        changed = true;
      }
      const cleanNote = note?.trim();
      if (cleanNote && cleanNote !== latestNote) {
        latestNote = cleanNote;
        changed = true;
      }
      if (changed) {
        schedulePatch();
      }
    },

    async handOffBackground(initialOutbound: OutboundChannelMessage): Promise<void> {
      if (dryRun || finished) return;
      introText = initialOutbound.text.trim();
      backgroundTitle = initialOutbound.title || (isZh ? `🌱 ${assistantName} · 正在后台创作中…` : `🌱 ${assistantName} · Creating in background…`);
      backgroundLinks = initialOutbound.links;
      clearTimer(ackTimer);
      ackTimer = null;
      if (canEdit) {
        if (sendingInitialCard) await sendingInitialCard;
        await flushPatch();
        return;
      }
      try {
        await adapter.sendMessage(channel, initialOutbound, fetchImpl);
        await onOutboundRecorded?.(initialOutbound, 'sent');
      } catch (err) {
        await onOutboundRecorded?.(initialOutbound, 'failed', err instanceof Error ? err.message : 'Failed to deliver reply');
      }
    },

    async finish(
      finalOutbound: OutboundChannelMessage,
      finishOpts?: { tone?: 'done' | 'error' | 'approval'; superseded?: boolean },
    ): Promise<void> {
      if (finished) return;
      finished = true;
      clearAllTimers();

      if (dryRun) return;
      if (sendingInitialCard) await sendingInitialCard;

      const tone = finalOutbound.cardTone && finalOutbound.cardTone !== 'working' && finalOutbound.cardTone !== 'info'
        ? finalOutbound.cardTone
        : (finishOpts?.tone ?? 'done');
      const payload: OutboundChannelMessage = {
        ...finalOutbound,
        ...(tone === 'approval' && !finalOutbound.title
          ? { title: isZh ? `🤔 ${assistantName} · 等你确认` : `🤔 ${assistantName} · Needs your confirmation` }
          : {}),
        cardTone: finalOutbound.cardTone ?? tone,
      };

      try {
        if (canEdit && progressMessageId) {
          if (finishOpts?.superseded) {
            await adapter.updateMessage!(
              channel,
              progressMessageId,
              {
                chatId: event.chatId,
                threadId: event.threadId,
                title: isZh ? `✨ ${assistantName} · 已完成` : `✨ ${assistantName} · Done`,
                text: isZh ? '✓ 已完成，完整成果已发送至下方最新消息。' : '✓ Done — result posted below.',
                cardTone: 'done',
                forceCard: true,
                contextMeta: event.contextMeta,
              },
              fetchImpl,
            ).catch(() => {});
            await adapter.sendMessage(channel, payload, fetchImpl);
          } else {
            try {
              await adapter.updateMessage!(channel, progressMessageId, payload, fetchImpl);
            } catch {
              await adapter.sendMessage(channel, payload, fetchImpl);
            }
          }
        } else {
          await adapter.sendMessage(channel, payload, fetchImpl);
        }
        await onOutboundRecorded?.(payload, 'sent');
      } catch (err) {
        const errMsg = err instanceof Error ? err.message : 'Failed to deliver reply';
        await onOutboundRecorded?.(payload, 'failed', errMsg);
      }

      await swapReaction(tone);
    },

    async fail(errorText: string): Promise<void> {
      await this.finish(
        {
          chatId: event.chatId,
          threadId: event.threadId,
          replyToMessageId: event.messageId,
          title: isZh ? `😥 ${assistantName} · 处理遇到一点问题` : `😥 ${assistantName} · Something went wrong`,
          text: errorText,
          cardTone: 'error',
          forceCard: true,
          contextMeta: event.contextMeta,
        },
        { tone: 'error' },
      );
    },
  };
}

export type ChannelInteractionController = ReturnType<typeof createChannelInteraction>;
