import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { z } from 'zod'
import { Secret } from '../util/secret.ts'
import { checkBindHost, resolveTokens, type TokenSet } from './tokens.ts'
import { parseAppOrigins } from './origins.ts'

/**
 * Configuration comes only from the environment (for example a systemd
 * EnvironmentFile or `node --env-file ~/.config/tulsa/env`). Nothing secret is
 * ever read from the repository.
 */
/** The functions that call a language model, besides live pills (which have their own keys). */
export type LlmFunction = 'report' | 'ask' | 'screen'

export type SttProviderName = 'deepgram' | 'openai' | 'elevenlabs' | 'local' | 'fake'

const EnvSchema = z.object({
  TULSA_DATA_DIR: z.string().optional(),
  TULSA_MEMORY_ROOT: z.string().optional(),
  TULSA_BIND: z.string().default('127.0.0.1:8787'),
  // Browser origins allowed on /live (see src/config/origins.ts). Unset: none.
  TULSA_APP_ORIGINS: z.string().optional(),
  TULSA_API_TOKEN: z.string().min(16).optional(),
  // Role tokens (F8). Unset: TULSA_API_TOKEN serves every role (migration path).
  TULSA_LIVE_TOKEN: z.string().optional(),
  TULSA_MCP_TOKEN: z.string().optional(),
  TULSA_ADMIN_TOKEN: z.string().optional(),
  TULSA_TEMPLATE_KEY: z.string().optional(),
  // Default ElevenLabs (the user, 2026-12-03). Sensitive or NDA clients: local (see docs/STT.md).
  TULSA_STT_PROVIDER: z.enum(['deepgram', 'openai', 'elevenlabs', 'local', 'fake']).default('elevenlabs'),
  // Live speech-to-text. Unset: the same provider as files.
  TULSA_LIVE_STT_PROVIDER: z.enum(['deepgram', 'openai', 'elevenlabs', 'local', 'fake']).optional(),
  // Local speech-to-text (sherpa-onnx): a Whisper folder, and optionally the diarization models.
  TULSA_LOCAL_WHISPER_DIR: z.string().optional(),
  TULSA_LOCAL_SEGMENTATION_MODEL: z.string().optional(),
  TULSA_LOCAL_EMBEDDING_MODEL: z.string().optional(),
  TULSA_LOCAL_STT_WINDOW_SEC: z.coerce.number().int().min(0).max(600).default(0),
  TULSA_LOCAL_STT_THREADS: z.coerce.number().int().min(1).max(64).default(4),
  // Diarization clustering: higher finds fewer speakers. 0.9 found 2 of 2 on the bench (0.5: 6).
  TULSA_LOCAL_CLUSTER_THRESHOLD: z.coerce.number().min(0.1).max(2).default(0.9),
  ELEVENLABS_API_KEY: z.string().optional(),
  // https://api.eu.residency.elevenlabs.io keeps storage in the EU (an ElevenLabs Enterprise feature).
  ELEVENLABS_BASE_URL: z.string().url().default('https://api.elevenlabs.io'),
  ELEVENLABS_ZERO_RETENTION: z.enum(['0', '1']).default('0'),
  TULSA_ELEVENLABS_STT_MODEL: z.string().optional(),
  TULSA_ELEVENLABS_LIVE_MODEL: z.string().optional(),
  TULSA_OPENAI_STT_MODEL: z.string().optional(),
  TULSA_OPENAI_LIVE_STT_MODEL: z.string().optional(),
  // Sets every function at once when given. Unset: reports and questions on OpenAI, the screen on
  // Claude (the user, 2026-12-03).
  TULSA_LLM_PROVIDER: z.enum(['anthropic', 'openai', 'fake']).optional(),
  TULSA_PILL_PROVIDER: z.enum(['auto', 'openai', 'anthropic', 'fake']).default('auto'),
  // Provider and model per function. Unset: TULSA_LLM_PROVIDER, and that provider's default model.
  TULSA_REPORT_PROVIDER: z.enum(['anthropic', 'openai', 'fake']).optional(),
  TULSA_ASK_PROVIDER: z.enum(['anthropic', 'openai', 'fake']).optional(),
  TULSA_SCREEN_PROVIDER: z.enum(['anthropic', 'openai', 'fake']).optional(),
  TULSA_REPORT_MODEL: z.string().optional(),
  TULSA_ASK_MODEL: z.string().optional(),
  TULSA_SCREEN_MODEL: z.string().optional(),
  OPENAI_API_KEY: z.string().optional(),
  TULSA_OPENAI_MODEL: z.string().default('gpt-6-luna'),
  TULSA_ANTHROPIC_MODEL: z.string().optional(),
  TULSA_ORCA_BOT: z.string().optional(),
  TULSA_OWNER_NAME: z.string().max(120).optional(),
  TULSA_VOICE_MODEL: z.string().optional(),
  TULSA_VOICE_THRESHOLD: z.coerce.number().min(0).max(1).default(0.6),
  TULSA_LIVE_LANGUAGE: z.string().regex(/^[a-z]{2,3}(-[A-Za-z]{2,4})?$|^multi$/).default('multi'),
  TULSA_PILL_MODEL: z.string().optional(),
  TULSA_PILL_EFFORT: z.enum(['low', 'medium', 'high']).default('low'),
  TULSA_FACE_ANALYZER: z.enum(['fake', 'docker']).optional(),
  TULSA_FACE_IMAGE: z.string().default('tulsa-face-analyzer:0.1.0'),
  TULSA_FACE_FPS: z.coerce.number().min(0.1).max(10).default(1),
  TULSA_FACE_THRESHOLD: z.coerce.number().min(0).max(1).default(0.6),
  DEEPGRAM_API_KEY: z.string().optional(),
  DEEPGRAM_BASE_URL: z.string().url().default('https://api.deepgram.com'),
  ANTHROPIC_API_KEY: z.string().optional(),
  // Limits (F14). 0 means no limit, which is the default: today's behaviour.
  TULSA_MAX_UPLOAD_BYTES: z.coerce.number().int().min(1).default(2 * 1024 ** 3),
  TULSA_QUOTA_MEETING_BYTES: z.coerce.number().int().min(0).default(0),
  TULSA_QUOTA_TOTAL_BYTES: z.coerce.number().int().min(0).default(0),
  TULSA_MAX_STT_JOBS: z.coerce.number().int().min(0).default(0),
  TULSA_MAX_FACE_JOBS: z.coerce.number().int().min(0).default(0),
  TULSA_MAX_LIVE_SESSIONS: z.coerce.number().int().min(0).default(0)
})

