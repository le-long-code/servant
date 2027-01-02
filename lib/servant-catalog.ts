export {
  calculateCodeMetrics,
  HOSTING_USE_CASES,
} from './servant-catalog/metrics-and-hosting';

export {
  ALL_TEMPLATES,
  PRODUCTION_TEMPLATES,
  RUNTIME_TEMPLATES,
  buildAllReferenceBenchmarks,
  buildReferenceBenchmark,
  getRuntimeTemplate,
  getTemplatesByTier,
  getVariantTemplate,
  rankBenchmarks,
  resolveVariantId,
} from './servant-catalog/lookup-and-benchmarks';

export { generateCoolifyCompose } from './servant-catalog/coolify-compose';

export {
  calculateStackMonthlyCost,
  compareStdlibVsProductionCost,
  getHostingCostTiers,
  parseMemoryMb,
} from './servant-catalog/cost-calculator';

export {
  getAgilePlan,
  getArchitectureRecommendations,
} from './servant-catalog/roadmap';
