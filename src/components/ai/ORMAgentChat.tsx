import React, {
  useState,
  useEffect,
  useRef,
  useLayoutEffect,
  useCallback,
  useMemo,
} from 'react';
import {
  X,
  Send,
  Phone,
  PhoneOff,
  Paperclip,
  SquarePen,
  ArrowDown,
  AlertCircle,
  FileText,
  Image as ImageIcon,
  RefreshCw,
  Mic,
  Square,
  Check,
  Copy,
  ChevronDown,
  ChevronRight,
  CheckCircle2,
  Clock,
  RotateCcw,
} from 'lucide-react';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { useLanguage } from '../../i18n/LanguageContext';
import {
  AIClient,
  AgentConfirmResponse,
  AgentMakeupProposalView,
  AgentToolStep,
  LiveVoiceTokenResponse,
} from '../../services/aiClient';
import {
  base64ToInt16,
  computeAudioLevel,
  int16ToBase64,
  pcm16ToFloat32,
  LIVE_OUTPUT_SAMPLE_RATE,
} from '../../services/liveVoiceAudio';
import {
  ChatAttachmentView,
  ChatMessage,
  ArchivedConversation,
  loadArchivedConversations,
  saveArchivedConversations,
  saveActiveConversationId,
  createEmptyConversation,
  deriveConversationTitle,
  mergeArchivedConversations,
  stripEphemeralAttachmentsForStorage,
} from './chatArchive';
import { ChatArchiveSidebar } from './ChatArchiveSidebar';
import { AmbientField } from './AmbientField';
import { VoiceModeView, VoiceCallState } from './VoiceModeView';
import { SchoolSession } from '../../types';
import type { AuthenticatedUser } from '../../server/auth';

export const LIVE_INPUT_SAMPLE_RATE = 16000;
export const LIVE_WS_ENDPOINT = '/api/ai/agent/live';

export function downsampleFloat32To16kPcm16(
  inputBuffer: Float32Array,
  inputSampleRate: number
): ArrayBuffer {
  if (!inputSampleRate || inputSampleRate <= LIVE_INPUT_SAMPLE_RATE) {
    const pcm16 = new Int16Array(inputBuffer.length);
    for (let i = 0; i < inputBuffer.length; i++) {
      const s = Math.max(-1, Math.min(1, inputBuffer[i]));
      pcm16[i] = s < 0 ? Math.round(s * 0x8000) : Math.round(s * 0x7fff);
    }
    return pcm16.buffer;
  }
  const ratio = inputSampleRate / LIVE_INPUT_SAMPLE_RATE;
  const newLength = Math.max(1, Math.round(inputBuffer.length / ratio));
  const result = new Int16Array(newLength);
  let offsetResult = 0;
  let offsetBuffer = 0;
  while (offsetResult < newLength) {
    const nextOffsetBuffer = Math.min(
      inputBuffer.length,
      Math.round((offsetResult + 1) * ratio)
    );
    let accum = 0;
    let count = 0;
    for (let i = offsetBuffer; i < nextOffsetBuffer; i++) {
      accum += inputBuffer[i];
      count++;
    }
    const avg = count > 0 ? accum / count : inputBuffer[Math.min(offsetBuffer, inputBuffer.length - 1)] || 0;
    const s = Math.max(-1, Math.min(1, avg));
    result[offsetResult] = s < 0 ? Math.round(s * 0x8000) : Math.round(s * 0x7fff);
    offsetResult++;
    offsetBuffer = nextOffsetBuffer;
  }
  return result.buffer;
}

export function spliceDictationAtCursor(
  currentText: string,
  dictation: string,
  suffix = ''
): { nextValue: string; newCursorPos: number } {
  const cleanDict = dictation.trim();
  if (!cleanDict) return { nextValue: currentText, newCursorPos: currentText.length };
  const spaceBefore = currentText.length > 0 && !/\s$/.test(currentText) ? ' ' : '';
  const nextValue = `${currentText}${spaceBefore}${cleanDict}${suffix}`;
  return { nextValue, newCursorPos: nextValue.length };
}

/**
 * Auto-focus composer strictly on desktop/PC non-touch viewports so opening
 * or switching chats on mobile/touch never triggers the soft keyboard.
 */
export function shouldAutoFocusComposer(): boolean {
  if (typeof window === 'undefined') return false;
  const matchMedia =
    typeof window.matchMedia === 'function' ? window.matchMedia.bind(window) : null;
  if (matchMedia) {
    if (matchMedia('(pointer: coarse)').matches) return false;
    if (matchMedia('(max-width: 1023px)').matches) return false;
    if (matchMedia('(min-width: 1024px)').matches) return true;
  }
  const hasTouch =
    typeof navigator !== 'undefined' &&
    typeof navigator.maxTouchPoints === 'number' &&
    navigator.maxTouchPoints > 0;
  if (hasTouch && (window.innerWidth || 0) < 1024) return false;
  return (window.innerWidth || 0) >= 1024;
}

function getUserInitials(user?: AuthenticatedUser | null): string {
  const source = (user?.name || user?.email || 'O').trim();
  const parts = source.split(/\s+/).filter(Boolean);
  if (parts.length >= 2) {
    return `${parts[0][0]}${parts[1][0]}`.toUpperCase();
  }
  return source.slice(0, 2).toUpperCase();
}

function sanitizeSafeHref(href?: string): string | undefined {
  if (!href) return undefined;
  const trimmed = href.trim();
  if (/^(https?:\/\/|mailto:)/i.test(trimmed)) return trimmed;
  return undefined;
}

export interface ORMAgentChatProps {
  isOpen: boolean;
  onOpen?: () => void;
  onClose: () => void;
  activeSession?: SchoolSession | null;
  activeSessionId?: string;
  activeSessionCode?: string;
  currentUser?: AuthenticatedUser | null;
  onMutationsCommitted?: (res: AgentConfirmResponse) => void;
}

