import { NextRequest, NextResponse } from 'next/server';
import { verifyBearerRequest } from '../../../src/lib/auth-server.ts';
import {
  getOrCreateUser,
  listBenchmarkRuns,
  listPinnedBaselines,
  saveBenchmarkRun,
} from '../../../src/db/queries.ts';
import { ALL_TEMPLATES } from '../../../lib/servant-catalog.ts';
import {
  evaluateRunRegressions,
  formatPrMarkdownReport,
} from '../../../lib/servant-regression.ts';
import type { BenchmarkSample, VariantId } from '../../../lib/servant-types.ts';

const VALID_VARIANTS = new Set<string>(ALL_TEMPLATES.map((t) => t.variantId));
const VALID_SCOPES = new Set<string>(['all', 'stdlib', 'production']);

function isFinitePositiveOrZero(val: unknown): val is number {
  return typeof val === 'number' && Number.isFinite(val) && val >= 0;
}

function sanitizeSample(raw: unknown): BenchmarkSample | null {
  if (!raw || typeof raw !== 'object') return null;
  const s = raw as Record<string, unknown>;
  if (
    typeof s.variantId !== 'string' ||
    !VALID_VARIANTS.has(s.variantId) ||
    typeof s.runtimeId !== 'string' ||
    typeof s.tier !== 'string' ||
    typeof s.frameworkName !== 'string' ||
    typeof s.runtimeName !== 'string' ||
    typeof s.version !== 'string' ||
    (s.mode !== 'live' && s.mode !== 'reference') ||
    !isFinitePositiveOrZero(s.coldStartMs) ||
    !isFinitePositiveOrZero(s.p50Ms) ||
    !isFinitePositiveOrZero(s.p95Ms) ||
    !isFinitePositiveOrZero(s.requestsPerSec) ||
    !isFinitePositiveOrZero(s.memoryRssMb) ||
    !isFinitePositiveOrZero(s.imageSizeMb) ||
    !isFinitePositiveOrZero(s.codeLines) ||
    !isFinitePositiveOrZero(s.codeBytes)
  ) {
    return null;
  }

  return {
    runtimeId: s.runtimeId as BenchmarkSample['runtimeId'],
    variantId: s.variantId as VariantId,
    tier: s.tier === 'production' ? 'production' : 'stdlib',
    frameworkName: s.frameworkName.slice(0, 80),
    containerCount:
      typeof s.containerCount === 'number' && s.containerCount > 0
        ? Math.round(s.containerCount)
        : 1,
    runtimeName: s.runtimeName.slice(0, 60),
    version: s.version.slice(0, 60),
    mode: s.mode,
    coldStartMs: Number(s.coldStartMs),
    p50Ms: Number(s.p50Ms),
    p95Ms: Number(s.p95Ms),
    avgMs: isFinitePositiveOrZero(s.avgMs) ? Number(s.avgMs) : Number(s.p50Ms),
    requestsPerSec: Math.round(Number(s.requestsPerSec)),
    memoryRssMb: Number(s.memoryRssMb),
    imageSizeMb: Number(s.imageSizeMb),
    codeLines: Math.round(Number(s.codeLines)),
    codeBytes: Math.round(Number(s.codeBytes)),
    samplePayload:
      typeof s.samplePayload === 'string' ? s.samplePayload.slice(0, 500) : '',
    measuredAt:
      typeof s.measuredAt === 'string'
        ? s.measuredAt
        : new Date().toISOString(),
  };
}

export async function GET(req: NextRequest) {
  const decoded = await verifyBearerRequest(req);
  if (!decoded) {
    return NextResponse.json(
      { error: 'Sign in with Google to access saved benchmark history.' },
      { status: 401 }
    );
  }

  try {
    await getOrCreateUser(
      decoded.uid,
      decoded.email ?? '',
      typeof decoded.name === 'string' ? decoded.name : ''
    );
    const [runs, baselines] = await Promise.all([
      listBenchmarkRuns(25),
      listPinnedBaselines(),
    ]);

    return NextResponse.json({
      runs,
      baselines: baselines.items,
    });
  } catch (error) {
    const message =
      error instanceof Error
        ? error.message
        : 'Failed to load benchmark history.';
    return NextResponse.json({ error: message }, { status: 500 });
  }
}

export async function POST(req: NextRequest) {
  const decoded = await verifyBearerRequest(req);
  if (!decoded) {
    return NextResponse.json(
      { error: 'Sign in with Google to save benchmark runs.' },
      { status: 401 }
    );
  }

  let body: Record<string, unknown>;
  try {
    body = (await req.json()) as Record<string, unknown>;
  } catch {
    return NextResponse.json({ error: 'Invalid JSON body.' }, { status: 400 });
  }

  const label =
    typeof body.label === 'string' ? body.label.trim().slice(0, 120) : '';
  if (!label) {
    return NextResponse.json(
      { error: 'Run label is required (1-120 characters).' },
      { status: 400 }
    );
  }

  const tierScope =
    typeof body.tierScope === 'string' && VALID_SCOPES.has(body.tierScope)
      ? (body.tierScope as 'all' | 'stdlib' | 'production')
      : 'all';

  if (!Array.isArray(body.samples) || body.samples.length === 0) {
    return NextResponse.json(
      { error: 'At least one valid benchmark sample is required.' },
      { status: 400 }
    );
  }

  const sanitizedSamples: BenchmarkSample[] = [];
  for (const raw of body.samples.slice(0, 20)) {
    const clean = sanitizeSample(raw);
    if (!clean) {
      return NextResponse.json(
        { error: 'One or more benchmark samples failed validation.' },
        { status: 400 }
      );
    }
    sanitizedSamples.push(clean);
  }

  try {
    const user = await getOrCreateUser(
      decoded.uid,
      decoded.email ?? '',
      typeof decoded.name === 'string' ? decoded.name : ''
    );
    const baselines = await listPinnedBaselines();
    const { evaluatedSamples, regressionCount } = evaluateRunRegressions(
      sanitizedSamples,
      baselines.map
    );

    const savedRun = await saveBenchmarkRun({
      userId: user.id,
      authorEmail: user.email,
      authorName: user.displayName,
      label,
      tierScope,
      evaluatedSamples,
      regressionCount,
    });

    const markdownReport = formatPrMarkdownReport({
      runLabel: savedRun.label,
      evaluatedSamples,
      createdAt: savedRun.createdAt,
    });

    return NextResponse.json(
      {
        run: savedRun,
        markdownReport,
      },
      { status: 201 }
    );
  } catch (error) {
    const message =
      error instanceof Error ? error.message : 'Failed to save benchmark run.';
    return NextResponse.json({ error: message }, { status: 500 });
  }
}
