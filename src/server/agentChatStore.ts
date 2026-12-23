/**
 * @file agentChatStore.ts
 * Server-only unified persistence for ORM AI chat conversations scoped strictly
 * per authenticated user account (`user_email`), shared identically across PC and
 * mobile sessions. Persists to PostgreSQL (`DATABASE_URL`) with atomic disk fallback.
 */

import fs from 'fs';
import path from 'path';
import {
  ensureRlsOnceOn,
  executeDb,
  getDualDbManager,
  hasAnyDatabaseConfigured,
  runInitOnceOn,
} from './db.ts';
import { ensureAgentChatTableOn, type DbClientLike } from './dbSchema.ts';
import { recordMutationAndSync } from './dbReplication.ts';
import { isOutageError, type DbRole } from './dbFailover.ts';
import {
  classifyDbError,
  DatabaseUnavailableError,
  sanitizeDbErrorMessage,
} from './dbConfig.ts';

if (typeof window !== 'undefined') {
  throw new Error('FATAL: src/server/agentChatStore.ts is server-only and must never be loaded in browser bundles.');
}

const DEFAULT_CHAT_DATA_FILE = path.resolve(process.cwd(), '.agent-chat-data.json');
const MAX_CONVERSATIONS = 40;
const MAX_MESSAGES_PER_CONVERSATION = 120;
const MAX_MESSAGE_TEXT_CHARS = 60_000;
const MAX_DELETED_TOMBSTONES = 100;
const MAX_SERIALIZED_HISTORY_BYTES = 4 * 1024 * 1024; // 4 MB safety ceiling

export interface StoredAttachmentMeta {
  id: string;
  name: string;
  mimeType: string;
  sizeBytes: number;
  kind: 'image' | 'pdf' | 'text';
}

export interface StoredChatMessage {
  id: string;
  role: 'user' | 'assistant';
  text: string;
  attachments?: StoredAttachmentMeta[];
  steps?: unknown[];
  artifacts?: unknown;
  error?: string;
  createdAt: number;
}

export interface StoredConversation {
  id: string;
  title: string;
  sessionId?: string;
  createdAt: number;
  updatedAt: number;
  messages: StoredChatMessage[];
}

export interface DeletedConversationEntry {
  id: string;
  deletedAt: number;
}

export interface UserChatHistoryPayload {
  conversations: StoredConversation[];
  activeConversationId: string | null;
  deletedConversations: DeletedConversationEntry[];
  updatedAt: string;
}

export interface AgentChatStoreOptions {
  diskPath?: string;
  usePg?: boolean;
}

async function ensureAgentChatTableOnRole(pool: DbClientLike, role: DbRole): Promise<void> {
  await runInitOnceOn(role, pool, 'agent_chat_history', async (db) => {
    await ensureAgentChatTableOn(db);
    await ensureRlsOnceOn(role, db, ['agent_chat_history']);
  }).catch((err) => {
    console.error(`[agentChatStore:${role}] Failed to initialize agent_chat_history table:`, sanitizeDbErrorMessage(err));
  });
}

if (hasAnyDatabaseConfigured()) {
  const initialPool = getDualDbManager().getPrimaryPool();
  if (initialPool) {
    void ensureAgentChatTableOnRole(initialPool, 'primary');
  }
}

export function normalizeUserEmailKey(email: string): string {
  const normalized = String(email || '').trim().toLowerCase().slice(0, 255);
  if (!normalized || !normalized.includes('@')) {
    throw new Error('INVALID_USER_EMAIL');
  }
  return normalized;
}

function emptyPayload(): UserChatHistoryPayload {
  return {
    conversations: [],
    activeConversationId: null,
    deletedConversations: [],
    updatedAt: new Date(0).toISOString(),
  };
}

function sanitizeAttachment(raw: unknown): StoredAttachmentMeta | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  const id = typeof r.id === 'string' ? r.id.trim().slice(0, 100) : '';
  const name = typeof r.name === 'string' ? r.name.trim().slice(0, 200) : '';
  const mimeType = typeof r.mimeType === 'string' ? r.mimeType.trim().slice(0, 120) : 'application/octet-stream';
  const kind = r.kind === 'image' || r.kind === 'pdf' || r.kind === 'text' ? r.kind : 'text';
  const sizeBytes = typeof r.sizeBytes === 'number' && Number.isFinite(r.sizeBytes) ? Math.max(0, r.sizeBytes) : 0;
  if (!name) return null;
  return {
    id: id || `att-${Math.random().toString(36).slice(2, 8)}`,
    name,
    mimeType,
    sizeBytes,
    kind,
  };
}