export interface TulsaConfig {
  dataDir: string
  /** Root of the Markdown memory notes (default ~/memory). */
  memoryRoot: string
  bind: { host: string; port: number }
  /** Serialized browser origins allowed to open /live (TULSA_APP_ORIGINS). */
  appOrigins: string[]
  /** The HTTP API token (`tokens.api`), kept for callers that only need that one. */
  apiToken?: Secret
  /** One token per role; undefined when no token is configured. */
  tokens?: TokenSet
  templateKey?: Secret
  stt: {
    /** Files (uploads, laptop recordings). */
    provider: SttProviderName
    /** Live sessions (Mode B). */
    liveProvider: SttProviderName
    deepgramKey?: Secret
    deepgramBaseUrl: string
    openaiModel?: string
    openaiLiveModel?: string
    elevenlabs: { apiKey?: Secret; baseUrl: string; zeroRetention: boolean; model?: string; liveModel?: string }
    /** Local (sherpa-onnx). The embedding model defaults to the voiceprint model. */
    local: { whisperDir?: string; segmentation?: string; embedding?: string; threads: number; clusterThreshold: number; windowSec: number }
  }
  llm: { provider: 'anthropic' | 'openai' | 'fake'; anthropicKey?: Secret; model?: string }
  /** OpenAI: the user's choice for live pills (GPT-6 Luna) and an optional report provider. */
  openai: { apiKey?: Secret; model: string }
  /** Orca bot that receives proposed action items as bot items. */
  orcaBot?: string
  /** Display name of the person recording (the mic channel of laptop recordings). */
  ownerName?: string
  /** Speaker-embedding ONNX model for voiceprints, or "fake" for demos. Unset: voiceprints off. */
  voice: { model?: string; threshold: number }
  /** Mode B streaming speech-to-text language ("multi" or a code such as "it"). */
  liveLanguage: string
  /** Mode B pill decisions: model id (default: the report model) and effort. */
  pills: { provider: 'auto' | 'openai' | 'anthropic' | 'fake'; model?: string; effort: 'low' | 'medium' | 'high' }
  /**
   * Model provider per function. `model` unset means the provider's default for that function:
   * Claude TULSA_ANTHROPIC_MODEL (or the SDK default), OpenAI OPENAI_DEFAULT_MODELS.
   */
  functions: Record<LlmFunction, { provider: 'anthropic' | 'openai' | 'fake'; model?: string }>
  /** Face analyzer: "docker" (the face-analyzer container) or "fake". Unset: faces off. */
  face: { analyzer?: 'fake' | 'docker'; threshold: number; image: string; fps: number }
  /** Resource limits. Every 0 means "no limit" (the default). */
  limits: {
    maxUploadBytes: number
    meetingMediaBytes: number
    totalMediaBytes: number
    sttJobs: number
    faceJobs: number
    liveSessions: number
  }
}

function expandHome(p: string): string {
  return p.startsWith('~') ? join(homedir(), p.slice(1)) : p
}

export function parseBind(bind: string): { host: string; port: number } {
  const i = bind.lastIndexOf(':')
  if (i <= 0) throw new Error(`TULSA_BIND must be host:port, got "${bind}"`)
  const port = Number(bind.slice(i + 1))
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('TULSA_BIND port is invalid')
  return { host: bind.slice(0, i).replace(/^\[(.*)\]$/, '$1'), port }
}

const LOOPBACK = new Set(['127.0.0.1', '::1', 'localhost'])

