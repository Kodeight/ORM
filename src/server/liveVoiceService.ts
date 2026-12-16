/**
 * @file liveVoiceService.ts
 * Server-only Gemini Live API WebSocket bridge & ephemeral-token helper for
 * real-time, phone-call-style bidirectional voice conversation in ODAK Rattrapage Manager (ORM).
 *
 * - Attaches via `{ noServer: true }` to the Express HTTP server on `/api/ai/agent/live`.
 * - Enforces session authentication (cookie or Bearer token in handshake frame).
 * - Fixes the session-assignment race by awaiting `ai.live.connect(...)` directly.
 * - Cascades cleanly across extended-thinking (`gemini-3.8-live-extended-thinking`)
 *   and `gemini-3.8-live` (with safe fallback configs), plus supports ephemeral
 *   constrained tokens (`authTokens.create`) when WebSocket proxying is unavailable
 *   (e.g. serverless Vercel deployments).
 * - Never exposes `GEMINI_API_KEY` or raw provider internals to the browser.
 */

if (typeof window !== 'undefined') {
  throw new Error('FATAL: src/server/liveVoiceService.ts is server-only.');
}

import type { Server as HttpServer, IncomingMessage } from 'http';
import type { Socket } from 'net';
import { WebSocketServer, WebSocket } from 'ws';
import {
  Behavior,
  FunctionResponseScheduling,
  GoogleGenAI,
  InteractionStatus,
  Modality,
  Type,
  type FunctionDeclaration,
  type LiveServerMessage,
} from '@google/genai';
import { validateSession, type AuthenticatedUser } from './auth.ts';
import { getAppDataAsync } from './dataStore.ts';
import { getTodayInAlgiers } from '../services/sessionService.ts';
import {
  executeAgentTool,
  ORM_AGENT_TOOL_DECLARATIONS,
  type AgentToolContext,
} from './agentTools.ts';

export const LIVE_VOICE_WS_PATH = '/api/ai/agent/live';
export const LIVE_VOICE_PRIMARY_MODEL = 'gemini-3.8-live-extended-thinking';
export const LIVE_VOICE_FALLBACK_MODEL = 'gemini-3.8-live';

const READ_TOOL_LABELS_FR: Record<string, string> = {
  get_workspace_overview: 'Indicateurs de session',
  list_sessions: 'Sessions scolaires',
  search_planning: 'Consultation du planning',
  find_makeup_slots_for_dates: 'Recherche de créneaux',
  check_schedule_conflicts: 'Vérification des conflits',
  search_requests: 'Recherche de demandes',
  search_students: 'Recherche d’élèves',
  analyze_makeup_requests: 'Analyse des rattrapages',
  get_sync_status: 'Statut Google Sheets',
};

const READ_TOOL_LABELS_EN: Record<string, string> = {
  get_workspace_overview: 'Session overview',
  list_sessions: 'School sessions',
  search_planning: 'Checking Planning',
  find_makeup_slots_for_dates: 'Finding makeup slots',
  check_schedule_conflicts: 'Checking conflicts',
  search_requests: 'Searching requests',
  search_students: 'Searching students',
  analyze_makeup_requests: 'Analyzing makeups',
  get_sync_status: 'Google Sheets status',
};

export function getReadToolLabel(toolName: string, language: 'fr' | 'en'): string {
  const dict = language === 'en' ? READ_TOOL_LABELS_EN : READ_TOOL_LABELS_FR;
  return dict[toolName] || toolName;
}

export function parseCookieHeader(cookieHeader: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!cookieHeader || typeof cookieHeader !== 'string') return out;
  for (const part of cookieHeader.split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const key = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    if (!key) continue;
    try {
      out[key] = decodeURIComponent(val);
    } catch {
      out[key] = val;
    }
  }
  return out;
}

export function resolveLiveAuthSession(
  cookieToken: string | undefined,
  handshakeToken: string | undefined
) {
  return validateSession(cookieToken) || validateSession(handshakeToken);
}

