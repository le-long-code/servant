'use client';

import React, { useMemo, useState } from 'react';
import { Check, Copy, Download } from 'lucide-react';
import {
  compareStdlibVsProductionCost,
  generateCoolifyCompose,
  HOSTING_USE_CASES,
  RUNTIME_TEMPLATES,
} from '@/lib/servant-catalog';
import type {
  CoolifyConfigOptions,
  CoolifyWebhookItem,
  DeploymentLogItem,
  HostingUseCase,
  PhpProductionVariant,
  RuntimeId,
  TemplateTier,
} from '@/lib/servant-types';
import CoolifyWebhooksSection from './CoolifyWebhooksSection';

interface CoolifyViewProps {
  options: CoolifyConfigOptions;
  onChangeOptions: (next: CoolifyConfigOptions) => void;
  isAuthenticated: boolean;
  authLoading: boolean;
  webhooksLoading: boolean;
  webhooksError: string | null;
  webhooks: CoolifyWebhookItem[];
  deploymentLogs: DeploymentLogItem[];
  onSignIn: () => void;
  onCreateWebhook: (payload: {
    name: string;
    targetUrl: string;
    environmentLabel: string;
    authHeaderToken: string;
  }) => Promise<void>;
  onDeleteWebhook: (webhookId: number) => Promise<void>;
  onTriggerDeploy: (webhookId: number) => Promise<void>;
}

