/**
 * @file liveVoiceService.ts
 * Server-only Gemini Live API WebSocket bridge for real-time, phone-call-style
 * bidirectional voice conversation in ODAK Rattrapage Manager (ORM).
 *
 * - Attaches via `{ noServer: true }` to the Express HTTP server on `/api/ai/agent/live`.
 * - Enforces session authentication (cookie or Bearer token in handshake frame).
 * - Uses `apiVersion: 'v1beta'` with `gemini-3.8-live-extended-thinking` (non-blocking ORM
 *   read tools) and falls back cleanly to `gemini-3.8-live` if needed.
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
  ThinkingLevel,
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
    (decl) => decl.name && !String(decl.name).startsWith('propose_')
  ).map((decl) => ({
    ...decl,
    behavior: Behavior.NON_BLOCKING,
  }));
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
3. Always use your ORM tools (\`find_makeup_slots_for_dates\`, \`search_planning\`, \`analyze_makeup_requests\`, \`get_workspace_overview\`, etc.) to verify real database records before stating counts, student names, groups, teachers, or makeup slots.
4. While looking up records via non-blocking tools, briefly say a short natural filler like "Je vérifie le planning un instant…" and wait for the tool response before stating facts.
5. You are in read-only live call mode: never claim to have modified the database or Google Sheets during the call; tell the coordinator they can apply assignments from the chat confirmation card or Requests view.`;
}

function sendJson(ws: WebSocket, payload: Record<string, unknown>) {
  if (ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify(payload));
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
      pathname = parsed.pathname;
    } catch {
      return;
    }
    if (pathname !== LIVE_VOICE_WS_PATH) {
      return;
    }

    const cookies = parseCookieHeader(req.headers.cookie);
    const cookieToken = cookies[cookieName];
    const authHeader = typeof req.headers.authorization === 'string'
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

    const cleanup = () => {
      if (closed) return;
      closed = true;
      clearTimeout(startTimeout);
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
        clientWs.close(4008, 'Handshake timeout');
        cleanup();
      }
    }, 6000);

    const openGeminiLive = async (opts: {
      user: AuthenticatedUser;
      activeSessionId?: string;
      language: 'fr' | 'en';
    }) => {
      const apiKey = process.env.GEMINI_API_KEY?.trim();
      if (!apiKey) {
        sendJson(clientWs, {
          type: 'error',
          code: 'GEMINI_NOT_CONFIGURED',
          message: 'Appel vocal indisponible : GEMINI_API_KEY non configurée côté serveur.',
        });
        clientWs.close(1011, 'Gemini not configured');
        cleanup();
        return;
      }

      let activeSessionCode: string | undefined;
      if (opts.activeSessionId) {
        try {
          const snap = await getAppDataAsync(`live-sess-${Date.now().toString(36)}`);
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
      };

      const ai = new GoogleGenAI({
        apiKey,
        apiVersion: 'v1beta',
        httpOptions: {
          headers: {
            'User-Agent': 'aistudio-build',
          },
        },
      });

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
            const dict = opts.language === 'en' ? READ_TOOL_LABELS_EN : READ_TOOL_LABELS_FR;
            const label = dict[toolName] || toolName;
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

      const connectWithModel = (modelName: string) =>
        new Promise<{ session: any; model: string }>((resolve, reject) => {
          let settled = false;
          let candidateSession: any = null;
          const timer = setTimeout(() => {
            if (!settled) {
              settled = true;
              try {
                candidateSession?.close?.();
              } catch {
                /* ignore */
              }
              reject(new Error(`Live setup timeout on ${modelName}`));
            }
          }, 9000);

          const isExtended = modelName === LIVE_VOICE_PRIMARY_MODEL;
          const config: Record<string, unknown> = {
            responseModalities: [Modality.AUDIO],
            speechConfig: {
              voiceConfig: { prebuiltVoiceConfig: { voiceName: 'Aoede' } },
            },
            inputAudioTranscription: {},
            outputAudioTranscription: {},
            systemInstruction,
          };

          if (isExtended) {
            config.thinkingConfig = { thinkingLevel: ThinkingLevel.LOW };
            config.tools = [{ functionDeclarations: buildLiveVoiceReadTools() }];
          }

          ai.live
            .connect({
              model: modelName,
              config: config as any,
              callbacks: {
                onmessage: (msg: LiveServerMessage) => {
                  if (!settled && msg.setupComplete) {
                    settled = true;
                    clearTimeout(timer);
                    resolve({ session: candidateSession, model: modelName });
                  }
                  handleLiveMessage(msg);
                },
                onerror: (errEvent: any) => {
                  const errMsg = String(errEvent?.message || errEvent?.error?.message || 'Live connection error');
                  if (!settled) {
                    settled = true;
                    clearTimeout(timer);
                    reject(new Error(errMsg));
                  } else if (!closed) {
                    sendJson(clientWs, {
                      type: 'error',
                      code: 'LIVE_ERROR',
                      message:
                        opts.language === 'en'
                          ? 'Voice call connection encountered an error.'
                          : 'Erreur de connexion pendant l’appel vocal.',
                    });
                    cleanup();
                  }
                },
                onclose: (closeEvent: any) => {
                  if (!settled) {
                    settled = true;
                    clearTimeout(timer);
                    reject(new Error(`Live closed before setup (${closeEvent?.code || 1006})`));
                  } else if (!closed) {
                    sendJson(clientWs, { type: 'ended' });
                    if (clientWs.readyState === WebSocket.OPEN) {
                      clientWs.close(1000, 'Live session ended');
                    }
                    cleanup();
                  }
                },
              },
            })
            .then((sess) => {
              candidateSession = sess;
              if (closed) {
                try {
                  sess.close();
                } catch {
                  /* ignore */
                }
              }
            })
            .catch((err) => {
              if (!settled) {
                settled = true;
                clearTimeout(timer);
                reject(err);
              }
            });
        });

      const candidates = [LIVE_VOICE_PRIMARY_MODEL, LIVE_VOICE_FALLBACK_MODEL];
      let lastErr: any = null;
      for (const m of candidates) {
        if (closed) return;
        try {
          const connected = await connectWithModel(m);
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
          return;
        } catch (err: any) {
          lastErr = err;
          console.warn(`[ai/agent/live] model ${m} connect failed:`, err?.message || err);
        }
      }

      if (!closed) {
        sendJson(clientWs, {
          type: 'error',
          code: 'LIVE_UNAVAILABLE',
          message:
            opts.language === 'en'
              ? 'Live voice assistant is temporarily unavailable. Please try again.'
              : 'L’appel vocal avec l’assistant est temporairement indisponible. Réessayez.',
          detail: String(lastErr?.message || '').slice(0, 140),
        });
        clientWs.close(1011, 'Live unavailable');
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