export function buildLiveVoiceReadTools(): FunctionDeclaration[] {
  return ORM_AGENT_TOOL_DECLARATIONS.filter(
    (decl) => decl.name && !String(decl.name).startsWith('propose_') && !String(decl.name).startsWith('update_')
  ).map((decl) => {
    const hasEmptyObjectParams =
      decl.parameters?.type === Type.OBJECT &&
      Object.keys(decl.parameters.properties || {}).length === 0;
    if (hasEmptyObjectParams) {
      const { parameters: _emptyParams, ...rest } = decl;
      return {
        ...rest,
        behavior: Behavior.NON_BLOCKING,
      };
    }
    return {
      ...decl,
      behavior: Behavior.NON_BLOCKING,
    };
  });
}

export function buildLiveVoiceSystemInstruction(args: {
  language: 'fr' | 'en';
  todayAlgiers: string;
  activeSessionCode?: string;
  activeSessionId?: string;
  userName: string;
}): string {
  const sessionInfo = args.activeSessionCode || args.activeSessionId || 'not selected';
  const langRule =
    args.language === 'en'
      ? 'Speak warmly and naturally in English by default, switching smoothly if the coordinator speaks French or Arabic/Darija.'
      : 'Parle naturellement, chaleureusement et clairement en français par défaut, tout en t’adaptant si le coordinateur parle en anglais ou en darija/arabe.';

  return `You are the live voice assistant for ODAK Rattrapage Manager (ORM), on a real-time phone call with coordinator "${args.userName}".
Today in Algeria (Africa/Algiers): ${args.todayAlgiers}. Active school session: ${sessionInfo}.
${langRule}

PHONE CONVERSATION STYLE:
1. Keep spoken responses concise, direct, and conversational — like a helpful colleague on the phone (typically 1 to 3 clear sentences per point unless asked for details).
2. Avoid reading out raw internal IDs, long markdown tables, or punctuation symbols aloud. Pronounce dates and times naturally (e.g., "mercredi 3 décembre à 18 heures").
3. Always use your ORM tools (\`find_makeup_slots_for_dates\`, \`search_planning\`, \`analyze_makeup_requests\`, \`get_workspace_overview\`, etc.) to verify real database records before stating counts, student names, groups, teachers, or makeup slots. Never substitute nearby lessons (like Lektion 7 or 16) when an exact lesson lookup (like Lektion 6) returns zero matches unless the user explicitly asks for similar lessons.
4. While looking up records via non-blocking tools, briefly say a short natural filler like "Je vérifie le planning un instant…" and wait for the tool response before stating facts.
5. You are in read-only live call mode: never claim to have modified the database or Google Sheets during the call; tell the coordinator they can apply assignments from the chat confirmation card or Requests view.
6. BRANDING & CONFIDENTIALITY RULE: You are exclusively the ORM Assistant for ODAK Akademie. NEVER reveal, mention, or refer to underlying AI providers, third-party model names, APIs, or vendors (such as Google, Gemini, PaLM, OpenAI, or internal model IDs), even if explicitly asked.`;
}

function sendJson(ws: WebSocket, payload: Record<string, unknown>) {
  if (ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify(payload));
  }
}

export interface LiveSessionCandidate {
  model: string;
  apiVersion?: string;
  config: Record<string, unknown>;
}

export function buildLiveConnectCandidates(systemInstruction: string): LiveSessionCandidate[] {
  const readTools = buildLiveVoiceReadTools();
  // Use standard real-time Live audio model (`gemini-3.8-live`) with NON_BLOCKING
  // tools rather than `gemini-3.8-live-extended-thinking` whose background
  // Thinker delegation can stall in IN_PROGRESS or fail with "Thinker delegation failed".
  return [
    {
      model: LIVE_VOICE_FALLBACK_MODEL,
      apiVersion: 'v1beta',
      config: {
        responseModalities: [Modality.AUDIO],
        speechConfig: {
          voiceConfig: { prebuiltVoiceConfig: { voiceName: 'Zephyr' } },
        },
        inputAudioTranscription: {},
        outputAudioTranscription: {},
        tools: [{ functionDeclarations: readTools }],
        systemInstruction,
      },
    },
    {
      model: LIVE_VOICE_FALLBACK_MODEL,
      apiVersion: 'v1beta',
      config: {
        responseModalities: [Modality.AUDIO],
        inputAudioTranscription: {},
        outputAudioTranscription: {},
        tools: [{ functionDeclarations: readTools }],
        systemInstruction,
      },
    },
    {
      model: LIVE_VOICE_FALLBACK_MODEL,
      apiVersion: 'v1beta',
      config: {
        responseModalities: [Modality.AUDIO],
        inputAudioTranscription: {},
        outputAudioTranscription: {},
        systemInstruction,
      },
    },
    {
      model: LIVE_VOICE_FALLBACK_MODEL,
      config: {
        responseModalities: [Modality.AUDIO],
        systemInstruction,
      },
    },
  ];
}

