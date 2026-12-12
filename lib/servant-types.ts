export type RuntimeId = 'node' | 'python' | 'go' | 'php';

export type HostingUseCase =
  | 'edge-micro'
  | 'balanced-api'
  | 'ultra-low-memory'
  | 'multi-runtime-stack';

export type BenchmarkMetricKey = 'latency' | 'memory' | 'code' | 'image';

export interface TemplateFile {
  id: 'server' | 'manifest' | 'dockerfile' | 'compose';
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
  domain: string;
  restartPolicy: 'unless-stopped' | 'always' | 'on-failure';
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

export interface AgileSprintStep {
  sprint: string;
  title: string;
  mode: 'Build' | 'Plan';
  status: 'Complete' | 'Next' | 'Planned';
  deliverables: string[];
  aiStudioPrompt: string;
}