function sanitizeMessage(raw: unknown): StoredChatMessage | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  const id = typeof r.id === 'string' ? r.id.trim().slice(0, 120) : '';
  const role = r.role === 'user' || r.role === 'assistant' ? r.role : null;
  const text = typeof r.text === 'string' ? r.text.slice(0, MAX_MESSAGE_TEXT_CHARS) : '';
  const createdAt = typeof r.createdAt === 'number' && Number.isFinite(r.createdAt) ? r.createdAt : Date.now();
  if (!id || !role) return null;

  const cleanAttachments = Array.isArray(r.attachments)
    ? r.attachments.map(sanitizeAttachment).filter((a): a is StoredAttachmentMeta => Boolean(a)).slice(0, 8)
    : undefined;

  const msg: StoredChatMessage = {
    id,
    role,
    text,
    createdAt,
  };
  if (cleanAttachments && cleanAttachments.length > 0) {
    msg.attachments = cleanAttachments;
  }
  if (Array.isArray(r.steps) && r.steps.length > 0) {
    msg.steps = r.steps.slice(0, 24);
  }
  if (r.artifacts && typeof r.artifacts === 'object' && !Array.isArray(r.artifacts)) {
    msg.artifacts = r.artifacts;
  }
  if (typeof r.error === 'string' && r.error.trim()) {
    msg.error = r.error.slice(0, 500);
  }
  return msg;
}

export function sanitizeConversation(raw: unknown): StoredConversation | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  const id = typeof r.id === 'string' ? r.id.trim().slice(0, 120) : '';
  if (!id) return null;
  const messages = Array.isArray(r.messages)
    ? r.messages.map(sanitizeMessage).filter((m): m is StoredChatMessage => Boolean(m)).slice(-MAX_MESSAGES_PER_CONVERSATION)
    : [];
  if (messages.length === 0) return null;

  const createdAt = typeof r.createdAt === 'number' && Number.isFinite(r.createdAt) ? r.createdAt : messages[0].createdAt;
  const updatedAt =
    typeof r.updatedAt === 'number' && Number.isFinite(r.updatedAt)
      ? r.updatedAt
      : messages[messages.length - 1].createdAt;

  const out: StoredConversation = {
    id,
    title: typeof r.title === 'string' ? r.title.slice(0, 200) : '',
    createdAt,
    updatedAt,
    messages,
  };
  if (typeof r.sessionId === 'string' && r.sessionId.trim()) {
    out.sessionId = r.sessionId.trim().slice(0, 100);
  }
  return out;
}

function sanitizeStoredPayload(raw: unknown): UserChatHistoryPayload {
  if (!raw || typeof raw !== 'object') return emptyPayload();
  const r = raw as Record<string, unknown>;
  const conversations = Array.isArray(r.conversations)
    ? r.conversations
        .map(sanitizeConversation)
        .filter((c): c is StoredConversation => Boolean(c))
        .sort((a, b) => b.updatedAt - a.updatedAt)
        .slice(0, MAX_CONVERSATIONS)
    : [];
  const deletedConversations = Array.isArray(r.deletedConversations)
    ? r.deletedConversations
        .filter(
          (d): d is DeletedConversationEntry =>
            Boolean(
              d &&
                typeof d === 'object' &&
                typeof (d as any).id === 'string' &&
                (d as any).id.trim() &&
                typeof (d as any).deletedAt === 'number' &&
                Number.isFinite((d as any).deletedAt)
            )
        )
        .map((d) => ({ id: d.id.trim().slice(0, 120), deletedAt: d.deletedAt }))
        .sort((a, b) => b.deletedAt - a.deletedAt)
        .slice(0, MAX_DELETED_TOMBSTONES)
    : [];
  const activeConversationId =
    typeof r.activeConversationId === 'string' && r.activeConversationId.trim()
      ? r.activeConversationId.trim().slice(0, 120)
      : null;
  return {
    conversations,
    activeConversationId,
    deletedConversations,
    updatedAt: typeof r.updatedAt === 'string' ? r.updatedAt : new Date().toISOString(),
  };
}

/**
 * Pure cross-device merge: combines PC & mobile conversation updates without
 * dropping concurrent threads while honoring explicit deletions (`deletedIds`).
 */