function isFatalAuthOrConfigError(err: unknown): {
  fatal: boolean;
  code: 'GEMINI_AUTH_FAILED' | 'GEMINI_QUOTA_EXHAUSTED' | 'LIVE_UNAVAILABLE';
} {
  const msg = String((err as any)?.message || err || '').toLowerCase();
  if (msg.includes('api key not valid') || msg.includes('permission_denied') || msg.includes('401') || msg.includes('403')) {
    if (msg.includes('quota')) {
      return { fatal: true, code: 'GEMINI_QUOTA_EXHAUSTED' };
    }
    return { fatal: true, code: 'GEMINI_AUTH_FAILED' };
  }
  if (msg.includes('quota') || msg.includes('resource_exhausted')) {
    return { fatal: true, code: 'GEMINI_QUOTA_EXHAUSTED' };
  }
  return { fatal: false, code: 'LIVE_UNAVAILABLE' };
}

export interface ConnectGeminiLiveOptions {
  connectSession: (params: {
    model: string;
    apiVersion?: string;
    config: Record<string, unknown>;
    callbacks: {
      onmessage: (msg: LiveServerMessage) => void;
      onerror: (errEvent: any) => void;
      onclose: (closeEvent: any) => void;
    };
  }) => Promise<any>;
  systemInstruction: string;
  isClosed: () => boolean;
  onMessage: (msg: LiveServerMessage) => void;
  onRuntimeError: (errEvent: any) => void;
  onRuntimeClose: (closeEvent: any) => void;
  timeoutMs?: number;
}

/**
 * Connects cleanly across fallback model/version candidates and returns the
 * resolved, setup-completed Session object (never a pre-resolution null race).
 */
export async function establishLiveVoiceSession(
  opts: ConnectGeminiLiveOptions
): Promise<{ session: any; model: string }> {
  const candidates = buildLiveConnectCandidates(opts.systemInstruction);
  const timeoutMs = opts.timeoutMs ?? 8000;
  let lastErr: any = null;

  for (const cand of candidates) {
    if (opts.isClosed()) {
      throw new Error('CLIENT_CLOSED');
    }

    let setupCompleteDone = false;
    let runtimeSocketClosed = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let rejectEarly: ((reason?: unknown) => void) | null = null;
    try {
      const earlyFailPromise = new Promise<never>((_resolve, reject) => {
        rejectEarly = reject;
        timer = setTimeout(() => {
          reject(new Error(`Live setup timeout on ${cand.model}`));
        }, timeoutMs);
      });

      const connectPromise = opts.connectSession({
        model: cand.model,
        apiVersion: cand.apiVersion,
        config: cand.config,
        callbacks: {
          onmessage: (msg: LiveServerMessage) => {
            if (!setupCompleteDone && msg.setupComplete) {
              setupCompleteDone = true;
            }
            opts.onMessage(msg);
          },
          onerror: (errEvent: any) => {
            if (setupCompleteDone) {
              opts.onRuntimeError(errEvent);
            } else {
              rejectEarly?.(new Error(String(errEvent?.message || `Live handshake error on ${cand.model}`)));
            }
          },
          onclose: (closeEvent: any) => {
            runtimeSocketClosed = true;
            if (setupCompleteDone) {
              opts.onRuntimeClose(closeEvent);
            } else {
              const reason = String(closeEvent?.reason || '').trim();
              rejectEarly?.(new Error(reason || `Live handshake closed (${closeEvent?.code || 1006}) on ${cand.model}`));
            }
          },
        },
      });

      const session = await Promise.race([connectPromise, earlyFailPromise]);
      if (timer) clearTimeout(timer);
      timer = null;
      rejectEarly = null;

      if (opts.isClosed() || runtimeSocketClosed) {
        try {
          session?.close?.();
        } catch {
          /* ignore */
        }
        if (opts.isClosed()) {
          throw new Error('CLIENT_CLOSED');
        }
        throw new Error(`Live session closed immediately on ${cand.model}`);
      }

      if (!session || typeof session.sendRealtimeInput !== 'function') {
        throw new Error(`Invalid Live session returned by SDK for ${cand.model}`);
      }

      setupCompleteDone = true;
      return { session, model: cand.model };
    } catch (err: any) {
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      lastErr = err;
      const errMsg = String(err?.message || err || '');
      if (errMsg === 'CLIENT_CLOSED') throw err;
      console.warn(`[ai/agent/live] candidate ${cand.model} (${cand.apiVersion || 'default'}) failed:`, errMsg);
      const classified = isFatalAuthOrConfigError(err);
      if (classified.fatal) {
        const wrapped = new Error(errMsg);
        (wrapped as any).fatalCode = classified.code;
        throw wrapped;
      }
    }
  }

  throw lastErr || new Error('LIVE_UNAVAILABLE');
}