export const ORMAgentChat: React.FC<ORMAgentChatProps> = ({
  isOpen,
  onOpen,
  onClose,
  activeSession,
  activeSessionId: propSessionId,
  activeSessionCode: propSessionCode,
  currentUser,
  onMutationsCommitted,
}) => {
  const { t, language } = useLanguage();
  const effectiveSessionId = propSessionId || activeSession?.id;
  const effectiveSessionCode = propSessionCode || activeSession?.shortCode;

  const [conversations, setConversations] = useState<ArchivedConversation[]>([]);
  const [activeConvId, setActiveConvId] = useState<string | null>(null);
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [inputText, setInputText] = useState('');
  const [loading, setLoading] = useState(false);
  const [progressLabel, setProgressLabel] = useState('');
  const [liveSteps, setLiveSteps] = useState<AgentToolStep[]>([]);
  const [streamingText, setStreamingText] = useState('');
  const [attachments, setAttachments] = useState<ChatAttachmentView[]>([]);
  const [attachmentError, setAttachmentError] = useState<string | null>(null);

  const [isArchiveOpen, setIsArchiveOpen] = useState(false);
  const [expandedStepMsgIds, setExpandedStepMsgIds] = useState<Record<string, boolean>>({});
  const [copiedMsgId, setCopiedMsgId] = useState<string | null>(null);
  const [confirmationStates, setConfirmationStates] = useState<
    Record<string, 'pending' | 'confirming' | 'confirmed' | 'cancelled' | 'error'>
  >({});
  const [confirmationErrors, setConfirmationErrors] = useState<Record<string, string>>({});
  const [preparingProposalId, setPreparingProposalId] = useState<string | null>(null);

  const [isRecordingDictation, setIsRecordingDictation] = useState(false);
  const [isTranscribingDictation, setIsTranscribingDictation] = useState(false);
  const [dictationError, setDictationError] = useState<string | null>(null);

  const [isVoiceMode, setIsVoiceMode] = useState(false);
  const [callState, setCallState] = useState<VoiceCallState>('idle');
  const [callError, setCallError] = useState<string | null>(null);
  const [callMuted, setCallMuted] = useState(false);
  const [callElapsedSec, setCallElapsedSec] = useState(0);
  const [callMicLevel, setCallMicLevel] = useState(0);
  const [callOutputLevel, setCallOutputLevel] = useState(0);
  const [callUserCaption, setCallUserCaption] = useState('');
  const [callAssistantCaption, setCallAssistantCaption] = useState('');
  const [callActiveTool, setCallActiveTool] = useState<{
    label: string;
    status: 'running' | 'done' | 'error';
  } | null>(null);

  const [keyboardOffset, setKeyboardOffset] = useState(0);
  const [showScrollBottom, setShowScrollBottom] = useState(false);
  const [avatarLoadFailed, setAvatarLoadFailed] = useState(false);

  const scrollRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const latestAssistantRef = useRef<HTMLDivElement>(null);
  const chatAbortRef = useRef<AbortController | null>(null);

  const mediaRecorderRef = useRef<MediaRecorder | null>(null);
  const mediaStreamRef = useRef<MediaStream | null>(null);
  const recordedChunksRef = useRef<Blob[]>([]);

  // Live voice refs
  const liveWsRef = useRef<WebSocket | null>(null);
  const liveAudioCtxRef = useRef<AudioContext | null>(null);
  const liveMicStreamRef = useRef<MediaStream | null>(null);
  const liveProcessorRef = useRef<ScriptProcessorNode | null>(null);
  const livePlaybackCtxRef = useRef<AudioContext | null>(null);
  const liveNextPlayTimeRef = useRef<number>(0);
  const liveMutedRef = useRef<boolean>(false);
  const liveCallClosedRef = useRef<boolean>(false);

  const userEmailKey = currentUser?.email?.trim().toLowerCase() || null;
  const conversationsRef = useRef<ArchivedConversation[]>([]);
  const activeConvIdRef = useRef<string | null>(null);
  const messagesRef = useRef<ChatMessage[]>([]);
  const loadingRef = useRef<boolean>(false);
  const userDraftActiveRef = useRef<boolean>(false);
  const syncingFromServerRef = useRef<boolean>(false);
  const pendingDeletedIdsRef = useRef<Set<string>>(new Set());
  const lastServerFetchAtRef = useRef<number>(0);
  const historySaveTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const prevIsOpenRef = useRef<boolean>(false);
  const scrollToBottomOnOpenRef = useRef<boolean>(false);

  conversationsRef.current = conversations;
  activeConvIdRef.current = activeConvId;
  messagesRef.current = messages;
  loadingRef.current = loading;

  useEffect(() => {
    setAvatarLoadFailed(false);
  }, [currentUser?.avatarUrl]);

  useEffect(() => {
    liveMutedRef.current = callMuted;
  }, [callMuted]);

  const pushHistoryToServer = useCallback(
    async (
      convsSnapshot: ArchivedConversation[],
      nextActiveId: string | null,
      extraDeletedIds: string[] = []
    ) => {
      if (!userEmailKey) return;
      for (const id of extraDeletedIds) {
        if (id && id.trim()) pendingDeletedIdsRef.current.add(id.trim());
      }
      const deletedIds = [...pendingDeletedIdsRef.current];
      const payloadConvs = convsSnapshot
        .filter((c) => c.messages.length > 0 && !pendingDeletedIdsRef.current.has(c.id))
        .map((c) => ({
          ...c,
          messages: stripEphemeralAttachmentsForStorage(c.messages),
        }));
      try {
        const res = await AIClient.saveAgentHistory({
          conversations: payloadConvs,
          activeConversationId: nextActiveId,
          deletedIds: deletedIds.length > 0 ? deletedIds : undefined,
        });
        for (const id of deletedIds) {
          pendingDeletedIdsRef.current.delete(id);
        }
        if (Array.isArray(res.conversations) && !loadingRef.current) {
          const merged = mergeArchivedConversations(
            res.conversations as ArchivedConversation[],
            conversationsRef.current,
            res.deletedIds || []
          );
          saveArchivedConversations(merged, userEmailKey);
          syncingFromServerRef.current = true;
          setConversations((prev) => {
            const drafts = prev.filter((c) => c.messages.length === 0 && c.id === activeConvIdRef.current);
            return [...drafts, ...merged.filter((m) => !drafts.some((d) => d.id === m.id))];
          });
        }
      } catch {
        /* local cache remains intact if network is temporarily unavailable */
      }
    },
    [userEmailKey]
  );

  const hydrateHistoryFromServer = useCallback(async () => {
    if (!userEmailKey) return;
    lastServerFetchAtRef.current = Date.now();
    try {
      const res = await AIClient.getAgentHistory();
      const serverConvs = (res.conversations || []) as ArchivedConversation[];
      const serverDeleted = [...(res.deletedIds || []), ...pendingDeletedIdsRef.current];
      const localCached = loadArchivedConversations(userEmailKey);
      const localCombined = mergeArchivedConversations(conversationsRef.current, localCached, serverDeleted);
      const merged = mergeArchivedConversations(serverConvs, localCombined, serverDeleted);

      saveArchivedConversations(merged, userEmailKey);

      const serverById = new Map(serverConvs.map((c) => [c.id, c]));
      const needsUpload =
        pendingDeletedIdsRef.current.size > 0 ||
        merged.some((m) => {
          const s = serverById.get(m.id);
          return !s || m.updatedAt > s.updatedAt || (m.updatedAt === s.updatedAt && m.messages.length > s.messages.length);
        });

      const currentActive = activeConvIdRef.current;
      const keepLocalDraft =
        userDraftActiveRef.current &&
        messagesRef.current.length === 0 &&
        Boolean(currentActive);

      let targetConv: ArchivedConversation | null = null;
      if (!loadingRef.current && !keepLocalDraft) {
        if (res.activeConversationId) {
          targetConv = merged.find((c) => c.id === res.activeConversationId) || null;
        }
        if (!targetConv && currentActive) {
          targetConv = merged.find((c) => c.id === currentActive) || null;
        }
        if (!targetConv && merged.length > 0) {
          targetConv = merged[0];
        }
      }

      syncingFromServerRef.current = true;
      if (keepLocalDraft && currentActive) {
        const draft: ArchivedConversation =
          conversationsRef.current.find((c) => c.id === currentActive) || {
            id: currentActive,
            title: '',
            sessionId: effectiveSessionId,
            createdAt: Date.now(),
            updatedAt: Date.now(),
            messages: [],
          };
        setConversations([draft, ...merged.filter((c) => c.id !== currentActive)]);
      } else if (targetConv) {
        setConversations(merged);
        if (!loadingRef.current) {
          setActiveConvId(targetConv.id);
          setMessages(targetConv.messages || []);
          saveActiveConversationId(targetConv.id, userEmailKey);
        }
      } else if (!loadingRef.current) {
        const fresh = createEmptyConversation(effectiveSessionId);
        setConversations([fresh]);
        setActiveConvId(fresh.id);
        setMessages([]);
        saveActiveConversationId(fresh.id, userEmailKey);
      }

      if (needsUpload) {
        void pushHistoryToServer(merged, targetConv?.id || currentActive || null);
      }
    } catch {
      /* fallback cleanly to cached local conversations */
    }
  }, [userEmailKey, effectiveSessionId, pushHistoryToServer]);

  // Load cached archives on mount / account change (starting on a fresh New Chat), then hydrate unified history
  useEffect(() => {
    const loaded = loadArchivedConversations(userEmailKey);
    const fresh = createEmptyConversation(effectiveSessionId);
    userDraftActiveRef.current = true;
    syncingFromServerRef.current = true;
    activeConvIdRef.current = fresh.id;
    messagesRef.current = [];
    setConversations([fresh, ...loaded.filter((c) => c.messages.length > 0)]);
    setActiveConvId(fresh.id);
    setMessages([]);
    saveActiveConversationId(fresh.id, userEmailKey);
    if (userEmailKey) {
      void hydrateHistoryFromServer();
    }
  }, [userEmailKey, effectiveSessionId, hydrateHistoryFromServer]);

  // Auto-open a fresh New Chat every time ORM AI is opened/reopened, and sync server archive
  useEffect(() => {
    const wasOpen = prevIsOpenRef.current;
    prevIsOpenRef.current = isOpen;

    if (!isOpen) {
      if (wasOpen) {
        setIsArchiveOpen(false);
      }
      return;
    }

    if (!wasOpen) {
      setIsArchiveOpen(false);
      if (!loadingRef.current) {
        if (messagesRef.current.length === 0 && activeConvIdRef.current) {
          userDraftActiveRef.current = true;
        } else {
          const fresh = createEmptyConversation(effectiveSessionId);
          userDraftActiveRef.current = true;
          syncingFromServerRef.current = true;
          activeConvIdRef.current = fresh.id;
          messagesRef.current = [];
          setConversations((prev) => [
            fresh,
            ...prev.filter((c) => c.messages.length > 0),
          ]);
          setActiveConvId(fresh.id);
          setMessages([]);
          setInputText('');
          setAttachments([]);
          setAttachmentError(null);
          setDictationError(null);
          saveActiveConversationId(fresh.id, userEmailKey);
        }
      }
    }

    if (!userEmailKey) return;
    if (Date.now() - lastServerFetchAtRef.current > 1500) {
      void hydrateHistoryFromServer();
    }
    const onFocusOrVisible = () => {
      if (document.visibilityState === 'hidden' || loadingRef.current) return;
      if (Date.now() - lastServerFetchAtRef.current > 3000) {
        void hydrateHistoryFromServer();
      }
    };
    window.addEventListener('focus', onFocusOrVisible);
    document.addEventListener('visibilitychange', onFocusOrVisible);
    return () => {
      window.removeEventListener('focus', onFocusOrVisible);
      document.removeEventListener('visibilitychange', onFocusOrVisible);
    };
  }, [isOpen, userEmailKey, effectiveSessionId, hydrateHistoryFromServer]);

  // Save conversations locally and sync updates to the unified server store
  useEffect(() => {
    if (!activeConvId) return;
    if (syncingFromServerRef.current) {
      syncingFromServerRef.current = false;
      saveActiveConversationId(activeConvId, userEmailKey);
      return;
    }

    const now = Date.now();
    const prev = conversationsRef.current;
    const idx = prev.findIndex((c) => c.id === activeConvId);
    let updated: ArchivedConversation[];
    if (idx >= 0) {
      const curr = prev[idx];
      const newTitle = deriveConversationTitle(messages, t.agent.newChatTitle);
      updated = [...prev];
      updated[idx] = {
        ...curr,
        title: newTitle,
        messages,
        updatedAt: messages.length > 0 ? now : curr.updatedAt,
        sessionId: effectiveSessionId || curr.sessionId,
      };
    } else {
      const fresh: ArchivedConversation = {
        id: activeConvId,
        title: deriveConversationTitle(messages, t.agent.newChatTitle),
        sessionId: effectiveSessionId,
        createdAt: now,
        updatedAt: now,
        messages,
      };
      updated = [fresh, ...prev];
    }

    setConversations(updated);
    saveArchivedConversations(updated, userEmailKey);
    saveActiveConversationId(activeConvId, userEmailKey);

    if (userEmailKey && messages.length > 0) {
      userDraftActiveRef.current = false;
      if (historySaveTimerRef.current) clearTimeout(historySaveTimerRef.current);
      historySaveTimerRef.current = setTimeout(() => {
        void pushHistoryToServer(updated, activeConvId);
      }, 200);
    }
  }, [messages, activeConvId, effectiveSessionId, t.agent.newChatTitle, userEmailKey, pushHistoryToServer]);

  useEffect(() => {
    return () => {
      if (historySaveTimerRef.current) clearTimeout(historySaveTimerRef.current);
    };
  }, []);

  // Track visualViewport for soft mobile keyboards so safe-area doesn't double-pad
  useEffect(() => {
    if (!isOpen || typeof window === 'undefined' || !window.visualViewport) {
      setKeyboardOffset(0);
      return;
    }
    const vv = window.visualViewport;
    const updateOffset = () => {
      const diff = Math.max(0, window.innerHeight - vv.height - vv.offsetTop);
      setKeyboardOffset(diff > 70 ? diff : 0);
    };
    updateOffset();
    vv.addEventListener('resize', updateOffset);
    vv.addEventListener('scroll', updateOffset);
    return () => {
      vv.removeEventListener('resize', updateOffset);
      vv.removeEventListener('scroll', updateOffset);
    };
  }, [isOpen]);

  // Call elapsed timer
  useEffect(() => {
    if (
      !isVoiceMode ||
      callState === 'idle' ||
      callState === 'error' ||
      callState === 'closing'
    ) {
      return;
    }
    const timer = setInterval(() => {
      setCallElapsedSec((prev) => prev + 1);
    }, 1000);
    return () => clearInterval(timer);
  }, [isVoiceMode, callState]);

  const snapScrollToBottomImmediate = useCallback(() => {
    const el = scrollRef.current;
    if (!el) return;
    if (typeof el.scrollTo === 'function') {
      el.scrollTo({ top: el.scrollHeight, behavior: 'auto' });
    }
    el.scrollTop = el.scrollHeight;
    setShowScrollBottom(false);
  }, []);

  // Immediate bottom scroll restoration on open/switch; auto-focus strictly on desktop/PC
  useLayoutEffect(() => {
    if (isOpen) {
      if (inputRef.current && shouldAutoFocusComposer()) {
        inputRef.current.focus();
      }
      if (scrollRef.current) {
        const el = scrollRef.current;
        if (typeof el.scrollTo === 'function') {
          el.scrollTo({ top: el.scrollHeight, behavior: 'auto' });
        }
        el.scrollTop = el.scrollHeight;
      }
      setShowScrollBottom(false);

      if (scrollToBottomOnOpenRef.current) {
        scrollToBottomOnOpenRef.current = false;
        let rafId = 0;
        let timerId: ReturnType<typeof setTimeout> | null = null;
        if (typeof requestAnimationFrame === 'function') {
          rafId = requestAnimationFrame(() => {
            snapScrollToBottomImmediate();
            timerId = setTimeout(snapScrollToBottomImmediate, 60);
          });
        } else {
          timerId = setTimeout(snapScrollToBottomImmediate, 60);
        }
        return () => {
          if (rafId && typeof cancelAnimationFrame === 'function') {
            cancelAnimationFrame(rafId);
          }
          if (timerId) clearTimeout(timerId);
        };
      }
    }
  }, [isOpen, activeConvId, snapScrollToBottomImmediate]);

  const handleScroll = () => {
    const el = scrollRef.current;
    if (!el) return;
    const distFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
    setShowScrollBottom(distFromBottom > 120);
  };

  const scrollToBottom = () => {
    const el = scrollRef.current;
    if (!el) return;
    el.scrollTo({ top: el.scrollHeight, behavior: 'smooth' });
  };

  const scrollToLatestAssistant = () => {
    if (latestAssistantRef.current) {
      latestAssistantRef.current.scrollIntoView({ behavior: 'smooth', block: 'start' });
    } else {
      scrollToBottom();
    }
  };

  // Global keyboard shortcuts when chat is open
  useEffect(() => {
    if (!isOpen) return;
    const handleGlobalKeyDown = (e: KeyboardEvent) => {
      if (e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement) {
        return;
      }
      if (e.ctrlKey || e.metaKey || e.altKey) {
        return;
      }
      if (e.key === 'Escape') {
        if (isArchiveOpen) {
          setIsArchiveOpen(false);
          return;
        }
        onClose();
        return;
      }
      if (e.key.length === 1 && !e.repeat && !isArchiveOpen && !isVoiceMode) {
        if (inputRef.current) {
          inputRef.current.focus();
          setInputText((prev) => prev + e.key);
          e.preventDefault();
        }
      }
    };
    window.addEventListener('keydown', handleGlobalKeyDown);
    return () => window.removeEventListener('keydown', handleGlobalKeyDown);
  }, [isOpen, isArchiveOpen, isVoiceMode, onClose]);

  const cleanupLiveVoice = useCallback(() => {
    liveCallClosedRef.current = true;
    if (liveWsRef.current) {
      try {
        if (liveWsRef.current.readyState === WebSocket.OPEN) {
          liveWsRef.current.send(JSON.stringify({ type: 'hangup' }));
        }
        liveWsRef.current.close(1000, 'Hangup');
      } catch {
        /* ignore */
      }
      liveWsRef.current = null;
    }
    if (liveProcessorRef.current) {
      try {
        liveProcessorRef.current.disconnect();
      } catch {
        /* ignore */
      }
      liveProcessorRef.current = null;
    }
    if (liveAudioCtxRef.current) {
      try {
        void liveAudioCtxRef.current.close();
      } catch {
        /* ignore */
      }
      liveAudioCtxRef.current = null;
    }
    if (liveMicStreamRef.current) {
      liveMicStreamRef.current.getTracks().forEach((track) => track.stop());
      liveMicStreamRef.current = null;
    }
    if (livePlaybackCtxRef.current) {
      try {
        void livePlaybackCtxRef.current.close();
      } catch {
        /* ignore */
      }
      livePlaybackCtxRef.current = null;
    }
    liveNextPlayTimeRef.current = 0;
    setCallMicLevel(0);
    setCallOutputLevel(0);
  }, []);

  useEffect(() => {
    return () => {
      cleanupLiveVoice();
      if (mediaStreamRef.current) {
        mediaStreamRef.current.getTracks().forEach((tr) => tr.stop());
      }
    };
  }, [cleanupLiveVoice]);

  const enqueueLivePlayback = useCallback((base64Pcm: string) => {
    if (!base64Pcm || liveCallClosedRef.current) return;
    try {
      let ctx = livePlaybackCtxRef.current;
      if (!ctx || ctx.state === 'closed') {
        const AudioCtx = window.AudioContext || (window as any).webkitAudioContext;
        ctx = new AudioCtx({ sampleRate: LIVE_OUTPUT_SAMPLE_RATE });
        livePlaybackCtxRef.current = ctx;
        liveNextPlayTimeRef.current = ctx.currentTime;
      }
      if (ctx.state === 'suspended') {
        void ctx.resume();
      }
      const int16 = base64ToInt16(base64Pcm);
      if (int16.length === 0) return;
      const float32 = pcm16ToFloat32(int16);
      setCallOutputLevel(computeAudioLevel(float32));

      const buffer = ctx.createBuffer(1, float32.length, LIVE_OUTPUT_SAMPLE_RATE);
      buffer.getChannelData(0).set(float32);
      const source = ctx.createBufferSource();
      source.buffer = buffer;
      source.connect(ctx.destination);
      const startAt = Math.max(ctx.currentTime, liveNextPlayTimeRef.current);
      source.start(startAt);
      liveNextPlayTimeRef.current = startAt + buffer.duration;
      source.onended = () => {
        if (ctx && liveNextPlayTimeRef.current <= ctx.currentTime + 0.05) {
          setCallOutputLevel(0);
        }
      };
    } catch {
      /* ignore audio decode frame */
    }
  }, []);

  const attachLiveMicCapture = useCallback(
    async (sendAudioBase64: (b64: string) => void) => {
      if (!navigator.mediaDevices?.getUserMedia) {
        throw new Error(t.agent.voiceUnsupported);
      }
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: {
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: true,
          channelCount: 1,
        },
      });
      if (liveCallClosedRef.current) {
        stream.getTracks().forEach((tr) => tr.stop());
        return;
      }
      liveMicStreamRef.current = stream;
      const AudioCtx = window.AudioContext || (window as any).webkitAudioContext;
      const audioCtx = new AudioCtx();
      liveAudioCtxRef.current = audioCtx;
      if (audioCtx.state === 'suspended') {
        await audioCtx.resume();
      }
      const source = audioCtx.createMediaStreamSource(stream);
      const processor = audioCtx.createScriptProcessor(4096, 1, 1);
      liveProcessorRef.current = processor;

      processor.onaudioprocess = (ev) => {
        if (liveCallClosedRef.current) return;
        const input = ev.inputBuffer.getChannelData(0);
        if (liveMutedRef.current) {
          setCallMicLevel(0);
          return;
        }
        setCallMicLevel(computeAudioLevel(input));
        const pcmBuf = downsampleFloat32To16kPcm16(input, audioCtx.sampleRate);
        const b64 = int16ToBase64(new Int16Array(pcmBuf));
        sendAudioBase64(b64);
      };
      source.connect(processor);
      processor.connect(audioCtx.destination);
    },
    [t.agent.voiceUnsupported]
  );

  const connectDirectEphemeralVoice = useCallback(
    async (tokenResp: LiveVoiceTokenResponse) => {
      if (liveCallClosedRef.current) return;
      const ws = new WebSocket(tokenResp.wsUrl);
      liveWsRef.current = ws;

      ws.onopen = () => {
        if (liveCallClosedRef.current) {
          ws.close();
          return;
        }
        ws.send(
          JSON.stringify({
            setup: {
              model: `models/${tokenResp.model}`,
            },
          })
        );
      };

      ws.onmessage = async (event) => {
        if (liveCallClosedRef.current) return;
        let msg: any;
        try {
          const text = event.data instanceof Blob ? await event.data.text() : String(event.data);
          msg = JSON.parse(text);
        } catch {
          return;
        }

        if (msg.setupComplete) {
          setCallState('listening');
          try {
            await attachLiveMicCapture((b64) => {
              if (ws.readyState === WebSocket.OPEN) {
                ws.send(
                  JSON.stringify({
                    realtimeInput: {
                      mediaChunks: [{ mimeType: 'audio/pcm;rate=16000', data: b64 }],
                    },
                  })
                );
              }
            });
          } catch (micErr: any) {
            setCallError(micErr?.message || t.agent.micPermissionDenied);
            setCallState('error');
          }
          return;
        }

        const sc = msg.serverContent;
        if (sc?.inputTranscription?.text) {
          setCallUserCaption(sc.inputTranscription.text);
        }
        if (sc?.outputTranscription?.text) {
          setCallAssistantCaption((prev) =>
            prev ? `${prev} ${sc.outputTranscription.text}`.trim() : sc.outputTranscription.text
          );
          setCallState('speaking');
        }
        for (const part of sc?.modelTurn?.parts || []) {
          if (part?.inlineData?.data) {
            setCallState('speaking');
            enqueueLivePlayback(part.inlineData.data);
          }
        }
        if (sc?.interrupted) {
          liveNextPlayTimeRef.current = 0;
          setCallOutputLevel(0);
          setCallState(liveMutedRef.current ? 'muted' : 'listening');
        }
        if (sc?.turnComplete) {
          setCallState(liveMutedRef.current ? 'muted' : 'listening');
        }

        const calls = msg.toolCall?.functionCalls || [];
        for (const fc of calls) {
          const toolName = fc?.name || 'tool';
          setCallActiveTool({ label: toolName, status: 'running' });
          setCallState('thinking');
          try {
            const toolRes = await AIClient.runLiveVoiceTool({
              toolName,
              args: fc?.args || {},
              activeSessionId: effectiveSessionId,
              language,
            });
            setCallActiveTool({
              label: toolRes.label || toolName,
              status: toolRes.ok ? 'done' : 'error',
            });
            if (ws.readyState === WebSocket.OPEN) {
              ws.send(
                JSON.stringify({
                  toolResponse: {
                    functionResponses: [
                      {
                        id: fc.id,
                        name: toolName,
                        response: {
                          ok: toolRes.ok,
                          summary: toolRes.summary,
                          ...(toolRes.error ? { error: toolRes.error } : {}),
                          ...(toolRes.data !== undefined ? { data: toolRes.data } : {}),
                        },
                      },
                    ],
                  },
                })
              );
            }
          } catch {
            setCallActiveTool({ label: toolName, status: 'error' });
          }
        }
      };

      ws.onerror = () => {
        if (!liveCallClosedRef.current) {
          setCallError(t.agent.callConnectionError);
          setCallState('error');
        }
      };

      ws.onclose = () => {
        if (!liveCallClosedRef.current && callState !== 'error') {
          setCallState((curr) => (curr === 'error' ? 'error' : 'idle'));
          setIsVoiceMode(false);
        }
      };
    },
    [
      attachLiveMicCapture,
      callState,
      effectiveSessionId,
      enqueueLivePlayback,
      language,
      t.agent.callConnectionError,
      t.agent.micPermissionDenied,
    ]
  );

  const startVoiceCall = useCallback(async () => {
    cleanupLiveVoice();
    liveCallClosedRef.current = false;
    setIsVoiceMode(true);
    setCallState('connecting');
    setCallError(null);
    setCallMuted(false);
    setCallElapsedSec(0);
    setCallUserCaption('');
    setCallAssistantCaption('');
    setCallActiveTool(null);

    const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    const wsUrl = `${protocol}//${window.location.host}${LIVE_WS_ENDPOINT}`;

    let openedProxy = false;
    let proxyReady = false;

    const tryEphemeralFallback = async () => {
      if (liveCallClosedRef.current) return;
      try {
        setCallState('reconnecting');
        const tok = await AIClient.getLiveVoiceToken(effectiveSessionId, language);
        await connectDirectEphemeralVoice(tok);
      } catch (err: any) {
        if (!liveCallClosedRef.current) {
          setCallError(err?.serverMessage || err?.message || t.agent.callConnectionError);
          setCallState('error');
        }
      }
    };

    try {
      const ws = new WebSocket(wsUrl);
      liveWsRef.current = ws;

      const fallbackTimer = setTimeout(() => {
        if (!proxyReady && !liveCallClosedRef.current) {
          try {
            ws.close();
          } catch {
            /* ignore */
          }
          void tryEphemeralFallback();
        }
      }, 4500);

      ws.onopen = () => {
        openedProxy = true;
        if (liveCallClosedRef.current) {
          clearTimeout(fallbackTimer);
          ws.close();
          return;
        }
        ws.send(
          JSON.stringify({
            type: 'start',
            activeSessionId: effectiveSessionId,
            language,
          })
        );
      };

      ws.onmessage = async (event) => {
        if (liveCallClosedRef.current) return;
        let msg: any;
        try {
          msg = JSON.parse(String(event.data));
        } catch {
          return;
        }

        if (msg.type === 'ready') {
          proxyReady = true;
          clearTimeout(fallbackTimer);
          setCallState('listening');
          try {
            await attachLiveMicCapture((b64) => {
              if (ws.readyState === WebSocket.OPEN) {
                ws.send(JSON.stringify({ type: 'audio', data: b64 }));
              }
            });
          } catch (micErr: any) {
            setCallError(micErr?.message || t.agent.micPermissionDenied);
            setCallState('error');
          }
          return;
        }

        if (msg.type === 'inputTranscript' && msg.text) {
          setCallUserCaption(msg.text);
        } else if (msg.type === 'outputTranscript' && msg.text) {
          setCallAssistantCaption((prev) =>
            prev ? `${prev} ${msg.text}`.trim() : msg.text
          );
          setCallState('speaking');
        } else if (msg.type === 'audio' && msg.data) {
          setCallState('speaking');
          enqueueLivePlayback(msg.data);
        } else if (msg.type === 'interrupted') {
          liveNextPlayTimeRef.current = 0;
          setCallOutputLevel(0);
          setCallState(liveMutedRef.current ? 'muted' : 'listening');
        } else if (msg.type === 'turnComplete') {
          setCallState(liveMutedRef.current ? 'muted' : 'listening');
        } else if (msg.type === 'tool') {
          setCallActiveTool({
            label: msg.label || msg.name || 'ORM',
            status: msg.status || 'running',
          });
          if (msg.status === 'running') {
            setCallState('thinking');
          }
        } else if (msg.type === 'error') {
          clearTimeout(fallbackTimer);
          if (!proxyReady && msg.code !== 'UNAUTHORIZED' && msg.code !== 'GEMINI_AUTH_FAILED') {
            void tryEphemeralFallback();
            return;
          }
          setCallError(msg.message || t.agent.callConnectionError);
          setCallState('error');
        } else if (msg.type === 'ended') {
          cleanupLiveVoice();
          setIsVoiceMode(false);
          setCallState('idle');
        }
      };

      ws.onerror = () => {
        clearTimeout(fallbackTimer);
        if (!proxyReady && !openedProxy) {
          void tryEphemeralFallback();
        }
      };

      ws.onclose = () => {
        clearTimeout(fallbackTimer);
        if (!proxyReady && !liveCallClosedRef.current) {
          void tryEphemeralFallback();
        }
      };
    } catch {
      void tryEphemeralFallback();
    }
  }, [
    attachLiveMicCapture,
    cleanupLiveVoice,
    connectDirectEphemeralVoice,
    effectiveSessionId,
    enqueueLivePlayback,
    language,
    t.agent.callConnectionError,
    t.agent.micPermissionDenied,
  ]);

  const endVoiceCall = useCallback(() => {
    setCallState('closing');
    cleanupLiveVoice();
    setIsVoiceMode(false);
    setCallState('idle');
    setCallError(null);
  }, [cleanupLiveVoice]);

  const toggleCallMute = useCallback(() => {
    setCallMuted((prev) => {
      const next = !prev;
      setCallState((curr) =>
        next ? 'muted' : curr === 'muted' ? 'listening' : curr
      );
      return next;
    });
  }, []);

  const handleNewChat = () => {
    const fresh = createEmptyConversation(effectiveSessionId);
    userDraftActiveRef.current = true;
    syncingFromServerRef.current = true;
    activeConvIdRef.current = fresh.id;
    messagesRef.current = [];
    setConversations((prev) => [fresh, ...prev]);
    setActiveConvId(fresh.id);
    setMessages([]);
    setInputText('');
    setAttachments([]);
    setAttachmentError(null);
    setDictationError(null);
    saveActiveConversationId(fresh.id, userEmailKey);
    if (inputRef.current && shouldAutoFocusComposer()) inputRef.current.focus();
  };

  const handleSelectConv = (id: string) => {
    const target = conversations.find((c) => c.id === id);
    if (target) {
      const sameConv = target.id === activeConvId;
      userDraftActiveRef.current = false;
      scrollToBottomOnOpenRef.current = true;
      syncingFromServerRef.current = true;
      setActiveConvId(target.id);
      setMessages(target.messages || []);
      setInputText('');
      setAttachments([]);
      saveActiveConversationId(target.id, userEmailKey);
      void pushHistoryToServer(conversations, target.id);
      if (sameConv) {
        scrollToBottomOnOpenRef.current = false;
        if (typeof requestAnimationFrame === 'function') {
          requestAnimationFrame(() => {
            snapScrollToBottomImmediate();
            setTimeout(snapScrollToBottomImmediate, 60);
          });
        } else {
          snapScrollToBottomImmediate();
        }
      }
    }
  };

  const handleDeleteConv = (id: string) => {
    const remaining = conversations.filter((c) => c.id !== id);
    syncingFromServerRef.current = true;
    setConversations(remaining);
    saveArchivedConversations(remaining, userEmailKey);
    if (activeConvId === id) {
      if (remaining.length > 0) {
        userDraftActiveRef.current = false;
        setActiveConvId(remaining[0].id);
        setMessages(remaining[0].messages || []);
        saveActiveConversationId(remaining[0].id, userEmailKey);
        void pushHistoryToServer(remaining, remaining[0].id, [id]);
      } else {
        const fresh = createEmptyConversation(effectiveSessionId);
        userDraftActiveRef.current = true;
        setConversations([fresh]);
        setActiveConvId(fresh.id);
        setMessages([]);
        saveActiveConversationId(fresh.id, userEmailKey);
        void pushHistoryToServer([], fresh.id, [id]);
      }
    } else {
      void pushHistoryToServer(remaining, activeConvId, [id]);
    }
  };

  const handleFileSelect = (e: React.ChangeEvent<HTMLInputElement>) => {
    const files = e.target.files;
    if (!files || files.length === 0) return;
    setAttachmentError(null);

    if (attachments.length + files.length > 4) {
      setAttachmentError(t.agent.maxAttachmentsError);
      if (fileInputRef.current) fileInputRef.current.value = '';
      return;
    }

    Array.from(files).forEach((file) => {
      const lowerName = file.name.toLowerCase();
      const isTextLike =
        file.type.startsWith('text/') ||
        file.type === 'application/json' ||
        /\.(txt|csv|json|md)$/i.test(lowerName);
      const isImage = /^image\/(png|jpeg|jpg|webp)$/i.test(file.type);
      const isPdf = file.type === 'application/pdf' || lowerName.endsWith('.pdf');

      if (!isTextLike && !isImage && !isPdf) {
        setAttachmentError(t.agent.unsupportedAttachment);
        return;
      }

      const maxBytes = isTextLike ? 512 * 1024 : 4 * 1024 * 1024;
      if (file.size > maxBytes) {
        setAttachmentError(t.agent.attachmentTooLarge);
        return;
      }

      const reader = new FileReader();
      reader.onload = () => {
        const res = reader.result as string;
        const base64 = res.includes(',') ? res.split(',')[1] : res;
        const kind: 'image' | 'pdf' | 'text' = isImage ? 'image' : isPdf ? 'pdf' : 'text';
        const att: ChatAttachmentView = {
          id: `att-${Math.random().toString(36).slice(2, 8)}`,
          name: file.name,
          mimeType: file.type || (lowerName.endsWith('.csv') ? 'text/csv' : 'text/plain'),
          sizeBytes: file.size,
          kind,
          base64,
          dataUrl: isImage ? res : undefined,
        };
        setAttachments((curr) => (curr.length < 4 ? [...curr, att] : curr));
      };
      reader.readAsDataURL(file);
    });
    if (fileInputRef.current) fileInputRef.current.value = '';
  };

  const toggleDictation = async () => {
    setDictationError(null);
    if (isRecordingDictation && mediaRecorderRef.current) {
      try {
        mediaRecorderRef.current.stop();
      } catch {
        /* ignore */
      }
      setIsRecordingDictation(false);
      return;
    }
    if (!navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === 'undefined') {
      setDictationError(t.agent.voiceUnsupported);
      return;
    }
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      mediaStreamRef.current = stream;
      const mimeType = MediaRecorder.isTypeSupported('audio/webm;codecs=opus')
        ? 'audio/webm;codecs=opus'
        : MediaRecorder.isTypeSupported('audio/webm')
        ? 'audio/webm'
        : 'audio/mp4';
      const recorder = new MediaRecorder(stream, { mimeType });
      recordedChunksRef.current = [];

      recorder.ondataavailable = (ev) => {
        if (ev.data && ev.data.size > 0) {
          recordedChunksRef.current.push(ev.data);
        }
      };

      recorder.onstop = async () => {
        stream.getTracks().forEach((tr) => tr.stop());
        mediaStreamRef.current = null;
        const blob = new Blob(recordedChunksRef.current, { type: mimeType });
        recordedChunksRef.current = [];
        if (blob.size < 120) return;

        setIsTranscribingDictation(true);
        try {
          const reader = new FileReader();
          const base64: string = await new Promise((resolve, reject) => {
            reader.onload = () => {
              const s = String(reader.result || '');
              resolve(s.includes(',') ? s.split(',')[1] : s);
            };
            reader.onerror = () => reject(new Error('Audio read error'));
            reader.readAsDataURL(blob);
          });
          const res = await AIClient.transcribeAgentAudio(base64, mimeType, language);
          if (res.transcript) {
            setInputText((prev) => spliceDictationAtCursor(prev, res.transcript).nextValue);
            if (shouldAutoFocusComposer()) {
              setTimeout(() => inputRef.current?.focus(), 20);
            }
          }
        } catch (err: any) {
          setDictationError(err?.serverMessage || err?.message || t.agent.errorGeneric);
        } finally {
          setIsTranscribingDictation(false);
        }
      };

      mediaRecorderRef.current = recorder;
      recorder.start();
      setIsRecordingDictation(true);
    } catch {
      setDictationError(t.agent.micPermissionDenied);
    }
  };

  const sendMessage = async (overrideText?: string, overrideAttachments?: ChatAttachmentView[]) => {
    const rawText = overrideText !== undefined ? overrideText : inputText;
    const textTrim = rawText.trim();
    const activeAtts = overrideAttachments !== undefined ? overrideAttachments : attachments;

    if ((!textTrim && activeAtts.length === 0) || loading) return;

    const userMsg: ChatMessage = {
      id: `msg-${Date.now()}`,
      role: 'user',
      text: textTrim || `[${activeAtts.map((a) => a.name).join(', ')}]`,
      attachments: [...activeAtts],
      createdAt: Date.now(),
    };

    const nextHistory = messages.map((m) => ({
      role: m.role,
      text: m.text,
    }));

    setMessages((prev) => [...prev, userMsg]);
    if (overrideText === undefined) {
      setInputText('');
      setAttachments([]);
    }
    setAttachmentError(null);
    setDictationError(null);
    setLoading(true);
    setProgressLabel(t.agent.thinking);
    setLiveSteps([]);
    setStreamingText('');

    const ctrl = new AbortController();
    chatAbortRef.current = ctrl;

    try {
      const attPayload = userMsg.attachments?.map((a) => ({
        name: a.name,
        mimeType: a.mimeType,
        data: a.base64 || '',
      }));

      const res = await AIClient.streamAgentChat(
        {
          message: userMsg.text,
          attachments: attPayload && attPayload.length > 0 ? attPayload : undefined,
          history: nextHistory,
          activeSessionId: effectiveSessionId,
          language,
          signal: ctrl.signal,
        },
        (ev) => {
          if (ev.type === 'progress') {
            setProgressLabel(ev.label);
          } else if (ev.type === 'step') {
            setLiveSteps((curr) => {
              const existingIdx = curr.findIndex((s) => s.id === ev.step.id);
              if (existingIdx >= 0) {
                const copy = [...curr];
                copy[existingIdx] = ev.step;
                return copy;
              }
              return [...curr, ev.step];
            });
          } else if (ev.type === 'token') {
            setStreamingText((prev) => (prev ? prev + ev.text : ev.text));
          }
        }
      );

      const assistantMsg: ChatMessage = {
        id: `msg-${Date.now() + 1}`,
        role: 'assistant',
        text: res.text || '',
        steps: res.toolSteps,
        artifacts: res.artifacts,
        createdAt: Date.now(),
      };

      setMessages((prev) => [...prev, assistantMsg]);
    } catch (err: any) {
      if (err?.name === 'AbortError') {
        return;
      }
      const errorMsg: ChatMessage = {
        id: `msg-${Date.now() + 1}`,
        role: 'assistant',
        text: err.serverMessage || err.message || t.agent.errorGeneric,
        error: err.message || 'Error',
        createdAt: Date.now(),
      };
      setMessages((prev) => [...prev, errorMsg]);
    } finally {
      chatAbortRef.current = null;
      setLoading(false);
      setProgressLabel('');
      setLiveSteps([]);
      setStreamingText('');
      if (inputRef.current && shouldAutoFocusComposer()) inputRef.current.focus();
      setTimeout(scrollToLatestAssistant, 60);
    }
  };

  const handleStopStreaming = () => {
    chatAbortRef.current?.abort();
  };

  const handleRetryFromError = (idx: number) => {
    for (let i = idx - 1; i >= 0; i--) {
      if (messages[i].role === 'user') {
        void sendMessage(messages[i].text, []);
        return;
      }
    }
  };

  const handleCopyMessage = (msgId: string, text: string) => {
    if (!navigator.clipboard?.writeText) return;
    void navigator.clipboard.writeText(text).then(() => {
      setCopiedMsgId(msgId);
      setTimeout(() => setCopiedMsgId((curr) => (curr === msgId ? null : curr)), 1800);
    });
  };

  const handlePrepareProposal = async (proposal: AgentMakeupProposalView) => {
    if (!proposal.bestCandidate || preparingProposalId) return;
    setPreparingProposalId(proposal.requestId);
    try {
      const resp = await AIClient.prepareAgentAssignment(
        [
          {
            requestId: proposal.requestId,
            decision: 'scheduled',
            lessonId: proposal.bestCandidate.lessonId,
            slotId: proposal.bestCandidate.slotId,
            scheduledDate: proposal.bestCandidate.date,
          },
        ],
        effectiveSessionId,
        language
      );
      if (resp.confirmation) {
        const confirmMsg: ChatMessage = {
          id: `msg-conf-${Date.now()}`,
          role: 'assistant',
          text:
            language === 'en'
              ? `Prepared assignment for **${proposal.studentName}**. Review and confirm below.`
              : `Attribution préparée pour **${proposal.studentName}**. Vérifiez et confirmez ci-dessous.`,
          artifacts: {
            pendingConfirmations: [resp.confirmation],
          },
          createdAt: Date.now(),
        };
        setMessages((prev) => [...prev, confirmMsg]);
        setTimeout(scrollToLatestAssistant, 60);
      }
    } catch (err: any) {
      const errMsg: ChatMessage = {
        id: `msg-err-${Date.now()}`,
        role: 'assistant',
        text: err?.serverMessage || err?.message || t.agent.errorGeneric,
        error: err?.message || 'Error',
        createdAt: Date.now(),
      };
      setMessages((prev) => [...prev, errMsg]);
    } finally {
      setPreparingProposalId(null);
    }
  };

  const handleConfirmAction = async (token: string, cancel = false) => {
    setConfirmationStates((prev) => ({ ...prev, [token]: 'confirming' }));
    setConfirmationErrors((prev) => {
      const copy = { ...prev };
      delete copy[token];
      return copy;
    });
    try {
      const res = await AIClient.confirmAgentAction(token, cancel);
      setConfirmationStates((prev) => ({
        ...prev,
        [token]: res.cancelled ? 'cancelled' : res.ok ? 'confirmed' : 'error',
      }));
      if (!res.cancelled && res.ok) {
        onMutationsCommitted?.(res);
      } else if (!res.ok) {
        setConfirmationErrors((prev) => ({
          ...prev,
          [token]: res.message || t.agent.errorGeneric,
        }));
      }
    } catch (err: any) {
      setConfirmationStates((prev) => ({ ...prev, [token]: 'error' }));
      setConfirmationErrors((prev) => ({
        ...prev,
        [token]: err?.serverMessage || err?.message || t.agent.errorGeneric,
      }));
    }
  };

  const markdownComponents = useMemo(
    () => ({
      table: ({ children }: { children?: React.ReactNode }) => (
        <div className="odak-agent-md-table-wrap overflow-x-auto my-2.5 rounded-xl">
          <table className="w-full text-left border-collapse text-xs">{children}</table>
        </div>
      ),
      pre: ({ children }: { children?: React.ReactNode }) => (
        <pre className="my-2.5 p-3 rounded-xl bg-black/50 border border-white/10 overflow-x-auto text-xs font-mono text-slate-100">
          {children}
        </pre>
      ),
      code: ({
        className,
        children,
      }: {
        className?: string;
        children?: React.ReactNode;
      }) => {
        const text = String(children ?? '');
        const isBlock = Boolean(className?.includes('language-')) || text.includes('\n');
        if (isBlock) {
          return <code className={className}>{children}</code>;
        }
        return (
          <code className="odak-agent-inline-code px-1.5 py-0.5 rounded-md text-[11px] font-mono bg-white/[0.08] border border-white/10 text-red-300">
            {children}
          </code>
        );
      },
      blockquote: ({ children }: { children?: React.ReactNode }) => (
        <blockquote className="my-2 pl-3 py-1.5 border-l-2 border-red-500/70 bg-white/[0.03] rounded-r-lg text-slate-300 text-xs">
          {children}
        </blockquote>
      ),
      a: ({ href, children }: { href?: string; children?: React.ReactNode }) => {
        const safeHref = sanitizeSafeHref(href);
        if (!safeHref) return <span>{children}</span>;
        return (
          <a
            href={safeHref}
            target="_blank"
            rel="noopener noreferrer"
            className="text-red-400 hover:text-red-300 underline underline-offset-2"
          >
            {children}
          </a>
        );
      },
    }),
    []
  );

  const suggestions = useMemo(
    () => [
      t.agent.promptCheckPlanning,
      t.agent.promptFindMakeup,
      t.agent.promptPendingRequests,
      t.agent.promptReport,
    ],
    [
      t.agent.promptCheckPlanning,
      t.agent.promptFindMakeup,
      t.agent.promptPendingRequests,
      t.agent.promptReport,
    ]
  );

  const renderUserAvatar = () => {
    if (currentUser?.avatarUrl && !avatarLoadFailed) {
      return (
        <img
          src={currentUser.avatarUrl}
          alt={currentUser.name || 'User avatar'}
          referrerPolicy="no-referrer"
          onError={() => setAvatarLoadFailed(true)}
          className="w-7 h-7 rounded-full object-cover border border-red-500/40 shrink-0 mt-0.5"
        />
      );
    }
    return (
      <div
        aria-hidden="true"
        className="w-7 h-7 rounded-full bg-red-600/20 border border-red-500/40 flex items-center justify-center text-[10px] font-bold text-red-200 shrink-0 mt-0.5"
      >
        {getUserInitials(currentUser)}
      </div>
    );
  };

  const renderBotAvatar = (size: 'sm' | 'md' | 'lg' = 'sm') => {
    const dim = size === 'lg' ? 'w-12 h-12' : size === 'md' ? 'w-8 h-8' : 'w-6 h-6';
    const box =
      size === 'lg'
        ? 'w-12 h-12 bg-transparent border-0'
        : size === 'md'
        ? 'w-8 h-8 bg-transparent border-0'
        : 'w-6 h-6 bg-transparent border-0 mt-0.5';
    return (
      <div className={`${box} flex items-center justify-center shrink-0 overflow-hidden`}>
        {/* ORM Assistant avatar */}
        <img
          src="/chatbot.png"
          alt="ORM Assistant avatar"
          className={`${dim} object-contain select-none pointer-events-none`}
        />
      </div>
    );
  };

  const headerBtnClass =
    'w-9 h-9 rounded-xl bg-transparent border-0 hover:bg-white/10 text-slate-200 hover:text-white flex items-center justify-center transition-colors shrink-0 cursor-pointer';

  const panelInner = (
    <div className="flex flex-col h-full bg-[#08080A] text-slate-100 relative overflow-hidden odak-agent-panel orm-chat-surface">
      {/* Subtle ORM ambient atmosphere */}
      <AmbientField state={loading ? 'thinking' : messages.length === 0 ? 'welcome' : 'chat'} />

      {/* Header Bar */}
      <header className="pwa-header-safe odak-header-surface relative z-10 flex items-center justify-between gap-2 px-3.5 py-3 border-b border-white/10 bg-[#0B0B0D]/95 backdrop-blur-md shrink-0">
        <div className="flex items-center gap-2.5 min-w-0">
          {/* 3-bar History Menu Drawer Button */}
          <button
            type="button"
            onClick={() => setIsArchiveOpen(true)}
            className={headerBtnClass}
            title={t.agent.archiveOpen}
            aria-label={t.agent.archiveOpen}
          >
            <svg
              className="w-4 h-4"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="2"
              strokeLinecap="round"
              aria-hidden="true"
            >
              <line x1="4" y1="7" x2="20" y2="7" />
              <line x1="4" y1="12" x2="20" y2="12" />
              <line x1="4" y1="17" x2="15" y2="17" />
            </svg>
          </button>

          {renderBotAvatar('md')}

          <div className="min-w-0">
            <h2 className="text-sm font-semibold text-white tracking-tight truncate">
              ORM Assistant
            </h2>
            <p className="text-[11px] text-slate-400 truncate">
              {effectiveSessionCode
                ? `${t.agent.sessionContext} ${effectiveSessionCode}`
                : t.agent.noSession}
            </p>
          </div>
        </div>

        <div className="flex items-center gap-1.5 shrink-0">
          {/* Strictly Icon-Only Vocal Call Toggle */}
          {isVoiceMode ? (
            <button
              type="button"
              onClick={endVoiceCall}
              className="w-9 h-9 rounded-xl bg-transparent border-0 hover:bg-red-600/15 text-red-400 hover:text-red-300 flex items-center justify-center transition-colors shrink-0 cursor-pointer"
              title={t.agent.callHangupBtn}
              aria-label={t.agent.callHangupBtn}
            >
              <PhoneOff className="w-4 h-4" />
            </button>
          ) : (
            <button
              type="button"
              onClick={() => void startVoiceCall()}
              className="w-9 h-9 rounded-xl bg-transparent border-0 hover:bg-white/10 text-slate-200 hover:text-red-400 flex items-center justify-center transition-colors shrink-0 cursor-pointer"
              title={t.agent.callStartTitle}
              aria-label={t.agent.callStartTitle}
            >
              <Phone className="w-4 h-4" />
            </button>
          )}

          {/* New Chat Button (Compose / SquarePen) */}
          <button
            type="button"
            onClick={handleNewChat}
            className={headerBtnClass}
            title={t.agent.resetLabel}
            aria-label={t.agent.resetLabel}
          >
            <SquarePen className="w-4 h-4" />
          </button>

          {/* Close Button */}
          <button
            type="button"
            onClick={onClose}
            className={headerBtnClass}
            title={t.agent.closeLabel}
            aria-label={t.agent.closeLabel}
          >
            <X className="w-4 h-4" />
          </button>
        </div>
      </header>

      {/* Main Content Area: Voice Call View OR Chat Thread */}
      {isVoiceMode ? (
        <VoiceModeView
          callState={callState}
          callError={callError}
          callMuted={callMuted}
          callElapsedSec={callElapsedSec}
          callMicLevel={callMicLevel}
          callOutputLevel={callOutputLevel}
          callUserCaption={callUserCaption}
          callAssistantCaption={callAssistantCaption}
          callActiveTool={callActiveTool}
          formatCallDuration={(secs) => {
            const m = Math.floor(secs / 60);
            const s = secs % 60;
            return `${m}:${s < 10 ? '0' : ''}${s}`;
          }}
          onToggleMute={toggleCallMute}
          onEndCall={endVoiceCall}
          onRetryCall={() => void startVoiceCall()}
        />
      ) : (
        <>
          {/* Scrollable Messages Viewport */}
          <div
            ref={scrollRef}
            onScroll={handleScroll}
            className="flex-1 min-h-0 overflow-y-auto px-3.5 sm:px-4 py-4 space-y-5 relative z-10 scroll-smooth overscroll-contain"
          >
            {messages.length === 0 ? (
              <div className="min-h-full flex flex-col justify-center max-w-2xl mx-auto py-4 space-y-5">
                <div className="flex items-start gap-3">
                  {renderBotAvatar('lg')}
                  <div className="space-y-1 min-w-0">
                    <h3 className="text-base font-semibold text-white tracking-tight">
                      {t.agent.welcomeGreeting}
                    </h3>
                    <p className="text-xs text-slate-400 leading-relaxed">
                      {t.agent.welcomeDesc}
                    </p>
                  </div>
                </div>

                {/* Left-aligned Quick Prompt Suggestions */}
                <div className="flex flex-col items-start justify-start max-w-2xl gap-2">
                  {suggestions.map((promptText) => (
                    <button
                      key={promptText}
                      type="button"
                      onClick={() => void sendMessage(promptText, [])}
                      className="orm-suggestion-chip text-left px-3.5 py-2.5 rounded-xl bg-white/[0.04] hover:bg-red-600/12 border border-white/10 hover:border-red-500/40 text-xs text-slate-200 transition-colors min-h-[40px]"
                    >
                      {promptText}
                    </button>
                  ))}
                </div>
              </div>
            ) : (
              messages.map((msg, idx) => {
                const isLatestAssistant =
                  msg.role === 'assistant' &&
                  idx === messages.map((m) => m.role).lastIndexOf('assistant');
                const stepsExpanded = Boolean(expandedStepMsgIds[msg.id]);

                return (
                  <div
                    key={msg.id}
                    ref={isLatestAssistant ? latestAssistantRef : undefined}
                    className={`scroll-mt-4 flex items-start gap-2.5 ${
                      msg.role === 'user' ? 'justify-end' : 'justify-start'
                    }`}
                  >
                    {msg.role === 'assistant' && renderBotAvatar('sm')}

                    <div
                      data-message-role={msg.role}
                      className={`min-w-0 ${
                        msg.role === 'user'
                          ? 'max-w-[84%] rounded-2xl rounded-tr-sm px-3.5 py-2.5 text-sm leading-relaxed border orm-user-bubble shadow-sm'
                          : 'orm-assistant-message flex-1 pt-0.5 text-sm leading-relaxed text-slate-100'
                      }`}
                    >
                      {/* Attachments */}
                      {msg.attachments && msg.attachments.length > 0 && (
                        <div className="flex flex-wrap gap-1.5 mb-2">
                          {msg.attachments.map((att) => (
                            <div
                              key={att.id}
                              className="flex items-center gap-1.5 px-2 py-1 rounded-lg bg-black/25 border border-white/15 text-[11px] text-white"
                            >
                              {att.kind === 'image' ? (
                                <ImageIcon className="w-3.5 h-3.5 text-red-300 shrink-0" />
                              ) : (
                                <FileText className="w-3.5 h-3.5 text-red-300 shrink-0" />
                              )}
                              <span className="truncate max-w-[140px]">{att.name}</span>
                            </div>
                          ))}
                        </div>
                      )}

                      {/* Collapsible Executed Tool Steps */}
                      {msg.role === 'assistant' && msg.steps && msg.steps.length > 0 && (
                        <div className="mb-2.5">
                          <button
                            type="button"
                            onClick={() =>
                              setExpandedStepMsgIds((prev) => ({
                                ...prev,
                                [msg.id]: !prev[msg.id],
                              }))
                            }
                            className="inline-flex items-center gap-1.5 text-[11px] text-slate-400 hover:text-slate-200 transition-colors"
                          >
                            {stepsExpanded ? (
                              <ChevronDown className="w-3.5 h-3.5 text-red-400" />
                            ) : (
                              <ChevronRight className="w-3.5 h-3.5 text-red-400" />
                            )}
                            <span>
                              {t.agent.stepsTitle.replace('{count}', String(msg.steps.length))}
                            </span>
                          </button>

                          {stepsExpanded && (
                            <div className="mt-1.5 space-y-1 pl-2 border-l border-white/10">
                              {msg.steps.map((st) => (
                                <div
                                  key={st.id}
                                  className="flex items-start gap-1.5 text-[11px] text-slate-300"
                                >
                                  {st.status === 'done' ? (
                                    <CheckCircle2 className="w-3.5 h-3.5 text-emerald-400 shrink-0 mt-0.5" />
                                  ) : st.status === 'error' ? (
                                    <AlertCircle className="w-3.5 h-3.5 text-red-400 shrink-0 mt-0.5" />
                                  ) : (
                                    <Clock className="w-3.5 h-3.5 text-red-400 shrink-0 mt-0.5" />
                                  )}
                                  <div className="min-w-0">
                                    <span className="font-medium">{st.label}</span>
                                    {st.summary && (
                                      <p className="text-slate-400 truncate">{st.summary}</p>
                                    )}
                                  </div>
                                </div>
                              ))}
                            </div>
                          )}
                        </div>
                      )}

                      {/* Message Markdown Body */}
                      {msg.text && (
                        <div
                          className={`odak-agent-markdown text-[13px] sm:text-sm ${
                            msg.role === 'user' ? 'text-white' : 'text-slate-100'
                          }`}
                        >
                          <ReactMarkdown
                            remarkPlugins={[remarkGfm]}
                            components={markdownComponents}
                          >
                            {msg.text}
                          </ReactMarkdown>
                        </div>
                      )}

                      {/* Verified Report Metrics Card */}
                      {msg.artifacts?.report && msg.artifacts.report.metrics.length > 0 && (
                        <div className="mt-3 pt-2.5 border-t border-white/10 space-y-2">
                          <div className="text-[11px] font-semibold text-slate-300 uppercase tracking-wider">
                            {msg.artifacts.report.title}
                          </div>
                          <div className="grid grid-cols-2 gap-1.5">
                            {msg.artifacts.report.metrics.map((metric) => (
                              <div
                                key={metric.label}
                                className="rounded-xl bg-white/[0.04] border border-white/10 px-2.5 py-2"
                              >
                                <div className="text-[10px] text-slate-400 truncate">
                                  {metric.label}
                                </div>
                                <div className="text-sm font-bold text-white tabular-nums mt-0.5">
                                  {metric.value}
                                </div>
                              </div>
                            ))}
                          </div>
                        </div>
                      )}

                      {/* Proposals Cards */}
                      {msg.artifacts?.proposals && msg.artifacts.proposals.length > 0 && (
                        <div className="mt-3 pt-2.5 border-t border-white/10 space-y-2">
                          <div className="flex items-center justify-between gap-2">
                            <span className="text-[11px] font-semibold text-slate-300">
                              {t.agent.proposalsTitle.replace(
                                '{count}',
                                String(msg.artifacts.proposals.length)
                              )}
                            </span>
                            {msg.artifacts.bulkSummary && (
                              <span className="text-[10px] text-slate-400">
                                {t.agent.bulkCounts
                                  .replace('{suitable}', String(msg.artifacts.bulkSummary.suitable))
                                  .replace('{review}', String(msg.artifacts.bulkSummary.needsReview))
                                  .replace('{none}', String(msg.artifacts.bulkSummary.noSuitable))
                                  .replace('{unclear}', String(msg.artifacts.bulkSummary.unclear))}
                              </span>
                            )}
                          </div>

                          <div className="space-y-2">
                            {msg.artifacts.proposals.slice(0, 6).map((prop) => (
                              <div
                                key={prop.requestId}
                                className="rounded-xl bg-white/[0.04] border border-white/10 p-2.5 space-y-1.5 text-xs"
                              >
                                <div className="flex items-center justify-between gap-2">
                                  <span className="font-semibold text-white truncate">
                                    {prop.studentName} ·{' '}
                                    <span className="text-red-400">
                                      {prop.resolvedGroup || prop.originalGroup || prop.level}
                                    </span>
                                  </span>
                                  <span
                                    className={`px-2 py-0.5 rounded-md text-[10px] font-semibold shrink-0 ${
                                      prop.status === 'Suitable'
                                        ? 'bg-emerald-500/15 text-emerald-300 border border-emerald-500/30'
                                        : 'bg-red-500/15 text-red-300 border border-red-500/30'
                                    }`}
                                  >
                                    {prop.status}
                                  </span>
                                </div>
                                {prop.bestCandidate ? (
                                  <div className="flex items-center justify-between gap-2 pt-1">
                                    <div className="text-[11px] text-slate-300 min-w-0 truncate">
                                      {prop.bestCandidate.date} ({prop.bestCandidate.startTime}–
                                      {prop.bestCandidate.endTime}) · {prop.bestCandidate.groupName}
                                    </div>
                                    <button
                                      type="button"
                                      disabled={preparingProposalId === prop.requestId}
                                      onClick={() => void handlePrepareProposal(prop)}
                                      className="px-2.5 py-1 rounded-lg bg-red-600 hover:bg-red-500 disabled:opacity-50 text-white text-[11px] font-semibold shrink-0 transition-colors"
                                    >
                                      {t.agent.prepareAssignBtn}
                                    </button>
                                  </div>
                                ) : (
                                  <p className="text-[11px] text-slate-400">{prop.reason}</p>
                                )}
                              </div>
                            ))}
                          </div>
                        </div>
                      )}

                      {/* Pending Mutation Confirmations */}
                      {msg.artifacts?.pendingConfirmations &&
                        msg.artifacts.pendingConfirmations.length > 0 && (
                          <div className="mt-3 space-y-2">
                            {msg.artifacts.pendingConfirmations.map((conf) => {
                              const status =
                                confirmationStates[conf.confirmationToken] || 'pending';
                              const errText = confirmationErrors[conf.confirmationToken];
                              return (
                                <div
                                  key={conf.confirmationToken}
                                  className="rounded-xl border border-red-500/35 bg-red-950/20 p-3 space-y-2 text-xs"
                                >
                                  <div className="font-semibold text-white">{conf.title}</div>
                                  <p className="text-[11px] text-slate-300">{conf.description}</p>
                                  {conf.items.length > 0 && (
                                    <ul className="space-y-1 text-[11px] text-slate-200">
                                      {conf.items.map((item) => (
                                        <li key={item.id} className="flex justify-between gap-2">
                                          <span className="font-medium truncate">{item.label}</span>
                                          <span className="text-slate-400 shrink-0">{item.detail}</span>
                                        </li>
                                      ))}
                                    </ul>
                                  )}
                                  {status === 'confirmed' ? (
                                    <div className="inline-flex items-center gap-1.5 text-emerald-300 font-semibold text-[11px]">
                                      <CheckCircle2 className="w-3.5 h-3.5" />
                                      <span>{t.agent.confirmedBadge}</span>
                                    </div>
                                  ) : status === 'cancelled' ? (
                                    <div className="text-slate-400 text-[11px]">
                                      {t.agent.cancelledBadge}
                                    </div>
                                  ) : (
                                    <div className="flex items-center gap-2 pt-1">
                                      <button
                                        type="button"
                                        disabled={status === 'confirming'}
                                        onClick={() =>
                                          void handleConfirmAction(conf.confirmationToken, false)
                                        }
                                        className="px-3 py-1.5 rounded-lg bg-red-600 hover:bg-red-500 disabled:opacity-50 text-white font-semibold transition-colors"
                                      >
                                        {status === 'confirming'
                                          ? t.agent.confirmingBtn
                                          : t.agent.confirmBtn}
                                      </button>
                                      <button
                                        type="button"
                                        disabled={status === 'confirming'}
                                        onClick={() =>
                                          void handleConfirmAction(conf.confirmationToken, true)
                                        }
                                        className="px-3 py-1.5 rounded-lg bg-white/[0.07] hover:bg-white/[0.12] border border-white/10 text-slate-200 transition-colors"
                                      >
                                        {t.agent.cancelBtn}
                                      </button>
                                    </div>
                                  )}
                                  {errText && (
                                    <div className="text-[11px] text-red-400">{errText}</div>
                                  )}
                                </div>
                              );
                            })}
                          </div>
                        )}

                      {/* Error notice + retry */}
                      {msg.error && (
                        <div className="mt-2.5 flex items-center justify-between gap-2 text-xs text-red-300 bg-red-500/10 px-2.5 py-1.5 rounded-lg border border-red-500/25">
                          <div className="flex items-center gap-1.5 min-w-0">
                            <AlertCircle className="w-3.5 h-3.5 shrink-0 text-red-400" />
                            <span className="truncate">{msg.error}</span>
                          </div>
                          <button
                            type="button"
                            onClick={() => handleRetryFromError(idx)}
                            className="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-red-600/25 hover:bg-red-600/40 text-white text-[11px] font-medium shrink-0"
                          >
                            <RotateCcw className="w-3 h-3" />
                            <span>{t.agent.retryMsg}</span>
                          </button>
                        </div>
                      )}

                      {/* Subtle Copy Action on Assistant Replies */}
                      {msg.role === 'assistant' && msg.text && !msg.error && (
                        <div className="mt-2.5 flex items-center justify-start">
                          <button
                            type="button"
                            onClick={() => handleCopyMessage(msg.id, msg.text)}
                            className="inline-flex items-center gap-1 text-[11px] text-slate-400 hover:text-slate-200 transition-colors"
                            aria-label={t.agent.copyMsg}
                          >
                            {copiedMsgId === msg.id ? (
                              <>
                                <Check className="w-3 h-3 text-emerald-400" />
                                <span className="text-emerald-400">{t.agent.copiedMsg}</span>
                              </>
                            ) : (
                              <>
                                <Copy className="w-3 h-3" />
                                <span>{t.agent.copyMsg}</span>
                              </>
                            )}
                          </button>
                        </div>
                      )}
                    </div>

                    {msg.role === 'user' && renderUserAvatar()}
                  </div>
                );
              })
            )}

            {/* Streaming / Thinking Live Indicator */}
            {loading && (
              <div className="flex items-start gap-2.5">
                {renderBotAvatar('sm')}
                <div className="orm-assistant-message flex-1 min-w-0 pt-0.5 text-sm leading-relaxed text-slate-200 space-y-2">
                  <div className="flex items-center gap-2 text-xs">
                    <RefreshCw className="w-3.5 h-3.5 animate-spin text-red-400 shrink-0" />
                    <span className="text-slate-300 font-medium">
                      {progressLabel || t.agent.thinking}
                    </span>
                  </div>

                  {liveSteps.length > 0 && (
                    <div className="space-y-1 pl-2 border-l border-white/10">
                      {liveSteps.map((st) => (
                        <div
                          key={st.id}
                          className="flex items-center gap-1.5 text-[11px] text-slate-300"
                        >
                          {st.status === 'done' ? (
                            <CheckCircle2 className="w-3 h-3 text-emerald-400 shrink-0" />
                          ) : st.status === 'error' ? (
                            <AlertCircle className="w-3 h-3 text-red-400 shrink-0" />
                          ) : (
                            <Clock className="w-3 h-3 text-red-400 animate-pulse shrink-0" />
                          )}
                          <span className="truncate">{st.label}</span>
                        </div>
                      ))}
                    </div>
                  )}

                  {streamingText && (
                    <div className="odak-agent-markdown text-[13px] sm:text-sm text-slate-100 pt-1 border-t border-white/[0.06]">
                      <ReactMarkdown remarkPlugins={[remarkGfm]} components={markdownComponents}>
                        {streamingText}
                      </ReactMarkdown>
                    </div>
                  )}
                </div>
              </div>
            )}
          </div>

          {/* Scroll-to-Bottom Round Floating Button */}
          {showScrollBottom && (
            <div className="absolute bottom-24 right-4 z-20">
              <button
                type="button"
                onClick={scrollToBottom}
                className="orm-scroll-bottom-btn w-9 h-9 rounded-full border border-white/20 text-slate-200 flex items-center justify-center shadow-xl hover:bg-red-600 hover:text-white hover:border-red-500/60 transition-colors"
                title="Aller au dernier message"
                aria-label="Aller au dernier message"
              >
                <ArrowDown className="w-4 h-4" />
              </button>
            </div>
          )}

          {/* Bottom Composer Area */}
          <div
            className={`px-3.5 pt-2.5 bg-[#0B0B0D]/95 border-t border-white/10 relative z-10 shrink-0 ${keyboardOffset > 0 ? 'pb-3' : 'pb-[max(12px,env(safe-area-inset-bottom))]'}`}
          >
            {(attachmentError || dictationError) && (
              <div className="mb-2 px-3 py-1.5 rounded-xl bg-red-500/10 border border-red-500/25 text-[11px] text-red-300 flex items-center justify-between gap-2">
                <span>{attachmentError || dictationError}</span>
                <button
                  type="button"
                  onClick={() => {
                    setAttachmentError(null);
                    setDictationError(null);
                  }}
                  className="text-red-300 hover:text-white"
                  aria-label={t.common.close}
                >
                  <X className="w-3.5 h-3.5" />
                </button>
              </div>
            )}

            {attachments.length > 0 && (
              <div className="flex flex-wrap gap-1.5 mb-2">
                {attachments.map((att) => (
                  <div
                    key={att.id}
                    className="flex items-center gap-1.5 px-2.5 py-1 rounded-xl bg-white/[0.06] border border-white/10 text-xs text-slate-200"
                  >
                    {att.kind === 'image' ? (
                      <ImageIcon className="w-3.5 h-3.5 text-red-400 shrink-0" />
                    ) : (
                      <FileText className="w-3.5 h-3.5 text-red-400 shrink-0" />
                    )}
                    <span className="truncate max-w-[130px]">{att.name}</span>
                    <button
                      type="button"
                      onClick={() =>
                        setAttachments((prev) => prev.filter((a) => a.id !== att.id))
                      }
                      className="text-slate-400 hover:text-red-400"
                      aria-label={t.agent.removeAttachment}
                    >
                      <X className="w-3 h-3" />
                    </button>
                  </div>
                ))}
              </div>
            )}

            <div className="orm-composer-shell rounded-2xl border border-white/12 px-2.5 py-2 flex items-end gap-1.5 focus-within:border-red-500/60 transition-colors">
              <input
                ref={fileInputRef}
                type="file"
                onChange={handleFileSelect}
                multiple
                accept="image/png,image/jpeg,image/webp,application/pdf,.csv,.txt,.json,.md"
                className="hidden"
              />
              <button
                type="button"
                onClick={() => fileInputRef.current?.click()}
                className="w-9 h-9 rounded-xl bg-white/[0.05] hover:bg-white/[0.1] text-slate-300 hover:text-white flex items-center justify-center transition-colors shrink-0"
                title={t.agent.attachFilesLabel}
                aria-label={t.agent.attachFilesLabel}
              >
                <Paperclip className="w-4 h-4" />
              </button>

              <textarea
                ref={inputRef}
                value={inputText}
                onChange={(e) => setInputText(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && !e.shiftKey) {
                    e.preventDefault();
                    void sendMessage();
                  }
                }}
                placeholder={
                  isRecordingDictation
                    ? t.agent.listening
                    : isTranscribingDictation
                    ? t.agent.transcribing
                    : t.agent.inputPlaceholder
                }
                rows={1}
                className="flex-1 bg-transparent text-slate-100 placeholder-slate-500 text-xs sm:text-sm py-2 px-1.5 resize-none focus:outline-none max-h-32 leading-relaxed"
              />

              {/* Voice Dictation Mic */}
              <button
                type="button"
                disabled={isTranscribingDictation || loading}
                onClick={() => void toggleDictation()}
                className={`w-9 h-9 rounded-xl flex items-center justify-center transition-colors shrink-0 ${
                  isRecordingDictation
                    ? 'bg-red-600 text-white animate-pulse'
                    : 'bg-white/[0.05] hover:bg-white/[0.1] text-slate-300 hover:text-white disabled:opacity-40'
                }`}
                title={isRecordingDictation ? t.agent.micStop : t.agent.micStart}
                aria-label={isRecordingDictation ? t.agent.micStop : t.agent.micStart}
              >
                {isRecordingDictation ? (
                  <Square className="w-3.5 h-3.5 fill-current" />
                ) : (
                  <Mic className="w-4 h-4" />
                )}
              </button>

              {loading ? (
                <button
                  type="button"
                  onClick={handleStopStreaming}
                  className="w-9 h-9 rounded-xl bg-red-600/20 hover:bg-red-600/35 border border-red-500/50 text-red-200 flex items-center justify-center transition-colors shrink-0"
                  title={t.agent.stopLabel}
                  aria-label={t.agent.stopLabel}
                >
                  <Square className="w-3.5 h-3.5 fill-current" />
                </button>
              ) : (
                <button
                  type="button"
                  onClick={() => void sendMessage()}
                  disabled={!inputText.trim() && attachments.length === 0}
                  className="w-9 h-9 rounded-xl bg-red-600 hover:bg-red-500 disabled:opacity-40 disabled:hover:bg-red-600 text-white flex items-center justify-center transition-colors shrink-0 shadow-md shadow-red-600/25"
                  title={t.agent.sendLabel}
                  aria-label={t.agent.sendLabel}
                >
                  <Send className="w-4 h-4" />
                </button>
              )}
            </div>
          </div>
        </>
      )}

      {/* Archive Sidebar */}
      <ChatArchiveSidebar
        isOpen={isArchiveOpen}
        conversations={conversations}
        activeId={activeConvId}
        onSelect={handleSelectConv}
        onNewChat={handleNewChat}
        onDelete={handleDeleteConv}
        onClose={() => setIsArchiveOpen(false)}
      />
    </div>
  );

  return (
    <>
      {/* PC / Tablet Floating Launcher with Brand Red + Dark Drop Shadow (hidden on phones) */}
      {!isOpen && (
        <aside
          aria-label="ORM AI Chat Launcher"
          className="fixed bottom-20 lg:bottom-6 right-6 z-40 hidden md:flex items-center justify-center pointer-events-auto"
        >
          <button
            type="button"
            onClick={onOpen}
            aria-label={t.agent.openLabel}
            className="group relative flex items-center justify-center p-2 rounded-full bg-transparent border-0 transition-all duration-300 hover:scale-105 active:scale-95 focus:outline-none cursor-pointer"
            style={{
              filter:
                'drop-shadow(0 14px 28px rgba(0,0,0,0.78)) drop-shadow(0 4px 14px rgba(220,38,38,0.34))',
            }}
          >
            {/* ORM Assistant avatar */}
            <img
              src="/chatbot.png"
              alt="ORM AI"
              className="w-14 h-14 object-contain select-none pointer-events-none drop-shadow-xl"
            />
          </button>
        </aside>
      )}

      {/* Unified Responsive Chat Container: Docked Side Panel on PC (lg:), Full-Height Mobile Drawer (< lg) */}
      {isOpen && (
        <aside
          aria-label={t.agent.title}
          className="fixed inset-0 z-50 h-dvh w-full lg:static lg:inset-auto lg:z-30 lg:h-full lg:w-[430px] xl:w-[470px] lg:shrink-0 lg:border-l lg:border-white/10 flex flex-col overflow-hidden"
        >
          {panelInner}
        </aside>
      )}
    </>
  );
};
