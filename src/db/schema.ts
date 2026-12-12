import { relations } from 'drizzle-orm';
import {
  integer,
  pgTable,
  real,
  serial,
  text,
  timestamp,
} from 'drizzle-orm/pg-core';

export const users = pgTable('users', {
  id: serial('id').primaryKey(),
  uid: text('uid').notNull().unique(),
  email: text('email').notNull(),
  displayName: text('display_name').notNull().default(''),
  createdAt: timestamp('created_at').defaultNow().notNull(),
});

export const benchmarkRuns = pgTable('benchmark_runs', {
  id: serial('id').primaryKey(),
  userId: integer('user_id')
    .references(() => users.id, { onDelete: 'cascade' })
    .notNull(),
  label: text('label').notNull(),
  tierScope: text('tier_scope').notNull(),
  regressionCount: integer('regression_count').notNull().default(0),
  createdAt: timestamp('created_at').defaultNow().notNull(),
});

export const benchmarkSamples = pgTable('benchmark_samples', {
  id: serial('id').primaryKey(),
  runId: integer('run_id')
    .references(() => benchmarkRuns.id, { onDelete: 'cascade' })
    .notNull(),
  variantId: text('variant_id').notNull(),
  runtimeId: text('runtime_id').notNull(),
  tier: text('tier').notNull(),
  frameworkName: text('framework_name').notNull(),
  mode: text('mode').notNull(),
  coldStartMs: real('cold_start_ms').notNull(),
  p50Ms: real('p50_ms').notNull(),
  p95Ms: real('p95_ms').notNull(),
  requestsPerSec: integer('requests_per_sec').notNull(),
  memoryRssMb: real('memory_rss_mb').notNull(),
  imageSizeMb: real('image_size_mb').notNull(),
  codeLines: integer('code_lines').notNull(),
  codeBytes: integer('code_bytes').notNull(),
  regressionStatus: text('regression_status').notNull(),
  p50DeltaPct: real('p50_delta_pct'),
  rssDeltaPct: real('rss_delta_pct'),
});

export const pinnedBaselines = pgTable('pinned_baselines', {
  id: serial('id').primaryKey(),
  variantId: text('variant_id').notNull().unique(),
  sampleId: integer('sample_id').references(() => benchmarkSamples.id, {
    onDelete: 'set null',
  }),
  pinnedByUserId: integer('pinned_by_user_id')
    .references(() => users.id, { onDelete: 'cascade' })
    .notNull(),
  p50Ms: real('p50_ms').notNull(),
  memoryRssMb: real('memory_rss_mb').notNull(),
  codeBytes: integer('code_bytes').notNull(),
  pinnedAt: timestamp('pinned_at').defaultNow().notNull(),
});

export const coolifyWebhooks = pgTable('coolify_webhooks', {
  id: serial('id').primaryKey(),
  userId: integer('user_id')
    .references(() => users.id, { onDelete: 'cascade' })
    .notNull(),
  name: text('name').notNull(),
  targetUrl: text('target_url').notNull(),
  environmentLabel: text('environment_label').notNull(),
  authHeaderToken: text('auth_header_token'),
  createdAt: timestamp('created_at').defaultNow().notNull(),
});

export const deploymentLogs = pgTable('deployment_logs', {
  id: serial('id').primaryKey(),
  webhookId: integer('webhook_id')
    .references(() => coolifyWebhooks.id, { onDelete: 'cascade' })
    .notNull(),
  triggeredByUserId: integer('triggered_by_user_id')
    .references(() => users.id, { onDelete: 'cascade' })
    .notNull(),
  runId: integer('run_id').references(() => benchmarkRuns.id, {
    onDelete: 'set null',
  }),
  httpStatus: integer('http_status').notNull(),
  outcome: text('outcome').notNull(),
  responseExcerpt: text('response_excerpt').notNull(),
  triggeredAt: timestamp('triggered_at').defaultNow().notNull(),
});

export const usersRelations = relations(users, ({ many }) => ({
  runs: many(benchmarkRuns),
  webhooks: many(coolifyWebhooks),
}));

export const benchmarkRunsRelations = relations(benchmarkRuns, ({ one, many }) => ({
  author: one(users, {
    fields: [benchmarkRuns.userId],
    references: [users.id],
  }),
  samples: many(benchmarkSamples),
}));

export const benchmarkSamplesRelations = relations(benchmarkSamples, ({ one }) => ({
  run: one(benchmarkRuns, {
    fields: [benchmarkSamples.runId],
    references: [benchmarkRuns.id],
  }),
}));

export const coolifyWebhooksRelations = relations(coolifyWebhooks, ({ one, many }) => ({
  owner: one(users, {
    fields: [coolifyWebhooks.userId],
    references: [users.id],
  }),
  logs: many(deploymentLogs),
}));

export const deploymentLogsRelations = relations(deploymentLogs, ({ one }) => ({
  webhook: one(coolifyWebhooks, {
    fields: [deploymentLogs.webhookId],
    references: [coolifyWebhooks.id],
  }),
  triggeredBy: one(users, {
    fields: [deploymentLogs.triggeredByUserId],
    references: [users.id],
  }),
}));
