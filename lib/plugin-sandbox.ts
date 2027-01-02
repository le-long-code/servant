export {
  FIXTURE_DESCRIPTIONS,
  SANDBOX_VARIANTS,
  getVariantMeta,
  listContractFixtures,
  readContractFixtureZip,
  type ContractFixtureMeta,
  type SandboxVariantMeta,
  type SmokeStepResult,
  type ZipInspectionResult,
} from './plugin-sandbox/variants-and-fixtures';

export {
  buildCustomPluginZip,
  buildZipBuffer,
  inspectZipArchive,
} from './plugin-sandbox/zip-tools';

export {
  callSandboxHttp,
  ensureSandboxRunning,
  getSandboxDataDir,
  isHostRunnableVariant,
  resetSandbox,
} from './plugin-sandbox/process-lifecycle';

export { runVariantSmokeSuite } from './plugin-sandbox/smoke-suite';
