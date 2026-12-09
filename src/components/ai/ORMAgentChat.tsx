import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import {
  AlertTriangle,
  ArrowDown,
  ArrowUp,
  AudioWaveform,
  Calendar,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Clock,
  Copy,
  FileText,
  ListFilter,
  Loader2,
  Menu,
  Mic,
  MicOff,
  Pencil,
  Phone,
  PhoneOff,
  Plus,
  RotateCcw,
  ShieldCheck,
  Square,
  SquarePen,
  Users,
  X,
  XCircle,
} from 'lucide-react';
import {
  AgentArtifactsView,
  AgentAttachmentPayload,
  AgentConfirmResponse,
  AgentMakeupProposalView,
  AgentPendingConfirmation,
  AgentToolStep,
  AIClient,
} from '../../services/aiClient';
import { getAuthToken, isUnauthorizedError, notifySessionExpired } from '../../services/apiClient';
import {
  LIVE_INPUT_SAMPLE_RATE,
  LIVE_OUTPUT_SAMPLE_RATE,
  base64ToInt16,
  computeAudioLevel,
  downsampleFloat32To16kPcm16,
  int16ToBase64,
  pcm16ToFloat32,
} from '../../services/liveVoiceAudio';
import { SchoolSession } from '../../types';
import { useLanguage } from '../../i18n/LanguageContext';
import { AmbientField } from './AmbientField';
import { ChatArchiveSidebar } from './ChatArchiveSidebar';
import { VoiceCallState, VoiceModeView } from './VoiceModeView';
import {
  ArchivedConversation,
  ChatAttachmentView,
  ChatMessage,
  createEmptyConversation,
  deriveConversationTitle,
  loadActiveConversationId,
  loadArchivedConversations,
  saveActiveConversationId,
  saveArchivedConversations,
} from './chatArchive';

interface ConfirmationUiState {
  status: 'pending' | 'submitting' | 'confirmed' | 'cancelled' | 'error';
  feedback?: string;
}

interface ORMAgentChatProps {
  isOpen: boolean;
  onOpen: () => void;
  onClose: () => void;
  activeSession?: SchoolSession;
  onMutationsCommitted: (res: AgentConfirmResponse) => void;
}

type DictationLanguage = 'fr' | 'en' | 'ar';

const MAX_ATTACHMENTS = 4;
const MAX_BINARY_ATTACHMENT_BYTES = 4 * 1024 * 1024;
const MAX_TEXT_ATTACHMENT_BYTES = 512 * 1024;
const MAX_TOTAL_ATTACHMENT_BYTES = 6 * 1024 * 1024;

const BINARY_MIME_SET = new Set(['image/png', 'image/jpeg', 'image/webp', 'application/pdf']);
const TEXT_MIME_SET = new Set([
  'text/plain',
  'text/csv',
  'text/markdown',
  'application/json',
  'application/vnd.ms-excel',
]);

function inferMimeTypeFromFile(file: File): string {
  const raw = (file.type || '').split(';')[0].trim().toLowerCase();
  if (BINARY_MIME_SET.has(raw) || raw === 'text/plain' || raw === 'text/csv' || raw === 'text/markdown' || raw === 'application/json') {
    return raw;
  }
  const lowerName = (file.name || '').toLowerCase();
  if (lowerName.endsWith('.png')) return 'image/png';
  if (lowerName.endsWith('.jpg') || lowerName.endsWith('.jpeg')) return 'image/jpeg';
  if (lowerName.endsWith('.webp')) return 'image/webp';
  if (lowerName.endsWith('.pdf')) return 'application/pdf';
  if (lowerName.endsWith('.csv') || raw === 'application/vnd.ms-excel') return 'text/csv';
  if (lowerName.endsWith('.json')) return 'application/json';
  if (lowerName.endsWith('.md') || lowerName.endsWith('.markdown')) return 'text/markdown';
  if (lowerName.endsWith('.txt')) return 'text/plain';
  return raw;
}

function classifyAttachmentKind(mimeType: string): 'image' | 'pdf' | 'text' | null {
  if (mimeType === 'image/png' || mimeType === 'image/jpeg' || mimeType === 'image/webp') return 'image';
  if (mimeType === 'application/pdf') return 'pdf';
  if (TEXT_MIME_SET.has(mimeType)) return 'text';
  return null;
}

function formatFileSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function readFileAsBase64DataUrl(file: File): Promise<{ base64: string; dataUrl: string }> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onloadend = () => {
      const dataUrl = typeof reader.result === 'string' ? reader.result : '';
      const commaIdx = dataUrl.indexOf(',');
      if (commaIdx < 0) {
        reject(new Error('FILE_READ_FAILED'));
        return;
      }
      resolve({ base64: dataUrl.slice(commaIdx + 1), dataUrl });
    };
    reader.onerror = () => reject(new Error('FILE_READ_FAILED'));
    reader.readAsDataURL(file);
  });
}

function blobToBase64(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onloadend = () => {
      const result = typeof reader.result === 'string' ? reader.result : '';
      const commaIdx = result.indexOf(',');
      resolve(commaIdx >= 0 ? result.slice(commaIdx + 1) : result);
    };
    reader.onerror = () => reject(new Error('AUDIO_READ_FAILED'));
    reader.readAsDataURL(blob);
  });
}

/**
 * Pure cursor-preserving text splice helper used for non-overwriting voice dictation.
 */
export function spliceDictationAtCursor(
  prefix: string,
  spokenText: string,
  suffix: string
): { nextValue: string; caretPos: number } {
  const spoken = spokenText.trim();
  if (!spoken) {
    return { nextValue: `${prefix}${suffix}`, caretPos: prefix.length };
  }
  const needLeadSpace = prefix.length > 0 && !/[\s\n]$/.test(prefix);
  const needTrailSpace = suffix.length > 0 && !/^[\s\n.,!?;:)]/.test(suffix);
  const inserted = `${needLeadSpace ? ' ' : ''}${spoken}${needTrailSpace ? ' ' : ''}`;
  const nextValue = `${prefix}${inserted}${suffix}`;
  const caretPos = prefix.length + (needLeadSpace ? 1 : 0) + spoken.length;
  return { nextValue, caretPos };
}