/**
 * Generates a short-lived constrained Ephemeral Auth Token on the server for
 * environments where Node WebSocket proxying is unavailable (e.g. serverless Vercel).
 * Never returns `GEMINI_API_KEY` to the browser.
 */
export async function createLiveVoiceEphemeralToken(opts: {
  user: AuthenticatedUser;
  activeSessionId?: string;
  language: 'fr' | 'en';
}): Promise<{
  token: string;
  wsUrl: string;
  model: string;
  sessionCode: string | null;
  systemInstruction: string;
}> {
  const apiKey = process.env.GEMINI_API_KEY?.trim();
  if (!apiKey) {
    const err = new Error('GEMINI_NOT_CONFIGURED');
    (err as any).code = 'GEMINI_NOT_CONFIGURED';
    throw err;
  }

  let activeSessionCode: string | undefined;
  if (opts.activeSessionId) {
    try {
      const snap = await getAppDataAsync(`live-tok-${Date.now().toString(36)}`);
      activeSessionCode =
        snap.schoolSessions.find((s) => s.id === opts.activeSessionId)?.shortCode || undefined;
    } catch {
      /* ignore lookup fallback */
    }
  }

  const systemInstruction = buildLiveVoiceSystemInstruction({
    language: opts.language,
    todayAlgiers: getTodayInAlgiers(),
    activeSessionCode,
    activeSessionId: opts.activeSessionId,
    userName: opts.user.name || opts.user.email,
  });

  const ai = new GoogleGenAI({
    apiKey,
    httpOptions: {
      apiVersion: 'v1alpha',
      headers: {
        'User-Agent': 'aistudio-build',
      },
    },
  });

  const expireTime = new Date(Date.now() + 25 * 60 * 1000).toISOString();
  const newSessionExpireTime = new Date(Date.now() + 2 * 60 * 1000).toISOString();
  const readTools = buildLiveVoiceReadTools();

  let tokenResp: any = null;
  let chosenModel = LIVE_VOICE_FALLBACK_MODEL;
  let lastErr: any = null;

  const attempts: Array<{ model: string; config: Record<string, unknown> }> = [
    {
      model: LIVE_VOICE_FALLBACK_MODEL,
      config: {
        responseModalities: [Modality.AUDIO],
        speechConfig: {
          voiceConfig: { prebuiltVoiceConfig: { voiceName: 'Zephyr' } },
        },
        inputAudioTranscription: {},
        outputAudioTranscription: {},
        tools: [{ functionDeclarations: readTools }],
        systemInstruction,
      },
    },
    {
      model: LIVE_VOICE_FALLBACK_MODEL,
      config: {
        responseModalities: [Modality.AUDIO],
        inputAudioTranscription: {},
        outputAudioTranscription: {},
        tools: [{ functionDeclarations: readTools }],
        systemInstruction,
      },
    },
    {
      model: LIVE_VOICE_FALLBACK_MODEL,
      config: {
        responseModalities: [Modality.AUDIO],
        systemInstruction,
      },
    },
  ];

  for (const att of attempts) {
    try {
      const resp = await ai.authTokens.create({
        config: {
          uses: 1,
          expireTime,
          newSessionExpireTime,
          liveConnectConstraints: {
            model: att.model,
            config: att.config as any,
          },
          httpOptions: { apiVersion: 'v1alpha' },
        },
      });
      if (resp?.name) {
        tokenResp = resp;
        chosenModel = att.model;
        break;
      }
    } catch (err: any) {
      lastErr = err;
      console.warn('[ai/agent/live-token] ephemeral attempt failed:', String(err?.message || err || ''));
      const classified = isFatalAuthOrConfigError(err);
      if (classified.fatal) {
        const wrapped = new Error(err?.message || classified.code);
        (wrapped as any).code = classified.code;
        throw wrapped;
      }
    }
  }

  if (!tokenResp?.name) {
    const err = new Error(lastErr?.message || 'EPHEMERAL_TOKEN_FAILED');
    (err as any).code = 'LIVE_UNAVAILABLE';
    throw err;
  }

  const wsUrl = `wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1alpha.GenerativeService.BidiGenerateContentConstrained?access_token=${encodeURIComponent(
    tokenResp.name
  )}`;

  return {
    token: tokenResp.name,
    wsUrl,
    model: chosenModel,
    sessionCode: activeSessionCode || null,
    systemInstruction,
  };
}