export function mergeUserChatHistory(
  existing: UserChatHistoryPayload,
  incoming: {
    conversations?: unknown[];
    activeConversationId?: string | null;
    deletedIds?: string[];
  },
  nowMs = Date.now()
): UserChatHistoryPayload {
  const tombstoneMap = new Map<string, number>();
  for (const d of existing.deletedConversations || []) {
    tombstoneMap.set(d.id, Math.max(tombstoneMap.get(d.id) || 0, d.deletedAt));
  }
  const explicitDeleted = new Set<string>();
  if (Array.isArray(incoming.deletedIds)) {
    for (const rawId of incoming.deletedIds) {
      if (typeof rawId === 'string' && rawId.trim()) {
        const cleanId = rawId.trim().slice(0, 120);
        explicitDeleted.add(cleanId);
        tombstoneMap.set(cleanId, Math.max(tombstoneMap.get(cleanId) || 0, nowMs));
      }
    }
  }

  const byId = new Map<string, StoredConversation>();
  const absorb = (list: unknown[]) => {
    for (const item of list) {
      const conv = sanitizeConversation(item);
      if (!conv) continue;
      if (explicitDeleted.has(conv.id)) continue;
      const deletedAt = tombstoneMap.get(conv.id);
      if (deletedAt && conv.updatedAt <= deletedAt) continue;

      const prev = byId.get(conv.id);
      if (!prev) {
        byId.set(conv.id, conv);
      } else if (
        conv.updatedAt > prev.updatedAt ||
        (conv.updatedAt === prev.updatedAt && conv.messages.length > prev.messages.length)
      ) {
        byId.set(conv.id, conv);
      }
    }
  };

  absorb(existing.conversations || []);
  if (Array.isArray(incoming.conversations)) {
    absorb(incoming.conversations);
  }

  const conversations = [...byId.values()]
    .sort((a, b) => b.updatedAt - a.updatedAt)
    .slice(0, MAX_CONVERSATIONS);

  const deletedConversations = [...tombstoneMap.entries()]
    .map(([id, deletedAt]) => ({ id, deletedAt }))
    .sort((a, b) => b.deletedAt - a.deletedAt)
    .slice(0, MAX_DELETED_TOMBSTONES);

  let nextActiveId: string | null = existing.activeConversationId || null;
  if (incoming.activeConversationId !== undefined) {
    if (typeof incoming.activeConversationId === 'string' && incoming.activeConversationId.trim()) {
      const candidate = incoming.activeConversationId.trim().slice(0, 120);
      nextActiveId = explicitDeleted.has(candidate) ? (conversations[0]?.id || null) : candidate;
    } else if (incoming.activeConversationId === null) {
      nextActiveId = conversations[0]?.id || null;
    }
  }
  if (nextActiveId && explicitDeleted.has(nextActiveId)) {
    nextActiveId = conversations[0]?.id || null;
  }

  return {
    conversations,
    activeConversationId: nextActiveId,
    deletedConversations,
    updatedAt: new Date(nowMs).toISOString(),
  };
}

function readDiskMap(diskPath: string): Record<string, UserChatHistoryPayload> {
  try {
    if (!fs.existsSync(diskPath)) return {};
    const raw = fs.readFileSync(diskPath, 'utf-8');
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, UserChatHistoryPayload>;
    }
  } catch (err) {
    console.error('[agentChatStore] Failed to read disk history:', err);
  }
  return {};
}

