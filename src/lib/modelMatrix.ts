/**
 * 2026-2028 AI Model Capability Matrix & Free-Tier Edge Platform Reference
 *
 * Used by the Model Matrix modal in Brilina Forge AI to compare active
 * multi-provider models day-to-day across context window, reasoning depth,
 * modality, grounding support, and free-tier deployment compatibility.
 */

export interface ModelMatrixEntry {
  id: string;
  provider: 'Google Gemini' | 'Groq' | 'Cloudflare Workers AI' | 'Hugging Face';
  family: string;
  tier: 'Free & Paid' | 'Paid Tier';
  primaryRole: string;
  contextWindow: string;
  latencyScore: number; // 1-100 relative speed indicator
  reasoningScore: number; // 1-100 relative reasoning indicator
  capabilities: string[];
  selectableInFreeApp: boolean;
}

export const AI_MODEL_MATRIX_2026_2028: ModelMatrixEntry[] = [
  {
    id: 'gemini-4-hydrogen',
    provider: 'Google Gemini',
    family: 'Gemini 4 Flash',
    tier: 'Free & Paid',
    primaryRole: 'Default daily chat, coding, RAG, Agent Tools & Search grounding',
    contextWindow: '1M tokens',
    latencyScore: 88,
    reasoningScore: 88,
    capabilities: [
      'Streaming SSE',
      'ThinkingLevel (LOW–XHIGH)',
      'Agent Tool Calling',
      'Google Search + URL',
      'Multimodal Vision',
    ],
    selectableInFreeApp: true,
  },
  {
    id: 'gemini-3.1-flash-lite',
    provider: 'Google Gemini',
    family: 'Gemini 3.1 Flash Lite',
    tier: 'Free & Paid',
    primaryRole: 'High-throughput, minimal-latency edge routing & quick drafts',
    contextWindow: '1M tokens',
    latencyScore: 98,
    reasoningScore: 70,
    capabilities: [
      'Streaming SSE',
      'Agent Tool Calling',
      'JSON Schema',
      'Ultra-low TTFT',
    ],
    selectableInFreeApp: true,
  },
  {
    id: 'gemini-embedding-2',
    provider: 'Google Gemini',
    family: 'Gemini Embedding 2',
    tier: 'Free & Paid',
    primaryRole: 'Multimodal embeddings (768-dim pgvector / Vectorize)',
    contextWindow: '8K–32K tokens',
    latencyScore: 95,
    reasoningScore: 52,
    capabilities: [
      '768-dim MRL',
      'pgvector HNSW',
      'Cosine RAG',
    ],
    selectableInFreeApp: true,
  },
  {
    id: 'gemini-3.8-flash-lite-tts',
    provider: 'Google Gemini',
    family: 'Gemini Neural TTS',
    tier: 'Free & Paid',
    primaryRole: 'Low-latency natural voice playback for assistant responses',
    contextWindow: '32K tokens',
    latencyScore: 94,
    reasoningScore: 45,
    capabilities: [
      'v1beta Neural Audio',
      'WAV Output',
      'Fallback to Web Speech',
    ],
    selectableInFreeApp: true,
  },
  {
    id: 'llama-3.3-70b-versatile',
    provider: 'Groq',
    family: 'Llama 3.3 70B',
    tier: 'Free & Paid',
    primaryRole: 'Ultra-fast open-weights general chat & synthesis on LPU',
    contextWindow: '128K tokens',
    latencyScore: 99,
    reasoningScore: 82,
    capabilities: ['Groq Free Tier', 'Streaming SSE', 'High tok/s'],
    selectableInFreeApp: true,
  },
  {
    id: 'deepseek-r1-distill-llama-70b',
    provider: 'Groq',
    family: 'DeepSeek R1 70B',
    tier: 'Free & Paid',
    primaryRole: 'Step-by-step reasoning, math, & algorithmic debugging on Groq',
    contextWindow: '128K tokens',
    latencyScore: 93,
    reasoningScore: 89,
    capabilities: ['Groq Free Tier', 'Chain-of-Thought', 'Streaming SSE'],
    selectableInFreeApp: true,
  },
  {
    id: 'qwen-qwq-32b',
    provider: 'Groq',
    family: 'Qwen QwQ 32B',
    tier: 'Free & Paid',
    primaryRole: 'Compact reasoning & code refactoring with LPU speed',
    contextWindow: '128K tokens',
    latencyScore: 95,
    reasoningScore: 85,
    capabilities: ['Groq Free Tier', 'Reasoning', 'Code'],
    selectableInFreeApp: true,
  },
  {
    id: '@cf/meta/llama-3.3-70b-instruct-fp8-fast',
    provider: 'Cloudflare Workers AI',
    family: 'Llama 3.3 FP8 Fast',
    tier: 'Free & Paid',
    primaryRole: 'Serverless edge inference (10,000 Neurons/day free)',
    contextWindow: '24K–128K',
    latencyScore: 90,
    reasoningScore: 80,
    capabilities: ['CF Neurons Free', 'Edge Native', 'Streaming SSE'],
    selectableInFreeApp: true,
  },
  {
    id: '@cf/qwen/qwen2.5-coder-32b-instruct',
    provider: 'Cloudflare Workers AI',
    family: 'Qwen 2.5 Coder 32B',
    tier: 'Free & Paid',
    primaryRole: 'Edge code generation, PR diffs & TypeScript fixes',
    contextWindow: '32K tokens',
    latencyScore: 89,
    reasoningScore: 84,
    capabilities: ['CF Neurons Free', 'Coding Specialist', 'Streaming SSE'],
    selectableInFreeApp: true,
  },
  {
    id: 'meta-llama/Llama-3.3-70B-Instruct',
    provider: 'Hugging Face',
    family: 'HF Inference Router',
    tier: 'Free & Paid',
    primaryRole: 'Open-weights community inference via HF Serverless Router',
    contextWindow: '128K tokens',
    latencyScore: 84,
    reasoningScore: 81,
    capabilities: ['HF Free Quota', 'OpenAI-Compatible', 'Streaming SSE'],
    selectableInFreeApp: true,
  },
  {
    id: 'Qwen/Qwen2.5-Coder-32B-Instruct',
    provider: 'Hugging Face',
    family: 'Qwen 2.5 Coder HF',
    tier: 'Free & Paid',
    primaryRole: 'Open-weights code generation & repository review via HF',
    contextWindow: '32K tokens',
    latencyScore: 84,
    reasoningScore: 85,
    capabilities: ['HF Free Quota', 'Coding Specialist', 'Streaming SSE'],
    selectableInFreeApp: true,
  },
  {
    id: 'gemini-4-neon',
    provider: 'Google Gemini',
    family: 'Gemini 4 Pro',
    tier: 'Paid Tier',
    primaryRole: 'Complex STEM, multi-file architecture & synthesis',
    contextWindow: '2M tokens',
    latencyScore: 66,
    reasoningScore: 95,
    capabilities: ['ThinkingLevel.XHIGH', 'Hybrid Tools', 'Deep Coding'],
    selectableInFreeApp: false,
  },
  {
    id: 'gemini-4-carbon',
    provider: 'Google Gemini',
    family: 'Gemini 4 Deep',
    tier: 'Paid Tier',
    primaryRole: 'Root-cause security auditing, proofs & deep research',
    contextWindow: '2M tokens',
    latencyScore: 48,
    reasoningScore: 99,
    capabilities: ['Deep Reasoning', 'Security Audits', 'System Design'],
    selectableInFreeApp: false,
  },
  {
    id: 'gemini-4-live',
    provider: 'Google Gemini',
    family: 'Gemini 4 Live',
    tier: 'Free & Paid',
    primaryRole: 'Bidirectional real-time PCM voice & video sessions',
    contextWindow: '128K session',
    latencyScore: 96,
    reasoningScore: 80,
    capabilities: ['16kHz/24kHz PCM', 'Low-latency Voice', 'Barge-in'],
    selectableInFreeApp: false,
  },
];

