import { and, desc, eq, inArray } from 'drizzle-orm';
import { db } from './index.ts';
import {
  benchmarkRuns,
  benchmarkSamples,
  coolifyWebhooks,
  deploymentLogs,
  pinnedBaselines,
  users,
} from './schema.ts';
import type { EvaluatedBenchmarkSample, PinnedBaselineRecord } from '../../lib/servant-regression.ts';
import type {
  CoolifyWebhookItem,
  DeploymentLogItem,
  PinnedBaselineItem,
  RuntimeId,
  SavedBenchmarkRun,
  SavedBenchmarkSample,
  TemplateTier,
  VariantId,
} from '../../lib/servant-types.ts';

export async function getOrCreateUser(
  uid: string,
  email: string,
  displayName = ''
) {
  try {
    const result = await db
      .insert(users)
      .values({ uid, email, displayName })
      .onConflictDoUpdate({
        target: users.uid,
        set: {
          email,
          displayName,
        },
      })
      .returning();
    return result[0];
  } catch (error) {
    console.error('Database user upsert failed:', error);
    throw new Error('Database operation failed. Please try again later.', {
      cause: error,
    });
  }
}

export async function listPinnedBaselines(): Promise<{
  items: PinnedBaselineItem[];
  map: Partial<Record<VariantId, PinnedBaselineRecord>>;
}> {
  try {
    const rows = await db
      .select({
        id: pinnedBaselines.id,
        variantId: pinnedBaselines.variantId,
        p50Ms: pinnedBaselines.p50Ms,
        memoryRssMb: pinnedBaselines.memoryRssMb,
        codeBytes: pinnedBaselines.codeBytes,
        pinnedAt: pinnedBaselines.pinnedAt,
        pinnedByEmail: users.email,
      })
      .from(pinnedBaselines)
      .innerJoin(users, eq(pinnedBaselines.pinnedByUserId, users.id));

    const items: PinnedBaselineItem[] = rows.map((row) => ({
      id: row.id,
      variantId: row.variantId as VariantId,
      p50Ms: row.p50Ms,
      memoryRssMb: row.memoryRssMb,
      codeBytes: row.codeBytes,
      pinnedAt: row.pinnedAt.toISOString(),
      pinnedByEmail: row.pinnedByEmail,
    }));

    const map: Partial<Record<VariantId, PinnedBaselineRecord>> = {};
    for (const item of items) {
      map[item.variantId] = {
        variantId: item.variantId,
        p50Ms: item.p50Ms,
        memoryRssMb: item.memoryRssMb,
        codeBytes: item.codeBytes,
        pinnedAt: item.pinnedAt,
      };
    }

    return { items, map };
  } catch (error) {
    console.error('Database query failed listing pinned baselines:', error);
    throw new Error('Failed to load pinned baselines. Please try again later.', {
      cause: error,
    });
  }
}

export async function upsertPinnedBaseline(params: {
  variantId: VariantId;
  userId: number;
  p50Ms: number;
  memoryRssMb: number;
  codeBytes: number;
  sampleId?: number | null;
}): Promise<PinnedBaselineItem> {
  try {
    const [upserted] = await db
      .insert(pinnedBaselines)
      .values({
        variantId: params.variantId,
        pinnedByUserId: params.userId,
        sampleId: params.sampleId ?? null,
        p50Ms: params.p50Ms,
        memoryRssMb: params.memoryRssMb,
        codeBytes: params.codeBytes,
        pinnedAt: new Date(),
      })
      .onConflictDoUpdate({
        target: pinnedBaselines.variantId,
        set: {
          pinnedByUserId: params.userId,
          sampleId: params.sampleId ?? null,
          p50Ms: params.p50Ms,
          memoryRssMb: params.memoryRssMb,
          codeBytes: params.codeBytes,
          pinnedAt: new Date(),
        },
      })
      .returning();

    const [owner] = await db
      .select({ email: users.email })
      .from(users)
      .where(eq(users.id, params.userId));

    return {
      id: upserted.id,
      variantId: upserted.variantId as VariantId,
      p50Ms: upserted.p50Ms,
      memoryRssMb: upserted.memoryRssMb,
      codeBytes: upserted.codeBytes,
      pinnedAt: upserted.pinnedAt.toISOString(),
      pinnedByEmail: owner?.email ?? '',
    };
  } catch (error) {
    console.error('Database upsert failed for pinned baseline:', error);
    throw new Error('Failed to pin baseline. Please try again later.', {
      cause: error,
    });
  }
}