export default function CoolifyView({
  options,
  onChangeOptions,
  isAuthenticated,
  authLoading,
  webhooksLoading,
  webhooksError,
  webhooks,
  deploymentLogs,
  onSignIn,
  onCreateWebhook,
  onDeleteWebhook,
  onTriggerDeploy,
}: CoolifyViewProps) {
  const [copied, setCopied] = useState(false);

  const activeTier: TemplateTier = options.tier ?? 'stdlib';
  const activePhpVariant: PhpProductionVariant =
    options.phpProductionVariant ?? 'php-frankenphp';

  const composeYaml = useMemo(
    () => generateCoolifyCompose(options),
    [options]
  );

  const costComparison = useMemo(
    () =>
      compareStdlibVsProductionCost(
        options.selectedRuntimes,
        options.useCase,
        activePhpVariant
      ),
    [options.selectedRuntimes, options.useCase, activePhpVariant]
  );

  const activeCost =
    activeTier === 'stdlib'
      ? costComparison.stdlib
      : costComparison.production;

  const toggleRuntime = (id: RuntimeId) => {
    const exists = options.selectedRuntimes.includes(id);
    const next = exists
      ? options.selectedRuntimes.filter((r) => r !== id)
      : [...options.selectedRuntimes, id];
    if (next.length === 0) return;
    onChangeOptions({ ...options, selectedRuntimes: next });
  };

  const handleCopy = async () => {
    try {
      await navigator.clipboard.writeText(composeYaml);
      setCopied(true);
      setTimeout(() => setCopied(false), 1800);
    } catch {
      // Ignore clipboard failure
    }
  };

  const handleDownload = () => {
    const blob = new Blob([composeYaml], { type: 'text/yaml;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download =
      activeTier === 'production'
        ? 'docker-compose.production.coolify.yml'
        : 'docker-compose.coolify.yml';
    link.click();
    URL.revokeObjectURL(url);
  };

  return (
    <div className="space-y-8">
      <section className="space-y-1.5 max-w-2xl">
        <h1 className="text-2xl sm:text-3xl font-bold tracking-tight text-slate-900 [text-wrap:balance]">
          Coolify Docker Compose Studio
        </h1>
        <p className="text-sm sm:text-base text-slate-600 leading-relaxed">
          Generate Coolify-ready Docker Compose manifests and compare monthly hosting costs across Stdlib (V1) and Production frameworks—including single-container FrankenPHP and 2-container PHP-FPM + Nginx.
        </p>
      </section>

      <section className="grid grid-cols-1 xl:grid-cols-12 gap-6 items-start">
        <div className="xl:col-span-5 rounded-xl border border-slate-200 bg-white p-5 space-y-6">
          <div className="space-y-2.5">
            <div className="text-sm font-semibold text-slate-900">
              Template Stack Tier
            </div>
            <div
              role="group"
              aria-label="Coolify stack tier toggle"
              className="grid grid-cols-2 gap-1 p-1 bg-slate-100 rounded-lg"
            >
              <button
                type="button"
                onClick={() => onChangeOptions({ ...options, tier: 'stdlib' })}
                aria-pressed={activeTier === 'stdlib'}
                className={`px-3 py-1.5 text-xs font-medium rounded-md transition-colors whitespace-nowrap truncate ${
                  activeTier === 'stdlib'
                    ? 'bg-white text-slate-900 shadow-sm'
                    : 'text-slate-600 hover:text-slate-900'
                }`}
              >
                Stdlib (V1)
              </button>
              <button
                type="button"
                onClick={() =>
                  onChangeOptions({ ...options, tier: 'production' })
                }
                aria-pressed={activeTier === 'production'}
                className={`px-3 py-1.5 text-xs font-medium rounded-md transition-colors whitespace-nowrap truncate ${
                  activeTier === 'production'
                    ? 'bg-white text-slate-900 shadow-sm'
                    : 'text-slate-600 hover:text-slate-900'
                }`}
              >
                Production
              </button>
            </div>
            <p className="text-xs text-slate-500">
              {activeTier === 'stdlib'
                ? 'Zero-dependency standard library builds with minimal RAM caps.'
                : 'Fastify, FastAPI + Uvicorn, Fiber v2, and FrankenPHP or PHP-FPM + Nginx.'}
            </p>
          </div>

          {activeTier === 'production' &&
            options.selectedRuntimes.includes('php') && (
              <div className="border-t border-slate-100 pt-5 space-y-2.5">
                <div className="text-sm font-semibold text-slate-900">
                  PHP 8.6 Production Architecture
                </div>
                <div
                  role="group"
                  aria-label="Coolify PHP production pattern"
                  className="grid grid-cols-2 gap-1 p-1 bg-slate-100 rounded-lg"
                >
                  <button
                    type="button"
                    onClick={() =>
                      onChangeOptions({
                        ...options,
                        phpProductionVariant: 'php-frankenphp',
                      })
                    }
                    aria-pressed={activePhpVariant === 'php-frankenphp'}
                    className={`px-2 py-1.5 text-xs font-medium rounded-md transition-colors whitespace-nowrap truncate ${
                      activePhpVariant === 'php-frankenphp'
                        ? 'bg-white text-slate-900 shadow-sm'
                        : 'text-slate-600 hover:text-slate-900'
                    }`}
                  >
                    FrankenPHP (1x)
                  </button>
                  <button
                    type="button"
                    onClick={() =>
                      onChangeOptions({
                        ...options,
                        phpProductionVariant: 'php-fpm-nginx',
                      })
                    }
                    aria-pressed={activePhpVariant === 'php-fpm-nginx'}
                    className={`px-2 py-1.5 text-xs font-medium rounded-md transition-colors whitespace-nowrap truncate ${
                      activePhpVariant === 'php-fpm-nginx'
                        ? 'bg-white text-slate-900 shadow-sm'
                        : 'text-slate-600 hover:text-slate-900'
                    }`}
                  >
                    FPM + Nginx (2x)
                  </button>
                </div>
                <p className="text-xs text-slate-500">
                  {activePhpVariant === 'php-frankenphp'
                    ? 'Single-binary Caddy + PHP ZTS worker mode.'
                    : 'Emits paired servant-php-fpm + servant-php-fpm-nginx sidecar services.'}
                </p>
              </div>
            )}

          <div className="border-t border-slate-100 pt-5 space-y-2.5">
            <label
              htmlFor="hosting-use-case"
              className="block text-sm font-semibold text-slate-900"
            >
              Hosting Use Case
            </label>
            <select
              id="hosting-use-case"
              value={options.useCase}
              onChange={(e) =>
                onChangeOptions({
                  ...options,
                  useCase: e.target.value as HostingUseCase,
                })
              }
              className="w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm text-slate-900 focus:border-blue-600 focus:outline-none"
            >
              {Object.entries(HOSTING_USE_CASES).map(([key, cfg]) => (
                <option key={key} value={key}>
                  {cfg.label}
                </option>
              ))}
            </select>
            <p className="text-xs text-slate-500">
              {HOSTING_USE_CASES[options.useCase].description}
            </p>
          </div>

          <div className="border-t border-slate-100 pt-5 space-y-2.5">
            <div className="text-sm font-semibold text-slate-900">
              Included Runtime Services
            </div>
            <div className="grid grid-cols-2 gap-2.5">
              {RUNTIME_TEMPLATES.map((rt) => {
                const checked = options.selectedRuntimes.includes(rt.id);
                return (
                  <label
                    key={rt.id}
                    className={`flex items-center gap-2.5 rounded-lg border px-3 py-2 text-sm cursor-pointer transition-colors ${
                      checked
                        ? 'border-blue-600 bg-blue-50/60 text-slate-900 font-medium'
                        : 'border-slate-200 bg-white text-slate-600 hover:border-slate-300'
                    }`}
                  >
                    <input
                      type="checkbox"
                      checked={checked}
                      onChange={() => toggleRuntime(rt.id)}
                      className="h-4 w-4 rounded border-slate-300 text-blue-600 focus:ring-blue-600"
                    />
                    <span className="truncate">{rt.name}</span>
                  </label>
                );
              })}
            </div>
          </div>

          <div className="border-t border-slate-100 pt-5 grid grid-cols-1 sm:grid-cols-2 gap-4">
            <div className="space-y-1.5">
              <label
                htmlFor="container-port"
                className="block text-xs font-semibold text-slate-700"
              >
                Internal Port
              </label>
              <input
                id="container-port"
                type="number"
                min={1024}
                max={65535}
                value={options.port}
                onChange={(e) =>
                  onChangeOptions({
                    ...options,
                    port: Number(e.target.value) || 3000,
                  })
                }
                className="w-full rounded-lg border border-slate-300 px-3 py-2 text-sm font-mono tabular-nums text-slate-900 focus:border-blue-600 focus:outline-none"
              />
            </div>

            <div className="space-y-1.5">
              <label
                htmlFor="restart-policy"
                className="block text-xs font-semibold text-slate-700"
              >
                Restart Policy
              </label>
              <select
                id="restart-policy"
                value={options.restartPolicy}
                onChange={(e) =>
                  onChangeOptions({
                    ...options,
                    restartPolicy: e.target.value as CoolifyConfigOptions['restartPolicy'],
                  })
                }
                className="w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm text-slate-900 focus:border-blue-600 focus:outline-none"
              >
                <option value="unless-stopped">unless-stopped</option>
                <option value="always">always</option>
                <option value="on-failure">on-failure</option>
              </select>
            </div>
          </div>

          <div className="space-y-1.5">
            <label
              htmlFor="coolify-domain"
              className="block text-xs font-semibold text-slate-700"
            >
              Traefik / Coolify Domain (Optional)
            </label>
            <input
              id="coolify-domain"
              type="text"
              placeholder="api.yourdomain.com"
              value={options.domain}
              onChange={(e) =>
                onChangeOptions({ ...options, domain: e.target.value })
              }
              className="w-full rounded-lg border border-slate-300 px-3 py-2 text-sm text-slate-900 placeholder:text-slate-400 focus:border-blue-600 focus:outline-none"
            />
          </div>

          <div className="border-t border-slate-100 pt-4 space-y-2.5">
            <label className="flex items-center justify-between gap-3 text-sm text-slate-700 cursor-pointer">
              <span>Include /health Probe</span>
              <input
                type="checkbox"
                checked={options.enableHealthcheck}
                onChange={(e) =>
                  onChangeOptions({
                    ...options,
                    enableHealthcheck: e.target.checked,
                  })
                }
                className="h-4 w-4 rounded border-slate-300 text-blue-600"
              />
            </label>
            <label className="flex items-center justify-between gap-3 text-sm text-slate-700 cursor-pointer">
              <span>Enforce Memory &amp; CPU Limits</span>
              <input
                type="checkbox"
                checked={options.enableResourceLimits}
                onChange={(e) =>
                  onChangeOptions({
                    ...options,
                    enableResourceLimits: e.target.checked,
                  })
                }
                className="h-4 w-4 rounded border-slate-300 text-blue-600"
              />
            </label>
            <div className="pt-1 space-y-1">
              <label className="flex items-center justify-between gap-3 text-sm text-slate-700 cursor-pointer">
                <span>Mount Persistent /app/data Volume &amp; ADMIN_TOKEN</span>
                <input
                  type="checkbox"
                  checked={Boolean(options.enablePluginVolume)}
                  onChange={(e) =>
                    onChangeOptions({
                      ...options,
                      enablePluginVolume: e.target.checked,
                    })
                  }
                  className="h-4 w-4 rounded border-slate-300 text-blue-600"
                />
              </label>
              <p className="text-xs text-slate-500">
                Persists <code className="font-mono text-slate-700">/app/data/plugins</code> &amp; <code className="font-mono text-slate-700">registry.json</code> across redeploys (mounts <code className="font-mono text-slate-700">:ro</code> on Nginx sidecars) and injects <code className="font-mono text-slate-700">ADMIN_TOKEN</code>.
              </p>
            </div>
          </div>
        </div>

        <div className="xl:col-span-7 space-y-6">
          <div className="rounded-xl border border-slate-200 bg-white overflow-hidden">
            <div className="flex items-center justify-between gap-4 border-b border-slate-200 px-4 py-3 bg-slate-50/70">
              <span className="font-mono text-xs font-semibold text-slate-700 truncate">
                {activeTier === 'production'
                  ? 'docker-compose.production.coolify.yml'
                  : 'docker-compose.coolify.yml'}
              </span>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={handleCopy}
                  className="inline-flex items-center gap-1.5 rounded-md border border-slate-200 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 whitespace-nowrap shrink-0"
                >
                  {copied ? (
                    <Check className="h-3.5 w-3.5 text-emerald-600" aria-hidden="true" />
                  ) : (
                    <Copy className="h-3.5 w-3.5" aria-hidden="true" />
                  )}
                  <span>{copied ? 'Copied' : 'Copy YAML'}</span>
                </button>
                <button
                  type="button"
                  onClick={handleDownload}
                  className="inline-flex items-center gap-1.5 rounded-md bg-slate-900 px-3 py-1.5 text-xs font-medium text-white hover:bg-slate-800 whitespace-nowrap shrink-0"
                >
                  <Download className="h-3.5 w-3.5" aria-hidden="true" />
                  <span>Download YAML</span>
                </button>
              </div>
            </div>

            <pre className="bg-slate-900 text-slate-100 font-mono text-xs sm:text-sm leading-relaxed p-4 overflow-x-auto max-h-[520px]">
              <code>{composeYaml}</code>
            </pre>
          </div>

          <div className="rounded-xl border border-slate-200 bg-white p-5 space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div>
                <h2 className="text-sm font-semibold text-slate-900">
                  Monthly Cost Estimator
                </h2>
                <p className="text-xs text-slate-500 mt-0.5 font-mono tabular-nums">
                  Active ({activeTier === 'stdlib' ? 'Stdlib' : 'Production'}):{' '}
                  {activeCost.totalMemoryMb} MB RAM · {activeCost.totalCpuCores} CPU
                </p>
              </div>

              <div
                role="group"
                aria-label="Monthly Cost Estimator Stdlib vs Production toggle"
                className="inline-flex items-center gap-1 p-1 bg-slate-100 rounded-lg"
              >
                <button
                  type="button"
                  onClick={() => onChangeOptions({ ...options, tier: 'stdlib' })}
                  aria-pressed={activeTier === 'stdlib'}
                  className={`px-2.5 py-1 text-xs font-medium rounded-md transition-colors whitespace-nowrap shrink-0 ${
                    activeTier === 'stdlib'
                      ? 'bg-white text-slate-900 shadow-sm'
                      : 'text-slate-600 hover:text-slate-900'
                  }`}
                >
                  Stdlib
                </button>
                <button
                  type="button"
                  onClick={() =>
                    onChangeOptions({ ...options, tier: 'production' })
                  }
                  aria-pressed={activeTier === 'production'}
                  className={`px-2.5 py-1 text-xs font-medium rounded-md transition-colors whitespace-nowrap shrink-0 ${
                    activeTier === 'production'
                      ? 'bg-white text-slate-900 shadow-sm'
                      : 'text-slate-600 hover:text-slate-900'
                  }`}
                >
                  Production
                </button>
              </div>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-3 gap-4 border-t border-slate-100 pt-4 text-xs">
              <div>
                <div className="text-slate-500">Coolify 1 GB VPS ($5/mo)</div>
                <div className="font-mono text-sm font-semibold text-slate-900 mt-0.5 tabular-nums">
                  ${activeCost.entryVpsMonthlyShareUsd.toFixed(2)} / mo share
                </div>
                <div className="text-slate-500 mt-0.5 font-mono tabular-nums">
                  Fits {activeCost.maxCopiesOn1GbVps}x stacks/node
                </div>
              </div>
              <div>
                <div className="text-slate-500">Hetzner 4 GB CX22 ($4.50/mo)</div>
                <div className="font-mono text-sm font-semibold text-slate-900 mt-0.5 tabular-nums">
                  ${activeCost.hetzner4GbMonthlyShareUsd.toFixed(2)} / mo share
                </div>
                <div className="text-slate-500 mt-0.5">Flat always-on node</div>
              </div>
              <div>
                <div className="text-slate-500">Serverless (Cloud Run)</div>
                <div className="font-mono text-sm font-semibold text-slate-900 mt-0.5 tabular-nums">
                  $0 idle · ~${activeCost.cloudRunActiveSampleUsd.toFixed(2)}/mo
                </div>
                <div className="text-slate-500 mt-0.5">Est. active pay-per-use</div>
              </div>
            </div>

            <div className="border-t border-slate-100 pt-3 flex flex-wrap items-center justify-between gap-2 text-xs">
              <span className="font-medium text-slate-700">
                Stdlib vs. Production Delta
              </span>
              <span className="font-mono text-slate-600 tabular-nums">
                +{costComparison.memoryDeltaMb} MB RAM · +$
                {costComparison.entryVpsDeltaUsd.toFixed(2)}/mo (1 GB VPS) · +$
                {costComparison.hetzner4GbDeltaUsd.toFixed(2)}/mo (Hetzner 4 GB)
              </span>
            </div>
          </div>

          <div className="rounded-xl border border-slate-200 bg-white p-5 space-y-2.5">
            <h2 className="text-sm font-semibold text-slate-900">
              Coolify Deployment Checklist
            </h2>
            <ol className="text-xs sm:text-sm text-slate-600 space-y-1.5 list-decimal pl-5 leading-relaxed">
              <li>
                Create a new <strong>Docker Compose</strong> resource in Coolify and link your GitHub repository.
              </li>
              <li>
                Set the Compose path to{' '}
                <code className="font-mono text-slate-800">
                  {activeTier === 'production'
                    ? 'docker-compose.production.coolify.yml'
                    : 'docker-compose.coolify.yml'}
                </code>{' '}
                or any folder under{' '}
                <code className="font-mono text-slate-800">
                  templates/&lt;variant&gt;/docker-compose.yml
                </code>
                .
              </li>
              <li>
                Assign your domain in Coolify to port{' '}
                <code className="font-mono text-slate-800">{options.port}</code>{' '}
                so Traefik routes HTTPS traffic without host port conflicts.
              </li>
              {options.enablePluginVolume && (
                <li>
                  Set <code className="font-mono text-slate-800">ADMIN_TOKEN</code> in Coolify Environment Variables so <code className="font-mono text-slate-800">/admin/plugins/*</code> accepts Bearer auth and persists uploaded plugins inside the named <code className="font-mono text-slate-800">/app/data</code> volume.
                </li>
              )}
            </ol>
          </div>
        </div>
      </section>

      <CoolifyWebhooksSection
        isAuthenticated={isAuthenticated}
        authLoading={authLoading}
        loading={webhooksLoading}
        error={webhooksError}
        webhooks={webhooks}
        logs={deploymentLogs}
        onSignIn={onSignIn}
        onCreateWebhook={onCreateWebhook}
        onDeleteWebhook={onDeleteWebhook}
        onTriggerDeploy={onTriggerDeploy}
      />
    </div>
  );
}