export interface FreeTierPlatformGuide {
  name: string;
  freeAllowance: string;
  cpuAndStreamRule: string;
  bestUseInStack: string;
}

export const FREE_TIER_STACK_GUIDE: FreeTierPlatformGuide[] = [
  {
    name: 'Cloudflare Workers (Free)',
    freeAllowance:
      '100,000 req/day · 10 ms CPU/req · Workers AI (10K Neurons/day) · KV · Vectorize',
    cpuAndStreamRule:
      'SSE streaming wait time and fetch() I/O to Gemini, Groq, Hugging Face, Neon, or Supabase do NOT count toward the 10ms CPU cap—only synchronous JS execution counts. Offload DB writes with ctx.waitUntil().',
    bestUseInStack:
      'Global edge API router, SSE pass-through, static SPA hosting (Cloudflare Assets), KV caching, and Workers AI binding.',
  },
  {
    name: 'Neon Postgres (Free)',
    freeAllowance: '100 CU-hours/mo compute · 0.5 GB storage · Scale-to-zero · pgvector included',
    cpuAndStreamRule:
      'Use Neon HTTPS `/sql` (`NeonHttpVectorAdapter`) with zero TCP/TLS pool overhead inside Cloudflare Workers so queries consume <2ms worker CPU.',
    bestUseInStack:
      'Primary relational + pgvector database paired with Cloudflare Workers; scales to zero when idle to preserve free CU-hours.',
  },
  {
    name: 'Supabase (Free)',
    freeAllowance: '500 MB Postgres + pgvector · 500K Edge Function calls/mo · Auth & Storage',
    cpuAndStreamRule:
      'Edge Functions allow 2s CPU / 150s idle stream timeout. Call PostgREST `/rest/v1/*` and `/rpc/match_knowledge_chunks` via lightweight fetch.',
    bestUseInStack:
      'All-in-one backend option when you want Deno Edge Functions, built-in Auth/Storage, and pgvector RPCs in one dashboard.',
  },
];