export async function saveBenchmarkRun(params: {
  userId: number;
  authorEmail: string;
  authorName: string;
  label: string;
  tierScope: 'all' | 'stdlib' | 'production';
  evaluatedSamples: EvaluatedBenchmarkSample[];
  regressionCount: number;
}): Promise<SavedBenchmarkRun> {
  try {
    return await db.transaction(async (tx) => {
      const [insertedRun] = await tx
        .insert(benchmarkRuns)
        .values({
          userId: params.userId,
          label: params.label,
          tierScope: params.tierScope,
          regressionCount: params.regressionCount,
        })
        .returning();

      const sampleValues = params.evaluatedSamples.map((sample) => ({
        runId: insertedRun.id,
        variantId: sample.variantId,
        runtimeId: sample.runtimeId,
        tier: sample.tier,
        frameworkName: sample.frameworkName,
        mode: sample.mode,
        coldStartMs: sample.coldStartMs,
        p50Ms: sample.p50Ms,
        p95Ms: sample.p95Ms,
        requestsPerSec: sample.requestsPerSec,
        memoryRssMb: sample.memoryRssMb,
        imageSizeMb: sample.imageSizeMb,
        codeLines: sample.codeLines,
        codeBytes: sample.codeBytes,
        regressionStatus: sample.regressionStatus,
        p50DeltaPct: sample.p50DeltaPct,
        rssDeltaPct: sample.rssDeltaPct,
      }));

      const insertedSamples = await tx
        .insert(benchmarkSamples)
        .values(sampleValues)
        .returning();

      return {
        id: insertedRun.id,
        label: insertedRun.label,
        tierScope: insertedRun.tierScope as 'all' | 'stdlib' | 'production',
        regressionCount: insertedRun.regressionCount,
        createdAt: insertedRun.createdAt.toISOString(),
        authorEmail: params.authorEmail,
        authorName: params.authorName,
        samples: insertedSamples.map((s) => ({
          id: s.id,
          runId: s.runId,
          variantId: s.variantId as VariantId,
          runtimeId: s.runtimeId as RuntimeId,
          tier: s.tier as TemplateTier,
          frameworkName: s.frameworkName,
          mode: s.mode as 'live' | 'reference',
          coldStartMs: s.coldStartMs,
          p50Ms: s.p50Ms,
          p95Ms: s.p95Ms,
          requestsPerSec: s.requestsPerSec,
          memoryRssMb: s.memoryRssMb,
          imageSizeMb: s.imageSizeMb,
          codeLines: s.codeLines,
          codeBytes: s.codeBytes,
          regressionStatus: s.regressionStatus as SavedBenchmarkSample['regressionStatus'],
          p50DeltaPct: s.p50DeltaPct,
          rssDeltaPct: s.rssDeltaPct,
        })),
      };
    });
  } catch (error) {
    console.error('Database transaction failed saving benchmark run:', error);
    throw new Error('Failed to save benchmark run. Please try again later.', {
      cause: error,
    });
  }
}