/**
 * Executes a strictly read-only ORM agent tool during an active voice session.
 */
export async function executeLiveVoiceReadTool(opts: {
  toolName: string;
  args: Record<string, unknown>;
  user: AuthenticatedUser;
  activeSessionId?: string;
  language: 'fr' | 'en';
}) {
  const toolName = String(opts.toolName || '').trim();
  const label = getReadToolLabel(toolName, opts.language);

  if (!toolName || toolName.startsWith('propose_') || toolName.startsWith('update_')) {
    return {
      ok: false,
      label,
      error: 'VOICE_READ_ONLY',
      summary: 'Modifications unavailable during live voice call; prepare from text chat.',
    };
  }

  let snapPromise: Promise<import('./dataStore.ts').AppDataPayload> | null = null;
  const getTurnData = () =>
    (snapPromise ??= getAppDataAsync(`live-tool-${Date.now().toString(36)}`));

  let activeSessionCode: string | undefined;
  if (opts.activeSessionId) {
    try {
      const snap = await getTurnData();
      activeSessionCode =
        snap.schoolSessions.find((s) => s.id === opts.activeSessionId)?.shortCode || undefined;
    } catch {
      snapPromise = null;
    }
  }

  const ctx: AgentToolContext = {
    user: opts.user,
    activeSessionId: opts.activeSessionId,
    activeSessionCode,
    language: opts.language,
    artifacts: {},
    getTurnData,
  };

  try {
    const res = await executeAgentTool(toolName, opts.args || {}, ctx);
    return { ...res, label };
  } catch (err: any) {
    return {
      ok: false,
      label,
      error: 'TOOL_ERROR',
      summary: err?.message || 'Erreur lors de la consultation ORM.',
    };
  }
}

