import { createHash, timingSafeEqual } from 'node:crypto';
import { ALL_TEMPLATES, calculateCodeMetrics } from './servant-catalog';
import type {
  BenchmarkSample,
  RuntimeTemplate,
  VariantId,
} from './servant-types';

export type IngestAuthResult = 'ok' | 'unconfigured' | 'unauthorized';

export type TierScope = 'all' | 'stdlib' | 'production';

export const MAX_INGEST_SAMPLES = 20;
export const MAX_INGEST_LABEL_LENGTH = 120;
export const MAX_INGEST_BODY_BYTES = 128 * 1024;
export const DEFAULT_INGEST_OWNER_UID = 'ci-github-actions';
export const DEFAULT_INGEST_OWNER_EMAIL = 'ci@github-actions.local';
export const DEFAULT_INGEST_OWNER_NAME = 'GitHub Actions CI';

const VALID_SCOPES = new Set<string>(['all', 'stdlib', 'production']);
const MAX_METRIC_VALUE = 1_000_000;
const MAX_RPS_VALUE = 10_000_000;

function sha256Digest(value: string): Buffer {
  return createHash('sha256').update(value, 'utf8').digest();
}

export function verifyIngestBearerToken(
  expectedToken: string | undefined,
  authHeader: string | null
): IngestAuthResult {
  const expected = typeof expectedToken === 'string' ? expectedToken.trim() : '';
  if (!expected) {
    return 'unconfigured';
  }

  if (typeof authHeader !== 'string') {
    return 'unauthorized';
  }

  const match = authHeader.trim().match(/^Bearer\s+(\S+)$/i);
  if (!match) {
    return 'unauthorized';
  }

  const provided = match[1];
  const expectedDigest = sha256Digest(expected);
  const providedDigest = sha256Digest(provided);

  return timingSafeEqual(expectedDigest, providedDigest)
    ? 'ok'
    : 'unauthorized';
}

export function resolveIngestOwnerEmail(rawEmail: string | undefined): string {
  const trimmed = typeof rawEmail === 'string' ? rawEmail.trim() : '';
  if (
    trimmed.length > 3 &&
    trimmed.length <= 160 &&
    trimmed.includes('@') &&
    !/\s/.test(trimmed)
  ) {
    return trimmed;
  }
  return DEFAULT_INGEST_OWNER_EMAIL;
}

function isBoundedNonNegativeNumber(
  value: unknown,
  max = MAX_METRIC_VALUE
): value is number {
  return (
    typeof value === 'number' &&
    Number.isFinite(value) &&
    value >= 0 &&
    value <= max
  );
}

function firstValidNumber(
  candidates: unknown[],
  max = MAX_METRIC_VALUE
): number | null {
  for (const candidate of candidates) {
    if (candidate === undefined || candidate === null) continue;
    if (!isBoundedNonNegativeNumber(candidate, max)) {
      return null;
    }
    return candidate;
  }
  return null;
}

function roundTo(value: number, decimals: number): number {
  const factor = 10 ** decimals;
  return Math.round(value * factor) / factor;
}

function buildDefaultLabel(
  tierScope: TierScope,
  generatedAt: string | undefined
): string {
  let datePart = new Date().toISOString().slice(0, 10);
  if (generatedAt) {
    const parsed = Date.parse(generatedAt);
    if (!Number.isNaN(parsed)) {
      datePart = new Date(parsed).toISOString().slice(0, 10);
    }
  }
  return `GitHub Actions (${tierScope}) — ${datePart}`.slice(
    0,
    MAX_INGEST_LABEL_LENGTH
  );
}

function getTemplateCodeMetrics(template: RuntimeTemplate): {
  codeLines: number;
  codeBytes: number;
} {
  const serverFile = template.files.find((file) => file.id === 'server');
  if (!serverFile) {
    return { codeLines: 0, codeBytes: 0 };
  }
  const metrics = calculateCodeMetrics(serverFile.content);
  return {
    codeLines: metrics.nonEmptyLines,
    codeBytes: metrics.bytes,
  };
}