export async function listBenchmarkRuns(limit = 20): Promise<SavedBenchmarkRun[]> {
  try {
    const runRows = await db
      .select({
        id: benchmarkRuns.id,
        label: benchmarkRuns.label,
        tierScope: benchmarkRuns.tierScope,
        regressionCount: benchmarkRuns.regressionCount,
        createdAt: benchmarkRuns.createdAt,
        authorEmail: users.email,
        authorName: users.displayName,
      })
      .from(benchmarkRuns)
      .innerJoin(users, eq(benchmarkRuns.userId, users.id))
      .orderBy(desc(benchmarkRuns.createdAt))
      .limit(limit);

    if (runRows.length === 0) {
      return [];
    }

    const runIds = runRows.map((r) => r.id);
    const sampleRows = await db
      .select()
      .from(benchmarkSamples)
      .where(inArray(benchmarkSamples.runId, runIds));

    const samplesByRun = new Map<number, SavedBenchmarkSample[]>();
    for (const s of sampleRows) {
      const list = samplesByRun.get(s.runId) ?? [];
      list.push({
        id: s.id,
        runId: s.runId,
        variantId: s.variantId as VariantId,
        runtimeId: s.runtimeId as RuntimeId,
        tier: s.tier as TemplateTier,
        frameworkName: s.frameworkName,
        mode: s.mode as 'live' | 'reference',
        coldStartMs: s.coldStartMs,
        p50Ms: s.p50Ms,
        p95Ms: s.p95Ms,
        requestsPerSec: s.requestsPerSec,
        memoryRssMb: s.memoryRssMb,
        imageSizeMb: s.imageSizeMb,
        codeLines: s.codeLines,
        codeBytes: s.codeBytes,
        regressionStatus: s.regressionStatus as SavedBenchmarkSample['regressionStatus'],
        p50DeltaPct: s.p50DeltaPct,
        rssDeltaPct: s.rssDeltaPct,
      });
      samplesByRun.set(s.runId, list);
    }

    return runRows.map((r) => ({
      id: r.id,
      label: r.label,
      tierScope: r.tierScope as 'all' | 'stdlib' | 'production',
      regressionCount: r.regressionCount,
      createdAt: r.createdAt.toISOString(),
      authorEmail: r.authorEmail,
      authorName: r.authorName,
      samples: samplesByRun.get(r.id) ?? [],
    }));
  } catch (error) {
    console.error('Database query failed listing benchmark runs:', error);
    throw new Error('Failed to load benchmark history. Please try again later.', {
      cause: error,
    });
  }
}

export async function listCoolifyWebhooksAndLogs(currentUserId: number): Promise<{
  webhooks: CoolifyWebhookItem[];
  logs: DeploymentLogItem[];
}> {
  try {
    const webhookRows = await db
      .select({
        id: coolifyWebhooks.id,
        userId: coolifyWebhooks.userId,
        name: coolifyWebhooks.name,
        targetUrl: coolifyWebhooks.targetUrl,
        environmentLabel: coolifyWebhooks.environmentLabel,
        authHeaderToken: coolifyWebhooks.authHeaderToken,
        createdAt: coolifyWebhooks.createdAt,
        ownerEmail: users.email,
      })
      .from(coolifyWebhooks)
      .innerJoin(users, eq(coolifyWebhooks.userId, users.id))
      .orderBy(desc(coolifyWebhooks.createdAt));

    const logRows = await db
      .select({
        id: deploymentLogs.id,
        webhookId: deploymentLogs.webhookId,
        webhookName: coolifyWebhooks.name,
        environmentLabel: coolifyWebhooks.environmentLabel,
        runId: deploymentLogs.runId,
        httpStatus: deploymentLogs.httpStatus,
        outcome: deploymentLogs.outcome,
        responseExcerpt: deploymentLogs.responseExcerpt,
        triggeredAt: deploymentLogs.triggeredAt,
        triggeredByEmail: users.email,
      })
      .from(deploymentLogs)
      .innerJoin(coolifyWebhooks, eq(deploymentLogs.webhookId, coolifyWebhooks.id))
      .innerJoin(users, eq(deploymentLogs.triggeredByUserId, users.id))
      .orderBy(desc(deploymentLogs.triggeredAt))
      .limit(25);

    return {
      webhooks: webhookRows.map((w) => ({
        id: w.id,
        name: w.name,
        targetUrl: w.targetUrl,
        environmentLabel: w.environmentLabel,
        hasAuthToken: Boolean(w.authHeaderToken && w.authHeaderToken.length > 0),
        isOwner: w.userId === currentUserId,
        createdAt: w.createdAt.toISOString(),
        ownerEmail: w.ownerEmail,
      })),
      logs: logRows.map((l) => ({
        id: l.id,
        webhookId: l.webhookId,
        webhookName: l.webhookName,
        environmentLabel: l.environmentLabel,
        runId: l.runId,
        httpStatus: l.httpStatus,
        outcome: l.outcome as 'triggered' | 'failed',
        responseExcerpt: l.responseExcerpt,
        triggeredAt: l.triggeredAt.toISOString(),
        triggeredByEmail: l.triggeredByEmail,
      })),
    };
  } catch (error) {
    console.error('Database query failed loading Coolify webhooks:', error);
    throw new Error('Failed to load Coolify webhooks. Please try again later.', {
      cause: error,
    });
  }
}

