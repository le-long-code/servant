import { NextRequest, NextResponse } from 'next/server';
import {
  getOrCreateUser,
  listPinnedBaselines,
  saveBenchmarkRun,
} from '../../../../src/db/queries.ts';
import {
  DEFAULT_INGEST_OWNER_NAME,
  DEFAULT_INGEST_OWNER_UID,
  MAX_INGEST_BODY_BYTES,
  normalizeIngestRequest,
  resolveIngestOwnerEmail,
  verifyIngestBearerToken,
} from '../../../../lib/benchmark-ingest.ts';
import {
  evaluateRunRegressions,
  formatPrMarkdownReport,
} from '../../../../lib/servant-regression.ts';

export async function POST(req: NextRequest) {
  const authResult = verifyIngestBearerToken(
    process.env.BENCHMARK_INGEST_TOKEN,
    req.headers.get('authorization')
  );

  if (authResult === 'unconfigured') {
    return NextResponse.json(
      {
        error: 'Benchmark ingest endpoint is disabled until BENCHMARK_INGEST_TOKEN is configured.',
        code: 'BENCHMARK_INGEST_TOKEN_UNCONFIGURED',
      },
      { status: 503 }
    );
  }

  if (authResult === 'unauthorized') {
    return NextResponse.json(
      {
        error: 'Invalid or missing Bearer token.',
        code: 'UNAUTHORIZED',
      },
      { status: 401 }
    );
  }

  let rawText: string;
  try {
    const contentLengthHeader = req.headers.get('content-length');
    if (contentLengthHeader) {
      const declaredLength = Number(contentLengthHeader);
      if (Number.isFinite(declaredLength) && declaredLength > MAX_INGEST_BODY_BYTES) {
        return NextResponse.json(
          { error: 'Benchmark payload exceeds maximum allowed size.' },
          { status: 413 }
        );
      }
    }
    rawText = await req.text();
    if (Buffer.byteLength(rawText, 'utf8') > MAX_INGEST_BODY_BYTES) {
      return NextResponse.json(
        { error: 'Benchmark payload exceeds maximum allowed size.' },
        { status: 413 }
      );
    }
  } catch {
    return NextResponse.json(
      { error: 'Failed to read request body.' },
      { status: 400 }
    );
  }

  let parsedBody: unknown;
  try {
    parsedBody = JSON.parse(rawText);
  } catch {
    return NextResponse.json({ error: 'Invalid JSON body.' }, { status: 400 });
  }

  const normalized = normalizeIngestRequest(parsedBody);
  if (!normalized.ok) {
    return NextResponse.json({ error: normalized.error }, { status: 400 });
  }

  try {
    const ownerEmail = resolveIngestOwnerEmail(process.env.BENCHMARK_INGEST_EMAIL);
    const owner = await getOrCreateUser(
      DEFAULT_INGEST_OWNER_UID,
      ownerEmail,
      DEFAULT_INGEST_OWNER_NAME
    );

    const baselines = await listPinnedBaselines();
    const { evaluatedSamples, regressionCount } = evaluateRunRegressions(
      normalized.data.samples,
      baselines.map
    );

    const savedRun = await saveBenchmarkRun({
      userId: owner.id,
      authorEmail: owner.email,
      authorName: owner.displayName,
      label: normalized.data.label,
      tierScope: normalized.data.tierScope,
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
    console.error('Benchmark ingest failed:', error);
    return NextResponse.json(
      { error: 'Failed to persist benchmark run.' },
      { status: 500 }
    );
  }
}
