import type {
  HostingCostTier,
  HostingUseCase,
  PhpProductionVariant,
  RuntimeId,
  StackCostComparison,
  StackCostEstimate,
  TemplateTier,
  VariantId,
} from '../servant-types';
import { resolveVariantId } from './lookup-and-benchmarks';
import { HOSTING_USE_CASES } from './metrics-and-hosting';

export function parseMemoryMb(limit: string): number {
  const match = limit.trim().match(/^(\d+(?:\.\d+)?)([MG])$/i);
  if (!match) return 64;
  const val = Number(match[1]);
  return match[2].toUpperCase() === 'G' ? val * 1024 : val;
}

export function calculateStackMonthlyCost(
  selectedRuntimes: RuntimeId[],
  useCase: HostingUseCase,
  options?: {
    tier?: TemplateTier;
    phpProductionVariant?: PhpProductionVariant;
  }
): StackCostEstimate {
  const runtimes =
    selectedRuntimes.length > 0 ? selectedRuntimes : (['go'] as RuntimeId[]);
  const profile = HOSTING_USE_CASES[useCase];
  const tier: TemplateTier = options?.tier ?? 'stdlib';
  const phpProdVariant: PhpProductionVariant =
    options?.phpProductionVariant ?? 'php-frankenphp';

  let totalMemoryMb = 0;
  let totalCpuCores = 0;

  for (const rt of runtimes) {
    if (tier === 'stdlib') {
      totalMemoryMb += parseMemoryMb(profile.memoryCap[rt]);
      totalCpuCores += Number(profile.cpuCap[rt]);
    } else {
      const variantId = resolveVariantId(rt, 'production', phpProdVariant) as Exclude<
        VariantId,
        RuntimeId
      >;
      totalMemoryMb += parseMemoryMb(profile.productionMemoryCap[variantId].total);
      totalCpuCores += Number(profile.productionCpuCap[variantId].total);
    }
  }

  // Entry 1 GB VPS (~$5/mo) leaves ~768 MB allocatable after OS + Coolify Traefik overhead
  const entryAllocatableMb = 768;
  // 4 GB Hetzner CX22 (~$4.50/mo) leaves ~3584 MB allocatable
  const hetznerAllocatableMb = 3584;

  const entryVpsMonthlyShareUsd = Number(
    ((totalMemoryMb / entryAllocatableMb) * 5.0).toFixed(2)
  );
  const hetzner4GbMonthlyShareUsd = Number(
    ((totalMemoryMb / hetznerAllocatableMb) * 4.5).toFixed(2)
  );
  const maxCopiesOn1GbVps = Math.max(
    1,
    Math.floor(entryAllocatableMb / Math.max(1, totalMemoryMb))
  );

  // Cloud Run active sample: ~100k requests/day (~10% active vCPU-sec equivalent on 128-512MiB floor)
  const cloudRunActiveSampleUsd = Number(
    (runtimes.length * 3.8 + totalMemoryMb * 0.012).toFixed(2)
  );

  return {
    totalMemoryMb,
    totalCpuCores: Number(totalCpuCores.toFixed(2)),
    entryVpsMonthlyShareUsd,
    hetzner4GbMonthlyShareUsd,
    maxCopiesOn1GbVps,
    cloudRunIdleUsd: 0,
    cloudRunActiveSampleUsd,
  };
}

export function compareStdlibVsProductionCost(
  selectedRuntimes: RuntimeId[],
  useCase: HostingUseCase,
  phpProductionVariant: PhpProductionVariant = 'php-frankenphp'
): StackCostComparison {
  const stdlib = calculateStackMonthlyCost(selectedRuntimes, useCase, {
    tier: 'stdlib',
  });
  const production = calculateStackMonthlyCost(selectedRuntimes, useCase, {
    tier: 'production',
    phpProductionVariant,
  });

  return {
    stdlib,
    production,
    memoryDeltaMb: production.totalMemoryMb - stdlib.totalMemoryMb,
    cpuDeltaCores: Number((production.totalCpuCores - stdlib.totalCpuCores).toFixed(2)),
    entryVpsDeltaUsd: Number(
      (production.entryVpsMonthlyShareUsd - stdlib.entryVpsMonthlyShareUsd).toFixed(2)
    ),
    hetzner4GbDeltaUsd: Number(
      (production.hetzner4GbMonthlyShareUsd - stdlib.hetzner4GbMonthlyShareUsd).toFixed(2)
    ),
    densityDelta: production.maxCopiesOn1GbVps - stdlib.maxCopiesOn1GbVps,
  };
}

export function getHostingCostTiers(): HostingCostTier[] {
  return [
    {
      provider: 'Coolify on Entry VPS (Hetzner CX22 / DO 1 GB)',
      tierLabel: 'Always-On Self-Hosted (Preferred)',
      monthlyBaseUsd: '$4.50 – $6.00 / mo flat',
      containerShareModel: '$0.05 – $1.67 / container / mo amortized',
      recommendedForV1: true,
      pros: [
        'Predictable flat monthly bill regardless of request volume',
        'Fits 7–48 stdlib or 3–32 production SERVANT containers on a single node',
        'Zero cold-start penalty for agent tool callbacks',
      ],
      cons: [
        'Requires basic VPS provisioning and OS security updates',
      ],
    },
    {
      provider: 'Google Cloud Run / Serverless Containers',
      tierLabel: 'Scale-to-Zero Pay-Per-Use',
      monthlyBaseUsd: '$0.00 idle · ~$4 – $22 / mo active',
      containerShareModel: 'Billed per vCPU-second + GiB-second above free tier',
      pros: [
        '$0/mo for spiky dev/staging agent endpoints that sit idle',
        'Zero server maintenance and automatic HTTPS scaling',
      ],
      cons: [
        'Cold starts affect FastAPI/Fastify unless min-instances >= 1 (~$14+/mo)',
      ],
    },
    {
      provider: 'Managed PaaS (Render / Railway / Fly per-app)',
      tierLabel: 'Zero-Ops Managed Containers',
      monthlyBaseUsd: '$5.00 – $7.00 / service / mo',
      containerShareModel: '$20 – $35 / mo for multi-runtime or FPM+Nginx sidecar deploys',
      pros: [
        'Fastest 1-click Git deploy without managing a VPS',
      ],
      cons: [
        '4x–10x higher cost than Coolify when running multiple small agent APIs or sidecars',
      ],
    },
  ];
}