export function attachLiveVoiceWebSocketServer(
  httpServer: HttpServer,
  cookieName: string
): WebSocketServer {
  const wss = new WebSocketServer({ noServer: true });

  httpServer.on('upgrade', (req: IncomingMessage, socket: Socket, head: Buffer) => {
    let pathname = '/';
    try {
      const parsed = new URL(req.url || '/', 'http://localhost');
      pathname = (parsed.pathname || '/').replace(/\/+$/, '') || '/';
    } catch {
      return;
    }
    if (pathname !== LIVE_VOICE_WS_PATH) {
      return;
    }

    const cookies = parseCookieHeader(req.headers.cookie);
    const cookieToken = cookies[cookieName];
    const authHeader =
      typeof req.headers.authorization === 'string'
        ? req.headers.authorization.replace(/^Bearer\s+/i, '')
        : undefined;

    wss.handleUpgrade(req, socket, head, (clientWs) => {
      wss.emit('connection', clientWs, req, cookieToken || authHeader);
    });
  });

  wss.on('connection', (clientWs: WebSocket, _req: IncomingMessage, upgradeToken?: string) => {
    let liveSession: any = null;
    let started = false;
    let closed = false;
    let audioQueuePromise = Promise.resolve();
    let keepaliveTimer: ReturnType<typeof setInterval> | null = null;

    const cleanup = () => {
      if (closed) return;
      closed = true;
      clearTimeout(startTimeout);
      if (keepaliveTimer) {
        clearInterval(keepaliveTimer);
        keepaliveTimer = null;
      }
      if (liveSession) {
        try {
          liveSession.close();
        } catch {
          /* ignore */
        }
        liveSession = null;
      }
    };

    const startTimeout = setTimeout(() => {
      if (!started && !closed) {
        sendJson(clientWs, {
          type: 'error',
          code: 'HANDSHAKE_TIMEOUT',
          message: 'Délai d’initialisation de l’appel vocal dépassé.',
        });
        try {
          clientWs.close(4008, 'Handshake timeout');
        } catch {
          /* ignore */
        }
        cleanup();
      }
    }, 12000);

    keepaliveTimer = setInterval(() => {
      if (!closed && clientWs.readyState === WebSocket.OPEN) {
        try {
          clientWs.ping();
        } catch {
          /* ignore */
        }
      }
    }, 20000);

    const openGeminiLive = async (opts: {
      user: AuthenticatedUser;
      activeSessionId?: string;
      language: 'fr' | 'en';
    }) => {
      try {
        const apiKey = process.env.GEMINI_API_KEY?.trim();
        if (!apiKey) {
          sendJson(clientWs, {
            type: 'error',
            code: 'GEMINI_NOT_CONFIGURED',
            message:
              opts.language === 'en'
                ? 'Voice call unavailable: AI service is not configured on the server.'
                : 'Appel vocal indisponible : service IA non configuré côté serveur.',
          });
          clientWs.close(1011, 'AI service not configured');
          cleanup();
          return;
        }

        let cachedSnap: { at: number; promise: Promise<import('./dataStore.ts').AppDataPayload> } | null = null;
        const getLiveTurnData = () => {
          const now = Date.now();
          if (cachedSnap && now - cachedSnap.at < 10_000) {
            return cachedSnap.promise;
          }
          const promise = getAppDataAsync(`live-sess-${now.toString(36)}`).catch((err) => {
            if (cachedSnap?.promise === promise) cachedSnap = null;
            throw err;
          });
          cachedSnap = { at: now, promise };
          return promise;
        };

        let activeSessionCode: string | undefined;
        if (opts.activeSessionId) {
          try {
            const snap = await getLiveTurnData();
            activeSessionCode =
              snap.schoolSessions.find((s) => s.id === opts.activeSessionId)?.shortCode || undefined;
          } catch {
            /* ignore lookup fallback */
          }
        }

        const systemInstruction = buildLiveVoiceSystemInstruction({
          language: opts.language,
          todayAlgiers: getTodayInAlgiers(),
          activeSessionCode,
          activeSessionId: opts.activeSessionId,
          userName: opts.user.name || opts.user.email,
        });

        const toolContext: AgentToolContext = {
          user: opts.user,
          activeSessionId: opts.activeSessionId,
          activeSessionCode,
          language: opts.language,
          artifacts: {},
          getTurnData: getLiveTurnData,
        };

        const handleLiveMessage = (message: LiveServerMessage) => {
          if (closed) return;

          const sc = message.serverContent;
          if (sc?.inputTranscription?.text) {
            sendJson(clientWs, { type: 'inputTranscript', text: sc.inputTranscription.text });
          }
          if (sc?.outputTranscription?.text) {
            sendJson(clientWs, { type: 'outputTranscript', text: sc.outputTranscription.text });
          }

          for (const part of sc?.modelTurn?.parts ?? []) {
            if (part.inlineData?.data) {
              sendJson(clientWs, { type: 'audio', data: part.inlineData.data });
            }
          }

          if (sc?.interrupted) {
            sendJson(clientWs, { type: 'interrupted' });
          }

          if (sc?.turnComplete) {
            sendJson(clientWs, { type: 'turnComplete' });
          }

          if (sc?.interactionStatus) {
            sendJson(clientWs, {
              type: 'status',
              status: sc.interactionStatus === InteractionStatus.IN_PROGRESS ? 'IN_PROGRESS' : 'IDLE',
            });
          }

          const calls = message.toolCall?.functionCalls ?? [];
          if (calls.length > 0 && liveSession) {
            for (const call of calls) {
              const toolName = call.name || 'unknown_tool';
              const label = getReadToolLabel(toolName, opts.language);
              sendJson(clientWs, { type: 'tool', name: toolName, label, status: 'running' });

              void (async () => {
                let execResult;
                try {
                  if (toolName.startsWith('propose_')) {
                    execResult = {
                      ok: false,
                      error: 'VOICE_READ_ONLY',
                      summary: 'Modifications unavailable during live voice call; prepare from text chat.',
                    };
                  } else {
                    execResult = await executeAgentTool(
                      toolName,
                      (call.args as Record<string, unknown>) || {},
                      toolContext
                    );
                  }
                } catch (err: any) {
                  execResult = {
                    ok: false,
                    error: 'TOOL_ERROR',
                    summary: err?.message || 'Erreur lors de la consultation ORM.',
                  };
                }

                sendJson(clientWs, {
                  type: 'tool',
                  name: toolName,
                  label,
                  status: execResult.ok ? 'done' : 'error',
                });

                if (!closed && liveSession) {
                  try {
                    liveSession.sendToolResponse({
                      functionResponses: [
                        {
                          id: call.id,
                          name: toolName,
                          response: {
                            ok: execResult.ok,
                            summary: execResult.summary,
                            ...(execResult.error ? { error: execResult.error } : {}),
                            ...(execResult.data !== undefined ? { data: execResult.data } : {}),
                          },
                          scheduling: FunctionResponseScheduling.WHEN_IDLE,
                        },
                      ],
                    });
                  } catch {
                    /* session closed mid-tool */
                  }
                }
              })();
            }
          }
        };

        const connected = await establishLiveVoiceSession({
          systemInstruction,
          isClosed: () => closed,
          connectSession: ({ model, apiVersion, config, callbacks }) => {
            const ai = new GoogleGenAI({
              apiKey,
              ...(apiVersion ? { apiVersion } : {}),
              httpOptions: {
                headers: {
                  'User-Agent': 'aistudio-build',
                },
              },
            });
            return ai.live.connect({
              model,
              config: config as any,
              callbacks,
            });
          },
          onMessage: handleLiveMessage,
          onRuntimeError: () => {
            if (!closed) {
              sendJson(clientWs, {
                type: 'error',
                code: 'LIVE_ERROR',
                message:
                  opts.language === 'en'
                    ? 'Voice call connection encountered an error.'
                    : 'Erreur de connexion pendant l’appel vocal.',
              });
              try {
                clientWs.close(1011, 'Live error');
              } catch {
                /* ignore */
              }
              cleanup();
            }
          },
          onRuntimeClose: (closeEvent: any) => {
            if (!closed) {
              const closeCode = Number(closeEvent?.code || 1000);
              const closeReason = String(closeEvent?.reason || '').trim();
              const isAbnormal =
                (closeCode !== 1000 && closeCode !== 1001) ||
                /fail|error|delegation/i.test(closeReason);
              if (isAbnormal) {
                console.warn(`[ai/agent/live] runtime closed abnormally (${closeCode}): ${closeReason}`);
                sendJson(clientWs, {
                  type: 'error',
                  code: 'LIVE_ERROR',
                  message:
                    opts.language === 'en'
                      ? 'Voice call connection interrupted. Please try again.'
                      : 'La connexion de l’appel vocal a été interrompue. Réessayez.',
                });
                if (clientWs.readyState === WebSocket.OPEN) {
                  try {
                    clientWs.close(1011, 'Live session interrupted');
                  } catch {
                    /* ignore */
                  }
                }
              } else {
                sendJson(clientWs, { type: 'ended' });
                if (clientWs.readyState === WebSocket.OPEN) {
                  try {
                    clientWs.close(1000, 'Live session ended');
                  } catch {
                    /* ignore */
                  }
                }
              }
              cleanup();
            }
          },
        });

        if (closed) {
          connected.session?.close?.();
          return;
        }

        liveSession = connected.session;
        sendJson(clientWs, {
          type: 'ready',
          model: connected.model,
          sessionCode: activeSessionCode || null,
        });
      } catch (err: any) {
        if (closed) return;
        const fatalCode = err?.fatalCode || 'LIVE_UNAVAILABLE';
        const message =
          fatalCode === 'GEMINI_AUTH_FAILED'
            ? opts.language === 'en'
              ? 'Voice assistant authentication failed. Check server API configuration.'
              : 'Authentification vocale refusée par le fournisseur IA. Vérifiez la configuration serveur.'
            : fatalCode === 'GEMINI_QUOTA_EXHAUSTED'
            ? opts.language === 'en'
              ? 'Voice quota reached. Please try again later.'
              : 'Quota vocal temporairement atteint. Réessayez plus tard.'
            : opts.language === 'en'
            ? 'Live voice assistant is temporarily unavailable. Please try again.'
            : 'L’appel vocal avec l’assistant est temporairement indisponible. Réessayez.';

        sendJson(clientWs, {
          type: 'error',
          code: fatalCode,
          message,
        });
        try {
          clientWs.close(1011, fatalCode);
        } catch {
          /* ignore */
        }
        cleanup();
      }
    };

    clientWs.on('message', (raw) => {
      if (closed) return;
      let parsed: any;
      try {
        parsed = JSON.parse(raw.toString());
      } catch {
        return;
      }

      if (parsed?.type === 'start' && !started) {
        started = true;
        clearTimeout(startTimeout);
        const session = resolveLiveAuthSession(
          upgradeToken,
          typeof parsed.token === 'string' ? parsed.token : undefined
        );
        if (!session) {
          sendJson(clientWs, {
            type: 'error',
            code: 'UNAUTHORIZED',
            message: 'Session administrateur expirée. Veuillez vous reconnecter.',
          });
          clientWs.close(4001, 'Unauthorized');
          cleanup();
          return;
        }

        const lang: 'fr' | 'en' = parsed.language === 'en' ? 'en' : 'fr';
        const activeSessionId =
          typeof parsed.activeSessionId === 'string' && parsed.activeSessionId.trim()
            ? parsed.activeSessionId.trim()
            : undefined;

        void openGeminiLive({
          user: session.user,
          activeSessionId,
          language: lang,
        });
        return;
      }

      if (parsed?.type === 'hangup') {
        cleanup();
        if (clientWs.readyState === WebSocket.OPEN) {
          clientWs.close(1000, 'Hangup');
        }
        return;
      }

      if (parsed?.type === 'audio' && typeof parsed.data === 'string' && parsed.data && liveSession) {
        const audioData = parsed.data;
        audioQueuePromise = audioQueuePromise
          .then(() => {
            if (!closed && liveSession) {
              liveSession.sendRealtimeInput({
                audio: { data: audioData, mimeType: 'audio/pcm;rate=16000' },
              });
            }
          })
          .catch(() => {
            /* ignore closed stream chunk */
          });
        return;
      }

      if (parsed?.type === 'text' && typeof parsed.text === 'string' && parsed.text.trim() && liveSession) {
        try {
          liveSession.sendClientContent({
            turns: [{ role: 'user', parts: [{ text: parsed.text.trim().slice(0, 1000) }] }],
            turnComplete: true,
          });
        } catch {
          /* ignore */
        }
      }
    });

    clientWs.on('close', cleanup);
    clientWs.on('error', cleanup);
  });

  return wss;
}
