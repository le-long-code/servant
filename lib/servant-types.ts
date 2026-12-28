export type RuntimeId = 'node' | 'python' | 'go' | 'php';

export type TemplateTier = 'stdlib' | 'production';

export type PhpProductionVariant = 'php-frankenphp' | 'php-fpm-nginx';

export type VariantId =
  | RuntimeId
  | 'node-fastify'
  | 'python-fastapi'
  | 'go-fiber'
  | 'php-frankenphp'
  | 'php-fpm-nginx';

export type HostingUseCase =
  | 'edge-micro'
  | 'balanced-api'
  | 'ultra-low-memory'
  | 'multi-runtime-stack';

export type BenchmarkMetricKey = 'latency' | 'memory' | 'code' | 'image';

export interface TemplateFile {
  id:
    | 'server'
    | 'manifest'
    | 'proxy'
    | 'dockerfile'
    | 'dockerfile-sidecar'
    | 'compose';
  filename: string;
  label: string;
  content: string;
}

export interface CodeMetrics {
  totalLines: number;
  nonEmptyLines: number;
  bytes: number;
}

export interface RuntimeTemplate {
  id: RuntimeId;
  variantId: VariantId;
  tier: TemplateTier;
  frameworkName: string;
  containerCount: number;
  architecturePattern: string;
  name: string;
  version: string;
  ltsNote: string;
  baseImage: string;
  entryFile: string;
  hostingFit: string;
  summary: string;
  pros: string[];
  cons: string[];
  defaultMemoryLimit: string;
  defaultCpuLimit: string;
  referenceBenchmark: {
    coldStartMs: number;
    p50Ms: number;
    p95Ms: number;
    avgMs: number;
    requestsPerSec: number;
    memoryRssMb: number;
    imageSizeMb: number;
  };
  files: TemplateFile[];
}

export interface BenchmarkSample {
  runtimeId: RuntimeId;
  variantId: VariantId;
  tier: TemplateTier;
  frameworkName: string;
  containerCount: number;
  runtimeName: string;
  version: string;
  mode: 'live' | 'reference';
  coldStartMs: number;
  p50Ms: number;
  p95Ms: number;
  avgMs: number;
  requestsPerSec: number;
  memoryRssMb: number;
  imageSizeMb: number;
  codeLines: number;
  codeBytes: number;
  samplePayload: string;
  measuredAt: string;
  note?: string;
}

export interface CoolifyConfigOptions {
  selectedRuntimes: RuntimeId[];
  useCase: HostingUseCase;
  port: number;
  enableHealthcheck: boolean;
  enableResourceLimits: boolean;
  enablePluginVolume?: boolean;
  domain: string;
  restartPolicy: 'unless-stopped' | 'always' | 'on-failure';
  tier?: TemplateTier;
  phpProductionVariant?: PhpProductionVariant;
}

export interface RecommendationItem {
  id: string;
  topic: string;
  options: {
    title: string;
    monthlyCostEstimate: string;
    pros: string[];
    cons: string[];
    recommended?: boolean;
  }[];
  preferenceSummary: string;
}

export interface HostingCostTier {
  provider: string;
  tierLabel: string;
  monthlyBaseUsd: string;
  containerShareModel: string;
  pros: string[];
  cons: string[];
  recommendedForV1?: boolean;
}

export interface StackCostEstimate {
  totalMemoryMb: number;
  totalCpuCores: number;
  entryVpsMonthlyShareUsd: number;
  hetzner4GbMonthlyShareUsd: number;
  maxCopiesOn1GbVps: number;
  cloudRunIdleUsd: number;
  cloudRunActiveSampleUsd: number;
}

export interface StackCostComparison {
  stdlib: StackCostEstimate;
  production: StackCostEstimate;
  memoryDeltaMb: number;
  cpuDeltaCores: number;
  entryVpsDeltaUsd: number;
  hetzner4GbDeltaUsd: number;
  densityDelta: number;
}

export interface AgileSprintStep {
  sprint: string;
  title: string;
  mode: 'Build' | 'Plan';
  recommendedModel: string;
  status: 'Complete' | 'Next' | 'Planned';
  deliverables: string[];
  aiStudioPrompt: string;
}

export interface PluginConversationStep {
  stepNumber: number;
  title: string;
  scopeLabel: string;
  mode: 'Plan' | 'Build';
  recommendedModel: string;
  modelRationale: string;
  deliverables: string[];
  acceptanceCriteria: string[];
  nextConversationPrompt: string;
  nextConversationMode: 'Plan' | 'Build';
  nextConversationModel: string;
}

export interface McpHeaderSpec {
  name: string;
  direction: 'Request' | 'Response' | 'Request / Response';
  requirement: 'Required' | 'Conditional' | 'Recommended';
  purpose: string;
}

export interface McpToolSpec {
  name: string;
  kind: 'Core Tool' | 'Resource' | 'Auto-Plugin Pattern';
  description: string;
  authScope: string;
  source: string;
}

export interface McpSecurityRule {
  id: string;
  title: string;
  statusCode: string;
  detail: string;
}

export interface McpLanguageSpec {
  runtimeId: RuntimeId;
  languageName: string;
  variantsCovered: string[];
  routeMount: string;
  jsonRpcStack: string;
  statelessSupport: string;
  pluginToolSync: string;
  imageAndMemoryDelta: string;
  recommendedPattern: string;
  pros: string[];
  cons: string[];
}

export interface McpConversationStep {
  stepNumber: number;
  title: string;
  scopeLabel: string;
  mode: 'Plan' | 'Build';
  recommendedModel: string;
  modelRationale: string;
  deliverables: string[];
  acceptanceCriteria: string[];
  nextConversationPrompt: string;
  nextConversationMode: 'Plan' | 'Build';
  nextConversationModel: string;
}


export type RegressionStatusType =
  | 'nominal'
  | 'improved'
  | 'regression'
  | 'unbaselined';

export interface SavedBenchmarkSample {
  id: number;
  runId: number;
  variantId: VariantId;
  runtimeId: RuntimeId;
  tier: TemplateTier;
  frameworkName: string;
  mode: 'live' | 'reference';
  coldStartMs: number;
  p50Ms: number;
  p95Ms: number;
  requestsPerSec: number;
  memoryRssMb: number;
  imageSizeMb: number;
  codeLines: number;
  codeBytes: number;
  regressionStatus: RegressionStatusType;
  p50DeltaPct: number | null;
  rssDeltaPct: number | null;
}

export interface SavedBenchmarkRun {
  id: number;
  label: string;
  tierScope: 'all' | 'stdlib' | 'production';
  regressionCount: number;
  createdAt: string;
  authorEmail: string;
  authorName: string;
  samples: SavedBenchmarkSample[];
}

export interface PinnedBaselineItem {
  id: number;
  variantId: VariantId;
  p50Ms: number;
  memoryRssMb: number;
  codeBytes: number;
  pinnedAt: string;
  pinnedByEmail: string;
}

export interface CoolifyWebhookItem {
  id: number;
  name: string;
  targetUrl: string;
  environmentLabel: string;
  hasAuthToken: boolean;
  isOwner: boolean;
  createdAt: string;
  ownerEmail: string;
}

export interface DeploymentLogItem {
  id: number;
  webhookId: number;
  webhookName: string;
  environmentLabel: string;
  runId: number | null;
  httpStatus: number;
  outcome: 'triggered' | 'failed';
  responseExcerpt: string;
  triggeredAt: string;
  triggeredByEmail: string;
}