export async function createCoolifyWebhook(params: {
  userId: number;
  ownerEmail: string;
  name: string;
  targetUrl: string;
  environmentLabel: string;
  authHeaderToken: string | null;
}): Promise<CoolifyWebhookItem> {
  try {
    const [inserted] = await db
      .insert(coolifyWebhooks)
      .values({
        userId: params.userId,
        name: params.name,
        targetUrl: params.targetUrl,
        environmentLabel: params.environmentLabel,
        authHeaderToken: params.authHeaderToken,
      })
      .returning();

    return {
      id: inserted.id,
      name: inserted.name,
      targetUrl: inserted.targetUrl,
      environmentLabel: inserted.environmentLabel,
      hasAuthToken: Boolean(inserted.authHeaderToken && inserted.authHeaderToken.length > 0),
      isOwner: true,
      createdAt: inserted.createdAt.toISOString(),
      ownerEmail: params.ownerEmail,
    };
  } catch (error) {
    console.error('Database insert failed creating Coolify webhook:', error);
    throw new Error('Failed to save Coolify webhook. Please try again later.', {
      cause: error,
    });
  }
}

export async function deleteCoolifyWebhook(params: {
  webhookId: number;
  userId: number;
}): Promise<boolean> {
  try {
    const deleted = await db
      .delete(coolifyWebhooks)
      .where(
        and(
          eq(coolifyWebhooks.id, params.webhookId),
          eq(coolifyWebhooks.userId, params.userId)
        )
      )
      .returning({ id: coolifyWebhooks.id });

    return deleted.length > 0;
  } catch (error) {
    console.error('Database delete failed for Coolify webhook:', error);
    throw new Error('Failed to delete Coolify webhook. Please try again later.', {
      cause: error,
    });
  }
}

export async function getCoolifyWebhookForDispatch(
  webhookId: number,
  userId: number
) {
  try {
    const [row] = await db
      .select()
      .from(coolifyWebhooks)
      .where(
        and(
          eq(coolifyWebhooks.id, webhookId),
          eq(coolifyWebhooks.userId, userId)
        )
      );
    return row ?? null;
  } catch (error) {
    console.error('Database query failed fetching webhook for dispatch:', error);
    throw new Error('Failed to look up Coolify webhook. Please try again later.', {
      cause: error,
    });
  }
}

export async function recordDeploymentLog(params: {
  webhookId: number;
  webhookName: string;
  environmentLabel: string;
  triggeredByUserId: number;
  triggeredByEmail: string;
  runId?: number | null;
  httpStatus: number;
  outcome: 'triggered' | 'failed';
  responseExcerpt: string;
}): Promise<DeploymentLogItem> {
  try {
    const [inserted] = await db
      .insert(deploymentLogs)
      .values({
        webhookId: params.webhookId,
        triggeredByUserId: params.triggeredByUserId,
        runId: params.runId ?? null,
        httpStatus: params.httpStatus,
        outcome: params.outcome,
        responseExcerpt: params.responseExcerpt,
      })
      .returning();

    return {
      id: inserted.id,
      webhookId: inserted.webhookId,
      webhookName: params.webhookName,
      environmentLabel: params.environmentLabel,
      runId: inserted.runId,
      httpStatus: inserted.httpStatus,
      outcome: inserted.outcome as 'triggered' | 'failed',
      responseExcerpt: inserted.responseExcerpt,
      triggeredAt: inserted.triggeredAt.toISOString(),
      triggeredByEmail: params.triggeredByEmail,
    };
  } catch (error) {
    console.error('Database insert failed recording deployment log:', error);
    throw new Error('Failed to record deployment log. Please try again later.', {
      cause: error,
    });
  }
}
