import React, { useState, useEffect, useRef, useLayoutEffect } from 'react';
import {
  X,
  Send,
  Phone,
  PhoneOff,
  Paperclip,
  Plus,
  ArrowDown,
  Bot,
  User,
  AlertCircle,
  FileText,
  Image as ImageIcon,
  RefreshCw,
  History,
} from 'lucide-react';
import { useLanguage } from '../../i18n/LanguageContext';
import {
  AIClient,
  AgentArtifactsView,
  AgentConfirmResponse,
  AgentToolStep,
} from '../../services/aiClient';
import {
  ChatAttachmentView,
  ChatMessage,
  ArchivedConversation,
  loadArchivedConversations,
  saveArchivedConversations,
  loadActiveConversationId,
  saveActiveConversationId,
  createEmptyConversation,
  deriveConversationTitle,
} from './chatArchive';
import { ChatArchiveSidebar } from './ChatArchiveSidebar';
import { AmbientField } from './AmbientField';
import { VoiceModeView, VoiceCallState } from './VoiceModeView';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { SchoolSession } from '../../types';

export const LIVE_INPUT_SAMPLE_RATE = 16000;
export const LIVE_WS_ENDPOINT = '/api/ai/agent/live';

export function downsampleFloat32To16kPcm16(
  inputBuffer: Float32Array,
  inputSampleRate: number
): ArrayBuffer {
  if (inputSampleRate === LIVE_INPUT_SAMPLE_RATE) {
    const pcm16 = new Int16Array(inputBuffer.length);
    for (let i = 0; i < inputBuffer.length; i++) {
      const s = Math.max(-1, Math.min(1, inputBuffer[i]));
      pcm16[i] = s < 0 ? s * 0x8000 : s * 0x7fff;
    }
    return pcm16.buffer;
  }
  const ratio = inputSampleRate / LIVE_INPUT_SAMPLE_RATE;
  const newLength = Math.round(inputBuffer.length / ratio);
  const result = new Int16Array(newLength);
  let offsetResult = 0;
  let offsetBuffer = 0;
  while (offsetResult < newLength) {
    const nextOffsetBuffer = Math.round((offsetResult + 1) * ratio);
    let accum = 0;
    let count = 0;
    for (let i = offsetBuffer; i < nextOffsetBuffer && i < inputBuffer.length; i++) {
      accum += inputBuffer[i];
      count++;
    }
    const avg = count > 0 ? accum / count : 0;
    const s = Math.max(-1, Math.min(1, avg));
    result[offsetResult] = s < 0 ? s * 0x8000 : s * 0x7fff;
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

export interface ORMAgentChatProps {
  isOpen: boolean;
  onOpen?: () => void;
  onClose: () => void;
  activeSession?: SchoolSession | null;
  activeSessionId?: string;
  activeSessionCode?: string;
  onMutationsCommitted?: (res: AgentConfirmResponse) => void;
}

export const ORMAgentChat: React.FC<ORMAgentChatProps> = ({
  isOpen,
  onOpen,
  onClose,
  activeSession,
  activeSessionId: propSessionId,
  activeSessionCode: propSessionCode,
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
  const [attachments, setAttachments] = useState<ChatAttachmentView[]>([]);
  const [isArchiveOpen, setIsArchiveOpen] = useState(false);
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

  const scrollRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const latestAssistantRef = useRef<HTMLDivElement>(null);

  // Load archives on mount
  useEffect(() => {
    const loaded = loadArchivedConversations();
    const savedActiveId = loadActiveConversationId();
    if (loaded.length > 0) {
      setConversations(loaded);
      const target = loaded.find((c) => c.id === savedActiveId) || loaded[0];
      setActiveConvId(target.id);
      setMessages(target.messages || []);
    } else {
      const fresh = createEmptyConversation(effectiveSessionId);
      setConversations([fresh]);
      setActiveConvId(fresh.id);
      setMessages([]);
    }
  }, [effectiveSessionId]);

  // Save conversations
  useEffect(() => {
    if (!activeConvId) return;
    setConversations((prev) => {
      const idx = prev.findIndex((c) => c.id === activeConvId);
      const now = Date.now();
      let updated: ArchivedConversation[];
      if (idx >= 0) {
        const curr = prev[idx];
        const newTitle = deriveConversationTitle(messages, t.agent.newChatTitle);
        updated = [...prev];
        updated[idx] = {
          ...curr,
          title: newTitle,
          messages,
          updatedAt: now,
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
      saveArchivedConversations(updated);
      return updated;
    });
    saveActiveConversationId(activeConvId);
  }, [messages, activeConvId, effectiveSessionId, t.agent.newChatTitle]);

  // Auto-focus and scroll restoration when opening or switching conversation
  useLayoutEffect(() => {
    if (isOpen) {
      if (inputRef.current) {
        inputRef.current.focus();
      }
      if (scrollRef.current) {
        const el = scrollRef.current;
        el.scrollTop = el.scrollHeight;
      }
    }
  }, [isOpen, activeConvId]);

  // Scroll listener for bottom button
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

  // Anchor new AI replies at start
  const scrollToLatestAssistant = () => {
    if (latestAssistantRef.current) {
      latestAssistantRef.current.scrollIntoView({ behavior: 'smooth', block: 'start' });
    } else {
      scrollToBottom();
    }
  };

  // Global keyboard typing router: start typing directly into message composer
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
        onClose();
        return;
      }
      if (e.key.length === 1 && !e.repeat) {
        if (inputRef.current) {
          inputRef.current.focus();
          setInputText((prev) => prev + e.key);
          e.preventDefault();
        }
      }
    };
    window.addEventListener('keydown', handleGlobalKeyDown);
    return () => window.removeEventListener('keydown', handleGlobalKeyDown);
  }, [isOpen, onClose]);

  const handleNewChat = () => {
    const fresh = createEmptyConversation(effectiveSessionId);
    setConversations((prev) => [fresh, ...prev]);
    setActiveConvId(fresh.id);
    setMessages([]);
    setInputText('');
    setAttachments([]);
    if (inputRef.current) inputRef.current.focus();
  };

  const handleSelectConv = (id: string) => {
    const target = conversations.find((c) => c.id === id);
    if (target) {
      setActiveConvId(target.id);
      setMessages(target.messages || []);
      setInputText('');
      setAttachments([]);
    }
  };

  const handleDeleteConv = (id: string) => {
    const remaining = conversations.filter((c) => c.id !== id);
    setConversations(remaining);
    saveArchivedConversations(remaining);
    if (activeConvId === id) {
      if (remaining.length > 0) {
        setActiveConvId(remaining[0].id);
        setMessages(remaining[0].messages || []);
      } else {
        handleNewChat();
      }
    }
  };

  const handleFileSelect = (e: React.ChangeEvent<HTMLInputElement>) => {
    const files = e.target.files;
    if (!files || files.length === 0) return;
    const newAtts: ChatAttachmentView[] = [];
    Array.from(files).forEach((file) => {
      const reader = new FileReader();
      reader.onload = () => {
        const res = reader.result as string;
        const base64 = res.includes(',') ? res.split(',')[1] : res;
        const kind = file.type.includes('image')
          ? 'image'
          : file.type.includes('pdf')
          ? 'pdf'
          : 'text';
        newAtts.push({
          id: `att-${Math.random().toString(36).slice(2, 7)}`,
          name: file.name,
          mimeType: file.type || 'text/plain',
          sizeBytes: file.size,
          kind,
          base64,
          dataUrl: res,
        });
        if (newAtts.length === files.length) {
          setAttachments((curr) => [...curr, ...newAtts]);
        }
      };
      reader.readAsDataURL(file);
    });
    if (fileInputRef.current) fileInputRef.current.value = '';
  };

  const handleSend = async () => {
    const textTrim = inputText.trim();
    if ((!textTrim && attachments.length === 0) || loading) return;

    const userMsg: ChatMessage = {
      id: `msg-${Date.now()}`,
      role: 'user',
      text: textTrim || (attachments.length > 0 ? `[${attachments.map((a) => a.name).join(', ')}]` : ''),
      attachments: [...attachments],
      createdAt: Date.now(),
    };

    setMessages((prev) => [...prev, userMsg]);
    setInputText('');
    setAttachments([]);
    setLoading(true);

    try {
      const historyPayload = messages.map((m) => ({
        role: m.role,
        text: m.text,
      }));

      const attPayload = userMsg.attachments?.map((a) => ({
        name: a.name,
        mimeType: a.mimeType,
        data: a.base64 || '',
      }));

      const res = await AIClient.streamAgentChat(
        {
          message: userMsg.text,
          attachments: attPayload && attPayload.length > 0 ? attPayload : undefined,
          history: historyPayload,
          activeSessionId: effectiveSessionId,
          language,
        },
        () => {}
      );

      const assistantMsg: ChatMessage = {
        id: `msg-${Date.now() + 1}`,
        role: 'assistant',
        text: res.text || 'Réponse enregistrée.',
        steps: res.toolSteps,
        artifacts: res.artifacts,
        createdAt: Date.now(),
      };

      setMessages((prev) => [...prev, assistantMsg]);
      if (res.artifacts?.pendingConfirmations?.length) {
        onMutationsCommitted?.({
          ok: true,
          status: 200,
          message: 'Mutations committed',
        });
      }
    } catch (err: any) {
      const errorMsg: ChatMessage = {
        id: `msg-${Date.now() + 1}`,
        role: 'assistant',
        text:
          err.serverMessage ||
          err.message ||
          'Une erreur est survenue lors du traitement avec ORM.',
        error: err.message || 'Error',
        createdAt: Date.now(),
      };
      setMessages((prev) => [...prev, errorMsg]);
    } finally {
      setLoading(false);
      if (inputRef.current) inputRef.current.focus();
      setTimeout(scrollToLatestAssistant, 60);
    }
  };

  const startVoiceCall = async () => {
    setIsVoiceMode(true);
    setCallState('connecting');
    setCallError(null);
    try {
      await AIClient.getLiveVoiceToken(effectiveSessionId, language);
      setCallState('listening');
    } catch (err: any) {
      setCallError(err?.message || 'Erreur de connexion');
      setCallState('error');
    }
  };

  const panelInner = (
    <div className="flex flex-col h-full bg-[#08080a] text-slate-100 relative overflow-hidden odak-agent-panel">
      {/* Ambient background glow */}
      <AmbientField state={loading ? 'thinking' : 'chat'} />

      {/* Header bar */}
      <div className="flex items-center justify-between px-4 py-3 border-b border-white/10 bg-[#0B0B0D]/90 backdrop-blur z-10">
        <div className="flex items-center gap-3">
          <button
            type="button"
            onClick={() => setIsArchiveOpen(true)}
            className="p-2 rounded-xl bg-white/[0.06] hover:bg-white/[0.1] text-slate-200 transition-colors"
            title="Archives"
          >
            <History className="w-4 h-4" />
          </button>
          <div className="flex items-center gap-2">
            <div className="w-8 h-8 rounded-full bg-amber-500/20 border border-amber-500/30 flex items-center justify-center text-amber-400 font-bold">
              <Bot className="w-4 h-4" />
            </div>
            <div>
              <h2 className="text-sm font-semibold text-white tracking-wide">ORM Assistant</h2>
              <p className="text-[10px] text-slate-400">
                {effectiveSessionCode ? `Session ${effectiveSessionCode}` : 'IA Intelligente'}
              </p>
            </div>
          </div>
        </div>

        <div className="flex items-center gap-2">
          {isVoiceMode ? (
            <button
              type="button"
              onClick={() => {
                setIsVoiceMode(false);
                setCallState('idle');
              }}
              className="p-2 rounded-xl bg-red-500/20 hover:bg-red-500/30 border border-red-500/40 text-red-300 transition-colors flex items-center gap-1.5 text-xs font-medium"
              title="Raccrocher"
            >
              <PhoneOff className="w-3.5 h-3.5" />
              <span className="hidden sm:inline">Raccrocher</span>
            </button>
          ) : (
            <button
              type="button"
              onClick={startVoiceCall}
              className="p-2 rounded-xl bg-amber-500/15 hover:bg-amber-500/25 border border-amber-500/30 text-amber-300 transition-colors flex items-center gap-1.5 text-xs font-medium"
              title="Appel vocal en direct (/api/ai/agent/live)"
            >
              <Phone className="w-3.5 h-3.5" />
              <span className="hidden sm:inline">Vocal</span>
            </button>
          )}
          <button
            type="button"
            onClick={handleNewChat}
            className="p-2 rounded-xl bg-white/[0.06] hover:bg-white/[0.1] text-slate-200 transition-colors"
            title="Nouvelle conversation"
          >
            <Plus className="w-4 h-4" />
          </button>
          <button
            type="button"
            onClick={onClose}
            className="p-2 rounded-xl bg-white/[0.06] hover:bg-white/[0.1] text-slate-300 hover:text-white transition-colors"
            title="Fermer"
          >
            <X className="w-4 h-4" />
          </button>
        </div>
      </div>

      {/* Main chat messages container */}
      <div
        ref={scrollRef}
        onScroll={handleScroll}
        className="flex-1 overflow-y-auto px-4 py-6 space-y-6 relative z-10 scroll-smooth items-start justify-start max-w-4xl mx-auto w-full"
      >
        {messages.length === 0 ? (
          <div className="h-full flex flex-col items-center justify-center text-center p-6 space-y-4">
            <div className="w-14 h-14 rounded-2xl bg-amber-500/15 border border-amber-500/30 flex items-center justify-center text-amber-400 shadow-lg">
              <Bot className="w-7 h-7" />
            </div>
            <div className="max-w-md space-y-1">
              <h3 className="text-base font-semibold text-white">Comment puis-je vous aider aujourd'hui ?</h3>
              <p className="text-xs text-slate-400">
                Posez vos questions sur les rattrapages, le planning ou demandez à l'IA d'traiter les demandes en arrière-plan.
              </p>
            </div>
          </div>
        ) : (
          messages.map((msg, idx) => {
            const isLatestAssistant =
              msg.role === 'assistant' &&
              idx === messages.map((m) => m.role).lastIndexOf('assistant');
            return (
              <div
                key={msg.id}
                ref={isLatestAssistant ? latestAssistantRef : undefined}
                className={`scroll-mt-4 flex items-start gap-3 ${
                  msg.role === 'user' ? 'justify-end' : 'justify-start'
                }`}
              >
                {msg.role === 'assistant' && (
                  <div className="w-7 h-7 rounded-xl bg-amber-500/20 border border-amber-500/30 flex items-center justify-center text-amber-400 shrink-0 mt-1">
                    <Bot className="w-3.5 h-3.5" />
                  </div>
                )}
                <div
                  className={`max-w-[85%] sm:max-w-[75%] rounded-2xl px-4 py-3 text-sm leading-relaxed ${
                    msg.role === 'user'
                      ? 'bg-amber-500 text-slate-950 font-medium rounded-tr-none'
                      : 'bg-[#141418] border border-white/10 text-slate-100 rounded-tl-none shadow-lg'
                  }`}
                >
                  {msg.attachments && msg.attachments.length > 0 && (
                    <div className="flex flex-wrap gap-2 mb-2">
                      {msg.attachments.map((att) => (
                        <div
                          key={att.id}
                          className="flex items-center gap-1.5 px-2.5 py-1 rounded-lg bg-black/30 border border-white/10 text-xs text-slate-200"
                        >
                          {att.kind === 'image' ? (
                            <ImageIcon className="w-3.5 h-3.5 text-amber-400" />
                          ) : (
                            <FileText className="w-3.5 h-3.5 text-amber-400" />
                          )}
                          <span className="truncate max-w-[120px]">{att.name}</span>
                        </div>
                      ))}
                    </div>
                  )}
                  <div className="prose prose-invert max-w-none text-xs sm:text-sm">
                    <ReactMarkdown remarkPlugins={[remarkGfm]}>{msg.text}</ReactMarkdown>
                  </div>
                  {msg.error && (
                    <div className="mt-2 flex items-center gap-1.5 text-xs text-red-400 bg-red-500/10 px-2 py-1 rounded-lg border border-red-500/20">
                      <AlertCircle className="w-3.5 h-3.5 shrink-0" />
                      <span>{msg.error}</span>
                    </div>
                  )}
                </div>
                {msg.role === 'user' && (
                  <div className="w-7 h-7 rounded-xl bg-slate-800 border border-white/10 flex items-center justify-center text-slate-300 shrink-0 mt-1">
                    <User className="w-3.5 h-3.5" />
                  </div>
                )}
              </div>
            );
          })
        )}

        {loading && (
          <div className="flex items-center gap-3">
            <div className="w-7 h-7 rounded-xl bg-amber-500/20 border border-amber-500/30 flex items-center justify-center text-amber-400 shrink-0">
              <Bot className="w-3.5 h-3.5" />
            </div>
            <div className="rounded-2xl rounded-tl-none px-4 py-3 bg-[#141418] border border-white/10 text-slate-300 text-xs flex items-center gap-2">
              <RefreshCw className="w-3.5 h-3.5 animate-spin text-amber-400" />
              <span>Traitement en cours par l'IA...</span>
            </div>
          </div>
        )}
      </div>

      {/* Scroll to bottom floating button */}
      {showScrollBottom && (
        <div className="absolute bottom-20 right-6 z-20">
          <button
            type="button"
            onClick={scrollToBottom}
            className="orm-scroll-bottom-btn w-9 h-9 rounded-full bg-[#1c1c24] border border-white/20 text-slate-200 flex items-center justify-center shadow-xl hover:bg-amber-500 hover:text-slate-950 transition-colors"
            title="Aller au dernier message"
          >
            <ArrowDown className="w-4 h-4" />
          </button>
        </div>
      )}

      {/* Input composer area */}
      <div
        className={`p-4 bg-[#0B0B0D] border-t border-white/10 relative z-10 ${
          keyboardOffset > 0 ? 'pb-3' : ''
        }`}
      >
        {attachments.length > 0 && (
          <div className="flex flex-wrap gap-2 mb-3 pb-2 border-b border-white/10">
            {attachments.map((att) => (
              <div
                key={att.id}
                className="flex items-center gap-2 px-3 py-1.5 rounded-xl bg-white/[0.06] border border-white/10 text-xs text-slate-200"
              >
                <span className="truncate max-w-[140px]">{att.name}</span>
                <button
                  type="button"
                  onClick={() => setAttachments((prev) => prev.filter((a) => a.id !== att.id))}
                  className="text-slate-400 hover:text-red-400"
                >
                  <X className="w-3 h-3" />
                </button>
              </div>
            ))}
          </div>
        )}

        <div className="flex items-end gap-2 max-w-4xl mx-auto">
          <input
            ref={fileInputRef}
            onChange={handleFileSelect}
            multiple
            accept="image/*,application/pdf,.csv,.txt"
            className="hidden"
          />
          <button
            type="button"
            onClick={() => fileInputRef.current?.click()}
            className="p-3 rounded-2xl bg-white/[0.06] hover:bg-white/[0.1] text-slate-300 hover:text-white transition-colors shrink-0"
            title="Ajouter un fichier"
          >
            <Paperclip className="w-4 h-4" />
          </button>

          <div className="flex-1 bg-[#141418] border border-white/10 rounded-2xl px-4 py-2.5 flex items-center gap-2 focus-within:border-amber-500/50 transition-colors">
            <textarea
              ref={inputRef}
              value={inputText}
              onChange={(e) => setInputText(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !e.shiftKey) {
                  e.preventDefault();
                  handleSend();
                }
              }}
              placeholder={t.agent.inputPlaceholder || 'Demander à ORM'}
              rows={1}
              className="w-full bg-transparent text-slate-100 placeholder-slate-500 text-xs sm:text-sm resize-none focus:outline-none max-h-32"
            />
          </div>

          <button
            type="button"
            onClick={handleSend}
            disabled={(!inputText.trim() && attachments.length === 0) || loading}
            className="p-3 rounded-2xl bg-amber-500 hover:bg-amber-400 disabled:opacity-40 disabled:hover:bg-amber-500 text-slate-950 font-bold transition-colors shrink-0 shadow-lg"
            title="Envoyer"
          >
            <Send className="w-4 h-4" />
          </button>
        </div>
      </div>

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

      {/* Voice Call Mode View */}
      {isVoiceMode && (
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
          onToggleMute={() => setCallMuted((m) => !m)}
          onEndCall={() => {
            setIsVoiceMode(false);
            setCallState('idle');
          }}
          onRetryCall={startVoiceCall}
        />
      )}
    </div>
  );

  return (
    <>
      {/* PC Floating Launcher with Shadow (Desktop & larger tablet only) */}
      {!isOpen && (
        <aside
          aria-label="ORM AI Chat Launcher"
          className="fixed bottom-6 right-6 z-40 hidden md:flex items-center justify-center pointer-events-auto"
        >
          <button
            type="button"
            onClick={onOpen}
            aria-label="Ouvrir ORM AI"
            className="group relative flex items-center justify-center p-2 rounded-full bg-transparent transition-all duration-300 hover:scale-105 active:scale-95 focus:outline-none cursor-pointer"
            style={{
              filter:
                'drop-shadow(0 14px 28px rgba(0,0,0,0.75)) drop-shadow(0 4px 12px rgba(245,158,11,0.25))',
            }}
          >
            {/* Floating shadow backdrop for desktop / tablet */}
            <span className="absolute inset-1.5 rounded-full bg-black/60 backdrop-blur-md -z-10 shadow-2xl ring-1 ring-white/10 transition-shadow duration-300 group-hover:shadow-[0_0_25px_rgba(245,158,11,0.35)]" />
            <img
              src="/chatbot.png"
              alt="ORM AI"
              className="w-14 h-14 object-contain select-none pointer-events-none drop-shadow-xl"
            />
          </button>
        </aside>
      )}

      {/* Main Chat Modal Panel */}
      {isOpen && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 backdrop-blur-sm lg:fixed lg:inset-0">
          <div className="w-full h-full lg:max-w-5xl lg:h-[88vh] lg:rounded-3xl lg:border lg:border-white/15 lg:shadow-2xl overflow-hidden flex flex-col">
            {panelInner}
          </div>
        </div>
      )}
    </>
  );
};
