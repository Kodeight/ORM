import { AgentArtifactsView, AgentToolStep } from '../../services/aiClient';

export interface ChatAttachmentView {
  id: string;
  name: string;
  mimeType: string;
  sizeBytes: number;
  kind: 'image' | 'pdf' | 'text';
  /** Base64 content kept in memory for sending; stripped when persisted to archive. */
  base64?: string;
  /** Lightweight preview URL in memory for thumbnails. */
  dataUrl?: string;
}

export interface ChatMessage {
  id: string;
  role: 'user' | 'assistant';
  text: string;
  attachments?: ChatAttachmentView[];
  steps?: AgentToolStep[];
  artifacts?: AgentArtifactsView;
  error?: string;
  createdAt: number;
}

export interface ArchivedConversation {
  id: string;
  title: string;
  sessionId?: string;
  createdAt: number;
  updatedAt: number;
  messages: ChatMessage[];
}

export const CHAT_CONVERSATIONS_STORAGE_KEY = 'orm_ai_conversations_v1';
export const CHAT_ACTIVE_ID_STORAGE_KEY = 'orm_ai_active_conv_v1';
const MAX_ARCHIVED_CONVERSATIONS = 40;

export function makeConversationId(): string {
  return `conv-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
}

export function createEmptyConversation(sessionId?: string): ArchivedConversation {
  const now = Date.now();
  return {
    id: makeConversationId(),
    title: '',
    sessionId,
    createdAt: now,
    updatedAt: now,
    messages: [],
  };
}

export function deriveConversationTitle(messages: ChatMessage[], fallbackTitle: string): string {
  const firstUser = messages.find((m) => m.role === 'user');
  const candidate = firstUser?.text.trim() || firstUser?.attachments?.[0]?.name || '';
  if (!candidate) return fallbackTitle;
  return candidate.length > 52 ? `${candidate.slice(0, 51)}…` : candidate;
}

export function stripEphemeralAttachmentsForStorage(messages: ChatMessage[]): ChatMessage[] {
  return messages.map((msg) => {
    if (!msg.attachments || msg.attachments.length === 0) return msg;
    return {
      ...msg,
      attachments: msg.attachments.map((att) => ({
        id: att.id,
        name: att.name,
        mimeType: att.mimeType,
        sizeBytes: att.sizeBytes,
        kind: att.kind,
      })),
    };
  });
}

export function loadArchivedConversations(): ArchivedConversation[] {
  if (typeof window === 'undefined' || !window.localStorage) return [];
  try {
    const raw = window.localStorage.getItem(CHAT_CONVERSATIONS_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter(
        (item): item is ArchivedConversation =>
          Boolean(
            item &&
              typeof item === 'object' &&
              typeof item.id === 'string' &&
              Array.isArray(item.messages) &&
              typeof item.updatedAt === 'number'
          )
      )
      .slice(0, MAX_ARCHIVED_CONVERSATIONS);
  } catch {
    return [];
  }
}

export function saveArchivedConversations(conversations: ArchivedConversation[]): void {
  if (typeof window === 'undefined' || !window.localStorage) return;
  try {
    const sanitized = conversations
      .filter((c) => c.messages.length > 0)
      .sort((a, b) => b.updatedAt - a.updatedAt)
      .slice(0, MAX_ARCHIVED_CONVERSATIONS)
      .map((c) => ({
        ...c,
        messages: stripEphemeralAttachmentsForStorage(c.messages),
      }));
    window.localStorage.setItem(CHAT_CONVERSATIONS_STORAGE_KEY, JSON.stringify(sanitized));
  } catch {
    /* ignore storage quota or sandbox denial */
  }
}

export function loadActiveConversationId(): string | null {
  if (typeof window === 'undefined' || !window.localStorage) return null;
  try {
    const val = window.localStorage.getItem(CHAT_ACTIVE_ID_STORAGE_KEY);
    return val && val.trim() ? val : null;
  } catch {
    return null;
  }
}

export function saveActiveConversationId(id: string | null): void {
  if (typeof window === 'undefined' || !window.localStorage) return;
  try {
    if (id) {
      window.localStorage.setItem(CHAT_ACTIVE_ID_STORAGE_KEY, id);
    } else {
      window.localStorage.removeItem(CHAT_ACTIVE_ID_STORAGE_KEY);
    }
  } catch {
    /* ignore storage errors */
  }
}