function sanitizeSafeHref(raw?: string): string | null {
  if (!raw || typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (/^(https?:|mailto:)/i.test(trimmed)) return trimmed;
  return null;
}

function formatCallDuration(totalSeconds: number): string {
  const safe = Math.max(0, Math.floor(totalSeconds));
  const mins = Math.floor(safe / 60);
  const secs = safe % 60;
  return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
}

function toBcp47DictationTag(lang: DictationLanguage): string {
  if (lang === 'en') return 'en-US';
  if (lang === 'ar') return 'ar-SA';
  return 'fr-FR';
}

const AssistantMarkdown: React.FC<{ text: string }> = ({ text }) => {
  return (
    <div className="odak-agent-markdown text-[13.5px] leading-relaxed text-slate-100 break-words">
      <ReactMarkdown
        remarkPlugins={[remarkGfm]}
        urlTransform={(url) => sanitizeSafeHref(url) || ''}
        components={{
          h1: ({ children }) => (
            <h1 className="text-base font-bold text-white mt-3.5 first:mt-0 mb-1.5 tracking-tight">
              {children}
            </h1>
          ),
          h2: ({ children }) => (
            <h2 className="text-[14px] font-semibold text-white mt-3 first:mt-0 mb-1.5">
              {children}
            </h2>
          ),
          h3: ({ children }) => (
            <h3 className="text-[13px] font-semibold text-slate-100 mt-2.5 first:mt-0 mb-1">
              {children}
            </h3>
          ),
          h4: ({ children }) => (
            <h4 className="text-[12.5px] font-semibold text-slate-200 mt-2 first:mt-0 mb-1">
              {children}
            </h4>
          ),
          p: ({ children }) => (
            <p className="leading-relaxed break-words my-2 first:mt-0 last:mb-0">
              {children}
            </p>
          ),
          ul: ({ children }) => (
            <ul className="list-disc pl-4 space-y-1 my-2 marker:text-red-400">
              {children}
            </ul>
          ),
          ol: ({ children }) => (
            <ol className="list-decimal pl-4 space-y-1 my-2 marker:text-slate-400 marker:font-medium">
              {children}
            </ol>
          ),
          li: ({ children }) => (
            <li className="leading-relaxed pl-0.5 [&>p]:my-0.5">
              {children}
            </li>
          ),
          strong: ({ children }) => (
            <strong className="font-semibold text-white">{children}</strong>
          ),
          em: ({ children }) => (
            <em className="italic text-slate-100">{children}</em>
          ),
          blockquote: ({ children }) => (
            <blockquote className="border-l-2 border-red-500/50 pl-3 py-0.5 my-2 text-slate-300 italic bg-white/[0.03] rounded-r-md">
              {children}
            </blockquote>
          ),
          hr: () => <hr className="my-3.5 border-white/10" />,
          pre: ({ children }) => (
            <pre className="my-2.5 overflow-x-auto rounded-xl border border-white/10 bg-black/50 p-3 text-[11.5px] font-mono text-slate-200 leading-relaxed">
              {children}
            </pre>
          ),
          code: ({ className, children }) => (
            <code
              className={
                className
                  ? `${className} font-mono`
                  : 'px-1.5 py-0.5 rounded-md bg-white/10 border border-white/10 text-[11.5px] font-mono text-red-200 odak-agent-inline-code'
              }
            >
              {children}
            </code>
          ),
          table: ({ children }) => (
            <div className="my-2.5 w-full overflow-x-auto rounded-xl border border-white/12 bg-black/30 odak-agent-md-table-wrap">
              <table className="w-full text-left border-collapse text-[12px]">
                {children}
              </table>
            </div>
          ),
          thead: ({ children }) => (
            <thead className="bg-white/[0.06] border-b border-white/10 text-slate-100">
              {children}
            </thead>
          ),
          th: ({ children }) => (
            <th className="px-3 py-2 font-semibold whitespace-nowrap">
              {children}
            </th>
          ),
          td: ({ children }) => (
            <td className="px-3 py-2 border-t border-white/[0.07] text-slate-200 align-top">
              {children}
            </td>
          ),
          tr: ({ children }) => (
            <tr className="hover:bg-white/[0.03] transition-colors">
              {children}
            </tr>
          ),
          a: ({ href, children }) => {
            const safeHref = sanitizeSafeHref(href);
            if (!safeHref) return <span>{children}</span>;
            return (
              <a
                href={safeHref}
                target="_blank"
                rel="noopener noreferrer"
                className="text-red-300 underline decoration-red-400/50 underline-offset-2 hover:text-red-200"
              >
                {children}
              </a>
            );
          },
        }}
      >
        {text}
      </ReactMarkdown>
    </div>
  );
};

export const ORMAgentChat: React.FC<ORMAgentChatProps> = ({
  isOpen,
  onOpen,
  onClose,
  activeSession,
  onMutationsCommitted,
}) => {
  const { language, t } = useLanguage();

  // Persistent conversation archive state (multi-chat without deleting history)
  const [conversations, setConversations] = useState<ArchivedConversation[]>(() => {
    const stored = loadArchivedConversations();
    return stored;
  });
  const [activeConvId, setActiveConvId] = useState<string>(() => {
    const storedId = loadActiveConversationId();
    const stored = loadArchivedConversations();
    if (storedId && stored.some((c) => c.id === storedId)) return storedId;
    if (stored.length > 0) return stored[0].id;
    return createEmptyConversation().id;
  });
  const [messages, setMessages] = useState<ChatMessage[]>(() => {
    const stored = loadArchivedConversations();
    const storedId = loadActiveConversationId();
    const target = stored.find((c) => c.id === storedId) || stored[0];
    return target ? target.messages : [];
  });
  const [isArchiveOpen, setIsArchiveOpen] = useState(false);

  const [input, setInput] = useState('');
  const [attachments, setAttachments] = useState<ChatAttachmentView[]>([]);
  const [attachmentNotice, setAttachmentNotice] = useState<string | null>(null);
  const [isSending, setIsSending] = useState(false);
  const [liveSteps, setLiveSteps] = useState<AgentToolStep[]>([]);
  const [progressLabel, setProgressLabel] = useState<string>('');
  const [expandedSteps, setExpandedSteps] = useState<Record<string, boolean>>({});
  const [expandedRejections, setExpandedRejections] = useState<Record<string, boolean>>({});
  const [confirmStates, setConfirmStates] = useState<Record<string, ConfirmationUiState>>({});
  const [preparingRequestIds, setPreparingRequestIds] = useState<Record<string, boolean>>({});
  const [copiedMsgId, setCopiedMsgId] = useState<string | null>(null);
  const [editingMsgId, setEditingMsgId] = useState<string | null>(null);
  const [contextMenuMsgId, setContextMenuMsgId] = useState<string | null>(null);
  const [pressingUserMsgId, setPressingUserMsgId] = useState<string | null>(null);
  const [keyboardOffset, setKeyboardOffset] = useState(0);

  // Automatic focus on chat open (desktop / pointer: fine only)
  useEffect(() => {
    if (!isOpen) return;
    const isTouchDevice =
      typeof window !== 'undefined' &&
      (!window.matchMedia('(pointer: fine)').matches || window.innerWidth < 768);
    if (!isTouchDevice) {
      const timer = setTimeout(() => {
        textareaRef.current?.focus();
      }, 40);
      return () => clearTimeout(timer);
    }
  }, [isOpen]);

  // Global keyboard typing routing when chat is active and user is not in another input/editable element
  useEffect(() => {
    if (!isOpen) return;
    const isTouchDevice =
      typeof window !== 'undefined' &&
      (!window.matchMedia('(pointer: fine)').matches || window.innerWidth < 768);
    if (isTouchDevice) return;

    const handleGlobalKeyDown = (e: KeyboardEvent) => {
      const activeEl = document.activeElement;
      if (
        activeEl &&
        (activeEl.tagName === 'INPUT' ||
          activeEl.tagName === 'TEXTAREA' ||
          activeEl.tagName === 'SELECT' ||
          activeEl.hasAttribute('contenteditable'))
      ) {
        return;
      }

      if (
        e.ctrlKey ||
        e.metaKey ||
        e.altKey ||
        e.key === 'Tab' ||
        e.key === 'Escape' ||
        e.key === 'F5' ||
        e.key === 'F11' ||
        e.key === 'ArrowUp' ||
        e.key === 'ArrowDown' ||
        e.key === 'ArrowLeft' ||
        e.key === 'ArrowRight'
      ) {
        return;
      }

      if (e.key.length === 1 || e.key === 'Backspace') {
        const textarea = textareaRef.current;
        if (textarea && activeEl !== textarea) {
          textarea.focus();
          if (e.key.length === 1 && !e.repeat) {
            setInput((prev) => prev + e.key);
            e.preventDefault();
          }
        }
      }
    };

    window.addEventListener('keydown', handleGlobalKeyDown);
    return () => window.removeEventListener('keydown', handleGlobalKeyDown);
  }, [isOpen]);

  // Voice dictation state (cursor-anchored, multilingual FR / EN / AR)
  const [voiceState, setVoiceState] = useState<'idle' | 'recording' | 'transcribing'>('idle');
  const [voiceNotice, setVoiceNotice] = useState<string | null>(null);
  const [dictationLang, setDictationLang] = useState<DictationLanguage>(() =>
    language === 'en' ? 'en' : 'fr'
  );
  const mediaRecorderRef = useRef<MediaRecorder | null>(null);
  const mediaStreamRef = useRef<MediaStream | null>(null);
  const audioChunksRef = useRef<Blob[]>([]);
  const speechRecRef = useRef<any>(null);
  const dictationAnchorRef = useRef<{
    prefix: string;
    suffix: string;
    finalChunks: string[];
    active: boolean;
  } | null>(null);

  // Real-time voice call state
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

  const callWsRef = useRef<WebSocket | null>(null);
  const callTransportRef = useRef<'proxy' | 'ephemeral' | null>(null);
  const callFallbackTriedRef = useRef(false);
  const callWsOpenedRef = useRef(false);
  const callServerErrorRef = useRef<string | null>(null);
  const callInputCtxRef = useRef<AudioContext | null>(null);
  const callOutputCtxRef = useRef<AudioContext | null>(null);
  const callStreamRef = useRef<MediaStream | null>(null);
  const callProcessorRef = useRef<ScriptProcessorNode | null>(null);
  const callSourceNodeRef = useRef<MediaStreamAudioSourceNode | null>(null);
  const callZeroGainRef = useRef<GainNode | null>(null);
  const callActiveSourcesRef = useRef<Set<AudioBufferSourceNode>>(new Set());
  const callNextStartTimeRef = useRef(0);
  const callMutedRef = useRef(false);
  const callReadyRef = useRef(false);
  const callClosingRef = useRef(false);
  const callTimerRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const callHandshakeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const callUserTurnAccRef = useRef('');
  const callAssistantTurnAccRef = useRef('');
  const mountedRef = useRef(true);

  const abortRef = useRef<AbortController | null>(null);
  const submittingLockRef = useRef(false);
  const scrollContainerRef = useRef<HTMLDivElement | null>(null);
  const scrollEndRef = useRef<HTMLDivElement | null>(null);
  const isNearBottomRef = useRef(true);
  const forceScrollNextRef = useRef(false);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const longPressTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const touchOriginRef = useRef<{ x: number; y: number } | null>(null);
  const copyResetTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const [showScrollToBottom, setShowScrollToBottom] = useState(false);

  const hasRestoredBottomRef = useRef(false);
  const restoredConvIdRef = useRef<string | null>(null);
  const latestAssistantScrolledIdRef = useRef<string | null>(null);
  const messageElementsRef = useRef<Map<string, HTMLDivElement>>(new Map());

  const syncScrollState = useCallback(() => {
    const el = scrollContainerRef.current;
    if (!el || el.clientHeight <= 0) {
      isNearBottomRef.current = true;
      setShowScrollToBottom(false);
      return;
    }
    const distFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
    isNearBottomRef.current = distFromBottom < 90;
    const canScroll = el.scrollHeight > el.clientHeight + 8;
    setShowScrollToBottom(canScroll && distFromBottom > 120);
  }, []);

  // Controller A: Conversation Restoration (Trigger: Initial load, async hydration, reopening, or switching conversation)
  // Executes synchronously via useLayoutEffect before paint so the user lands directly at the end with zero visible jump.
  useLayoutEffect(() => {
    if (!isOpen) {
      hasRestoredBottomRef.current = false;
      restoredConvIdRef.current = null;
      setShowScrollToBottom(false);
      return;
    }
    if (callState !== 'idle') return;

    if (restoredConvIdRef.current !== activeConvId) {
      hasRestoredBottomRef.current = false;
    }

    if (messages.length === 0) {
      latestAssistantScrolledIdRef.current = null;
      setShowScrollToBottom(false);
      return;
    }

    if (!hasRestoredBottomRef.current) {
      const el = scrollContainerRef.current;
      if (el) {
        el.scrollTop = el.scrollHeight;
        hasRestoredBottomRef.current = true;
        restoredConvIdRef.current = activeConvId;
        forceScrollNextRef.current = false;
        latestAssistantScrolledIdRef.current = messages[messages.length - 1]?.id ?? null;
        syncScrollState();
      }
    }
  }, [isOpen, activeConvId, callState, messages, syncScrollState]);

  // Controller B: New Messages (User submit scrolls once; newly generated assistant reply anchors cleanly to its start)
  useEffect(() => {
    if (!isOpen || messages.length === 0) return;
    const lastMsg = messages[messages.length - 1];
    if (
      lastMsg &&
      lastMsg.role === 'user' &&
      forceScrollNextRef.current
    ) {
      forceScrollNextRef.current = false;
      const el = scrollContainerRef.current;
      if (el) {
        el.scrollTo({ top: el.scrollHeight, behavior: 'smooth' });
        syncScrollState();
      }
      return;
    }
    if (
      lastMsg &&
      lastMsg.role === 'assistant' &&
      latestAssistantScrolledIdRef.current !== lastMsg.id
    ) {
      if (hasRestoredBottomRef.current) {
        latestAssistantScrolledIdRef.current = lastMsg.id;
        const raf = requestAnimationFrame(() => {
          const el = messageElementsRef.current.get(lastMsg.id);
          if (el) {
            el.scrollIntoView({ behavior: 'smooth', block: 'start' });
          }
          syncScrollState();
        });
        return () => cancelAnimationFrame(raf);
      } else {
        latestAssistantScrolledIdRef.current = lastMsg.id;
      }
    }
    const rafSync = requestAnimationFrame(syncScrollState);
    return () => cancelAnimationFrame(rafSync);
  }, [messages, isOpen, isSending, syncScrollState]);

  // Keep dictation default aligned when UI language flips while idle
  useEffect(() => {
    if (voiceState === 'idle') {
      setDictationLang((cur) => (cur === 'ar' ? 'ar' : language === 'en' ? 'en' : 'fr'));
    }
  }, [language, voiceState]);

  // Sync current conversation into archived conversations & persist safely
  useEffect(() => {
    setConversations((prev) => {
      if (messages.length === 0) {
        const existsNonEmpty = prev.find((c) => c.id === activeConvId);
        if (!existsNonEmpty) return prev;
      }
      const now = Date.now();
      const idx = prev.findIndex((c) => c.id === activeConvId);
      const nextTitle = deriveConversationTitle(messages, t.agent.newChatTitle);
      let updated: ArchivedConversation[];
      if (idx >= 0) {
        updated = prev.map((c, i) =>
          i === idx
            ? {
                ...c,
                title: c.title || nextTitle,
                sessionId: activeSession?.id || c.sessionId,
                updatedAt: now,
                messages,
              }
            : c
        );
      } else if (messages.length > 0) {
        updated = [
          {
            id: activeConvId,
            title: nextTitle,
            sessionId: activeSession?.id,
            createdAt: messages[0]?.createdAt || now,
            updatedAt: now,
            messages,
          },
          ...prev,
        ];
      } else {
        updated = prev;
      }
      saveArchivedConversations(updated);
      return updated;
    });
    saveActiveConversationId(activeConvId);
  }, [messages, activeConvId, activeSession?.id, t.agent.newChatTitle]);

  // VisualViewport keyboard awareness for mobile full-screen drawer
  useEffect(() => {
    if (!isOpen || typeof window === 'undefined' || !window.visualViewport) {
      setKeyboardOffset(0);
      return;
    }
    const vv = window.visualViewport;
    const syncViewport = () => {
      if (window.innerWidth >= 1024) {
        setKeyboardOffset(0);
        return;
      }
      const diff = Math.max(0, window.innerHeight - vv.height - vv.offsetTop);
      setKeyboardOffset(diff > 40 ? diff : 0);
    };
    syncViewport();
    vv.addEventListener('resize', syncViewport);
    vv.addEventListener('scroll', syncViewport);
    return () => {
      vv.removeEventListener('resize', syncViewport);
      vv.removeEventListener('scroll', syncViewport);
    };
  }, [isOpen]);

  const stopQueuedOutputAudio = useCallback(() => {
    for (const src of callActiveSourcesRef.current) {
      try {
        src.onended = null;
        src.stop();
      } catch {
        /* ignore already-stopped source */
      }
    }
    callActiveSourcesRef.current.clear();
    callNextStartTimeRef.current = 0;
    if (mountedRef.current) {
      setCallOutputLevel(0);
    }
  }, []);

  const flushCallTurnToHistory = useCallback(() => {
    const userText = callUserTurnAccRef.current.trim();
    const assistantText = callAssistantTurnAccRef.current.trim();
    callUserTurnAccRef.current = '';
    callAssistantTurnAccRef.current = '';
    if (!userText && !assistantText) return;
    if (!mountedRef.current) return;
    const now = Date.now();
    const appended: ChatMessage[] = [];
    if (userText) {
      appended.push({
        id: `cu-${now.toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
        role: 'user',
        text: userText,
        createdAt: now,
      });
    }
    if (assistantText) {
      appended.push({
        id: `ca-${(now + 1).toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
        role: 'assistant',
        text: assistantText,
        createdAt: now + 1,
      });
    }
    forceScrollNextRef.current = true;
    setMessages((prev) => [...prev, ...appended]);
  }, []);

  const teardownCallResources = useCallback(
    (opts?: { sendHangup?: boolean; keepErrorState?: boolean }) => {
      callClosingRef.current = true;
      flushCallTurnToHistory();

      if (callHandshakeTimerRef.current) {
        clearTimeout(callHandshakeTimerRef.current);
        callHandshakeTimerRef.current = null;
      }
      if (callTimerRef.current) {
        clearInterval(callTimerRef.current);
        callTimerRef.current = null;
      }

      stopQueuedOutputAudio();

      if (callProcessorRef.current) {
        try {
          callProcessorRef.current.onaudioprocess = null;
          callProcessorRef.current.disconnect();
        } catch {
          /* ignore */
        }
        callProcessorRef.current = null;
      }
      if (callSourceNodeRef.current) {
        try {
          callSourceNodeRef.current.disconnect();
        } catch {
          /* ignore */
        }
        callSourceNodeRef.current = null;
      }
      if (callZeroGainRef.current) {
        try {
          callZeroGainRef.current.disconnect();
        } catch {
          /* ignore */
        }
        callZeroGainRef.current = null;
      }
      if (callStreamRef.current) {
        callStreamRef.current.getTracks().forEach((track) => {
          try {
            track.stop();
          } catch {
            /* ignore */
          }
        });
        callStreamRef.current = null;
      }
      if (callInputCtxRef.current) {
        try {
          void callInputCtxRef.current.close();
        } catch {
          /* ignore */
        }
        callInputCtxRef.current = null;
      }
      if (callOutputCtxRef.current) {
        try {
          void callOutputCtxRef.current.close();
        } catch {
          /* ignore */
        }
        callOutputCtxRef.current = null;
      }

      const ws = callWsRef.current;
      const prevTransport = callTransportRef.current;
      callWsRef.current = null;
      callTransportRef.current = null;
      if (ws) {
        try {
          ws.onopen = null;
          ws.onmessage = null;
          ws.onerror = null;
          ws.onclose = null;
          if (opts?.sendHangup !== false && prevTransport === 'proxy' && ws.readyState === WebSocket.OPEN) {
            ws.send(JSON.stringify({ type: 'hangup' }));
          }
          if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) {
            ws.close(1000, 'Call ended');
          }
        } catch {
          /* ignore */
        }
      }

      callReadyRef.current = false;
      callMutedRef.current = false;
      callWsOpenedRef.current = false;
      if (mountedRef.current) {
        setCallMicLevel(0);
        setCallOutputLevel(0);
        setCallMuted(false);
        setCallActiveTool(null);
        if (!opts?.keepErrorState) {
          setCallState('idle');
          setCallError(null);
          setCallUserCaption('');
          setCallAssistantCaption('');
        }
      }
    },
    [flushCallTurnToHistory, stopQueuedOutputAudio]
  );

  const handleClosePanel = useCallback(() => {
    if (callWsRef.current || callStreamRef.current || callState !== 'idle') {
      teardownCallResources({ sendHangup: true });
    }
    setIsArchiveOpen(false);
    onClose();
  }, [callState, onClose, teardownCallResources]);



  // Auto-resize composer textarea cleanly
  useEffect(() => {
    const el = textareaRef.current;
    if (!el || !el.style) return;
    el.style.height = 'auto';
    const next = Math.min(Math.max(el.scrollHeight || 40, 40), 136);
    el.style.height = `${next}px`;
  }, [input, isOpen, attachments.length]);

  useEffect(() => {
    if (!isOpen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        if (isArchiveOpen) {
          setIsArchiveOpen(false);
          return;
        }
        if (contextMenuMsgId) {
          setContextMenuMsgId(null);
          return;
        }
        handleClosePanel();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [isOpen, isArchiveOpen, handleClosePanel, contextMenuMsgId]);

  const stopRecordingCleanup = useCallback(() => {
    if (mediaStreamRef.current) {
      mediaStreamRef.current.getTracks().forEach((track) => track.stop());
      mediaStreamRef.current = null;
    }
    mediaRecorderRef.current = null;
    audioChunksRef.current = [];
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      stopRecordingCleanup();
      teardownCallResources({ sendHangup: true, keepErrorState: true });
      if (longPressTimerRef.current) clearTimeout(longPressTimerRef.current);
      if (copyResetTimerRef.current) clearTimeout(copyResetTimerRef.current);
      try {
        speechRecRef.current?.stop?.();
      } catch {
        /* ignore */
      }
      abortRef.current?.abort();
    };
  }, [stopRecordingCleanup, teardownCallResources]);

  const clearLongPress = useCallback(() => {
    if (longPressTimerRef.current) {
      clearTimeout(longPressTimerRef.current);
      longPressTimerRef.current = null;
    }
    touchOriginRef.current = null;
    setPressingUserMsgId(null);
  }, []);

  const handleCopyMessage = useCallback(async (msgId: string, text: string) => {
    try {
      if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(text);
      }
    } catch {
      /* ignore clipboard denial */
    }
    setCopiedMsgId(msgId);
    setContextMenuMsgId(null);
    if (copyResetTimerRef.current) clearTimeout(copyResetTimerRef.current);
    copyResetTimerRef.current = setTimeout(() => {
      setCopiedMsgId((cur) => (cur === msgId ? null : cur));
    }, 2000);
  }, []);

  // File attachment selector & strict client validation
  const handleFilesSelected = useCallback(
    async (fileList: FileList | null) => {
      if (!fileList || fileList.length === 0) return;
      setAttachmentNotice(null);

      const incoming = Array.from(fileList);
      if (attachments.length + incoming.length > MAX_ATTACHMENTS) {
        setAttachmentNotice(t.agent.maxAttachmentsError);
        return;
      }

      let runningBytes = attachments.reduce((sum, a) => sum + a.sizeBytes, 0);
      const nextItems: ChatAttachmentView[] = [];

      for (const file of incoming) {
        const mime = inferMimeTypeFromFile(file);
        const kind = classifyAttachmentKind(mime);
        if (!kind) {
          setAttachmentNotice(t.agent.unsupportedAttachment);
          return;
        }
        const limit = kind === 'text' ? MAX_TEXT_ATTACHMENT_BYTES : MAX_BINARY_ATTACHMENT_BYTES;
        if (file.size <= 0 || file.size > limit) {
          setAttachmentNotice(t.agent.attachmentTooLarge);
          return;
        }
        runningBytes += file.size;
        if (runningBytes > MAX_TOTAL_ATTACHMENT_BYTES) {
          setAttachmentNotice(t.agent.attachmentTooLarge);
          return;
        }
        try {
          const { base64, dataUrl } = await readFileAsBase64DataUrl(file);
          nextItems.push({
            id: `att-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
            name: file.name || 'file',
            mimeType: mime,
            sizeBytes: file.size,
            kind,
            base64,
            dataUrl: kind === 'image' ? dataUrl : undefined,
          });
        } catch {
          setAttachmentNotice(t.agent.unsupportedAttachment);
          return;
        }
      }

      setAttachments((prev) => [...prev, ...nextItems].slice(0, MAX_ATTACHMENTS));
    },
    [attachments, t.agent.attachmentTooLarge, t.agent.maxAttachmentsError, t.agent.unsupportedAttachment]
  );

  const handleRemoveAttachment = useCallback((id: string) => {
    setAttachments((prev) => prev.filter((a) => a.id !== id));
    setAttachmentNotice(null);
  }, []);

  const sendMessage = useCallback(
    async (
      rawText?: string,
      opts?: {
        baseMessages?: ChatMessage[];
        skipAppendUser?: boolean;
        explicitAttachments?: ChatAttachmentView[];
      }
    ) => {
      const trimmed = (rawText ?? input).trim();
      const outgoingAttachments =
        opts?.explicitAttachments ?? (rawText === undefined ? attachments : []);

      if ((!trimmed && outgoingAttachments.length === 0) || isSending || submittingLockRef.current) {
        return;
      }
      submittingLockRef.current = true;

      const usingComposerInput = rawText === undefined;
      if (usingComposerInput) {
        setInput('');
        setAttachments([]);
      }
      setAttachmentNotice(null);
      setVoiceNotice(null);
      setContextMenuMsgId(null);

      // Stop active dictation cleanly without clearing anything
      if (voiceState === 'recording') {
        dictationAnchorRef.current = null;
        try {
          speechRecRef.current?.stop?.();
        } catch {
          /* ignore */
        }
        if (mediaRecorderRef.current && mediaRecorderRef.current.state !== 'inactive') {
          try {
            mediaRecorderRef.current.onstop = null;
            mediaRecorderRef.current.stop();
          } catch {
            /* ignore */
          }
        }
        stopRecordingCleanup();
        setVoiceState('idle');
      }

      let workingBase = opts?.baseMessages ?? messages;
      if (usingComposerInput && editingMsgId) {
        const editIdx = messages.findIndex((m) => m.id === editingMsgId);
        if (editIdx >= 0) {
          workingBase = messages.slice(0, editIdx);
        }
        setEditingMsgId(null);
      }

      const historyMessages = opts?.skipAppendUser ? workingBase.slice(0, -1) : workingBase;
      const historySnapshot = historyMessages
        .filter((m) => !m.error && m.text.trim())
        .slice(-12)
        .map((m) => ({ role: m.role, text: m.text }));

      forceScrollNextRef.current = true;
      isNearBottomRef.current = true;

      if (opts?.skipAppendUser) {
        setMessages(workingBase);
      } else {
        const userMsg: ChatMessage = {
          id: `u-${Date.now().toString(36)}`,
          role: 'user',
          text: trimmed,
          attachments: outgoingAttachments.length > 0 ? outgoingAttachments : undefined,
          createdAt: Date.now(),
        };
        setMessages([...workingBase, userMsg]);
      }

      setLiveSteps([]);
      setProgressLabel('');
      setIsSending(true);

      const controller = new AbortController();
      abortRef.current = controller;

      const apiAttachments: AgentAttachmentPayload[] | undefined =
        outgoingAttachments.length > 0
          ? outgoingAttachments
              .filter((a) => Boolean(a.base64))
              .map((a) => ({
                name: a.name,
                mimeType: a.mimeType,
                data: a.base64!,
              }))
          : undefined;

      try {
        const result = await AIClient.streamAgentChat(
          {
            message: trimmed,
            history: historySnapshot,
            activeSessionId: activeSession?.id,
            language,
            attachments: apiAttachments && apiAttachments.length > 0 ? apiAttachments : undefined,
            signal: controller.signal,
          },
          (ev) => {
            if (ev.type === 'progress') {
              setProgressLabel(ev.label);
            } else if (ev.type === 'step') {
              setLiveSteps((prev) => {
                const idx = prev.findIndex((s) => s.id === ev.step.id);
                if (idx >= 0) {
                  const copy = [...prev];
                  copy[idx] = ev.step;
                  return copy;
                }
                return [...prev, ev.step];
              });
            }
          }
        );

        const assistantMsg: ChatMessage = {
          id: `a-${Date.now().toString(36)}`,
          role: 'assistant',
          text: result.text,
          steps: result.toolSteps,
          artifacts: result.artifacts,
          createdAt: Date.now(),
        };
        setMessages((prev) => [...prev, assistantMsg]);
      } catch (err: any) {
        if (err?.name === 'AbortError') return;
        const msgText =
          err?.message === 'UNAUTHORIZED'
            ? t.requests.matchExpired
            : err?.serverMessage || t.agent.errorGeneric;
        setMessages((prev) => [
          ...prev,
          {
            id: `e-${Date.now().toString(36)}`,
            role: 'assistant',
            text: msgText,
            error: err?.message || 'AGENT_FAILED',
            createdAt: Date.now(),
          },
        ]);
      } finally {
        submittingLockRef.current = false;
        setIsSending(false);
        setLiveSteps([]);
        setProgressLabel('');
        abortRef.current = null;
      }
    },
    [input, attachments, isSending, voiceState, messages, editingMsgId, activeSession?.id, language, t]
  );

  const handleRetryMessage = useCallback(
    (assistantMsgId: string) => {
      if (isSending) return;
      const idx = messages.findIndex((m) => m.id === assistantMsgId);
      if (idx < 0) return;
      let userIdx = -1;
      for (let i = idx - 1; i >= 0; i--) {
        if (messages[i].role === 'user') {
          userIdx = i;
          break;
        }
      }
      if (userIdx < 0) return;
      const targetUser = messages[userIdx];
      const baseMessages = messages.slice(0, userIdx + 1);
      void sendMessage(targetUser.text, {
        baseMessages,
        skipAppendUser: true,
        explicitAttachments: targetUser.attachments,
      });
    },
    [isSending, messages, sendMessage]
  );

  const handleStartEditMessage = useCallback((msg: ChatMessage) => {
    setContextMenuMsgId(null);
    setEditingMsgId(msg.id);
    setInput(msg.text);
    setTimeout(() => {
      textareaRef.current?.focus();
    }, 30);
  }, []);

  // Starts a new conversation WITHOUT deleting or mutating prior archived conversations or ORM session
  const handleStartNewChat = useCallback(() => {
    abortRef.current?.abort();
    submittingLockRef.current = false;
    clearLongPress();
    const fresh = createEmptyConversation(activeSession?.id);
    setActiveConvId(fresh.id);
    setMessages([]);
    setAttachments([]);
    setAttachmentNotice(null);
    setLiveSteps([]);
    setProgressLabel('');
    setConfirmStates({});
    setVoiceNotice(null);
    setEditingMsgId(null);
    setContextMenuMsgId(null);
    setIsSending(false);
    setIsArchiveOpen(false);
  }, [activeSession?.id, clearLongPress]);

  const handleSelectConversation = useCallback(
    (convId: string) => {
      if (convId === activeConvId) return;
      const target = conversations.find((c) => c.id === convId);
      if (!target) return;
      abortRef.current?.abort();
      submittingLockRef.current = false;
      clearLongPress();
      setActiveConvId(target.id);
      setMessages(target.messages);
      setAttachments([]);
      setAttachmentNotice(null);
      setLiveSteps([]);
      setProgressLabel('');
      setEditingMsgId(null);
      setContextMenuMsgId(null);
      setIsSending(false);
      isNearBottomRef.current = true;
      forceScrollNextRef.current = true;
    },
    [activeConvId, conversations, clearLongPress]
  );

  const handleDeleteConversation = useCallback(
    (convId: string) => {
      setConversations((prev) => {
        const filtered = prev.filter((c) => c.id !== convId);
        saveArchivedConversations(filtered);
        if (convId === activeConvId) {
          const next = filtered[0] || createEmptyConversation(activeSession?.id);
          setActiveConvId(next.id);
          setMessages(next.messages);
          saveActiveConversationId(next.id);
        }
        return filtered;
      });
    },
    [activeConvId, activeSession?.id]
  );

  const handleConfirmAction = async (token: string, cancel: boolean) => {
    const cur = confirmStates[token];
    if (cur && (cur.status === 'submitting' || cur.status === 'confirmed' || cur.status === 'cancelled')) {
      return;
    }
    setConfirmStates((prev) => ({ ...prev, [token]: { status: 'submitting' } }));
    try {
      const res = await AIClient.confirmAgentAction(token, cancel);
      if (cancel || res.cancelled) {
        setConfirmStates((prev) => ({
          ...prev,
          [token]: { status: 'cancelled', feedback: res.message },
        }));
      } else if (res.ok) {
        setConfirmStates((prev) => ({
          ...prev,
          [token]: { status: 'confirmed', feedback: res.message },
        }));
        onMutationsCommitted(res);
      } else {
        setConfirmStates((prev) => ({
          ...prev,
          [token]: { status: 'error', feedback: res.message },
        }));
      }
    } catch (err: any) {
      setConfirmStates((prev) => ({
        ...prev,
        [token]: { status: 'error', feedback: err?.serverMessage || t.agent.errorGeneric },
      }));
    }
  };

  const handlePrepareAssignment = async (
    msgId: string,
    items: Array<{ requestId: string; lessonId?: string; slotId?: string; scheduledDate?: string }>
  ) => {
    if (items.length === 0) return;
    const key = items.length === 1 ? items[0].requestId : `bulk:${msgId}`;
    setPreparingRequestIds((prev) => ({ ...prev, [key]: true }));
    try {
      const res = await AIClient.prepareAgentAssignment(items, activeSession?.id, language);
      setMessages((prev) =>
        prev.map((m) => {
          if (m.id !== msgId) return m;
          const existing = m.artifacts?.pendingConfirmations || [];
          return {
            ...m,
            artifacts: {
              ...m.artifacts,
              pendingConfirmations: [...existing, res.confirmation],
            },
          };
        })
      );
    } catch (err: any) {
      setVoiceNotice(err?.serverMessage || t.agent.errorGeneric);
    } finally {
      setPreparingRequestIds((prev) => ({ ...prev, [key]: false }));
    }
  };

  // Capture current textarea cursor split so dictation NEVER erases or overwrites existing text
  const captureCursorAnchor = useCallback(() => {
    const el = textareaRef.current;
    const current = input;
    const start = el && typeof el.selectionStart === 'number' ? el.selectionStart : current.length;
    const end = el && typeof el.selectionEnd === 'number' ? el.selectionEnd : current.length;
    const safeStart = Math.max(0, Math.min(start, current.length));
    const safeEnd = Math.max(safeStart, Math.min(end, current.length));
    dictationAnchorRef.current = {
      prefix: current.slice(0, safeStart),
      suffix: current.slice(safeEnd),
      finalChunks: [],
      active: true,
    };
  }, [input]);

  const startMediaRecorderDictation = useCallback(
    async (langForTranscribe: DictationLanguage) => {
      if (
        typeof navigator === 'undefined' ||
        !navigator.mediaDevices?.getUserMedia ||
        typeof MediaRecorder === 'undefined'
      ) {
        setVoiceNotice(t.agent.voiceUnsupported);
        setVoiceState('idle');
        return;
      }
      captureCursorAnchor();
      try {
        const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
        mediaStreamRef.current = stream;
        audioChunksRef.current = [];
        const preferredTypes = ['audio/webm;codecs=opus', 'audio/webm', 'audio/mp4', 'audio/ogg'];
        const chosenMime = preferredTypes.find((type) => {
          try {
            return MediaRecorder.isTypeSupported(type);
          } catch {
            return false;
          }
        });
        const recorder = chosenMime
          ? new MediaRecorder(stream, { mimeType: chosenMime })
          : new MediaRecorder(stream);
        mediaRecorderRef.current = recorder;

        recorder.ondataavailable = (ev) => {
          if (ev.data && ev.data.size > 0) {
            audioChunksRef.current.push(ev.data);
          }
        };

        recorder.onstop = async () => {
          const mimeType = recorder.mimeType || chosenMime || 'audio/webm';
          const chunks = [...audioChunksRef.current];
          stopRecordingCleanup();
          if (chunks.length === 0) {
            setVoiceState('idle');
            dictationAnchorRef.current = null;
            return;
          }
          setVoiceState('transcribing');
          try {
            const blob = new Blob(chunks, { type: mimeType });
            const base64 = await blobToBase64(blob);
            const resp = await AIClient.transcribeAgentAudio(base64, mimeType, langForTranscribe);
            if (resp.transcript) {
              const anchor = dictationAnchorRef.current;
              if (anchor) {
                const { nextValue } = spliceDictationAtCursor(
                  anchor.prefix,
                  resp.transcript,
                  anchor.suffix
                );
                setInput(nextValue);
              } else {
                setInput((prev) =>
                  spliceDictationAtCursor(prev, resp.transcript, '').nextValue
                );
              }
              textareaRef.current?.focus();
            }
            setVoiceNotice(null);
          } catch (err: any) {
            setVoiceNotice(err?.serverMessage || t.agent.voiceUnsupported);
          } finally {
            dictationAnchorRef.current = null;
            setVoiceState('idle');
          }
        };

        recorder.start();
        setVoiceState('recording');
      } catch (err: any) {
        stopRecordingCleanup();
        dictationAnchorRef.current = null;
        if (err?.name === 'NotAllowedError' || err?.name === 'PermissionDeniedError') {
          setVoiceNotice(t.agent.micPermissionDenied);
        } else {
          setVoiceNotice(t.agent.voiceUnsupported);
        }
        setVoiceState('idle');
      }
    },
    [captureCursorAnchor, stopRecordingCleanup, t.agent.micPermissionDenied, t.agent.voiceUnsupported]
  );

  const startLiveSpeechDictation = useCallback(
    (langToUse: DictationLanguage) => {
      const SpeechRec =
        typeof window !== 'undefined'
          ? (window as any).SpeechRecognition || (window as any).webkitSpeechRecognition
          : undefined;

      if (!SpeechRec) {
        void startMediaRecorderDictation(langToUse);
        return;
      }

      captureCursorAnchor();

      try {
        const recognition = new SpeechRec();
        recognition.lang = toBcp47DictationTag(langToUse);
        recognition.continuous = true;
        recognition.interimResults = true;
        recognition.maxAlternatives = 1;
        speechRecRef.current = recognition;
        setVoiceState('recording');
        setVoiceNotice(null);

        recognition.onresult = (event: any) => {
          const anchor = dictationAnchorRef.current;
          if (!anchor || !anchor.active) return;

          const finals: string[] = [];
          const interims: string[] = [];
          const results = event?.results || [];
          for (let i = 0; i < results.length; i++) {
            const res = results[i];
            const txt = String(res?.[0]?.transcript || '').trim();
            if (!txt) continue;
            if (res.isFinal) finals.push(txt);
            else interims.push(txt);
          }
          anchor.finalChunks = finals;
          const combinedSpoken = [...finals, ...interims].join(' ').trim();
          const { nextValue, caretPos } = spliceDictationAtCursor(
            anchor.prefix,
            combinedSpoken,
            anchor.suffix
          );
          setInput(nextValue);
          if (textareaRef.current && typeof textareaRef.current.setSelectionRange === 'function') {
            requestAnimationFrame(() => {
              try {
                textareaRef.current?.setSelectionRange(caretPos, caretPos);
              } catch {
                /* ignore selection denial */
              }
            });
          }
        };

        recognition.onerror = (ev: any) => {
          const code = ev?.error;
          if (code === 'not-allowed' || code === 'service-not-allowed') {
            dictationAnchorRef.current = null;
            speechRecRef.current = null;
            setVoiceNotice(t.agent.micPermissionDenied);
            setVoiceState('idle');
            return;
          }
          // If live SpeechRecognition fails on browser/webview, fall back smoothly to MediaRecorder
          if (code === 'audio-capture' || code === 'network' || code === 'language-not-supported') {
            try {
              recognition.stop();
            } catch {
              /* ignore */
            }
            speechRecRef.current = null;
            void startMediaRecorderDictation(langToUse);
          }
        };

        recognition.onend = () => {
          speechRecRef.current = null;
          dictationAnchorRef.current = null;
          if (mountedRef.current) {
            setVoiceState((cur) => (cur === 'recording' ? 'idle' : cur));
          }
        };

        recognition.start();
      } catch {
        speechRecRef.current = null;
        void startMediaRecorderDictation(langToUse);
      }
    },
    [captureCursorAnchor, startMediaRecorderDictation, t.agent.micPermissionDenied]
  );

  const handleToggleVoice = async () => {
    setVoiceNotice(null);
    if (voiceState === 'transcribing') return;

    if (voiceState === 'recording') {
      if (dictationAnchorRef.current) {
        dictationAnchorRef.current.active = false;
      }
      if (speechRecRef.current) {
        try {
          speechRecRef.current.stop();
        } catch {
          /* ignore */
        }
        speechRecRef.current = null;
        dictationAnchorRef.current = null;
        setVoiceState('idle');
        textareaRef.current?.focus();
        return;
      }
      if (mediaRecorderRef.current && mediaRecorderRef.current.state !== 'inactive') {
        mediaRecorderRef.current.stop();
      }
      return;
    }

    startLiveSpeechDictation(dictationLang);
  };

  const handleSwitchDictationLang = (nextLang: DictationLanguage) => {
    setDictationLang(nextLang);
    if (voiceState === 'recording' && speechRecRef.current) {
      try {
        speechRecRef.current.onend = null;
        speechRecRef.current.stop();
      } catch {
        /* ignore */
      }
      speechRecRef.current = null;
      startLiveSpeechDictation(nextLang);
    }
  };

  const handleToggleCallMute = () => {
    if (
      callState === 'idle' ||
      callState === 'connecting' ||
      callState === 'reconnecting' ||
      callState === 'closing' ||
      callState === 'error'
    ) {
      return;
    }
    const nextMuted = !callMutedRef.current;
    callMutedRef.current = nextMuted;
    setCallMuted(nextMuted);
    if (nextMuted) {
      setCallMicLevel(0);
    }
    setCallState((cur) => {
      if (cur === 'speaking') return cur;
      return nextMuted ? 'muted' : 'listening';
    });
  };

  const handleEndVoiceCall = (reasonNotice?: string) => {
    if (callState !== 'idle' && callState !== 'error') {
      setCallState('closing');
    }
    teardownCallResources({ sendHangup: true });
    if (reasonNotice) {
      setVoiceNotice(reasonNotice);
    }
  };

  const playIncomingPcmChunk = (b64Audio: string) => {
    const outCtx = callOutputCtxRef.current;
    if (!outCtx || !b64Audio) return;
    if (outCtx.state === 'suspended') {
      void outCtx.resume().catch(() => {});
    }
    const int16 = base64ToInt16(b64Audio);
    if (int16.length === 0) return;
    const float32 = pcm16ToFloat32(int16);
    setCallOutputLevel(computeAudioLevel(float32));

    const buf = outCtx.createBuffer(1, float32.length, LIVE_OUTPUT_SAMPLE_RATE);
    buf.getChannelData(0).set(float32);

    const now = outCtx.currentTime;
    if (callNextStartTimeRef.current < now) {
      callNextStartTimeRef.current = now;
    }
    const srcNode = outCtx.createBufferSource();
    srcNode.buffer = buf;
    srcNode.connect(outCtx.destination);
    callActiveSourcesRef.current.add(srcNode);
    srcNode.onended = () => {
      callActiveSourcesRef.current.delete(srcNode);
      if (callActiveSourcesRef.current.size === 0 && mountedRef.current && !callClosingRef.current) {
        setCallOutputLevel(0);
        setCallState((cur) =>
          cur === 'speaking' ? (callMutedRef.current ? 'muted' : 'listening') : cur
        );
      }
    };
    srcNode.start(callNextStartTimeRef.current);
    callNextStartTimeRef.current += buf.duration;
    setCallState('speaking');
  };

  const markVoiceCallReady = () => {
    if (callHandshakeTimerRef.current) {
      clearTimeout(callHandshakeTimerRef.current);
      callHandshakeTimerRef.current = null;
    }
    callReadyRef.current = true;
    void callInputCtxRef.current?.resume?.().catch(() => {});
    void callOutputCtxRef.current?.resume?.().catch(() => {});
    setCallState('listening');
    if (callTimerRef.current) clearInterval(callTimerRef.current);
    callTimerRef.current = setInterval(() => {
      if (mountedRef.current && !callClosingRef.current) {
        setCallElapsedSec((s) => s + 1);
      }
    }, 1000);
  };

  const parseWsFrameJson = async (raw: unknown): Promise<any | null> => {
    try {
      if (typeof raw === 'string') {
        return JSON.parse(raw);
      }
      if (typeof Blob !== 'undefined' && raw instanceof Blob) {
        const txt = await raw.text();
        return JSON.parse(txt);
      }
      if (raw instanceof ArrayBuffer) {
        const txt = new TextDecoder().decode(raw);
        return JSON.parse(txt);
      }
    } catch {
      return null;
    }
    return null;
  };

  const connectEphemeralFallback = async () => {
    if (callClosingRef.current || !mountedRef.current) return;
    setCallState('reconnecting');
    try {
      const tok = await AIClient.getLiveVoiceToken(activeSession?.id, language);
      if (callClosingRef.current || !mountedRef.current) return;
      if (!tok?.wsUrl) {
        throw new Error('LIVE_UNAVAILABLE');
      }

      const directWs = new WebSocket(tok.wsUrl);
      callTransportRef.current = 'ephemeral';
      callWsRef.current = directWs;
      callWsOpenedRef.current = false;

      directWs.onopen = () => {
        if (callClosingRef.current || !mountedRef.current) return;
        callWsOpenedRef.current = true;
        const wireModel = tok.model.startsWith('models/') ? tok.model : `models/${tok.model}`;
        directWs.send(JSON.stringify({ setup: { model: wireModel } }));
      };

      directWs.onmessage = (event) => {
        void (async () => {
          if (callClosingRef.current || !mountedRef.current) return;
          const msg = await parseWsFrameJson(event.data);
          if (!msg) return;

          if (msg.error) {
            teardownCallResources({ sendHangup: false, keepErrorState: true });
            setCallError(t.agent.callConnectionError);
            setCallState('error');
            return;
          }

          if (msg.setupComplete && !callReadyRef.current) {
            markVoiceCallReady();
          }

          const sc = msg.serverContent;
          if (sc?.inputTranscription?.text) {
            if (callAssistantTurnAccRef.current.trim()) {
              flushCallTurnToHistory();
              setCallAssistantCaption('');
            }
            callUserTurnAccRef.current += sc.inputTranscription.text;
            setCallUserCaption(callUserTurnAccRef.current.trim());
          }
          if (sc?.outputTranscription?.text) {
            callAssistantTurnAccRef.current += sc.outputTranscription.text;
            setCallAssistantCaption(callAssistantTurnAccRef.current.trim());
          }
          if (Array.isArray(sc?.modelTurn?.parts)) {
            for (const part of sc.modelTurn.parts) {
              if (part?.inlineData?.data) {
                playIncomingPcmChunk(String(part.inlineData.data));
              }
            }
          }
          if (sc?.interrupted) {
            stopQueuedOutputAudio();
            flushCallTurnToHistory();
            setCallAssistantCaption('');
            setCallState(callMutedRef.current ? 'muted' : 'listening');
          }
          if (sc?.turnComplete) {
            flushCallTurnToHistory();
            if (callActiveSourcesRef.current.size === 0) {
              setCallState(callMutedRef.current ? 'muted' : 'listening');
            }
          }
          if (sc?.interactionStatus) {
            const st = String(sc.interactionStatus);
            if (st === 'IN_PROGRESS') {
              setCallState((cur) => (cur === 'speaking' ? cur : 'thinking'));
            } else if (callActiveSourcesRef.current.size === 0) {
              setCallState((cur) => (cur === 'thinking' ? (callMutedRef.current ? 'muted' : 'listening') : cur));
            }
          }

          const calls = msg.toolCall?.functionCalls;
          if (Array.isArray(calls) && calls.length > 0) {
            setCallState((cur) => (cur === 'speaking' ? cur : 'thinking'));
            for (const call of calls) {
              const toolName = String(call?.name || '');
              setCallActiveTool({ label: toolName, status: 'running' });
              void AIClient.runLiveVoiceTool({
                toolName,
                args: (call?.args as Record<string, unknown>) || {},
                activeSessionId: activeSession?.id,
                language,
              })
                .then((toolRes) => {
                  if (callClosingRef.current || !mountedRef.current) return;
                  setCallActiveTool({
                    label: toolRes.label || toolName,
                    status: toolRes.ok ? 'done' : 'error',
                  });
                  if (directWs.readyState === WebSocket.OPEN) {
                    directWs.send(
                      JSON.stringify({
                        toolResponse: {
                          functionResponses: [
                            {
                              id: call.id,
                              name: toolName,
                              response: {
                                ok: toolRes.ok,
                                summary: toolRes.summary,
                                ...(toolRes.error ? { error: toolRes.error } : {}),
                                ...(toolRes.data !== undefined ? { data: toolRes.data } : {}),
                              },
                              scheduling: 'WHEN_IDLE',
                            },
                          ],
                        },
                      })
                    );
                  }
                })
                .catch(() => {
                  if (callClosingRef.current || !mountedRef.current) return;
                  setCallActiveTool({ label: toolName, status: 'error' });
                  if (directWs.readyState === WebSocket.OPEN) {
                    directWs.send(
                      JSON.stringify({
                        toolResponse: {
                          functionResponses: [
                            {
                              id: call.id,
                              name: toolName,
                              response: {
                                ok: false,
                                error: 'TOOL_ERROR',
                                summary: 'Tool lookup failed.',
                              },
                              scheduling: 'WHEN_IDLE',
                            },
                          ],
                        },
                      })
                    );
                  }
                });
            }
          }
        })();
      };

      directWs.onerror = () => {
        if (callClosingRef.current || !mountedRef.current || callWsRef.current !== directWs) return;
        teardownCallResources({ sendHangup: false, keepErrorState: true });
        setCallError(t.agent.callConnectionError);
        setCallState('error');
      };

      directWs.onclose = (ev) => {
        if (callClosingRef.current || !mountedRef.current || callWsRef.current !== directWs) return;
        if (!callReadyRef.current || (ev?.code && ev.code !== 1000 && ev.code !== 1001)) {
          teardownCallResources({ sendHangup: false, keepErrorState: true });
          setCallError(t.agent.callConnectionError);
          setCallState('error');
        } else {
          teardownCallResources({ sendHangup: false });
          setVoiceNotice(t.agent.callEndedNotice);
        }
      };
    } catch (err: any) {
      if (callClosingRef.current || !mountedRef.current) return;
      teardownCallResources({ sendHangup: false, keepErrorState: true });
      if (isUnauthorizedError(err)) {
        notifySessionExpired();
        setCallError(t.requests.matchExpired);
      } else {
        setCallError(err?.serverMessage || t.agent.callConnectionError);
      }
      setCallState('error');
    }
  };

  const handleStartVoiceCall = async () => {
    if (
      callState === 'connecting' ||
      callState === 'reconnecting' ||
      callState === 'closing' ||
      callState === 'listening' ||
      callState === 'speaking' ||
      callState === 'thinking' ||
      callState === 'muted'
    ) {
      return;
    }

    setVoiceNotice(null);
    setCallError(null);

    if (voiceState === 'recording') {
      try {
        speechRecRef.current?.stop?.();
      } catch {
        /* ignore */
      }
      if (mediaRecorderRef.current && mediaRecorderRef.current.state !== 'inactive') {
        try {
          mediaRecorderRef.current.stop();
        } catch {
          /* ignore */
        }
      }
      stopRecordingCleanup();
      dictationAnchorRef.current = null;
      setVoiceState('idle');
    }

    const AudioCtx =
      typeof window !== 'undefined'
        ? window.AudioContext || (window as any).webkitAudioContext
        : undefined;

    if (
      typeof navigator === 'undefined' ||
      !navigator.mediaDevices?.getUserMedia ||
      !AudioCtx ||
      typeof WebSocket === 'undefined'
    ) {
      setCallError(t.agent.voiceUnsupported);
      setCallState('error');
      return;
    }

    let inputCtx: AudioContext;
    let outputCtx: AudioContext;
    try {
      try {
        inputCtx = new AudioCtx({ sampleRate: LIVE_INPUT_SAMPLE_RATE });
      } catch {
        inputCtx = new AudioCtx();
      }
      try {
        outputCtx = new AudioCtx({ sampleRate: LIVE_OUTPUT_SAMPLE_RATE });
      } catch {
        outputCtx = new AudioCtx();
      }
      void inputCtx.resume().catch(() => {});
      void outputCtx.resume().catch(() => {});
    } catch {
      setCallError(t.agent.voiceUnsupported);
      setCallState('error');
      return;
    }

    callClosingRef.current = false;
    callReadyRef.current = false;
    callMutedRef.current = false;
    callWsOpenedRef.current = false;
    callServerErrorRef.current = null;
    callFallbackTriedRef.current = false;
    callTransportRef.current = null;
    callUserTurnAccRef.current = '';
    callAssistantTurnAccRef.current = '';
    callNextStartTimeRef.current = 0;
    callInputCtxRef.current = inputCtx;
    callOutputCtxRef.current = outputCtx;

    setCallMuted(false);
    setCallElapsedSec(0);
    setCallUserCaption('');
    setCallAssistantCaption('');
    setCallActiveTool(null);
    setCallState('connecting');

    let stream: MediaStream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({
        audio: {
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: true,
          channelCount: 1,
        },
      });
    } catch (err: any) {
      teardownCallResources({ sendHangup: false, keepErrorState: true });
      const denied = err?.name === 'NotAllowedError' || err?.name === 'PermissionDeniedError';
      setCallError(denied ? t.agent.micPermissionDenied : t.agent.voiceUnsupported);
      setCallState('error');
      return;
    }

    if (callClosingRef.current || !mountedRef.current) {
      stream.getTracks().forEach((tr) => tr.stop());
      return;
    }
    callStreamRef.current = stream;

    try {
      const source = inputCtx.createMediaStreamSource(stream);
      const processor = inputCtx.createScriptProcessor(2048, 1, 1);
      const zeroGain = inputCtx.createGain();
      zeroGain.gain.value = 0;
      source.connect(processor);
      processor.connect(zeroGain);
      zeroGain.connect(inputCtx.destination);
      callSourceNodeRef.current = source;
      callProcessorRef.current = processor;
      callZeroGainRef.current = zeroGain;

      const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
      const wsUrl = `${proto}//${window.location.host}/api/ai/agent/live`;
      const ws = new WebSocket(wsUrl);
      callTransportRef.current = 'proxy';
      callWsRef.current = ws;

      processor.onaudioprocess = (ev: AudioProcessingEvent) => {
        const activeWs = callWsRef.current;
        if (
          callClosingRef.current ||
          !callReadyRef.current ||
          callMutedRef.current ||
          !activeWs ||
          activeWs.readyState !== WebSocket.OPEN
        ) {
          if (mountedRef.current && callMutedRef.current) setCallMicLevel(0);
          return;
        }
        const raw = ev.inputBuffer.getChannelData(0);
        const level = computeAudioLevel(raw);
        if (mountedRef.current) setCallMicLevel(level);
        const pcm16 = downsampleFloat32To16kPcm16(
          raw,
          inputCtx.sampleRate || LIVE_INPUT_SAMPLE_RATE
        );
        const b64 = int16ToBase64(pcm16);
        try {
          if (callTransportRef.current === 'ephemeral') {
            activeWs.send(
              JSON.stringify({
                realtimeInput: { audio: { data: b64, mimeType: 'audio/pcm;rate=16000' } },
              })
            );
          } else {
            activeWs.send(JSON.stringify({ type: 'audio', data: b64 }));
          }
        } catch {
          /* ignore send on closing socket */
        }
      };

      ws.onopen = () => {
        if (callClosingRef.current) return;
        callWsOpenedRef.current = true;
        ws.send(
          JSON.stringify({
            type: 'start',
            token: getAuthToken() || undefined,
            activeSessionId: activeSession?.id,
            language,
          })
        );
      };

      ws.onmessage = (event) => {
        if (callClosingRef.current || !mountedRef.current) return;
        let msg: any;
        try {
          msg = JSON.parse(String(event.data || '{}'));
        } catch {
          return;
        }

        if (msg.type === 'ready') {
          markVoiceCallReady();
          return;
        }

        if (msg.type === 'status') {
          if (msg.status === 'IN_PROGRESS') {
            setCallState((cur) => (cur === 'speaking' ? cur : 'thinking'));
          } else if (msg.status === 'IDLE' && callActiveSourcesRef.current.size === 0) {
            setCallState((cur) =>
              cur === 'thinking' ? (callMutedRef.current ? 'muted' : 'listening') : cur
            );
          }
          return;
        }

        if (msg.type === 'audio' && typeof msg.data === 'string' && msg.data) {
          playIncomingPcmChunk(msg.data);
          return;
        }

        if (msg.type === 'interrupted') {
          stopQueuedOutputAudio();
          flushCallTurnToHistory();
          setCallAssistantCaption('');
          setCallState(callMutedRef.current ? 'muted' : 'listening');
          return;
        }

        if (msg.type === 'inputTranscript' && typeof msg.text === 'string') {
          if (callAssistantTurnAccRef.current.trim()) {
            flushCallTurnToHistory();
            setCallAssistantCaption('');
          }
          callUserTurnAccRef.current += msg.text;
          setCallUserCaption(callUserTurnAccRef.current.trim());
          return;
        }

        if (msg.type === 'outputTranscript' && typeof msg.text === 'string') {
          callAssistantTurnAccRef.current += msg.text;
          setCallAssistantCaption(callAssistantTurnAccRef.current.trim());
          return;
        }

        if (msg.type === 'tool') {
          setCallActiveTool({
            label: String(msg.label || msg.name || ''),
            status: msg.status === 'done' ? 'done' : msg.status === 'error' ? 'error' : 'running',
          });
          if (msg.status === 'running') {
            setCallState((cur) => (cur === 'speaking' ? cur : 'thinking'));
          }
          return;
        }

        if (msg.type === 'turnComplete') {
          flushCallTurnToHistory();
          if (callActiveSourcesRef.current.size === 0) {
            setCallState(callMutedRef.current ? 'muted' : 'listening');
          }
          return;
        }

        if (msg.type === 'ended') {
          teardownCallResources({ sendHangup: false });
          setVoiceNotice(t.agent.callEndedNotice);
          return;
        }

        if (msg.type === 'error') {
          callServerErrorRef.current = String(msg.code || 'LIVE_ERROR');
          teardownCallResources({ sendHangup: false, keepErrorState: true });
          if (msg.code === 'UNAUTHORIZED') {
            notifySessionExpired();
          }
          const errText =
            msg.code === 'UNAUTHORIZED'
              ? t.requests.matchExpired
              : msg.message || t.agent.callConnectionError;
          setCallError(errText);
          setCallState('error');
        }
      };

      const triggerProxyFailureOrFallback = () => {
        if (callClosingRef.current || !mountedRef.current || callWsRef.current !== ws) return;
        if (callHandshakeTimerRef.current) {
          clearTimeout(callHandshakeTimerRef.current);
          callHandshakeTimerRef.current = null;
        }
        // If server never rejected via JSON error and WS proxy never became ready (e.g. serverless or stalled upgrade),
        // seamlessly switch to single-use constrained ephemeral token WebSocket.
        if (!callReadyRef.current && !callServerErrorRef.current && !callFallbackTriedRef.current) {
          callFallbackTriedRef.current = true;
          try {
            ws.onopen = null;
            ws.onmessage = null;
            ws.onerror = null;
            ws.onclose = null;
            if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) {
              ws.close(1000, 'Switching transport');
            }
          } catch {
            /* ignore */
          }
          void connectEphemeralFallback();
          return;
        }

        if (!callReadyRef.current) {
          teardownCallResources({ sendHangup: false, keepErrorState: true });
          setCallError((prev) => prev || t.agent.callConnectionError);
          setCallState('error');
        } else {
          teardownCallResources({ sendHangup: false });
        }
      };

      if (callHandshakeTimerRef.current) {
        clearTimeout(callHandshakeTimerRef.current);
      }
      callHandshakeTimerRef.current = setTimeout(() => {
        triggerProxyFailureOrFallback();
      }, 9500);

      ws.onerror = () => {
        triggerProxyFailureOrFallback();
      };

      ws.onclose = () => {
        triggerProxyFailureOrFallback();
      };
    } catch {
      teardownCallResources({ sendHangup: false, keepErrorState: true });
      setCallError(t.agent.callConnectionError);
      setCallState('error');
    }
  };

  const renderProposalCard = (msgId: string, prop: AgentMakeupProposalView) => {
    const statusStyles: Record<AgentMakeupProposalView['status'], { cls: string; label: string }> = {
      Suitable: {
        cls: 'bg-emerald-500/15 text-emerald-300 border-emerald-500/30',
        label: t.agent.statusSuitable,
      },
      'Needs review': {
        cls: 'bg-amber-500/15 text-amber-300 border-amber-500/30',
        label: t.agent.statusNeedsReview,
      },
      'No suitable session found': {
        cls: 'bg-red-500/15 text-red-300 border-red-500/30',
        label: t.agent.statusNoSuitable,
      },
      'Student message unclear': {
        cls: 'bg-white/10 text-neutral-300 border-white/20',
        label: t.agent.statusUnclear,
      },
    };
    const badge = statusStyles[prop.status];
    const rejKey = `${msgId}:${prop.requestId}`;
    const showRej = Boolean(expandedRejections[rejKey]);
    const rec = prop.bestCandidate;
    const isPrepBusy = Boolean(preparingRequestIds[prop.requestId]);

    return (
      <div
        key={prop.requestId}
        className="rounded-xl border border-white/12 bg-white/[0.04] p-3 space-y-2 text-xs"
      >
        <div className="flex items-start justify-between gap-2">
          <div className="min-w-0">
            <div className="font-semibold text-white truncate">{prop.studentName}</div>
            <div className="text-[11px] text-slate-400">
              {prop.level} · {prop.originalGroup || '—'}
              {prop.resolvedGroup && prop.resolvedGroup !== prop.originalGroup
                ? ` → ${prop.resolvedGroup}`
                : ''}
            </div>
          </div>
          <span className={`shrink-0 px-2 py-0.5 rounded-full border text-[10px] font-semibold ${badge.cls}`}>
            {badge.label}
          </span>
        </div>

        <div className="rounded-lg bg-black/35 border border-white/10 px-2.5 py-1.5 text-[11px] text-slate-300 space-y-0.5">
          <div>
            <span className="text-slate-400">{t.agent.quotedMsg}</span> « {prop.originalStudentMessage || '—'} »
          </div>
          <div className="text-slate-400">
            <span className="text-slate-500">{t.agent.missedDate}</span> {prop.missedLesson}
            {prop.extractedConstraints.missedDates.length > 0
              ? ` (${prop.extractedConstraints.missedDates.join(', ')})`
              : ''}
          </div>
          {prop.extractedConstraints.hardRequirements.length > 0 && (
            <div className="text-amber-300">
              {prop.extractedConstraints.hardRequirements.join(' · ')}
            </div>
          )}
        </div>

        <div className="text-[11px] text-slate-300 leading-snug">{prop.conflictVerification.summary}</div>

        {rec && (
          <div className="rounded-lg border border-emerald-500/25 bg-emerald-500/10 p-2.5 space-y-1.5">
            <div className="flex items-center justify-between gap-2">
              <span className="text-[11px] font-semibold text-emerald-300">{t.agent.recommended}</span>
              <span className="text-[10px] text-emerald-200">
                {rec.date} · {rec.startTime}-{rec.endTime}
              </span>
            </div>
            <div className="text-[11px] text-white font-medium">
              {rec.groupName} ({rec.level}) — {rec.teacherName}
            </div>
            <div className="text-[11px] text-slate-300">{rec.lessonTitle}</div>
            <div className="flex items-center justify-between gap-2 pt-1">
              <span className="text-[10px] text-slate-400">{rec.capacityLabel}</span>
              {prop.status === 'Suitable' && (
                <button
                  type="button"
                  disabled={isPrepBusy}
                  onClick={() =>
                    handlePrepareAssignment(msgId, [
                      {
                        requestId: prop.requestId,
                        lessonId: rec.sourceType === 'planning' ? rec.lessonId : undefined,
                        slotId: rec.sourceType === 'slot' ? rec.slotId : undefined,
                        scheduledDate: rec.date,
                      },
                    ])
                  }
                  className="px-2.5 py-1 rounded-lg bg-emerald-600 hover:bg-emerald-500 text-white text-[11px] font-semibold disabled:opacity-50 transition-colors min-h-[32px]"
                >
                  {isPrepBusy ? t.agent.confirmingBtn : t.agent.prepareAssignBtn}
                </button>
              )}
            </div>
          </div>
        )}

        {prop.alternatives.length > 0 && (
          <div className="text-[11px] text-slate-400">
            <span className="font-medium text-slate-300">
              {t.agent.alternatives.replace('{count}', String(prop.alternatives.length))}:{' '}
            </span>
            {prop.alternatives
              .slice(0, 2)
              .map((a) => `${a.groupName} ${a.date} ${a.startTime}`)
              .join(' · ')}
          </div>
        )}

        {prop.rejectedSummary.length > 0 && (
          <div>
            <button
              type="button"
              onClick={() =>
                setExpandedRejections((prev) => ({ ...prev, [rejKey]: !showRej }))
              }
              className="inline-flex items-center gap-1 text-[11px] text-slate-400 hover:text-white"
            >
              {showRej ? <ChevronDown className="w-3.5 h-3.5" /> : <ChevronRight className="w-3.5 h-3.5" />}
              {t.agent.rejections.replace('{count}', String(prop.rejectedSummary.length))}
            </button>
            {showRej && (
              <ul className="mt-1.5 space-y-1 pl-3 border-l border-white/10 text-[11px] text-slate-400">
                {prop.rejectedSummary.map((rej, idx) => (
                  <li key={idx}>{rej}</li>
                ))}
              </ul>
            )}
          </div>
        )}
      </div>
    );
  };

  const renderConfirmationCard = (conf: AgentPendingConfirmation) => {
    const ui = confirmStates[conf.confirmationToken] || { status: 'pending' };
    return (
      <div
        key={conf.confirmationToken}
        className="rounded-xl border border-amber-500/35 bg-amber-500/10 p-3 space-y-2.5 text-xs"
      >
        <div className="flex items-start justify-between gap-2">
          <div className="flex items-center gap-1.5 font-semibold text-amber-200">
            <ShieldCheck className="w-4 h-4 shrink-0 text-amber-400" />
            <span>{conf.title}</span>
          </div>
          {ui.status === 'confirmed' && (
            <span className="px-2 py-0.5 rounded-full bg-emerald-500/20 text-emerald-300 text-[10px] font-semibold">
              {t.agent.confirmedBadge}
            </span>
          )}
          {ui.status === 'cancelled' && (
            <span className="px-2 py-0.5 rounded-full bg-white/10 text-slate-300 text-[10px] font-semibold">
              {t.agent.cancelledBadge}
            </span>
          )}
        </div>
        <p className="text-[11px] text-slate-300">{conf.description}</p>

        {conf.warnings.length > 0 && (
          <div className="rounded-lg bg-red-500/15 border border-red-500/30 px-2.5 py-1.5 text-[11px] text-red-200 space-y-0.5">
            {conf.warnings.map((w, i) => (
              <div key={i} className="flex items-start gap-1.5">
                <AlertTriangle className="w-3.5 h-3.5 shrink-0 mt-0.5" />
                <span>{w}</span>
              </div>
            ))}
          </div>
        )}

        <ul className="space-y-1 max-h-36 overflow-y-auto pr-1">
          {conf.items.map((item) => (
            <li
              key={item.id}
              className="rounded-lg bg-black/30 border border-white/10 px-2.5 py-1.5 flex flex-col gap-0.5"
            >
              <span className="font-medium text-white text-[11px]">{item.label}</span>
              <span className="text-[11px] text-slate-400">{item.detail}</span>
            </li>
          ))}
        </ul>

        {ui.feedback && (
          <div
            className={`text-[11px] font-medium ${
              ui.status === 'confirmed'
                ? 'text-emerald-300'
                : ui.status === 'error'
                ? 'text-red-300'
                : 'text-slate-300'
            }`}
          >
            {ui.feedback}
          </div>
        )}

        {(ui.status === 'pending' || ui.status === 'submitting' || ui.status === 'error') && (
          <div className="flex items-center justify-end gap-2 pt-1">
            <button
              type="button"
              disabled={ui.status === 'submitting'}
              onClick={() => handleConfirmAction(conf.confirmationToken, true)}
              className="px-3 py-1.5 rounded-lg border border-white/15 bg-white/5 hover:bg-white/10 text-slate-200 text-xs font-medium disabled:opacity-50 min-h-[36px]"
            >
              {t.agent.cancelBtn}
            </button>
            <button
              type="button"
              disabled={ui.status === 'submitting'}
              onClick={() => handleConfirmAction(conf.confirmationToken, false)}
              className="px-3 py-1.5 rounded-lg bg-red-600 hover:bg-red-500 text-white text-xs font-semibold inline-flex items-center gap-1.5 disabled:opacity-50 min-h-[36px]"
            >
              {ui.status === 'submitting' ? (
                <>
                  <Loader2 className="w-3.5 h-3.5 animate-spin" />
                  {t.agent.confirmingBtn}
                </>
              ) : (
                <>
                  <Check className="w-3.5 h-3.5" />
                  {t.agent.confirmBtn}
                </>
              )}
            </button>
          </div>
        )}
      </div>
    );
  };

  const renderArtifacts = (msgId: string, artifacts?: AgentArtifactsView) => {
    if (!artifacts) return null;
    const suitableAssignables = (artifacts.proposals || []).filter(
      (p) => p.status === 'Suitable' && p.bestCandidate
    );
    const bulkPrepKey = `bulk:${msgId}`;
    const isBulkBusy = Boolean(preparingRequestIds[bulkPrepKey]);

    return (
      <div className="mt-3 space-y-2.5">
        {artifacts.report && (
          <div className="rounded-xl border border-white/12 bg-white/[0.04] p-3 space-y-2">
            <div className="flex items-center justify-between gap-2">
              <span className="text-xs font-semibold text-white">{artifacts.report.title}</span>
              <span className="text-[10px] px-2 py-0.5 rounded-md bg-white/10 text-slate-300 font-mono">
                {artifacts.report.sessionCode}
              </span>
            </div>
            <div className="grid grid-cols-2 gap-1.5">
              {artifacts.report.metrics.map((m, idx) => (
                <div key={idx} className="rounded-lg bg-black/35 border border-white/10 px-2.5 py-1.5">
                  <div className="text-[10px] text-slate-400 truncate">{m.label}</div>
                  <div className="text-xs font-semibold text-white truncate">{String(m.value)}</div>
                </div>
              ))}
            </div>
          </div>
        )}

        {artifacts.planningResults && artifacts.planningResults.length > 0 && (
          <div className="rounded-xl border border-white/12 bg-white/[0.04] p-3 space-y-2">
            <div className="text-xs font-semibold text-white flex items-center gap-1.5">
              <Calendar className="w-3.5 h-3.5 text-red-400" />
              {t.agent.planningResultsTitle.replace('{count}', String(artifacts.planningResults.length))}
            </div>
            <div className="space-y-1.5 max-h-52 overflow-y-auto pr-1">
              {artifacts.planningResults.map((l) => (
                <div
                  key={l.id}
                  className="rounded-lg bg-black/35 border border-white/10 px-2.5 py-1.5 text-[11px] flex flex-col gap-0.5"
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-semibold text-white">{l.groupName} ({l.level})</span>
                    <span className="text-slate-300 font-mono text-[10px]">
                      {l.date} {l.startTime}-{l.endTime}
                    </span>
                  </div>
                  <div className="text-slate-400 flex items-center justify-between gap-2">
                    <span className="truncate">{l.lessonTitle}</span>
                    <span className="shrink-0 text-slate-300">{l.teacherName}</span>
                  </div>
                </div>
              ))}
            </div>
          </div>
        )}

        {artifacts.proposals && artifacts.proposals.length > 0 && (
          <div className="space-y-2">
            <div className="flex items-center justify-between gap-2 flex-wrap">
              <span className="text-xs font-semibold text-white flex items-center gap-1.5">
                <Users className="w-3.5 h-3.5 text-red-400" />
                {t.agent.proposalsTitle.replace('{count}', String(artifacts.proposals.length))}
              </span>
              {suitableAssignables.length > 1 && (
                <button
                  type="button"
                  disabled={isBulkBusy}
                  onClick={() =>
                    handlePrepareAssignment(
                      msgId,
                      suitableAssignables.map((p) => ({
                        requestId: p.requestId,
                        lessonId: p.bestCandidate!.sourceType === 'planning' ? p.bestCandidate!.lessonId : undefined,
                        slotId: p.bestCandidate!.sourceType === 'slot' ? p.bestCandidate!.slotId : undefined,
                        scheduledDate: p.bestCandidate!.date,
                      }))
                    )
                  }
                  className="px-2.5 py-1 rounded-lg bg-emerald-600 hover:bg-emerald-500 text-white text-[11px] font-semibold disabled:opacity-50"
                >
                  {isBulkBusy
                    ? t.agent.confirmingBtn
                    : t.agent.prepareAllSuitableBtn.replace('{count}', String(suitableAssignables.length))}
                </button>
              )}
            </div>
            {artifacts.bulkSummary && (
              <div className="text-[11px] text-slate-400">
                {t.agent.bulkCounts
                  .replace('{suitable}', String(artifacts.bulkSummary.suitable))
                  .replace('{review}', String(artifacts.bulkSummary.needsReview))
                  .replace('{none}', String(artifacts.bulkSummary.noSuitable))
                  .replace('{unclear}', String(artifacts.bulkSummary.unclear))}
              </div>
            )}
            <div className="space-y-2">
              {artifacts.proposals.map((prop) => renderProposalCard(msgId, prop))}
            </div>
          </div>
        )}

        {artifacts.pendingConfirmations &&
          artifacts.pendingConfirmations.map((conf) => renderConfirmationCard(conf))}
      </div>
    );
  };

  const isCallViewActive = callState !== 'idle';
  const hasComposerPayload = input.trim().length > 0 || attachments.length > 0;

  const welcomeSuggestions = useMemo(
    () => [
      t.agent.promptCheckPlanning,
      t.agent.promptFindMakeup,
      t.agent.promptPendingRequests,
      t.agent.promptSummarizeToday,
    ],
    [
      t.agent.promptCheckPlanning,
      t.agent.promptFindMakeup,
      t.agent.promptPendingRequests,
      t.agent.promptSummarizeToday,
    ]
  );

  const panelInner = (
    <div className="relative flex-1 min-h-0 flex flex-col overflow-hidden bg-[#08080A] text-slate-100 orm-chat-surface">
      {/* Hidden native file input */}
      <input
        ref={fileInputRef}
        type="file"
        multiple
        accept="image/png,image/jpeg,image/webp,application/pdf,text/plain,text/csv,text/markdown,application/json,.txt,.csv,.md,.json,.pdf,.png,.jpg,.jpeg,.webp"
        onChange={(e) => {
          void handleFilesSelected(e.target.files);
          e.target.value = '';
        }}
        className="hidden"
        aria-hidden="true"
      />

      {/* Chat Archive left drawer overlay */}
      <ChatArchiveSidebar
        isOpen={isArchiveOpen}
        conversations={conversations}
        activeId={activeConvId}
        onSelect={handleSelectConversation}
        onNewChat={handleStartNewChat}
        onDelete={handleDeleteConversation}
        onClose={() => setIsArchiveOpen(false)}
      />

      {isCallViewActive ? (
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
          onToggleMute={handleToggleCallMute}
          onEndCall={handleEndVoiceCall}
          onRetryCall={() => void handleStartVoiceCall()}
          formatCallDuration={formatCallDuration}
        />
      ) : (
        <>
          {/* Unified Ambient Gradient Field adapting softly between Welcome & Active Chat */}
          <AmbientField state={messages.length === 0 ? 'welcome' : isSending ? 'thinking' : 'chat'} />

          {/* Minimal Top Bar: Menu (left) + Context + New Chat & Close (right) */}
          <header className="relative z-20 flex items-center justify-between gap-3 px-3.5 pt-2.5 pb-2 shrink-0">
            <div className="flex items-center gap-2 min-w-0">
              <button
                type="button"
                onClick={() => setIsArchiveOpen(true)}
                aria-label={t.agent.archiveOpen}
                title={t.agent.archiveOpen}
                className="w-10 h-10 rounded-full text-slate-300 hover:text-white hover:bg-white/[0.08] flex items-center justify-center transition-colors shrink-0"
              >
                <Menu className="w-[19px] h-[19px]" />
              </button>
              <div className="flex items-center gap-2 min-w-0">
                <span className="text-[13px] font-semibold tracking-tight text-white truncate">
                  ORM
                </span>
                {activeSession?.shortCode && (
                  <span className="px-2 py-0.5 rounded-full bg-white/[0.07] border border-white/10 text-[10px] font-mono text-slate-300 truncate">
                    {activeSession.shortCode}
                  </span>
                )}
              </div>
            </div>

            <div className="flex items-center gap-1 shrink-0">
              <button
                type="button"
                onClick={handleStartNewChat}
                title={t.agent.resetLabel}
                aria-label={t.agent.resetLabel}
                className="w-10 h-10 rounded-full text-slate-300 hover:text-white hover:bg-white/[0.08] flex items-center justify-center transition-colors"
              >
                <SquarePen className="w-[18px] h-[18px]" />
              </button>
              <button
                type="button"
                onClick={handleClosePanel}
                title={t.agent.closeLabel}
                aria-label={t.agent.closeLabel}
                className="w-10 h-10 rounded-full text-slate-300 hover:text-white hover:bg-white/[0.08] flex items-center justify-center transition-colors"
              >
                <X className="w-[19px] h-[19px]" />
              </button>
            </div>
          </header>

          {/* Main Scrollable Viewport Wrapper + Floating Jump-to-Bottom Button */}
          <div className="relative z-10 flex-1 min-h-0 flex flex-col">
          <div
            ref={scrollContainerRef}
            onScroll={syncScrollState}
            onClick={() => {
              if (contextMenuMsgId) setContextMenuMsgId(null);
            }}
            className="flex-1 min-h-0 overflow-y-auto px-3 sm:px-4 overscroll-contain"
          >
            {messages.length === 0 ? (
              <div className="min-h-full flex flex-col justify-between pt-4 pb-1 max-w-2xl w-full mx-auto">
                {/* Minimal Greeting */}
                <div className="flex-1 flex items-center justify-center px-3 py-8 text-center">
                  <h2 className="text-[22px] sm:text-[24px] font-medium tracking-tight text-white/95 leading-snug max-w-[18ch]">
                    {t.agent.welcomeGreeting}
                  </h2>
                </div>

                {/* Left-aligned Suggestion Zone cleanly aligned with composer left edge */}
                <div className="pb-2.5 pt-3 flex flex-col items-start justify-start gap-2 w-full">
                  {welcomeSuggestions.map((prompt) => (
                    <button
                      key={prompt}
                      type="button"
                      onClick={() => void sendMessage(prompt)}
                      className="orm-suggestion-chip text-left px-3.5 py-2.5 rounded-2xl border border-white/10 bg-white/[0.045] hover:bg-white/[0.09] hover:border-red-500/35 text-[12.5px] font-medium text-slate-200 transition-colors min-h-[40px] max-w-full leading-snug"
                    >
                      {prompt}
                    </button>
                  ))}
                </div>
              </div>
            ) : (
              <div className="py-3 space-y-5 max-w-2xl mx-auto">
                {messages.map((msg, msgIdx) => {
                  const isUser = msg.role === 'user';
                  const showSteps = Boolean(expandedSteps[msg.id]);
                  const hasPrecedingUser =
                    !isUser && messages.slice(0, msgIdx).some((m) => m.role === 'user');
                  const hasDetails = Boolean(
                    (msg.steps && msg.steps.length > 0) ||
                      (msg.artifacts?.proposals && msg.artifacts.proposals.length > 0) ||
                      (msg.artifacts?.planningResults && msg.artifacts.planningResults.length > 0)
                  );
                  const isCopied = copiedMsgId === msg.id;
                  const isContextOpen = isUser && contextMenuMsgId === msg.id;
                  const isPressing = isUser && pressingUserMsgId === msg.id;

                  if (isUser) {
                    return (
                      <div
                        key={msg.id}
                        ref={(el) => {
                          if (el) messageElementsRef.current.set(msg.id, el);
                          else messageElementsRef.current.delete(msg.id);
                        }}
                        className="flex flex-col items-end relative"
                      >
                        <div className="group flex items-center justify-end gap-1.5 max-w-[88%]">
                          {/* Desktop hover Copy & Edit icons */}
                          <div className="hidden [@media(hover:hover)]:flex opacity-0 group-hover:opacity-100 group-focus-within:opacity-100 transition-opacity items-center gap-0.5 shrink-0">
                            <button
                              type="button"
                              onClick={() => void handleCopyMessage(msg.id, msg.text)}
                              title={isCopied ? t.agent.copiedMsg : t.agent.copyMsg}
                              aria-label={isCopied ? t.agent.copiedMsg : t.agent.copyMsg}
                              className="w-7 h-7 rounded-lg text-slate-400 hover:text-white hover:bg-white/10 flex items-center justify-center transition-colors"
                            >
                              {isCopied ? (
                                <Check className="w-3.5 h-3.5 text-emerald-400" />
                              ) : (
                                <Copy className="w-3.5 h-3.5" />
                              )}
                            </button>
                            <button
                              type="button"
                              disabled={isSending}
                              onClick={() => handleStartEditMessage(msg)}
                              title={t.agent.editMsg}
                              aria-label={t.agent.editMsg}
                              className="w-7 h-7 rounded-lg text-slate-400 hover:text-white hover:bg-white/10 disabled:opacity-40 flex items-center justify-center transition-colors"
                            >
                              <Pencil className="w-3.5 h-3.5" />
                            </button>
                          </div>

                          <div
                            onTouchStart={(e) => {
                              const touch = e.touches?.[0];
                              if (!touch) return;
                              touchOriginRef.current = { x: touch.clientX, y: touch.clientY };
                              setPressingUserMsgId(msg.id);
                              if (longPressTimerRef.current) clearTimeout(longPressTimerRef.current);
                              longPressTimerRef.current = setTimeout(() => {
                                try {
                                  navigator.vibrate?.(12);
                                } catch {
                                  /* ignore */
                                }
                                setPressingUserMsgId(null);
                                setContextMenuMsgId(msg.id);
                              }, 450);
                            }}
                            onTouchMove={(e) => {
                              const touch = e.touches?.[0];
                              const origin = touchOriginRef.current;
                              if (!touch || !origin) return;
                              if (
                                Math.abs(touch.clientX - origin.x) > 10 ||
                                Math.abs(touch.clientY - origin.y) > 10
                              ) {
                                clearLongPress();
                              }
                            }}
                            onTouchEnd={() => clearLongPress()}
                            onTouchCancel={() => clearLongPress()}
                            onContextMenu={(e) => {
                              if (typeof window !== 'undefined' && window.matchMedia?.('(hover: none)')?.matches) {
                                e.preventDefault();
                                setContextMenuMsgId(msg.id);
                              }
                            }}
                            className={`orm-user-bubble rounded-2xl rounded-br-sm px-3.5 py-2.5 text-[13px] border border-white/12 bg-white/[0.08] text-white select-none [-webkit-touch-callout:none] transition-transform duration-150 ${
                              isPressing ? 'scale-[0.97] ring-2 ring-white/40' : ''
                            } ${editingMsgId === msg.id ? 'ring-1 ring-amber-400/70' : ''}`}
                          >
                            {msg.attachments && msg.attachments.length > 0 && (
                              <div className="flex flex-wrap gap-1.5 mb-2">
                                {msg.attachments.map((att) =>
                                  att.dataUrl ? (
                                    <img
                                      key={att.id}
                                      src={att.dataUrl}
                                      alt={att.name}
                                      className="w-14 h-14 object-cover rounded-lg border border-white/15"
                                    />
                                  ) : (
                                    <span
                                      key={att.id}
                                      className="inline-flex items-center gap-1 px-2 py-1 rounded-lg bg-black/30 border border-white/15 text-[11px] text-slate-200 max-w-[180px]"
                                    >
                                      <FileText className="w-3 h-3 text-red-400 shrink-0" />
                                      <span className="truncate">{att.name}</span>
                                    </span>
                                  )
                                )}
                              </div>
                            )}
                            {msg.text && (
                              <p className="leading-relaxed whitespace-pre-wrap break-words">
                                {msg.text}
                              </p>
                            )}
                          </div>
                        </div>

                        {/* Mobile / touch long-press contextual popover */}
                        {isContextOpen && (
                          <div
                            role="menu"
                            onClick={(e) => e.stopPropagation()}
                            className="orm-context-menu mt-1.5 z-30 rounded-xl border border-white/15 bg-[#121216] p-1 shadow-2xl flex items-center gap-1"
                          >
                            <button
                              type="button"
                              role="menuitem"
                              onClick={() => void handleCopyMessage(msg.id, msg.text)}
                              className="px-3 py-1.5 rounded-lg hover:bg-white/10 text-slate-100 text-xs font-medium inline-flex items-center gap-1.5 min-h-[36px]"
                            >
                              {isCopied ? (
                                <Check className="w-3.5 h-3.5 text-emerald-400" />
                              ) : (
                                <Copy className="w-3.5 h-3.5" />
                              )}
                              <span>{isCopied ? t.agent.copiedMsg : t.agent.copyMsg}</span>
                            </button>
                            <button
                              type="button"
                              role="menuitem"
                              disabled={isSending}
                              onClick={() => handleStartEditMessage(msg)}
                              className="px-3 py-1.5 rounded-lg hover:bg-white/10 text-slate-100 text-xs font-medium inline-flex items-center gap-1.5 disabled:opacity-40 min-h-[36px]"
                            >
                              <Pencil className="w-3.5 h-3.5" />
                              <span>{t.agent.editMsg}</span>
                            </button>
                          </div>
                        )}
                      </div>
                    );
                  }

                  return (
                    <div
                      key={msg.id}
                      ref={(el) => {
                        if (el) messageElementsRef.current.set(msg.id, el);
                        else messageElementsRef.current.delete(msg.id);
                      }}
                      className="flex flex-col items-start scroll-mt-4"
                    >
                      <div
                        className={
                          msg.error
                            ? 'max-w-[96%] rounded-2xl px-3.5 py-2.5 text-xs bg-red-500/15 border border-red-500/30 text-red-200'
                            : 'w-full px-0.5 py-0.5 text-slate-100'
                        }
                      >
                        {hasDetails && showSteps && (
                          <div className="mb-3 rounded-xl border border-white/10 bg-black/35 p-3 space-y-2">
                            {msg.steps && msg.steps.length > 0 && (
                              <div className="space-y-1.5">
                                <div className="text-[11px] font-semibold text-slate-300 flex items-center gap-1.5">
                                  <CheckCircle2 className="w-3.5 h-3.5 text-emerald-400 shrink-0" />
                                  {t.agent.stepsTitle.replace('{count}', String(msg.steps.length))}
                                </div>
                                <ul className="space-y-1 pl-2 border-l border-white/10">
                                  {msg.steps.map((s) => (
                                    <li
                                      key={s.id}
                                      className="text-[11px] text-slate-400 flex items-start gap-1.5"
                                    >
                                      {s.status === 'error' ? (
                                        <XCircle className="w-3 h-3 text-red-400 shrink-0 mt-0.5" />
                                      ) : (
                                        <CheckCircle2 className="w-3 h-3 text-emerald-400 shrink-0 mt-0.5" />
                                      )}
                                      <span>
                                        <span className="text-slate-200">{s.label}</span>
                                        {s.summary ? ` — ${s.summary}` : ''}
                                      </span>
                                    </li>
                                  ))}
                                </ul>
                              </div>
                            )}
                            {msg.artifacts?.proposals && msg.artifacts.proposals.length > 0 && (
                              <div className="space-y-1 text-[11px] text-slate-400">
                                <div className="font-semibold text-slate-300">
                                  {t.agent.proposalsTitle.replace(
                                    '{count}',
                                    String(msg.artifacts.proposals.length)
                                  )}
                                </div>
                                <ul className="space-y-0.5 pl-2 border-l border-white/10">
                                  {msg.artifacts.proposals.slice(0, 6).map((p) => (
                                    <li key={p.requestId} className="truncate">
                                      <span className="text-slate-200">{p.studentName}</span> · {p.status}
                                      {p.rejectedSummary.length > 0 ? ` (${p.rejectedSummary[0]})` : ''}
                                    </li>
                                  ))}
                                </ul>
                              </div>
                            )}
                            {msg.artifacts?.planningResults &&
                              msg.artifacts.planningResults.length > 0 && (
                                <div className="text-[11px] text-slate-400">
                                  <span className="font-semibold text-slate-300">
                                    {t.agent.planningResultsTitle.replace(
                                      '{count}',
                                      String(msg.artifacts.planningResults.length)
                                    )}
                                  </span>
                                  {' · '}
                                  {Array.from(
                                    new Set(msg.artifacts.planningResults.map((l) => l.date))
                                  )
                                    .slice(0, 8)
                                    .join(', ')}
                                </div>
                              )}
                          </div>
                        )}

                        <AssistantMarkdown text={msg.text} />
                        {renderArtifacts(msg.id, msg.artifacts)}
                      </div>

                      {/* Assistant message compact action toolbar */}
                      <div className="mt-1.5 flex items-center gap-1 flex-wrap">
                        <button
                          type="button"
                          onClick={() => void handleCopyMessage(msg.id, msg.text)}
                          aria-label={isCopied ? t.agent.copiedMsg : t.agent.copyMsg}
                          className="px-2 py-1 rounded-lg text-slate-400 hover:text-white hover:bg-white/[0.07] text-[11px] inline-flex items-center gap-1 transition-colors min-h-[28px]"
                        >
                          {isCopied ? (
                            <>
                              <Check className="w-3 h-3 text-emerald-400" />
                              <span className="text-emerald-300">{t.agent.copiedMsg}</span>
                            </>
                          ) : (
                            <>
                              <Copy className="w-3 h-3" />
                              <span>{t.agent.copyMsg}</span>
                            </>
                          )}
                        </button>

                        {hasPrecedingUser && (
                          <button
                            type="button"
                            disabled={isSending}
                            onClick={() => handleRetryMessage(msg.id)}
                            aria-label={t.agent.retryMsg}
                            className="px-2 py-1 rounded-lg text-slate-400 hover:text-white hover:bg-white/[0.07] text-[11px] inline-flex items-center gap-1 transition-colors disabled:opacity-40 min-h-[28px]"
                          >
                            <RotateCcw className="w-3 h-3" />
                            <span>{t.agent.retryMsg}</span>
                          </button>
                        )}

                        {hasDetails && (
                          <button
                            type="button"
                            onClick={() =>
                              setExpandedSteps((prev) => ({ ...prev, [msg.id]: !showSteps }))
                            }
                            aria-expanded={showSteps}
                            className="px-2 py-1 rounded-lg text-slate-400 hover:text-white hover:bg-white/[0.07] text-[11px] inline-flex items-center gap-1 transition-colors min-h-[28px]"
                          >
                            <ListFilter className="w-3 h-3" />
                            <span>{showSteps ? t.agent.hideDetailsLabel : t.agent.detailsLabel}</span>
                          </button>
                        )}
                      </div>
                    </div>
                  );
                })}

                {isSending && (
                  <div className="flex flex-col items-start">
                    <div className="w-full rounded-2xl bg-white/[0.04] border border-white/10 px-3.5 py-2.5 text-xs space-y-2">
                      <div className="flex items-center gap-2 text-slate-200 font-medium">
                        <Loader2 className="w-3.5 h-3.5 animate-spin text-red-400 shrink-0" />
                        <span>{progressLabel || t.agent.thinking}</span>
                      </div>
                      {liveSteps.length > 0 && (
                        <ul className="space-y-1">
                          {liveSteps.map((s) => (
                            <li
                              key={s.id}
                              className="flex items-center gap-2 text-[11px] text-slate-400"
                            >
                              {s.status === 'running' ? (
                                <Clock className="w-3 h-3 text-amber-400 animate-pulse shrink-0" />
                              ) : s.status === 'error' ? (
                                <XCircle className="w-3 h-3 text-red-400 shrink-0" />
                              ) : (
                                <CheckCircle2 className="w-3 h-3 text-emerald-400 shrink-0" />
                              )}
                              <span className="truncate">{s.label}</span>
                            </li>
                          ))}
                        </ul>
                      )}
                    </div>
                  </div>
                )}

                <div ref={scrollEndRef} className="h-2" />
              </div>
            )}
          </div>

          {/* Floating Round Jump-to-Bottom Button (appears smoothly ONLY when scrolled up > 120px) */}
          <button
            type="button"
            onClick={() => {
              const el = scrollContainerRef.current;
              if (!el) return;
              el.scrollTo({ top: el.scrollHeight, behavior: 'smooth' });
            }}
            aria-label="Scroll to bottom"
            aria-hidden={!showScrollToBottom}
            tabIndex={showScrollToBottom ? 0 : -1}
            className={`orm-scroll-bottom-btn absolute bottom-3 left-1/2 -translate-x-1/2 z-30 w-9 h-9 rounded-full border border-white/15 bg-[#121216]/90 backdrop-blur-xl text-slate-100 hover:text-white hover:bg-[#1a1a20] shadow-lg flex items-center justify-center transition-all duration-200 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-red-500/70 ${
              showScrollToBottom
                ? 'opacity-100 scale-100 translate-y-0 pointer-events-auto cursor-pointer'
                : 'opacity-0 scale-90 translate-y-1 pointer-events-none'
            }`}
          >
            <ArrowDown className="w-4 h-4" />
          </button>
          </div>

          {/* Compact Composer Bar */}
          <div
            className={`relative z-20 px-3 sm:px-4 pt-1.5 ${
              keyboardOffset > 0 ? 'pb-3' : 'pb-[max(12px,env(safe-area-inset-bottom))]'
            } space-y-1.5 shrink-0 max-w-2xl w-full mx-auto`}
          >
            {editingMsgId && (
              <div className="flex items-center justify-between gap-2 rounded-xl border border-amber-500/30 bg-amber-500/10 px-3 py-1 text-[11px] text-amber-200">
                <span className="inline-flex items-center gap-1.5 font-medium truncate">
                  <Pencil className="w-3 h-3 shrink-0" />
                  {t.agent.editingNotice}
                </span>
                <button
                  type="button"
                  onClick={() => {
                    setEditingMsgId(null);
                    setInput('');
                  }}
                  aria-label={t.agent.cancelEdit}
                  className="p-0.5 rounded hover:bg-white/10 text-amber-200 hover:text-white shrink-0"
                >
                  <X className="w-3.5 h-3.5" />
                </button>
              </div>
            )}

            {(voiceNotice || attachmentNotice || voiceState !== 'idle') && (
              <div className="flex items-center justify-between gap-2 text-[11px] px-2">
                <div className="flex items-center gap-1.5 text-amber-300 min-w-0">
                  {voiceState === 'transcribing' ? (
                    <>
                      <Loader2 className="w-3 h-3 animate-spin shrink-0" />
                      <span className="truncate">{t.agent.transcribing}</span>
                    </>
                  ) : voiceState === 'recording' ? (
                    <>
                      <span className="w-2 h-2 rounded-full bg-red-500 animate-ping shrink-0" />
                      <span className="truncate text-slate-200">{t.agent.listening}</span>
                    </>
                  ) : (
                    <span className="truncate text-red-300">{attachmentNotice || voiceNotice}</span>
                  )}
                </div>

                {voiceState === 'recording' && (
                  <div
                    role="group"
                    aria-label={t.agent.dictationLangLabel}
                    className="inline-flex items-center gap-0.5 rounded-full border border-white/15 bg-white/[0.06] p-0.5 shrink-0"
                  >
                    {(['fr', 'en', 'ar'] as DictationLanguage[]).map((code) => (
                      <button
                        key={code}
                        type="button"
                        onClick={() => handleSwitchDictationLang(code)}
                        className={`px-2 py-0.5 rounded-full text-[10px] font-semibold uppercase transition-colors ${
                          dictationLang === code
                            ? 'bg-red-600 text-white'
                            : 'text-slate-300 hover:text-white'
                        }`}
                      >
                        {code}
                      </button>
                    ))}
                  </div>
                )}
              </div>
            )}

            {/* Main rounded pill/multi-line composer shell */}
            <div className="orm-composer-shell rounded-[26px] border border-white/12 bg-[#121216]/90 backdrop-blur-xl shadow-2xl px-2 py-1.5 transition-colors focus-within:border-white/25">
              {/* Staged File/Image Attachment Previews */}
              {attachments.length > 0 && (
                <div className="flex items-center gap-2 overflow-x-auto px-1.5 pt-1 pb-2">
                  {attachments.map((att) => (
                    <div
                      key={att.id}
                      className="relative group shrink-0 flex items-center gap-2 rounded-xl border border-white/12 bg-white/[0.06] p-1.5 pr-7 max-w-[190px]"
                    >
                      {att.dataUrl ? (
                        <img
                          src={att.dataUrl}
                          alt={att.name}
                          className="w-9 h-9 rounded-lg object-cover shrink-0 border border-white/10"
                        />
                      ) : (
                        <div className="w-9 h-9 rounded-lg bg-red-500/15 border border-red-500/25 flex items-center justify-center shrink-0">
                          <FileText className="w-4 h-4 text-red-400" />
                        </div>
                      )}
                      <div className="min-w-0">
                        <div className="text-[11px] font-medium text-white truncate">{att.name}</div>
                        <div className="text-[10px] text-slate-400">{formatFileSize(att.sizeBytes)}</div>
                      </div>
                      <button
                        type="button"
                        onClick={() => handleRemoveAttachment(att.id)}
                        aria-label={t.agent.removeAttachment}
                        title={t.agent.removeAttachment}
                        className="absolute top-1 right-1 w-5 h-5 rounded-full bg-black/60 hover:bg-red-600 text-slate-200 hover:text-white flex items-center justify-center transition-colors"
                      >
                        <X className="w-3 h-3" />
                      </button>
                    </div>
                  ))}
                </div>
              )}

              <div className="flex items-center gap-1.5">
                {/* Left (+) Attach files button */}
                <button
                  type="button"
                  disabled={isSending}
                  onClick={() => fileInputRef.current?.click()}
                  title={t.agent.attachFilesLabel}
                  aria-label={t.agent.attachFilesLabel}
                  className="shrink-0 w-10 h-10 rounded-full text-slate-300 hover:text-white hover:bg-white/[0.09] disabled:opacity-40 flex items-center justify-center transition-colors"
                >
                  <Plus className="w-5 h-5" />
                </button>

                {/* Expandable Textarea with strictly single-line truncated placeholder */}
                <textarea
                  ref={textareaRef}
                  rows={1}
                  value={input}
                  onChange={(e) => setInput(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' && !e.shiftKey) {
                      e.preventDefault();
                      void sendMessage();
                    }
                  }}
                  placeholder={t.agent.inputPlaceholder}
                  className="flex-1 min-w-0 min-h-[40px] max-h-[136px] resize-none overflow-y-auto bg-transparent px-1.5 py-2 text-[13px] leading-relaxed text-white placeholder:text-slate-400 placeholder:whitespace-nowrap placeholder:overflow-hidden placeholder:text-ellipsis focus:outline-none"
                />

                {/* Right: Mic real-time dictation */}
                <button
                  type="button"
                  onClick={() => void handleToggleVoice()}
                  disabled={voiceState === 'transcribing'}
                  title={voiceState === 'recording' ? t.agent.micStop : t.agent.micStart}
                  aria-label={voiceState === 'recording' ? t.agent.micStop : t.agent.micStart}
                  className={`shrink-0 w-10 h-10 rounded-full flex items-center justify-center transition-all disabled:opacity-40 ${
                    voiceState === 'recording'
                      ? 'bg-red-600 text-white shadow-md shadow-red-600/35 animate-pulse'
                      : 'text-slate-300 hover:text-white hover:bg-white/[0.09]'
                  }`}
                >
                  {voiceState === 'transcribing' ? (
                    <Loader2 className="w-4 h-4 animate-spin" />
                  ) : voiceState === 'recording' ? (
                    <MicOff className="w-4 h-4" />
                  ) : (
                    <Mic className="w-4.5 h-4.5" />
                  )}
                </button>

                {/* Extreme-Right Dynamic Button: Stop OR Send OR Voice Mode */}
                {isSending ? (
                  <button
                    type="button"
                    onClick={() => abortRef.current?.abort()}
                    title={t.agent.stopLabel}
                    aria-label={t.agent.stopLabel}
                    className="shrink-0 w-10 h-10 rounded-full bg-white/15 hover:bg-white/25 text-white flex items-center justify-center transition-colors"
                  >
                    <Square className="w-4 h-4 fill-current" />
                  </button>
                ) : hasComposerPayload ? (
                  <button
                    type="button"
                    onClick={() => void sendMessage()}
                    title={t.agent.sendLabel}
                    aria-label={t.agent.sendLabel}
                    className="shrink-0 w-10 h-10 rounded-full bg-red-600 hover:bg-red-500 text-white shadow-md shadow-red-600/30 flex items-center justify-center transition-transform active:scale-95"
                  >
                    <ArrowUp className="w-4.5 h-4.5 stroke-[2.25]" />
                  </button>
                ) : (
                  <button
                    type="button"
                    onClick={() => void handleStartVoiceCall()}
                    title={t.agent.voiceChatLabel}
                    aria-label={t.agent.voiceChatLabel}
                    className="shrink-0 w-10 h-10 rounded-full bg-gradient-to-br from-red-600/35 via-orange-600/25 to-amber-500/20 border border-white/15 text-white hover:border-red-400/50 hover:scale-[1.03] flex items-center justify-center transition-all active:scale-95"
                  >
                    <AudioWaveform className="w-4.5 h-4.5" />
                  </button>
                )}
              </div>
            </div>
          </div>
        </>
      )}
      {/* Keep Phone / PhoneOff icon references accessible for headless/test assertions if needed */}
      <span className="hidden" aria-hidden="true">
        <Phone className="w-0 h-0" />
        <PhoneOff className="w-0 h-0" />
      </span>
    </div>
  );

  const portalBody = (
    <>
      {/* Desktop bottom-right floating launcher (hidden on mobile; MobileNav center AI button owns mobile) */}
      {!isOpen && (
        <button
          type="button"
          onClick={onOpen}
          aria-label={t.agent.openLabel}
          title={t.agent.openLabel}
          className="hidden lg:flex fixed bottom-6 right-6 z-40 w-16 h-16 rounded-full bg-transparent items-center justify-center transition-transform duration-200 hover:scale-105 active:scale-95 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-red-500/70"
        >
          <img
            src="/chatbot.png"
            alt=""
            aria-hidden="true"
            className="w-14 h-14 object-contain pointer-events-none select-none drop-shadow-[0_6px_14px_rgba(0,0,0,0.45)]"
          />
        </button>
      )}

      {/* Unified responsive assistant panel (single active mount ensures desktop refs never point to hidden nodes) */}
      {isOpen && (
        <aside
          aria-label={t.agent.title}
          style={keyboardOffset > 0 ? { paddingBottom: `${keyboardOffset}px` } : undefined}
          className="fixed inset-0 z-50 flex flex-col bg-[#08080A] odak-agent-panel pt-[env(safe-area-inset-top)] lg:pt-0 lg:pb-0 lg:inset-auto lg:bottom-6 lg:right-6 lg:w-[450px] lg:max-w-[calc(100vw-3rem)] lg:h-[min(700px,calc(100dvh-5rem))] lg:rounded-3xl lg:border lg:border-white/15 lg:shadow-2xl lg:overflow-hidden"
        >
          {panelInner}
        </aside>
      )}
    </>
  );

  if (typeof document !== 'undefined') {
    return createPortal(portalBody, document.body);
  }
  return portalBody;
};
