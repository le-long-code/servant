import { NextRequest, NextResponse } from 'next/server';
import { verifyBearerRequest } from '../../../src/lib/auth-server.ts';
import {
  getOrCreateUser,
  listPinnedBaselines,
  upsertPinnedBaseline,
} from '../../../src/db/queries.ts';
import { ALL_TEMPLATES } from '../../../lib/servant-catalog.ts';
import type { VariantId } from '../../../lib/servant-types.ts';

const VALID_VARIANTS = new Set<string>(ALL_TEMPLATES.map((t) => t.variantId));

export async function GET(req: NextRequest) {
  const decoded = await verifyBearerRequest(req);
  if (!decoded) {
    return NextResponse.json(
      { error: 'Sign in with Google to view pinned baselines.' },
      { status: 401 }
    );
  }

  try {
    await getOrCreateUser(
      decoded.uid,
      decoded.email ?? '',
      typeof decoded.name === 'string' ? decoded.name : ''
    );
    const baselines = await listPinnedBaselines();
    return NextResponse.json({ baselines: baselines.items });
  } catch (error) {
    const message =
      error instanceof Error ? error.message : 'Failed to load pinned baselines.';
    return NextResponse.json({ error: message }, { status: 500 });
  }
}

export async function POST(req: NextRequest) {
  const decoded = await verifyBearerRequest(req);
  if (!decoded) {
    return NextResponse.json(
      { error: 'Sign in with Google to pin regression baselines.' },
      { status: 401 }
    );
  }

  let body: Record<string, unknown>;
  try {
    body = (await req.json()) as Record<string, unknown>;
  } catch {
    return NextResponse.json({ error: 'Invalid JSON body.' }, { status: 400 });
  }

  try {
    const user = await getOrCreateUser(
      decoded.uid,
      decoded.email ?? '',
      typeof decoded.name === 'string' ? decoded.name : ''
    );

    const rawItems = Array.isArray(body.baselines) ? body.baselines : [body];
    if (rawItems.length === 0 || rawItems.length > 20) {
      return NextResponse.json(
        { error: 'Provide between 1 and 20 baselines to pin.' },
        { status: 400 }
      );
    }

    const updated = [];
    for (const item of rawItems) {
      if (!item || typeof item !== 'object') {
        return NextResponse.json({ error: 'Invalid baseline item.' }, { status: 400 });
      }
      const entry = item as Record<string, unknown>;
      if (
        typeof entry.variantId !== 'string' ||
        !VALID_VARIANTS.has(entry.variantId) ||
        typeof entry.p50Ms !== 'number' ||
        !Number.isFinite(entry.p50Ms) ||
        entry.p50Ms <= 0 ||
        typeof entry.memoryRssMb !== 'number' ||
        !Number.isFinite(entry.memoryRssMb) ||
        entry.memoryRssMb <= 0 ||
        typeof entry.codeBytes !== 'number' ||
        !Number.isFinite(entry.codeBytes) ||
        entry.codeBytes <= 0
      ) {
        return NextResponse.json(
          { error: 'Baseline requires valid variantId, p50Ms, memoryRssMb, and codeBytes.' },
          { status: 400 }
        );
      }

      const pinned = await upsertPinnedBaseline({
        variantId: entry.variantId as VariantId,
        userId: user.id,
        p50Ms: entry.p50Ms,
        memoryRssMb: entry.memoryRssMb,
        codeBytes: Math.round(entry.codeBytes),
        sampleId: typeof entry.sampleId === 'number' ? entry.sampleId : null,
      });
      updated.push(pinned);
    }

    const all = await listPinnedBaselines();
    return NextResponse.json({
      updated,
      baselines: all.items,
    });
  } catch (error) {
    const message =
      error instanceof Error ? error.message : 'Failed to pin baseline.';
    return NextResponse.json({ error: message }, { status: 500 });
  }
}
