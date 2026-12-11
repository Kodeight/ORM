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

function scopedStorageKey(baseKey: string, userEmail?: string | null): string {
  const clean = typeof userEmail === 'string' ? userEmail.trim().toLowerCase() : '';
  return clean ? `${baseKey}:${clean}` : baseKey;
}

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

export function mergeArchivedConversations(
  serverConversations: ArchivedConversation[],
  localConversations: ArchivedConversation[],
  deletedIds: string[] = []
): ArchivedConversation[] {
  const deletedSet = new Set(deletedIds.filter((id) => typeof id === 'string' && id.trim()));
  const byId = new Map<string, ArchivedConversation>();

  const absorb = (list: ArchivedConversation[]) => {
    for (const conv of list) {
      if (!conv || typeof conv.id !== 'string' || !Array.isArray(conv.messages)) continue;
      if (conv.messages.length === 0) continue;
      if (deletedSet.has(conv.id)) continue;
      const sanitized: ArchivedConversation = {
        ...conv,
        messages: stripEphemeralAttachmentsForStorage(conv.messages),
      };
      const prev = byId.get(conv.id);
      if (!prev) {
        byId.set(conv.id, sanitized);
      } else if (
        sanitized.updatedAt > prev.updatedAt ||
        (sanitized.updatedAt === prev.updatedAt && sanitized.messages.length > prev.messages.length)
      ) {
        byId.set(conv.id, sanitized);
      }
    }
  };

  absorb(serverConversations);
  absorb(localConversations);

  return [...byId.values()]
    .sort((a, b) => b.updatedAt - a.updatedAt)
    .slice(0, MAX_ARCHIVED_CONVERSATIONS);
}

function parseConversationList(raw: string | null): ArchivedConversation[] {
  if (!raw) return [];
  try {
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

export function loadArchivedConversations(userEmail?: string | null): ArchivedConversation[] {
  if (typeof window === 'undefined' || !window.localStorage) return [];
  try {
    const primaryKey = scopedStorageKey(CHAT_CONVERSATIONS_STORAGE_KEY, userEmail);
    const primary = parseConversationList(window.localStorage.getItem(primaryKey));
    if (primary.length > 0) return primary;
    if (primaryKey !== CHAT_CONVERSATIONS_STORAGE_KEY) {
      return parseConversationList(window.localStorage.getItem(CHAT_CONVERSATIONS_STORAGE_KEY));
    }
    return [];
  } catch {
    return [];
  }
}

export function saveArchivedConversations(
  conversations: ArchivedConversation[],
  userEmail?: string | null
): void {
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
    const key = scopedStorageKey(CHAT_CONVERSATIONS_STORAGE_KEY, userEmail);
    window.localStorage.setItem(key, JSON.stringify(sanitized));
  } catch {
    /* ignore storage quota or sandbox denial */
  }
}

export function loadActiveConversationId(userEmail?: string | null): string | null {
  if (typeof window === 'undefined' || !window.localStorage) return null;
  try {
    const key = scopedStorageKey(CHAT_ACTIVE_ID_STORAGE_KEY, userEmail);
    const val =
      window.localStorage.getItem(key) ||
      (key !== CHAT_ACTIVE_ID_STORAGE_KEY ? window.localStorage.getItem(CHAT_ACTIVE_ID_STORAGE_KEY) : null);
    return val && val.trim() ? val : null;
  } catch {
    return null;
  }
}

export function saveActiveConversationId(id: string | null, userEmail?: string | null): void {
  if (typeof window === 'undefined' || !window.localStorage) return;
  try {
    const key = scopedStorageKey(CHAT_ACTIVE_ID_STORAGE_KEY, userEmail);
    if (id) {
      window.localStorage.setItem(key, id);
    } else {
      window.localStorage.removeItem(key);
    }
  } catch {
    /* ignore storage errors */
  }
}