function normalizeSample(
  raw: unknown,
  templateMap: Map<string, RuntimeTemplate>,
  fallbackMeasuredAt: string
): { ok: true; sample: BenchmarkSample } | { ok: false; error: string } {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, error: 'Each benchmark entry must be an object.' };
  }

  const s = raw as Record<string, unknown>;
  const rawVariant = s.variantId ?? s.variant;
  if (typeof rawVariant !== 'string' || !templateMap.has(rawVariant)) {
    return {
      ok: false,
      error: `Unknown or missing variant identifier: ${String(rawVariant ?? '')}`,
    };
  }

  const template = templateMap.get(rawVariant)!;

  let mode: 'live' | 'reference' = 'live';
  if (s.mode !== undefined) {
    if (s.mode !== 'live' && s.mode !== 'reference') {
      return {
        ok: false,
        error: `Invalid benchmark mode for ${template.variantId}.`,
      };
    }
    mode = s.mode;
  }

  const p50Candidate = s.p50Ms;
  const avgCandidate = s.avgMs ?? s.avgLatencyMs;
  if (
    p50Candidate !== undefined &&
    !isBoundedNonNegativeNumber(p50Candidate)
  ) {
    return { ok: false, error: `Invalid p50Ms for ${template.variantId}.` };
  }
  if (
    avgCandidate !== undefined &&
    !isBoundedNonNegativeNumber(avgCandidate)
  ) {
    return { ok: false, error: `Invalid avgMs for ${template.variantId}.` };
  }

  const avgMs = firstValidNumber([avgCandidate, p50Candidate]);
  const p50Ms = firstValidNumber([p50Candidate, avgCandidate]);
  if (avgMs === null || p50Ms === null) {
    return {
      ok: false,
      error: `Missing valid latency metric (p50Ms or avgLatencyMs) for ${template.variantId}.`,
    };
  }

  const p95Ms =
    s.p95Ms !== undefined
      ? isBoundedNonNegativeNumber(s.p95Ms)
        ? s.p95Ms
        : null
      : Math.max(p50Ms, avgMs);
  if (p95Ms === null) {
    return { ok: false, error: `Invalid p95Ms for ${template.variantId}.` };
  }

  const coldStartMs =
    s.coldStartMs !== undefined
      ? isBoundedNonNegativeNumber(s.coldStartMs)
        ? s.coldStartMs
        : null
      : 0;
  if (coldStartMs === null) {
    return {
      ok: false,
      error: `Invalid coldStartMs for ${template.variantId}.`,
    };
  }

  const memoryRssMb = firstValidNumber([s.memoryRssMb, s.rssMb]);
  if (memoryRssMb === null) {
    return {
      ok: false,
      error: `Missing or invalid memory RSS metric for ${template.variantId}.`,
    };
  }

  const imageSizeMb = firstValidNumber([s.imageSizeMb, s.imageMb]);
  if (imageSizeMb === null) {
    return {
      ok: false,
      error: `Missing or invalid image size metric for ${template.variantId}.`,
    };
  }

  let requestsPerSec: number;
  if (s.requestsPerSec !== undefined) {
    if (!isBoundedNonNegativeNumber(s.requestsPerSec, MAX_RPS_VALUE)) {
      return {
        ok: false,
        error: `Invalid requestsPerSec for ${template.variantId}.`,
      };
    }
    requestsPerSec = Math.round(s.requestsPerSec);
  } else {
    requestsPerSec =
      avgMs > 0 ? Math.min(MAX_RPS_VALUE, Math.round(1000 / avgMs)) : 0;
  }

  const templateCode = getTemplateCodeMetrics(template);
  let codeLines = templateCode.codeLines;
  if (s.codeLines !== undefined) {
    if (!isBoundedNonNegativeNumber(s.codeLines)) {
      return {
        ok: false,
        error: `Invalid codeLines for ${template.variantId}.`,
      };
    }
    codeLines = Math.round(s.codeLines);
  }

  let codeBytes = templateCode.codeBytes;
  if (s.codeBytes !== undefined) {
    if (!isBoundedNonNegativeNumber(s.codeBytes)) {
      return {
        ok: false,
        error: `Invalid codeBytes for ${template.variantId}.`,
      };
    }
    codeBytes = Math.round(s.codeBytes);
  }

  let measuredAt = fallbackMeasuredAt;
  if (typeof s.measuredAt === 'string' && !Number.isNaN(Date.parse(s.measuredAt))) {
    measuredAt = new Date(Date.parse(s.measuredAt)).toISOString();
  }

  const samplePayload =
    typeof s.samplePayload === 'string' ? s.samplePayload.slice(0, 500) : '';

  return {
    ok: true,
    sample: {
      runtimeId: template.id,
      variantId: template.variantId as VariantId,
      tier: template.tier,
      frameworkName: template.frameworkName,
      containerCount: template.containerCount,
      runtimeName: template.name,
      version: template.version,
      mode,
      coldStartMs: roundTo(coldStartMs, 2),
      p50Ms: roundTo(p50Ms, 2),
      p95Ms: roundTo(p95Ms, 2),
      avgMs: roundTo(avgMs, 2),
      requestsPerSec,
      memoryRssMb: roundTo(memoryRssMb, 2),
      imageSizeMb: roundTo(imageSizeMb, 2),
      codeLines,
      codeBytes,
      samplePayload,
      measuredAt,
    },
  };
}