function writeDiskMap(diskPath: string, map: Record<string, UserChatHistoryPayload>): void {
  try {
    const tmp = `${diskPath}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(map, null, 2), 'utf-8');
    fs.renameSync(tmp, diskPath);
  } catch (err) {
    console.error('[agentChatStore] Failed to write disk history:', err);
  }
}

export async function getUserChatHistoryVersionAsync(
  userEmail: string,
  options?: AgentChatStoreOptions
): Promise<string | null> {
  const emailKey = normalizeUserEmailKey(userEmail);
  const usePg = options?.usePg !== false && hasAnyDatabaseConfigured();
  const diskPath = options?.diskPath || DEFAULT_CHAT_DATA_FILE;

  if (usePg) {
    try {
      const { result } = await executeDb('agent_chat.version', async (pool, role) => {
        await ensureAgentChatTableOnRole(pool, role);
        const res = await pool.query(
          `SELECT updated_at FROM agent_chat_history WHERE user_email = $1 LIMIT 1`,
          [emailKey]
        );
        if (res.rows.length > 0 && res.rows[0].updated_at) {
          return String(res.rows[0].updated_at);
        }
        return null;
      });
      return result;
    } catch (err) {
      const classified = classifyDbError(err);
      if (err instanceof DatabaseUnavailableError) throw err;
      if (classified.isOutage || isOutageError(err)) {
        throw new DatabaseUnavailableError(
          classified.isQuota
            ? 'DATABASE_QUOTA_EXCEEDED'
            : classified.code === 'ALL_DATABASES_UNAVAILABLE'
              ? 'ALL_DATABASES_UNAVAILABLE'
              : 'DATABASE_UNAVAILABLE',
          classified.message,
          classified.isQuota
        );
      }
      throw err;
    }
  }

  const diskMap = readDiskMap(diskPath);
  return diskMap[emailKey]?.updatedAt || null;
}

export async function getUserChatHistoryAsync(
  userEmail: string,
  options?: AgentChatStoreOptions
): Promise<UserChatHistoryPayload> {
  const emailKey = normalizeUserEmailKey(userEmail);
  const usePg = options?.usePg !== false && hasAnyDatabaseConfigured();
  const diskPath = options?.diskPath || DEFAULT_CHAT_DATA_FILE;

  if (usePg) {
    try {
      const { result } = await executeDb('agent_chat.read', async (pool, role) => {
        await ensureAgentChatTableOnRole(pool, role);
        const res = await pool.query(
          `SELECT payload FROM agent_chat_history WHERE user_email = $1 LIMIT 1`,
          [emailKey]
        );
        if (res.rows.length > 0 && res.rows[0].payload) {
          const raw = typeof res.rows[0].payload === 'string' ? JSON.parse(res.rows[0].payload) : res.rows[0].payload;
          return sanitizeStoredPayload(raw);
        }
        return null;
      });
      return result || emptyPayload();
    } catch (err) {
      const classified = classifyDbError(err);
      console.error('[agentChatStore] PostgreSQL read FAILED:', sanitizeDbErrorMessage(err));
      if (err instanceof DatabaseUnavailableError) throw err;
      if (classified.isOutage || isOutageError(err)) {
        throw new DatabaseUnavailableError(
          classified.isQuota
            ? 'DATABASE_QUOTA_EXCEEDED'
            : classified.code === 'ALL_DATABASES_UNAVAILABLE'
              ? 'ALL_DATABASES_UNAVAILABLE'
              : 'DATABASE_UNAVAILABLE',
          classified.message,
          classified.isQuota
        );
      }
      throw err;
    }
  }

  const diskMap = readDiskMap(diskPath);
  return diskMap[emailKey] ? sanitizeStoredPayload(diskMap[emailKey]) : emptyPayload();
}

export async function syncUserChatHistoryAsync(
  userEmail: string,
  incoming: {
    conversations?: unknown[];
    activeConversationId?: string | null;
    deletedIds?: string[];
  },
  options?: AgentChatStoreOptions
): Promise<UserChatHistoryPayload> {
  const emailKey = normalizeUserEmailKey(userEmail);
  const usePg = options?.usePg !== false && hasAnyDatabaseConfigured();
  const diskPath = options?.diskPath || DEFAULT_CHAT_DATA_FILE;

  // Read existing strictly from the same active store (throws 503 cleanly on outage
  // instead of silently merging against an empty array).
  const existing = await getUserChatHistoryAsync(emailKey, options);
  const merged = mergeUserChatHistory(existing, incoming);
  const payloadStr = JSON.stringify(merged);

  if (Buffer.byteLength(payloadStr, 'utf-8') > MAX_SERIALIZED_HISTORY_BYTES) {
    throw new Error('PAYLOAD_TOO_LARGE');
  }

  if (usePg) {
    try {
      const { role } = await executeDb('agent_chat.write', async (pool, activeRole) => {
        await ensureAgentChatTableOnRole(pool, activeRole);
        await pool.query(
          `INSERT INTO agent_chat_history (user_email, payload, updated_at) VALUES ($1, $2, $3)
           ON CONFLICT (user_email) DO UPDATE SET payload = EXCLUDED.payload, updated_at = EXCLUDED.updated_at`,
          [emailKey, payloadStr, merged.updatedAt]
        );
      });
      await recordMutationAndSync(getDualDbManager(), role, {
        tableName: 'agent_chat_history',
        recordKey: emailKey,
        operation: 'UPSERT',
        payload: { user_email: emailKey, payload: payloadStr, updated_at: merged.updatedAt },
        updatedAtTs: Date.parse(merged.updatedAt) || Date.now(),
      }).catch((outboxErr) => {
        console.warn('[agentChatStore] Outbox mirror warning after commit:', sanitizeDbErrorMessage(outboxErr));
      });
    } catch (err) {
      const classified = classifyDbError(err);
      console.error('[agentChatStore] PostgreSQL write FAILED:', sanitizeDbErrorMessage(err));
      if (err instanceof DatabaseUnavailableError) throw err;
      if (classified.isOutage || isOutageError(err)) {
        throw new DatabaseUnavailableError(
          classified.isQuota
            ? 'DATABASE_QUOTA_EXCEEDED'
            : classified.code === 'ALL_DATABASES_UNAVAILABLE'
              ? 'ALL_DATABASES_UNAVAILABLE'
              : 'DATABASE_UNAVAILABLE',
          classified.message,
          classified.isQuota
        );
      }
      throw new Error('DATABASE_WRITE_FAILED');
    }
  }

  const diskMap = readDiskMap(diskPath);
  diskMap[emailKey] = merged;
  writeDiskMap(diskPath, diskMap);

  return merged;
}
