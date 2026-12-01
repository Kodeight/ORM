import React, { useCallback, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import {
  AlertTriangle,
  Calendar,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Clock,
  Copy,
  ListFilter,
  Loader2,
  Mic,
  MicOff,
  Pencil,
  Phone,
  PhoneOff,
  RotateCcw,
  Send,
  ShieldCheck,
  Square,
  Users,
  Volume2,
  X,
  XCircle,
} from 'lucide-react';
import {
  AgentArtifactsView,
  AgentConfirmResponse,
  AgentMakeupProposalView,
  AgentPendingConfirmation,
  AgentToolStep,
  AIClient,
} from '../../services/aiClient';
import { getAuthToken, notifySessionExpired } from '../../services/apiClient';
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

interface ChatMessage {
  id: string;
  role: 'user' | 'assistant';
  text: string;
  steps?: AgentToolStep[];
  artifacts?: AgentArtifactsView;
  error?: string;
  createdAt: number;
}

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

function sanitizeSafeHref(raw?: string): string | null {
  if (!raw || typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (/^(https?:|mailto:)/i.test(trimmed)) return trimmed;
  return null;
}

type LiveCallState =
  | 'idle'
  | 'connecting'
  | 'listening'
  | 'thinking'
  | 'speaking'
  | 'muted'
  | 'error';

function formatCallDuration(totalSeconds: number): string {
  const safe = Math.max(0, Math.floor(totalSeconds));
  const mins = Math.floor(safe / 60);
  const secs = safe % 60;
  return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
}

const AssistantMarkdown: React.FC<{ text: string }> = ({ text }) => {
  return (
    <div className="odak-agent-markdown text-[12.5px] leading-relaxed text-neutral-200 break-words">
      <ReactMarkdown
        remarkPlugins={[remarkGfm]}
        urlTransform={(url) => sanitizeSafeHref(url) || ''}
        components={{
          h1: ({ children }) => (
            <h1 className="text-sm font-bold text-white mt-3 first:mt-0 mb-1.5 tracking-tight">
              {children}
            </h1>
          ),
          h2: ({ children }) => (
            <h2 className="text-[13px] font-semibold text-white mt-3 first:mt-0 mb-1.5">
              {children}
            </h2>
          ),
          h3: ({ children }) => (
            <h3 className="text-xs font-semibold text-neutral-100 mt-2.5 first:mt-0 mb-1">
              {children}
            </h3>
          ),
          h4: ({ children }) => (
            <h4 className="text-xs font-semibold text-neutral-200 mt-2 first:mt-0 mb-1">
              {children}
            </h4>
          ),
          p: ({ children }) => (
            <p className="leading-relaxed break-words my-1.5 first:mt-0 last:mb-0">
              {children}
            </p>
          ),
          ul: ({ children }) => (
            <ul className="list-disc pl-4 space-y-1 my-1.5 marker:text-red-400">
              {children}
            </ul>
          ),
          ol: ({ children }) => (
            <ol className="list-decimal pl-4 space-y-1 my-1.5 marker:text-neutral-400 marker:font-medium">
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
            <em className="italic text-neutral-100">{children}</em>
          ),
          blockquote: ({ children }) => (
            <blockquote className="border-l-2 border-red-500/50 pl-3 py-0.5 my-2 text-neutral-300 italic bg-white/[0.02] rounded-r-md">
              {children}
            </blockquote>
          ),
          hr: () => <hr className="my-3 border-white/10" />,
          pre: ({ children }) => (
            <pre className="my-2 overflow-x-auto rounded-xl border border-white/10 bg-black/45 p-2.5 text-[11px] font-mono text-neutral-200 leading-relaxed">
              {children}
            </pre>
          ),
          code: ({ className, children }) => (
            <code
              className={
                className
                  ? `${className} font-mono`
                  : 'px-1.5 py-0.5 rounded-md bg-white/10 border border-white/10 text-[11px] font-mono text-red-200 odak-agent-inline-code'
              }
            >
              {children}
            </code>
          ),
          table: ({ children }) => (
            <div className="my-2 w-full overflow-x-auto rounded-xl border border-white/10 bg-black/25 odak-agent-md-table-wrap">
              <table className="w-full text-left border-collapse text-[11.5px]">
                {children}
              </table>
            </div>
          ),
          thead: ({ children }) => (
            <thead className="bg-white/[0.06] border-b border-white/10 text-neutral-100">
              {children}
            </thead>
          ),
          th: ({ children }) => (
            <th className="px-2.5 py-1.5 font-semibold whitespace-nowrap">
              {children}
            </th>
          ),
          td: ({ children }) => (
            <td className="px-2.5 py-1.5 border-t border-white/[0.07] text-neutral-200 align-top">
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
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [input, setInput] = useState('');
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

  // Voice dictation state
  const [voiceState, setVoiceState] = useState<'idle' | 'recording' | 'transcribing'>('idle');
  const [voiceNotice, setVoiceNotice] = useState<string | null>(null);
  const mediaRecorderRef = useRef<MediaRecorder | null>(null);
  const mediaStreamRef = useRef<MediaStream | null>(null);
  const audioChunksRef = useRef<Blob[]>([]);
  const speechRecRef = useRef<any>(null);

  // Real-time phone call state
  const [callState, setCallState] = useState<LiveCallState>('idle');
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
  const callUserTurnAccRef = useRef('');
  const callAssistantTurnAccRef = useRef('');
  const mountedRef = useRef(true);

  const abortRef = useRef<AbortController | null>(null);
  const scrollEndRef = useRef<HTMLDivElement | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const longPressTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const touchOriginRef = useRef<{ x: number; y: number } | null>(null);
  const copyResetTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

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
    setMessages((prev) => [...prev, ...appended]);
  }, []);

  const teardownCallResources = useCallback(
    (opts?: { sendHangup?: boolean; keepErrorState?: boolean }) => {
      callClosingRef.current = true;
      flushCallTurnToHistory();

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
      callWsRef.current = null;
      if (ws) {
        try {
          ws.onopen = null;
          ws.onmessage = null;
          ws.onerror = null;
          ws.onclose = null;
          if (opts?.sendHangup !== false && ws.readyState === WebSocket.OPEN) {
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
    onClose();
  }, [callState, onClose, teardownCallResources]);

  useEffect(() => {
    if (isOpen) {
      setTimeout(() => {
        scrollEndRef.current?.scrollIntoView({ behavior: 'smooth' });
      }, 60);
    }
  }, [isOpen, messages.length, liveSteps.length, progressLabel]);

  useEffect(() => {
    const el = textareaRef.current;
    if (!el || !el.style) return;
    el.style.height = 'auto';
    const next = Math.min(Math.max(el.scrollHeight || 44, 44), 140);
    el.style.height = `${next}px`;
  }, [input, isOpen]);

  useEffect(() => {
    if (!isOpen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        if (contextMenuMsgId) {
          setContextMenuMsgId(null);
          return;
        }
        handleClosePanel();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [isOpen, handleClosePanel, contextMenuMsgId]);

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
      /* ignore clipboard denial in headless/sandbox */
    }
    setCopiedMsgId(msgId);
    setContextMenuMsgId(null);
    if (copyResetTimerRef.current) clearTimeout(copyResetTimerRef.current);
    copyResetTimerRef.current = setTimeout(() => {
      setCopiedMsgId((cur) => (cur === msgId ? null : cur));
    }, 2000);
  }, []);

  const sendMessage = useCallback(
    async (
      rawText?: string,
      opts?: { baseMessages?: ChatMessage[]; skipAppendUser?: boolean }
    ) => {
      const trimmed = (rawText ?? input).trim();
      if (!trimmed || isSending) return;
      if (rawText === undefined) setInput('');
      setVoiceNotice(null);
      setContextMenuMsgId(null);

      let workingBase = opts?.baseMessages ?? messages;
      if (rawText === undefined && editingMsgId) {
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

      if (opts?.skipAppendUser) {
        setMessages(workingBase);
      } else {
        const userMsg: ChatMessage = {
          id: `u-${Date.now().toString(36)}`,
          role: 'user',
          text: trimmed,
          createdAt: Date.now(),
        };
        setMessages([...workingBase, userMsg]);
      }

      setLiveSteps([]);
      setProgressLabel('');
      setIsSending(true);

      const controller = new AbortController();
      abortRef.current = controller;

      try {
        const result = await AIClient.streamAgentChat(
          {
            message: trimmed,
            history: historySnapshot,
            activeSessionId: activeSession?.id,
            language,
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
        setIsSending(false);
        setLiveSteps([]);
        setProgressLabel('');
        abortRef.current = null;
      }
    },
    [input, isSending, messages, editingMsgId, activeSession?.id, language, t]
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
      const promptText = messages[userIdx].text;
      const baseMessages = messages.slice(0, userIdx + 1);
      void sendMessage(promptText, { baseMessages, skipAppendUser: true });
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

  const handleResetChat = () => {
    abortRef.current?.abort();
    clearLongPress();
    setMessages([]);
    setLiveSteps([]);
    setProgressLabel('');
    setConfirmStates({});
    setVoiceNotice(null);
    setEditingMsgId(null);
    setContextMenuMsgId(null);
    setIsSending(false);
  };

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

  const startBrowserSpeechFallback = useCallback(() => {
    const SpeechRec = (window as any).SpeechRecognition || (window as any).webkitSpeechRecognition;
    if (!SpeechRec) {
      setVoiceNotice(t.agent.voiceUnsupported);
      setVoiceState('idle');
      return;
    }
    try {
      const recognition = new SpeechRec();
      recognition.lang = language === 'en' ? 'en-US' : 'fr-FR';
      recognition.interimResults = false;
      recognition.maxAlternatives = 1;
      speechRecRef.current = recognition;
      setVoiceState('recording');
      setVoiceNotice(t.agent.listening);
      recognition.onresult = (event: any) => {
        const transcript = Array.from(event.results || [])
          .map((r: any) => r?.[0]?.transcript || '')
          .join(' ')
          .trim();
        if (transcript) {
          setInput((prev) => (prev.trim() ? `${prev.trim()} ${transcript}` : transcript));
        }
        setVoiceNotice(null);
      };
      recognition.onerror = (ev: any) => {
        setVoiceNotice(
          ev?.error === 'not-allowed' ? t.agent.micPermissionDenied : t.agent.voiceUnsupported
        );
        setVoiceState('idle');
      };
      recognition.onend = () => {
        setVoiceState('idle');
        speechRecRef.current = null;
      };
      recognition.start();
    } catch {
      setVoiceNotice(t.agent.voiceUnsupported);
      setVoiceState('idle');
    }
  }, [language, t]);

  const handleToggleVoice = async () => {
    setVoiceNotice(null);
    if (voiceState === 'transcribing') return;

    if (voiceState === 'recording') {
      if (speechRecRef.current) {
        try {
          speechRecRef.current.stop();
        } catch {
          /* ignore */
        }
        setVoiceState('idle');
        return;
      }
      if (mediaRecorderRef.current && mediaRecorderRef.current.state !== 'inactive') {
        mediaRecorderRef.current.stop();
      }
      return;
    }

    if (typeof navigator === 'undefined' || !navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === 'undefined') {
      startBrowserSpeechFallback();
      return;
    }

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
      const recorder = chosenMime ? new MediaRecorder(stream, { mimeType: chosenMime }) : new MediaRecorder(stream);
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
          return;
        }
        setVoiceState('transcribing');
        try {
          const blob = new Blob(chunks, { type: mimeType });
          const base64 = await blobToBase64(blob);
          const resp = await AIClient.transcribeAgentAudio(base64, mimeType, language);
          if (resp.transcript) {
            setInput((prev) => (prev.trim() ? `${prev.trim()} ${resp.transcript}` : resp.transcript));
            textareaRef.current?.focus();
          }
          setVoiceNotice(null);
        } catch (err: any) {
          if (err?.message === 'GEMINI_NOT_CONFIGURED') {
            startBrowserSpeechFallback();
            return;
          }
          setVoiceNotice(err?.serverMessage || t.agent.voiceUnsupported);
        } finally {
          setVoiceState('idle');
        }
      };

      recorder.start();
      setVoiceState('recording');
    } catch (err: any) {
      stopRecordingCleanup();
      if (err?.name === 'NotAllowedError' || err?.name === 'PermissionDeniedError') {
        setVoiceNotice(t.agent.micPermissionDenied);
        setVoiceState('idle');
        return;
      }
      startBrowserSpeechFallback();
    }
  };

  const handleToggleCallMute = () => {
    if (callState === 'idle' || callState === 'connecting' || callState === 'error') return;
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
    teardownCallResources({ sendHangup: true });
    if (reasonNotice) {
      setVoiceNotice(reasonNotice);
    }
  };

  const handleStartVoiceCall = async () => {
    if (callState === 'connecting' || callState === 'listening' || callState === 'speaking' || callState === 'thinking' || callState === 'muted') {
      return;
    }

    setVoiceNotice(null);
    setCallError(null);

    // Stop active dictation if any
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

    // Create & unlock AudioContexts synchronously inside the tap/click gesture for iOS Safari / PWA.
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
      callWsRef.current = ws;

      processor.onaudioprocess = (ev: AudioProcessingEvent) => {
        if (
          callClosingRef.current ||
          !callReadyRef.current ||
          callMutedRef.current ||
          ws.readyState !== WebSocket.OPEN
        ) {
          if (mountedRef.current && callMutedRef.current) setCallMicLevel(0);
          return;
        }
        const raw = ev.inputBuffer.getChannelData(0);
        const level = computeAudioLevel(raw);
        if (mountedRef.current) setCallMicLevel(level);
        const pcm16 = downsampleFloat32To16kPcm16(raw, inputCtx.sampleRate || LIVE_INPUT_SAMPLE_RATE);
        const b64 = int16ToBase64(pcm16);
        try {
          ws.send(JSON.stringify({ type: 'audio', data: b64 }));
        } catch {
          /* ignore send on closing socket */
        }
      };

      ws.onopen = () => {
        if (callClosingRef.current) return;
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
          callReadyRef.current = true;
          setCallState('listening');
          if (callTimerRef.current) clearInterval(callTimerRef.current);
          callTimerRef.current = setInterval(() => {
            if (mountedRef.current && !callClosingRef.current) {
              setCallElapsedSec((s) => s + 1);
            }
          }, 1000);
          return;
        }

        if (msg.type === 'audio' && typeof msg.data === 'string' && msg.data) {
          const outCtx = callOutputCtxRef.current;
          if (!outCtx) return;
          if (outCtx.state === 'suspended') {
            void outCtx.resume().catch(() => {});
          }
          const int16 = base64ToInt16(msg.data);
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

      ws.onerror = () => {
        if (callClosingRef.current || !mountedRef.current) return;
        teardownCallResources({ sendHangup: false, keepErrorState: true });
        setCallError(t.agent.callConnectionError);
        setCallState('error');
      };

      ws.onclose = () => {
        if (callClosingRef.current || !mountedRef.current) return;
        if (!callReadyRef.current) {
          teardownCallResources({ sendHangup: false, keepErrorState: true });
          setCallError(t.agent.callConnectionError);
          setCallState('error');
        } else {
          teardownCallResources({ sendHangup: false });
        }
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
        className="rounded-xl border border-white/10 bg-white/[0.03] p-3 space-y-2 text-xs"
      >
        <div className="flex items-start justify-between gap-2">
          <div className="min-w-0">
            <div className="font-semibold text-white truncate">{prop.studentName}</div>
            <div className="text-[11px] text-neutral-400">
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

        <div className="rounded-lg bg-black/30 border border-white/10 px-2.5 py-1.5 text-[11px] text-neutral-300 space-y-0.5">
          <div>
            <span className="text-neutral-500">{t.agent.quotedMsg}</span> « {prop.originalStudentMessage || '—'} »
          </div>
          <div className="text-neutral-400">
            <span className="text-neutral-500">{t.agent.missedDate}</span> {prop.missedLesson}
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

        <div className="text-[11px] text-neutral-300 leading-snug">{prop.conflictVerification.summary}</div>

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
            <div className="text-[11px] text-neutral-300">{rec.lessonTitle}</div>
            <div className="flex items-center justify-between gap-2 pt-1">
              <span className="text-[10px] text-neutral-400">
                {rec.capacityLabel}
              </span>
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
          <div className="text-[11px] text-neutral-400">
            <span className="font-medium text-neutral-300">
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
              className="inline-flex items-center gap-1 text-[11px] text-neutral-400 hover:text-white"
            >
              {showRej ? <ChevronDown className="w-3.5 h-3.5" /> : <ChevronRight className="w-3.5 h-3.5" />}
              {t.agent.rejections.replace('{count}', String(prop.rejectedSummary.length))}
            </button>
            {showRej && (
              <ul className="mt-1.5 space-y-1 pl-3 border-l border-white/10 text-[11px] text-neutral-400">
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
            <span className="px-2 py-0.5 rounded-full bg-white/10 text-neutral-300 text-[10px] font-semibold">
              {t.agent.cancelledBadge}
            </span>
          )}
        </div>
        <p className="text-[11px] text-neutral-300">{conf.description}</p>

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
              <span className="text-[11px] text-neutral-400">{item.detail}</span>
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
                : 'text-neutral-300'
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
              className="px-3 py-1.5 rounded-lg border border-white/15 bg-white/5 hover:bg-white/10 text-neutral-200 text-xs font-medium disabled:opacity-50 min-h-[36px]"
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
      <div className="mt-2.5 space-y-2.5">
        {artifacts.report && (
          <div className="rounded-xl border border-white/10 bg-white/[0.03] p-3 space-y-2">
            <div className="flex items-center justify-between gap-2">
              <span className="text-xs font-semibold text-white">{artifacts.report.title}</span>
              <span className="text-[10px] px-2 py-0.5 rounded-md bg-white/10 text-neutral-300 font-mono">
                {artifacts.report.sessionCode}
              </span>
            </div>
            <div className="grid grid-cols-2 gap-1.5">
              {artifacts.report.metrics.map((m, idx) => (
                <div key={idx} className="rounded-lg bg-black/30 border border-white/10 px-2.5 py-1.5">
                  <div className="text-[10px] text-neutral-400 truncate">{m.label}</div>
                  <div className="text-xs font-semibold text-white truncate">{String(m.value)}</div>
                </div>
              ))}
            </div>
          </div>
        )}

        {artifacts.planningResults && artifacts.planningResults.length > 0 && (
          <div className="rounded-xl border border-white/10 bg-white/[0.03] p-3 space-y-2">
            <div className="text-xs font-semibold text-white flex items-center gap-1.5">
              <Calendar className="w-3.5 h-3.5 text-red-400" />
              {t.agent.planningResultsTitle.replace('{count}', String(artifacts.planningResults.length))}
            </div>
            <div className="space-y-1.5 max-h-52 overflow-y-auto pr-1">
              {artifacts.planningResults.map((l) => (
                <div
                  key={l.id}
                  className="rounded-lg bg-black/30 border border-white/10 px-2.5 py-1.5 text-[11px] flex flex-col gap-0.5"
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-semibold text-white">{l.groupName} ({l.level})</span>
                    <span className="text-neutral-300 font-mono text-[10px]">
                      {l.date} {l.startTime}-{l.endTime}
                    </span>
                  </div>
                  <div className="text-neutral-400 flex items-center justify-between gap-2">
                    <span className="truncate">{l.lessonTitle}</span>
                    <span className="shrink-0 text-neutral-300">{l.teacherName}</span>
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
              <div className="text-[11px] text-neutral-400">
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
  const activeAudioLevel = callState === 'speaking' ? callOutputLevel : callMuted ? 0 : callMicLevel;

  const panelInner = (
    <>
      {/* Header */}
      <div className="flex items-center justify-between gap-3 px-4 py-3 border-b border-white/10 bg-[#0B0B0D] shrink-0">
        <div className="flex items-center gap-2.5 min-w-0">
          <div className="w-9 h-9 flex items-center justify-center shrink-0">
            <img
              src="/chatbot.png"
              alt=""
              aria-hidden="true"
              className="w-8 h-8 object-contain pointer-events-none select-none"
            />
          </div>
          <div className="min-w-0">
            <div className="text-sm font-bold text-white truncate">{t.agent.title}</div>
            <div className="text-[11px] text-neutral-400 truncate flex items-center gap-1.5">
              <span>{t.agent.sessionContext}</span>
              <span className="font-mono text-neutral-200">{activeSession?.shortCode || t.agent.noSession}</span>
            </div>
          </div>
        </div>
        <div className="flex items-center gap-1 shrink-0">
          {!isCallViewActive && (
            <button
              type="button"
              onClick={() => void handleStartVoiceCall()}
              title={t.agent.callStartTitle}
              aria-label={t.agent.callStartTitle}
              className="px-2.5 py-1.5 rounded-lg bg-emerald-600/20 border border-emerald-500/35 text-emerald-300 hover:bg-emerald-600/30 transition-colors min-h-[40px] inline-flex items-center gap-1.5 text-xs font-semibold"
            >
              <Phone className="w-3.5 h-3.5" />
              <span className="hidden sm:inline">{t.agent.callStart}</span>
            </button>
          )}
          {!isCallViewActive && messages.length > 0 && (
            <button
              type="button"
              onClick={handleResetChat}
              title={t.agent.resetLabel}
              aria-label={t.agent.resetLabel}
              className="p-2 rounded-lg text-neutral-400 hover:text-white hover:bg-white/10 transition-colors min-w-[40px] min-h-[40px] flex items-center justify-center"
            >
              <RotateCcw className="w-4 h-4" />
            </button>
          )}
          <button
            type="button"
            onClick={handleClosePanel}
            title={t.agent.closeLabel}
            aria-label={t.agent.closeLabel}
            className="p-2 rounded-lg text-neutral-400 hover:text-white hover:bg-white/10 transition-colors min-w-[40px] min-h-[40px] flex items-center justify-center"
          >
            <X className="w-4.5 h-4.5" />
          </button>
        </div>
      </div>

      {isCallViewActive ? (
        <div className="flex-1 min-h-0 flex flex-col justify-between px-5 py-6 overflow-y-auto overscroll-contain">
          {/* Top call badge & live duration */}
          <div className="flex flex-col items-center gap-2 text-center">
            <div className="inline-flex items-center gap-2 px-3 py-1 rounded-full border border-white/15 bg-white/[0.05] text-[11px] font-medium text-neutral-200">
              <span
                className={`w-2 h-2 rounded-full ${
                  callState === 'error'
                    ? 'bg-red-500'
                    : callState === 'connecting'
                    ? 'bg-amber-400 animate-pulse'
                    : callState === 'speaking'
                    ? 'bg-emerald-400 animate-pulse'
                    : callState === 'muted'
                    ? 'bg-neutral-500'
                    : 'bg-emerald-400'
                }`}
              />
              <span>{t.agent.callTitle}</span>
              {callState !== 'connecting' && callState !== 'error' && (
                <span className="font-mono text-neutral-300 border-l border-white/15 pl-2">
                  {formatCallDuration(callElapsedSec)}
                </span>
              )}
            </div>
          </div>

          {/* Center acoustic orb + status */}
          <div className="flex flex-col items-center justify-center gap-5 my-4">
            <div className="relative flex items-center justify-center w-36 h-36">
              {callState !== 'error' && callState !== 'muted' && (
                <>
                  <div
                    className={`absolute inset-0 rounded-full transition-transform duration-150 ${
                      callState === 'speaking'
                        ? 'bg-emerald-500/20 border border-emerald-400/35'
                        : callState === 'thinking'
                        ? 'bg-amber-500/20 border border-amber-400/35 animate-pulse'
                        : 'bg-red-500/15 border border-red-400/30'
                    }`}
                    style={{
                      transform: `scale(${1 + Math.min(0.38, activeAudioLevel * 0.42)})`,
                    }}
                  />
                  <div
                    className={`absolute inset-3 rounded-full transition-transform duration-150 ${
                      callState === 'speaking'
                        ? 'bg-emerald-500/15'
                        : 'bg-red-500/10'
                    }`}
                    style={{
                      transform: `scale(${1 + Math.min(0.24, activeAudioLevel * 0.25)})`,
                    }}
                  />
                </>
              )}
              <div
                className={`relative w-24 h-24 rounded-full border-2 flex items-center justify-center bg-[#141418] shadow-xl ${
                  callState === 'error'
                    ? 'border-red-500/60'
                    : callState === 'speaking'
                    ? 'border-emerald-400/75'
                    : callState === 'thinking'
                    ? 'border-amber-400/70'
                    : callState === 'muted'
                    ? 'border-white/20 opacity-80'
                    : 'border-red-500/65'
                }`}
              >
                <img
                  src="/chatbot.png"
                  alt=""
                  aria-hidden="true"
                  className="w-14 h-14 object-contain pointer-events-none select-none"
                />
              </div>
            </div>

            <div className="text-center space-y-2 max-w-xs">
              <div className="text-sm font-semibold text-white flex items-center justify-center gap-2">
                {callState === 'connecting' && (
                  <>
                    <Loader2 className="w-4 h-4 animate-spin text-amber-400" />
                    <span>{t.agent.callConnecting}</span>
                  </>
                )}
                {callState === 'listening' && <span>{t.agent.callListening}</span>}
                {callState === 'thinking' && (
                  <>
                    <Loader2 className="w-4 h-4 animate-spin text-amber-400" />
                    <span>{t.agent.callThinking}</span>
                  </>
                )}
                {callState === 'speaking' && (
                  <>
                    <Volume2 className="w-4 h-4 text-emerald-400 animate-pulse" />
                    <span>{t.agent.callSpeaking}</span>
                  </>
                )}
                {callState === 'muted' && (
                  <>
                    <MicOff className="w-4 h-4 text-neutral-400" />
                    <span>{t.agent.callMuted}</span>
                  </>
                )}
                {callState === 'error' && (
                  <span className="text-red-300 text-xs leading-relaxed">
                    {callError || t.agent.callConnectionError}
                  </span>
                )}
              </div>

              {callActiveTool && callState !== 'error' && (
                <div className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full border border-white/10 bg-white/[0.04] text-[11px] text-neutral-300">
                  {callActiveTool.status === 'running' ? (
                    <Clock className="w-3 h-3 text-amber-400 animate-spin" />
                  ) : callActiveTool.status === 'error' ? (
                    <XCircle className="w-3 h-3 text-red-400" />
                  ) : (
                    <CheckCircle2 className="w-3 h-3 text-emerald-400" />
                  )}
                  <span>{callActiveTool.label}</span>
                </div>
              )}
            </div>

            {/* Live captions */}
            {callState !== 'error' && (
              <div className="w-full rounded-2xl border border-white/10 bg-white/[0.03] p-3.5 space-y-2 text-xs min-h-[88px]">
                {callUserCaption || callAssistantCaption ? (
                  <>
                    {callUserCaption && (
                      <div className="text-neutral-300 leading-relaxed">
                        <span className="font-semibold text-neutral-400 mr-1.5">
                          {t.agent.callCaptionYou}:
                        </span>
                        <span>{callUserCaption}</span>
                      </div>
                    )}
                    {callAssistantCaption && (
                      <div className="text-white leading-relaxed">
                        <span className="font-semibold text-emerald-400 mr-1.5">
                          {t.agent.callCaptionAssistant}:
                        </span>
                        <span>{callAssistantCaption}</span>
                      </div>
                    )}
                  </>
                ) : (
                  <p className="text-[11px] text-neutral-400 text-center leading-relaxed py-2">
                    {t.agent.callLiveReadOnlyHint}
                  </p>
                )}
              </div>
            )}
          </div>

          {/* Bottom phone call controls */}
          <div className="flex flex-col items-center gap-3 pb-[max(4px,env(safe-area-inset-bottom))]">
            {callState === 'error' ? (
              <div className="flex items-center justify-center gap-3">
                <button
                  type="button"
                  onClick={() => handleEndVoiceCall()}
                  className="px-4 py-2.5 rounded-xl border border-white/15 bg-white/5 hover:bg-white/10 text-neutral-200 text-xs font-medium min-h-[44px]"
                >
                  {t.agent.callBackToChat}
                </button>
                <button
                  type="button"
                  onClick={() => void handleStartVoiceCall()}
                  className="px-4 py-2.5 rounded-xl bg-emerald-600 hover:bg-emerald-500 text-white text-xs font-semibold inline-flex items-center gap-2 min-h-[44px]"
                >
                  <Phone className="w-4 h-4" />
                  <span>{t.agent.callRetryBtn}</span>
                </button>
              </div>
            ) : (
              <div className="flex items-center justify-center gap-6">
                <button
                  type="button"
                  disabled={callState === 'connecting'}
                  onClick={handleToggleCallMute}
                  title={callMuted ? t.agent.callUnmuteBtn : t.agent.callMuteBtn}
                  aria-label={callMuted ? t.agent.callUnmuteBtn : t.agent.callMuteBtn}
                  className={`w-13 h-13 rounded-full border flex items-center justify-center transition-colors disabled:opacity-40 ${
                    callMuted
                      ? 'bg-amber-500/20 border-amber-400/50 text-amber-300'
                      : 'bg-white/10 border-white/15 text-white hover:bg-white/15'
                  }`}
                >
                  {callMuted ? <MicOff className="w-5 h-5" /> : <Mic className="w-5 h-5" />}
                </button>

                <button
                  type="button"
                  onClick={() => handleEndVoiceCall(t.agent.callEndedNotice)}
                  title={t.agent.callHangupBtn}
                  aria-label={t.agent.callHangupBtn}
                  className="w-14 h-14 rounded-full bg-red-600 hover:bg-red-500 text-white shadow-lg flex items-center justify-center transition-transform active:scale-95"
                >
                  <PhoneOff className="w-6 h-6" />
                </button>
              </div>
            )}
          </div>
        </div>
      ) : (
      <>
      {/* Messages area */}
      <div
        className="flex-1 min-h-0 overflow-y-auto px-4 py-3 space-y-4 overscroll-contain relative"
        onClick={() => {
          if (contextMenuMsgId) setContextMenuMsgId(null);
        }}
      >
        {messages.length === 0 ? (
          <div className="py-6 space-y-4">
            <div className="rounded-2xl border border-white/10 bg-white/[0.03] p-4 space-y-2">
              <div className="flex items-center gap-2 text-sm font-semibold text-white">
                <img
                  src="/chatbot.png"
                  alt=""
                  aria-hidden="true"
                  className="w-5 h-5 object-contain shrink-0 pointer-events-none select-none"
                />
                {t.agent.welcomeTitle}
              </div>
              <p className="text-xs text-neutral-400 leading-relaxed">{t.agent.welcomeDesc}</p>
            </div>
            <div className="grid grid-cols-1 gap-2">
              {[
                t.agent.promptAnalyze,
                t.agent.promptPlanning,
                t.agent.promptReport,
                t.agent.promptSync,
              ].map((prompt) => (
                <button
                  key={prompt}
                  type="button"
                  onClick={() => void sendMessage(prompt)}
                  className="text-left px-3.5 py-2.5 rounded-xl border border-white/10 bg-white/[0.03] hover:bg-white/[0.08] text-xs font-medium text-neutral-200 transition-colors min-h-[44px]"
                >
                  {prompt}
                </button>
              ))}
            </div>
          </div>
        ) : (
          messages.map((msg, msgIdx) => {
            const isUser = msg.role === 'user';
            const showSteps = Boolean(expandedSteps[msg.id]);
            const hasPrecedingUser = !isUser && messages.slice(0, msgIdx).some((m) => m.role === 'user');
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
                <div key={msg.id} className="flex flex-col items-end relative">
                  <div className="group flex items-center justify-end gap-1.5 max-w-[92%]">
                    {/* Desktop hover Copy & Edit icons */}
                    <div className="hidden [@media(hover:hover)]:flex opacity-0 group-hover:opacity-100 group-focus-within:opacity-100 transition-opacity items-center gap-0.5 shrink-0">
                      <button
                        type="button"
                        onClick={() => void handleCopyMessage(msg.id, msg.text)}
                        title={isCopied ? t.agent.copiedMsg : t.agent.copyMsg}
                        aria-label={isCopied ? t.agent.copiedMsg : t.agent.copyMsg}
                        className="w-7 h-7 rounded-lg text-neutral-400 hover:text-white hover:bg-white/10 flex items-center justify-center transition-colors"
                      >
                        {isCopied ? <Check className="w-3.5 h-3.5 text-emerald-400" /> : <Copy className="w-3.5 h-3.5" />}
                      </button>
                      <button
                        type="button"
                        disabled={isSending}
                        onClick={() => handleStartEditMessage(msg)}
                        title={t.agent.editMsg}
                        aria-label={t.agent.editMsg}
                        className="w-7 h-7 rounded-lg text-neutral-400 hover:text-white hover:bg-white/10 disabled:opacity-40 flex items-center justify-center transition-colors"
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
                        if (Math.abs(touch.clientX - origin.x) > 10 || Math.abs(touch.clientY - origin.y) > 10) {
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
                      className={`rounded-2xl rounded-br-sm px-3.5 py-2.5 text-xs bg-red-600 text-white select-none [-webkit-touch-callout:none] transition-transform duration-150 ${
                        isPressing ? 'scale-[0.97] ring-2 ring-white/45' : ''
                      } ${editingMsgId === msg.id ? 'ring-1 ring-amber-400/70' : ''}`}
                    >
                      <p className="leading-relaxed whitespace-pre-wrap break-words">{msg.text}</p>
                    </div>
                  </div>

                  {/* Mobile / touch long-press contextual popover */}
                  {isContextOpen && (
                    <div
                      role="menu"
                      onClick={(e) => e.stopPropagation()}
                      className="mt-1.5 z-30 rounded-xl border border-white/15 bg-[#141418] p-1 shadow-2xl flex items-center gap-1"
                    >
                      <button
                        type="button"
                        role="menuitem"
                        onClick={() => void handleCopyMessage(msg.id, msg.text)}
                        className="px-3 py-1.5 rounded-lg hover:bg-white/10 text-neutral-100 text-xs font-medium inline-flex items-center gap-1.5 min-h-[36px]"
                      >
                        {isCopied ? <Check className="w-3.5 h-3.5 text-emerald-400" /> : <Copy className="w-3.5 h-3.5" />}
                        <span>{isCopied ? t.agent.copiedMsg : t.agent.copyMsg}</span>
                      </button>
                      <button
                        type="button"
                        role="menuitem"
                        disabled={isSending}
                        onClick={() => handleStartEditMessage(msg)}
                        className="px-3 py-1.5 rounded-lg hover:bg-white/10 text-neutral-100 text-xs font-medium inline-flex items-center gap-1.5 disabled:opacity-40 min-h-[36px]"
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
              <div key={msg.id} className="flex flex-col items-start">
                <div
                  className={`max-w-[92%] rounded-2xl px-3.5 py-2.5 text-xs ${
                    msg.error
                      ? 'bg-red-500/15 border border-red-500/30 text-red-200 rounded-bl-sm'
                      : 'bg-white/[0.05] border border-white/10 text-neutral-200 rounded-bl-sm w-full'
                  }`}
                >
                  {hasDetails && showSteps && (
                    <div className="mb-2.5 rounded-xl border border-white/10 bg-black/30 p-2.5 space-y-2">
                      {msg.steps && msg.steps.length > 0 && (
                        <div className="space-y-1.5">
                          <div className="text-[11px] font-semibold text-neutral-300 flex items-center gap-1.5">
                            <CheckCircle2 className="w-3.5 h-3.5 text-emerald-400 shrink-0" />
                            {t.agent.stepsTitle.replace('{count}', String(msg.steps.length))}
                          </div>
                          <ul className="space-y-1 pl-2 border-l border-white/10">
                            {msg.steps.map((s) => (
                              <li key={s.id} className="text-[11px] text-neutral-400 flex items-start gap-1.5">
                                {s.status === 'error' ? (
                                  <XCircle className="w-3 h-3 text-red-400 shrink-0 mt-0.5" />
                                ) : (
                                  <CheckCircle2 className="w-3 h-3 text-emerald-400 shrink-0 mt-0.5" />
                                )}
                                <span>
                                  <span className="text-neutral-200">{s.label}</span>
                                  {s.summary ? ` — ${s.summary}` : ''}
                                </span>
                              </li>
                            ))}
                          </ul>
                        </div>
                      )}
                      {msg.artifacts?.proposals && msg.artifacts.proposals.length > 0 && (
                        <div className="space-y-1 text-[11px] text-neutral-400">
                          <div className="font-semibold text-neutral-300">
                            {t.agent.proposalsTitle.replace('{count}', String(msg.artifacts.proposals.length))}
                          </div>
                          <ul className="space-y-0.5 pl-2 border-l border-white/10">
                            {msg.artifacts.proposals.slice(0, 6).map((p) => (
                              <li key={p.requestId} className="truncate">
                                <span className="text-neutral-200">{p.studentName}</span> · {p.status}
                                {p.rejectedSummary.length > 0 ? ` (${p.rejectedSummary[0]})` : ''}
                              </li>
                            ))}
                          </ul>
                        </div>
                      )}
                      {msg.artifacts?.planningResults && msg.artifacts.planningResults.length > 0 && (
                        <div className="text-[11px] text-neutral-400">
                          <span className="font-semibold text-neutral-300">
                            {t.agent.planningResultsTitle.replace('{count}', String(msg.artifacts.planningResults.length))}
                          </span>
                          {' · '}
                          {Array.from(new Set(msg.artifacts.planningResults.map((l) => l.date))).slice(0, 8).join(', ')}
                        </div>
                      )}
                    </div>
                  )}

                  <AssistantMarkdown text={msg.text} />
                  {renderArtifacts(msg.id, msg.artifacts)}
                </div>

                {/* Assistant message compact action toolbar */}
                <div className="mt-1.5 flex items-center gap-1 flex-wrap pl-1">
                  <button
                    type="button"
                    onClick={() => void handleCopyMessage(msg.id, msg.text)}
                    aria-label={isCopied ? t.agent.copiedMsg : t.agent.copyMsg}
                    className="px-2 py-1 rounded-lg border border-white/10 bg-white/[0.03] hover:bg-white/10 text-neutral-400 hover:text-white text-[11px] inline-flex items-center gap-1 transition-colors min-h-[28px]"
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
                      className="px-2 py-1 rounded-lg border border-white/10 bg-white/[0.03] hover:bg-white/10 text-neutral-400 hover:text-white text-[11px] inline-flex items-center gap-1 transition-colors disabled:opacity-40 min-h-[28px]"
                    >
                      <RotateCcw className="w-3 h-3" />
                      <span>{t.agent.retryMsg}</span>
                    </button>
                  )}

                  {hasDetails && (
                    <button
                      type="button"
                      onClick={() => setExpandedSteps((prev) => ({ ...prev, [msg.id]: !showSteps }))}
                      aria-expanded={showSteps}
                      className="px-2 py-1 rounded-lg border border-white/10 bg-white/[0.03] hover:bg-white/10 text-neutral-400 hover:text-white text-[11px] inline-flex items-center gap-1 transition-colors min-h-[28px]"
                    >
                      <ListFilter className="w-3 h-3" />
                      <span>{showSteps ? t.agent.hideDetailsLabel : t.agent.detailsLabel}</span>
                    </button>
                  )}
                </div>
              </div>
            );
          })
        )}

        {isSending && (
          <div className="flex flex-col items-start">
            <div className="w-full rounded-2xl rounded-bl-sm bg-white/[0.04] border border-white/10 px-3.5 py-2.5 text-xs space-y-2">
              <div className="flex items-center gap-2 text-neutral-300 font-medium">
                <Loader2 className="w-3.5 h-3.5 animate-spin text-red-400 shrink-0" />
                <span>{progressLabel || t.agent.thinking}</span>
              </div>
              {liveSteps.length > 0 && (
                <ul className="space-y-1">
                  {liveSteps.map((s) => (
                    <li key={s.id} className="flex items-center gap-2 text-[11px] text-neutral-400">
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

        <div ref={scrollEndRef} />
      </div>

      {/* Composer */}
      <div className="border-t border-white/10 bg-[#0B0B0D] px-3 pt-2.5 pb-[max(10px,env(safe-area-inset-bottom))] space-y-1.5 shrink-0">
        {editingMsgId && (
          <div className="flex items-center justify-between gap-2 rounded-lg border border-amber-500/30 bg-amber-500/10 px-2.5 py-1 text-[11px] text-amber-200">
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
        {(voiceNotice || voiceState !== 'idle') && (
          <div className="text-[11px] text-amber-300 flex items-center gap-1.5 px-1">
            {voiceState === 'transcribing' ? (
              <>
                <Loader2 className="w-3 h-3 animate-spin" />
                <span>{t.agent.transcribing}</span>
              </>
            ) : voiceState === 'recording' ? (
              <>
                <span className="w-2 h-2 rounded-full bg-red-500 animate-ping" />
                <span>{t.agent.listening}</span>
              </>
            ) : (
              <span>{voiceNotice}</span>
            )}
          </div>
        )}

        <div className="flex items-end gap-2">
          <button
            type="button"
            onClick={() => void handleStartVoiceCall()}
            title={t.agent.callStartTitle}
            aria-label={t.agent.callStartTitle}
            className="shrink-0 w-11 h-11 rounded-xl border border-emerald-500/35 bg-emerald-600/20 hover:bg-emerald-600/30 text-emerald-300 flex items-center justify-center transition-colors"
          >
            <Phone className="w-4 h-4" />
          </button>

          <button
            type="button"
            onClick={() => void handleToggleVoice()}
            disabled={voiceState === 'transcribing'}
            title={voiceState === 'recording' ? t.agent.micStop : t.agent.micStart}
            aria-label={voiceState === 'recording' ? t.agent.micStop : t.agent.micStart}
            className={`shrink-0 w-11 h-11 rounded-xl border flex items-center justify-center transition-colors ${
              voiceState === 'recording'
                ? 'bg-red-600 border-red-500 text-white animate-pulse'
                : 'bg-white/5 border-white/10 text-neutral-300 hover:text-white hover:bg-white/10'
            } disabled:opacity-50`}
          >
            {voiceState === 'transcribing' ? (
              <Loader2 className="w-4 h-4 animate-spin" />
            ) : voiceState === 'recording' ? (
              <MicOff className="w-4 h-4" />
            ) : (
              <Mic className="w-4 h-4" />
            )}
          </button>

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
            className="flex-1 min-h-[44px] max-h-[140px] resize-none overflow-y-auto rounded-xl border border-white/10 bg-black/40 px-3 py-2.5 text-xs leading-relaxed text-white placeholder:text-neutral-500 focus:outline-none focus:ring-1 focus:ring-red-500"
          />

          {isSending ? (
            <button
              type="button"
              onClick={() => abortRef.current?.abort()}
              title={t.agent.stopLabel}
              aria-label={t.agent.stopLabel}
              className="shrink-0 w-11 h-11 rounded-xl bg-white/10 hover:bg-white/15 text-white flex items-center justify-center transition-colors"
            >
              <Square className="w-4 h-4" />
            </button>
          ) : (
            <button
              type="button"
              disabled={!input.trim()}
              onClick={() => void sendMessage()}
              title={t.agent.sendLabel}
              aria-label={t.agent.sendLabel}
              className="shrink-0 w-11 h-11 rounded-xl bg-red-600 hover:bg-red-500 text-white flex items-center justify-center transition-colors disabled:opacity-40"
            >
              <Send className="w-4 h-4" />
            </button>
          )}
        </div>
      </div>
      </>
      )}
    </>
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

      {/* Desktop docked side/corner assistant panel */}
      {isOpen && (
        <aside
          aria-label={t.agent.title}
          className="hidden lg:flex fixed bottom-6 right-6 z-50 w-[440px] max-w-[calc(100vw-3rem)] h-[min(680px,calc(100dvh-5.5rem))] flex-col rounded-2xl border border-white/15 bg-[#0B0B0D] shadow-2xl overflow-hidden odak-agent-panel"
        >
          {panelInner}
        </aside>
      )}

      {/* Mobile full-height keyboard-aware safe-area drawer */}
      {isOpen && (
        <div
          role="dialog"
          aria-modal="true"
          aria-label={t.agent.title}
          className="lg:hidden fixed inset-0 z-50 flex flex-col bg-[#08080A] odak-agent-panel pt-[env(safe-area-inset-top)]"
        >
          {panelInner}
        </div>
      )}
    </>
  );

  if (typeof document !== 'undefined') {
    return createPortal(portalBody, document.body);
  }
  return portalBody;
};