export function normalizeIngestRequest(
  rawBody: unknown,
  templates: readonly RuntimeTemplate[] = ALL_TEMPLATES
):
  | {
      ok: true;
      data: {
        label: string;
        tierScope: TierScope;
        samples: BenchmarkSample[];
      };
    }
  | { ok: false; error: string } {
  if (!rawBody || typeof rawBody !== 'object' || Array.isArray(rawBody)) {
    return { ok: false, error: 'Request body must be a JSON object.' };
  }

  const body = rawBody as Record<string, unknown>;

  const rawScope = body.tierScope ?? body.variantScope;
  let tierScope: TierScope = 'all';
  if (rawScope !== undefined) {
    if (typeof rawScope !== 'string' || !VALID_SCOPES.has(rawScope)) {
      return {
        ok: false,
        error: 'tierScope must be one of: all, stdlib, production.',
      };
    }
    tierScope = rawScope as TierScope;
  }

  const rawList = body.samples ?? body.results;
  if (!Array.isArray(rawList) || rawList.length === 0) {
    return {
      ok: false,
      error: 'At least one benchmark sample or result is required.',
    };
  }
  if (rawList.length > MAX_INGEST_SAMPLES) {
    return {
      ok: false,
      error: `Too many benchmark entries (maximum ${MAX_INGEST_SAMPLES}).`,
    };
  }

  const generatedAt =
    typeof body.generatedAt === 'string' &&
    !Number.isNaN(Date.parse(body.generatedAt))
      ? new Date(Date.parse(body.generatedAt)).toISOString()
      : new Date().toISOString();

  let label: string;
  if (body.label === undefined || body.label === null) {
    label = buildDefaultLabel(tierScope, generatedAt);
  } else if (typeof body.label === 'string') {
    const trimmed = body.label.trim();
    if (!trimmed) {
      label = buildDefaultLabel(tierScope, generatedAt);
    } else if (trimmed.length > MAX_INGEST_LABEL_LENGTH) {
      return {
        ok: false,
        error: `Run label must be ${MAX_INGEST_LABEL_LENGTH} characters or fewer.`,
      };
    } else {
      label = trimmed;
    }
  } else {
    return { ok: false, error: 'Run label must be a string.' };
  }

  const templateMap = new Map<string, RuntimeTemplate>(
    templates.map((t) => [t.variantId, t])
  );

  const samples: BenchmarkSample[] = [];
  for (const entry of rawList) {
    const normalized = normalizeSample(entry, templateMap, generatedAt);
    if (!normalized.ok) {
      return normalized;
    }
    samples.push(normalized.sample);
  }

  return {
    ok: true,
    data: {
      label,
      tierScope,
      samples,
    },
  };
}
