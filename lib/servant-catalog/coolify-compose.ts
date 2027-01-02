import type {
  CoolifyConfigOptions,
  PhpProductionVariant,
  RuntimeId,
  TemplateTier,
  VariantId,
} from '../servant-types';
import { resolveVariantId } from './lookup-and-benchmarks';
import { HOSTING_USE_CASES } from './metrics-and-hosting';

export function generateCoolifyCompose(options: CoolifyConfigOptions): string {
  const runtimes =
    options.selectedRuntimes.length > 0 ? options.selectedRuntimes : (['go'] as RuntimeId[]);
  const profile = HOSTING_USE_CASES[options.useCase];
  const port = Math.min(65535, Math.max(1024, Math.round(options.port || 3000)));
  const cleanDomain = options.domain.trim().replace(/^https?:\/\//, '');
  const tier: TemplateTier = options.tier ?? 'stdlib';
  const phpProdVariant: PhpProductionVariant =
    options.phpProductionVariant ?? 'php-frankenphp';
  const enablePluginVolume = Boolean(options.enablePluginVolume);
  const useSharedVolumeName = runtimes.length === 1;

  const lines: string[] = ['services:'];
  const declaredVolumes: string[] = [];

  for (const rt of runtimes) {
    const variantId = resolveVariantId(rt, tier, phpProdVariant);

    if (variantId === 'php-fpm-nginx') {
      const fpmMem = profile.productionMemoryCap['php-fpm-nginx'].sidecarFpm ?? '96M';
      const fpmCpu = profile.productionCpuCap['php-fpm-nginx'].sidecarFpm ?? '0.50';
      const nginxMem = profile.productionMemoryCap['php-fpm-nginx'].sidecarNginx ?? '64M';
      const nginxCpu = profile.productionCpuCap['php-fpm-nginx'].sidecarNginx ?? '0.25';
      const phpVolumeName = useSharedVolumeName ? 'servant_data' : 'servant_php_fpm_data';
      if (enablePluginVolume) {
        declaredVolumes.push(phpVolumeName);
      }

      lines.push('  servant-php-fpm:');
      lines.push('    build:');
      lines.push('      context: ./templates/php-fpm-nginx');
      lines.push('      dockerfile: Dockerfile');
      if (enablePluginVolume) {
        lines.push('    environment:');
        lines.push('      - ADMIN_TOKEN=${ADMIN_TOKEN:-}');
        lines.push('    volumes:');
        lines.push(`      - ${phpVolumeName}:/app/data`);
      }
      lines.push(`    restart: ${options.restartPolicy}`);
      if (options.enableResourceLimits) {
        lines.push('    deploy:');
        lines.push('      resources:');
        lines.push('        limits:');
        lines.push(`          memory: ${fpmMem}`);
        lines.push(`          cpus: "${fpmCpu}"`);
      }
      if (options.enableHealthcheck) {
        lines.push('    healthcheck:');
        lines.push('      test: ["CMD", "php-fpm", "-t"]');
        lines.push('      interval: 30s');
        lines.push('      timeout: 3s');
        lines.push('      retries: 3');
        lines.push('      start_period: 5s');
      }

      const nginxService = 'servant-php-fpm-nginx';
      lines.push(`  ${nginxService}:`);
      lines.push('    build:');
      lines.push('      context: ./templates/php-fpm-nginx');
      lines.push('      dockerfile: Dockerfile.nginx');
      lines.push('    depends_on:');
      lines.push('      - servant-php-fpm');
      if (enablePluginVolume) {
        lines.push('    volumes:');
        lines.push(`      - ${phpVolumeName}:/app/data:ro`);
      }
      lines.push('    expose:');
      lines.push(`      - "${port}"`);
      lines.push(`    restart: ${options.restartPolicy}`);

      if (cleanDomain) {
        const hostLabel =
          runtimes.length === 1 ? cleanDomain : `php.${cleanDomain}`;
        lines.push('    labels:');
        lines.push('      - "traefik.enable=true"');
        lines.push(
          `      - "traefik.http.routers.${nginxService}.rule=Host(\`${hostLabel}\`)"`
        );
        lines.push(
          `      - "traefik.http.services.${nginxService}.loadbalancer.server.port=${port}"`
        );
      }

      if (options.enableResourceLimits) {
        lines.push('    deploy:');
        lines.push('      resources:');
        lines.push('        limits:');
        lines.push(`          memory: ${nginxMem}`);
        lines.push(`          cpus: "${nginxCpu}"`);
      }

      if (options.enableHealthcheck) {
        lines.push('    healthcheck:');
        lines.push(
          `      test: ["CMD", "wget", "-qO-", "http://127.0.0.1:${port}/health"]`
        );
        lines.push('      interval: 30s');
        lines.push('      timeout: 3s');
        lines.push('      retries: 3');
        lines.push('      start_period: 5s');
      }
      continue;
    }

    const isProd = tier === 'production';
    const serviceName = `servant-${variantId}`;
    const volumeName = useSharedVolumeName
      ? 'servant_data'
      : `servant_${variantId.replace(/-/g, '_')}_data`;
    if (enablePluginVolume) {
      declaredVolumes.push(volumeName);
    }

    const memLimit = isProd
      ? profile.productionMemoryCap[variantId as Exclude<VariantId, RuntimeId>].total
      : profile.memoryCap[rt];
    const cpuLimit = isProd
      ? profile.productionCpuCap[variantId as Exclude<VariantId, RuntimeId>].total
      : profile.cpuCap[rt];

    lines.push(`  ${serviceName}:`);
    lines.push('    build:');
    lines.push(`      context: ./templates/${variantId}`);
    lines.push('      dockerfile: Dockerfile');
    lines.push('    environment:');
    lines.push(`      - PORT=${port}`);
    if (rt === 'node') {
      lines.push('      - NODE_ENV=production');
    }
    if (rt === 'python') {
      lines.push('      - PYTHONUNBUFFERED=1');
    }
    if (enablePluginVolume) {
      lines.push('      - ADMIN_TOKEN=${ADMIN_TOKEN:-}');
      lines.push('    volumes:');
      lines.push(`      - ${volumeName}:/app/data`);
    }
    lines.push('    expose:');
    lines.push(`      - "${port}"`);
    lines.push(`    restart: ${options.restartPolicy}`);

    if (cleanDomain) {
      const hostLabel =
        runtimes.length === 1 ? cleanDomain : `${rt}.${cleanDomain}`;
      lines.push('    labels:');
      lines.push('      - "traefik.enable=true"');
      lines.push(
        `      - "traefik.http.routers.${serviceName}.rule=Host(\`${hostLabel}\`)"`
      );
      lines.push(
        `      - "traefik.http.services.${serviceName}.loadbalancer.server.port=${port}"`
      );
    }

    if (options.enableResourceLimits) {
      lines.push('    deploy:');
      lines.push('      resources:');
      lines.push('        limits:');
      lines.push(`          memory: ${memLimit}`);
      lines.push(`          cpus: "${cpuLimit}"`);
    }

    if (options.enableHealthcheck) {
      const testCmd =
        rt === 'python'
          ? `["CMD", "python", "-c", "import urllib.request; urllib.request.urlopen('http://127.0.0.1:${port}/health')"]`
          : `["CMD", "wget", "-qO-", "http://127.0.0.1:${port}/health"]`;
      lines.push('    healthcheck:');
      lines.push(`      test: ${testCmd}`);
      lines.push('      interval: 30s');
      lines.push('      timeout: 3s');
      lines.push('      retries: 3');
      lines.push('      start_period: 5s');
    }
  }

  if (enablePluginVolume && declaredVolumes.length > 0) {
    lines.push('');
    lines.push('volumes:');
    for (const vol of declaredVolumes) {
      lines.push(`  ${vol}:`);
    }
  }

  return `${lines.join('\n')}\n`;
}