export function loadConfig(env: NodeJS.ProcessEnv = process.env): TulsaConfig {
  const e = EnvSchema.parse(env)
  const bind = parseBind(e.TULSA_BIND)
  checkBindHost(bind.host, 'TULSA_BIND')
  const tokens = resolveTokens(env)
  if (!LOOPBACK.has(bind.host) && !tokens) {
    throw new Error('TULSA_API_TOKEN is required when TULSA_BIND is not loopback')
  }
  const secret = (v: string | undefined) => (v ? new Secret(v) : undefined)
  return {
    dataDir: resolve(expandHome(e.TULSA_DATA_DIR ?? '~/.local/share/tulsa')),
    memoryRoot: resolve(expandHome(e.TULSA_MEMORY_ROOT ?? '~/memory')),
    bind,
    appOrigins: parseAppOrigins(e.TULSA_APP_ORIGINS),
    apiToken: tokens?.api,
    tokens,
    templateKey: secret(e.TULSA_TEMPLATE_KEY),
    stt: {
      provider: e.TULSA_STT_PROVIDER,
      liveProvider: e.TULSA_LIVE_STT_PROVIDER ?? e.TULSA_STT_PROVIDER,
      openaiModel: e.TULSA_OPENAI_STT_MODEL,
      openaiLiveModel: e.TULSA_OPENAI_LIVE_STT_MODEL,
      elevenlabs: {
        apiKey: secret(e.ELEVENLABS_API_KEY),
        baseUrl: e.ELEVENLABS_BASE_URL,
        zeroRetention: e.ELEVENLABS_ZERO_RETENTION === '1',
        model: e.TULSA_ELEVENLABS_STT_MODEL,
        liveModel: e.TULSA_ELEVENLABS_LIVE_MODEL
      },
      local: {
        whisperDir: e.TULSA_LOCAL_WHISPER_DIR ? expandHome(e.TULSA_LOCAL_WHISPER_DIR) : undefined,
        segmentation: e.TULSA_LOCAL_SEGMENTATION_MODEL ? expandHome(e.TULSA_LOCAL_SEGMENTATION_MODEL) : undefined,
        embedding: e.TULSA_LOCAL_EMBEDDING_MODEL ? expandHome(e.TULSA_LOCAL_EMBEDDING_MODEL) : e.TULSA_VOICE_MODEL && e.TULSA_VOICE_MODEL !== 'fake' ? expandHome(e.TULSA_VOICE_MODEL) : undefined,
        threads: e.TULSA_LOCAL_STT_THREADS,
        windowSec: e.TULSA_LOCAL_STT_WINDOW_SEC,
        clusterThreshold: e.TULSA_LOCAL_CLUSTER_THRESHOLD
      },
      deepgramKey: secret(e.DEEPGRAM_API_KEY),
      deepgramBaseUrl: e.DEEPGRAM_BASE_URL
    },
    llm: {
      provider: e.TULSA_LLM_PROVIDER ?? 'anthropic',
      anthropicKey: secret(e.ANTHROPIC_API_KEY),
      model: e.TULSA_ANTHROPIC_MODEL
    },
    orcaBot: e.TULSA_ORCA_BOT,
    ownerName: e.TULSA_OWNER_NAME,
    liveLanguage: e.TULSA_LIVE_LANGUAGE,
    openai: { apiKey: secret(e.OPENAI_API_KEY), model: e.TULSA_OPENAI_MODEL },
    pills: { provider: e.TULSA_PILL_PROVIDER, model: e.TULSA_PILL_MODEL, effort: e.TULSA_PILL_EFFORT },
    functions: {
      // Before per-function keys, TULSA_ANTHROPIC_MODEL picked the Claude model for everything.
      report: { provider: e.TULSA_REPORT_PROVIDER ?? e.TULSA_LLM_PROVIDER ?? 'openai', model: e.TULSA_REPORT_MODEL },
      ask: { provider: e.TULSA_ASK_PROVIDER ?? e.TULSA_REPORT_PROVIDER ?? e.TULSA_LLM_PROVIDER ?? 'openai', model: e.TULSA_ASK_MODEL },
      screen: { provider: e.TULSA_SCREEN_PROVIDER ?? e.TULSA_LLM_PROVIDER ?? 'anthropic', model: e.TULSA_SCREEN_MODEL }
    },
    face: { analyzer: e.TULSA_FACE_ANALYZER, threshold: e.TULSA_FACE_THRESHOLD, image: e.TULSA_FACE_IMAGE, fps: e.TULSA_FACE_FPS },
    voice: { model: e.TULSA_VOICE_MODEL ? expandHome(e.TULSA_VOICE_MODEL) : undefined, threshold: e.TULSA_VOICE_THRESHOLD },
    limits: {
      maxUploadBytes: e.TULSA_MAX_UPLOAD_BYTES,
      meetingMediaBytes: e.TULSA_QUOTA_MEETING_BYTES,
      totalMediaBytes: e.TULSA_QUOTA_TOTAL_BYTES,
      sttJobs: e.TULSA_MAX_STT_JOBS,
      faceJobs: e.TULSA_MAX_FACE_JOBS,
      liveSessions: e.TULSA_MAX_LIVE_SESSIONS
    }
  }
}
