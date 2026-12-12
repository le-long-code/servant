'use client';

import React, { useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  KeyRound,
  LogIn,
  Rocket,
  Trash2,
  Webhook,
} from 'lucide-react';
import { validateWebhookUrl } from '@/lib/servant-regression';
import type {
  CoolifyWebhookItem,
  DeploymentLogItem,
} from '@/lib/servant-types';

interface CoolifyWebhooksSectionProps {
  isAuthenticated: boolean;
  authLoading: boolean;
  loading: boolean;
  error: string | null;
  webhooks: CoolifyWebhookItem[];
  logs: DeploymentLogItem[];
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

export default function CoolifyWebhooksSection({
  isAuthenticated,
  authLoading,
  loading,
  error,
  webhooks,
  logs,
  onSignIn,
  onCreateWebhook,
  onDeleteWebhook,
  onTriggerDeploy,
}: CoolifyWebhooksSectionProps) {
  const [name, setName] = useState('');
  const [targetUrl, setTargetUrl] = useState('');
  const [environmentLabel, setEnvironmentLabel] = useState('production');
  const [authHeaderToken, setAuthHeaderToken] = useState('');
  const [formError, setFormError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [triggeringId, setTriggeringId] = useState<number | null>(null);
  const [deletingId, setDeletingId] = useState<number | null>(null);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setFormError(null);

    const trimmedName = name.trim();
    if (!trimmedName) {
      setFormError('Target name is required.');
      return;
    }

    const urlValidation = validateWebhookUrl(targetUrl);
    if (!urlValidation.valid) {
      setFormError(urlValidation.error ?? 'Enter a valid public Coolify webhook URL.');
      return;
    }

    setSubmitting(true);
    try {
      await onCreateWebhook({
        name: trimmedName,
        targetUrl: urlValidation.normalizedUrl ?? targetUrl.trim(),
        environmentLabel: environmentLabel.trim() || 'production',
        authHeaderToken: authHeaderToken.trim(),
      });
      setName('');
      setTargetUrl('');
      setAuthHeaderToken('');
    } catch (err) {
      setFormError(
        err instanceof Error ? err.message : 'Unable to save webhook target.'
      );
    } finally {
      setSubmitting(false);
    }
  };

  const handleTrigger = async (webhookId: number) => {
    setTriggeringId(webhookId);
    try {
      await onTriggerDeploy(webhookId);
    } finally {
      setTriggeringId(null);
    }
  };

  const handleDelete = async (webhookId: number) => {
    setDeletingId(webhookId);
    try {
      await onDeleteWebhook(webhookId);
    } finally {
      setDeletingId(null);
    }
  };

  return (
    <section className="rounded-xl border border-slate-200 bg-white overflow-hidden">
      <div className="flex flex-wrap items-center justify-between gap-4 border-b border-slate-200 px-5 py-4">
        <div className="space-y-0.5">
          <div className="flex items-center gap-2">
            <Webhook className="h-4 w-4 text-blue-600" aria-hidden="true" />
            <h2 className="text-base font-semibold text-slate-900">
              Coolify Deployment Webhooks &amp; Audit Log
            </h2>
          </div>
          <p className="text-xs text-slate-500">
            Optionally register Coolify deploy webhook endpoints to trigger stack rollouts server-side and record HTTP outcomes.
          </p>
        </div>
      </div>

      {!authLoading && !isAuthenticated ? (
        <div className="px-5 py-8 flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4 bg-slate-50/60">
          <div className="space-y-1 max-w-xl">
            <div className="text-sm font-medium text-slate-900">
              Sign in to configure and trigger Coolify webhooks
            </div>
            <p className="text-xs text-slate-600 leading-relaxed">
              Coolify webhook URLs, optional bearer tokens, and deployment audit logs are restricted to signed-in team members. Tokens are stored server-side and never sent back to the browser.
            </p>
          </div>
          <button
            type="button"
            onClick={onSignIn}
            className="self-start sm:self-auto inline-flex items-center gap-2 rounded-lg bg-slate-900 px-4 py-2 text-xs font-medium text-white hover:bg-slate-800 whitespace-nowrap shrink-0"
          >
            <LogIn className="h-3.5 w-3.5" aria-hidden="true" />
            <span>Sign in with Google</span>
          </button>
        </div>
      ) : (
        <div className="p-5 space-y-6">
          {error && (
            <div
              role="alert"
              className="rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-xs text-red-800"
            >
              {error}
            </div>
          )}

          <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-start">
            <form
              onSubmit={handleSubmit}
              className="lg:col-span-5 rounded-lg border border-slate-200 bg-slate-50/60 p-4 space-y-3.5"
            >
              <div className="text-sm font-semibold text-slate-900">
                Register Coolify Webhook Target
              </div>

              {formError && (
                <div
                  role="alert"
                  className="rounded-md border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-800"
                >
                  {formError}
                </div>
              )}

              <div className="space-y-1">
                <label
                  htmlFor="webhook-name"
                  className="block text-xs font-medium text-slate-700"
                >
                  Target Name
                </label>
                <input
                  id="webhook-name"
                  type="text"
                  placeholder="Production Coolify VPS"
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  className="w-full rounded-md border border-slate-300 bg-white px-3 py-1.5 text-sm text-slate-900 placeholder:text-slate-400 focus:border-blue-600 focus:outline-none"
                />
              </div>

              <div className="space-y-1">
                <label
                  htmlFor="webhook-url"
                  className="block text-xs font-medium text-slate-700"
                >
                  Webhook URL (HTTPS)
                </label>
                <input
                  id="webhook-url"
                  type="url"
                  placeholder="https://coolify.yourdomain.com/api/v1/deploy?uuid=..."
                  value={targetUrl}
                  onChange={(e) => setTargetUrl(e.target.value)}
                  className="w-full rounded-md border border-slate-300 bg-white px-3 py-1.5 text-sm font-mono text-slate-900 placeholder:text-slate-400 focus:border-blue-600 focus:outline-none"
                />
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div className="space-y-1">
                  <label
                    htmlFor="webhook-env"
                    className="block text-xs font-medium text-slate-700"
                  >
                    Environment
                  </label>
                  <select
                    id="webhook-env"
                    value={environmentLabel}
                    onChange={(e) => setEnvironmentLabel(e.target.value)}
                    className="w-full rounded-md border border-slate-300 bg-white px-2.5 py-1.5 text-sm text-slate-900 focus:border-blue-600 focus:outline-none"
                  >
                    <option value="production">production</option>
                    <option value="staging">staging</option>
                    <option value="preview">preview</option>
                  </select>
                </div>

                <div className="space-y-1">
                  <label
                    htmlFor="webhook-token"
                    className="block text-xs font-medium text-slate-700"
                  >
                    Bearer Token (Optional)
                  </label>
                  <input
                    id="webhook-token"
                    type="password"
                    placeholder="coolify_api_token"
                    value={authHeaderToken}
                    onChange={(e) => setAuthHeaderToken(e.target.value)}
                    className="w-full rounded-md border border-slate-300 bg-white px-3 py-1.5 text-sm text-slate-900 placeholder:text-slate-400 focus:border-blue-600 focus:outline-none"
                  />
                </div>
              </div>

              <button
                type="submit"
                disabled={submitting}
                className="w-full inline-flex items-center justify-center gap-2 rounded-lg bg-slate-900 px-4 py-2 text-xs font-medium text-white hover:bg-slate-800 disabled:opacity-60 transition-colors whitespace-nowrap"
              >
                <Webhook className="h-3.5 w-3.5" aria-hidden="true" />
                <span>{submitting ? 'Saving Target...' : 'Save Webhook Target'}</span>
              </button>
            </form>

            <div className="lg:col-span-7 space-y-5">
              <div className="space-y-2.5">
                <h3 className="text-sm font-semibold text-slate-900">
                  Registered Targets ({webhooks.length})
                </h3>

                {loading ? (
                  <div className="h-20 rounded-lg bg-slate-100 animate-pulse" />
                ) : webhooks.length === 0 ? (
                  <div className="rounded-lg border border-dashed border-slate-200 px-4 py-6 text-xs text-slate-500 text-center">
                    No Coolify webhooks registered yet. Add your Coolify deploy webhook URL on the left to enable server-side triggers.
                  </div>
                ) : (
                  <div className="divide-y divide-slate-200 rounded-lg border border-slate-200 overflow-hidden">
                    {webhooks.map((wh) => (
                      <div
                        key={wh.id}
                        className="px-4 py-3 flex flex-wrap items-center justify-between gap-3 bg-white"
                      >
                        <div className="min-w-0 space-y-0.5">
                          <div className="flex items-center gap-2">
                            <span className="text-sm font-medium text-slate-900 truncate">
                              {wh.name}
                            </span>
                            <span className="text-xs font-mono text-slate-500">
                              {wh.environmentLabel}
                            </span>
                            {wh.hasAuthToken && (
                              <span className="inline-flex items-center gap-1 text-xs text-slate-600">
                                <KeyRound className="h-3 w-3" aria-hidden="true" />
                                <span>Token stored</span>
                              </span>
                            )}
                          </div>
                          <div className="text-xs font-mono text-slate-500 truncate max-w-md">
                            {wh.targetUrl}
                          </div>
                        </div>

                        <div className="flex items-center gap-2 shrink-0">
                          <button
                            type="button"
                            disabled={triggeringId === wh.id}
                            onClick={() => handleTrigger(wh.id)}
                            className="inline-flex items-center gap-1.5 rounded-md bg-blue-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-blue-700 disabled:opacity-60 whitespace-nowrap shrink-0"
                          >
                            <Rocket className="h-3.5 w-3.5" aria-hidden="true" />
                            <span>
                              {triggeringId === wh.id ? 'Triggering...' : 'Trigger Deploy'}
                            </span>
                          </button>

                          {wh.isOwner && (
                            <button
                              type="button"
                              disabled={deletingId === wh.id}
                              onClick={() => handleDelete(wh.id)}
                              aria-label={`Delete webhook ${wh.name}`}
                              className="inline-flex items-center justify-center rounded-md border border-slate-200 bg-white p-1.5 text-slate-500 hover:bg-red-50 hover:text-red-700 hover:border-red-200 disabled:opacity-50"
                            >
                              <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
                            </button>
                          )}
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </div>

              <div className="space-y-2.5">
                <h3 className="text-sm font-semibold text-slate-900">
                  Recent Deployment Audit Log
                </h3>

                {logs.length === 0 ? (
                  <div className="rounded-lg border border-slate-200 px-4 py-5 text-xs text-slate-500 text-center">
                    No deployment triggers recorded yet.
                  </div>
                ) : (
                  <div className="rounded-lg border border-slate-200 overflow-x-auto">
                    <table className="w-full text-left border-collapse text-xs">
                      <thead>
                        <tr className="border-b border-slate-200 bg-slate-50/70 text-slate-600 font-semibold">
                          <th className="py-2.5 px-3">Target</th>
                          <th className="py-2.5 px-3">Outcome</th>
                          <th className="py-2.5 px-3 text-right">HTTP</th>
                          <th className="py-2.5 px-3">Response</th>
                          <th className="py-2.5 px-3 text-right">Timestamp</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-slate-100">
                        {logs.map((log) => (
                          <tr key={log.id} className="bg-white">
                            <td className="py-2 px-3 whitespace-nowrap">
                              <div className="font-medium text-slate-900">
                                {log.webhookName}
                              </div>
                              <div className="text-slate-500 font-mono">
                                {log.environmentLabel}
                              </div>
                            </td>
                            <td className="py-2 px-3 whitespace-nowrap">
                              {log.outcome === 'triggered' ? (
                                <span className="inline-flex items-center gap-1 font-medium text-emerald-700">
                                  <CheckCircle2 className="h-3.5 w-3.5" aria-hidden="true" />
                                  <span>Triggered</span>
                                </span>
                              ) : (
                                <span className="inline-flex items-center gap-1 font-medium text-red-700">
                                  <AlertTriangle className="h-3.5 w-3.5" aria-hidden="true" />
                                  <span>Failed</span>
                                </span>
                              )}
                            </td>
                            <td className="py-2 px-3 text-right font-mono tabular-nums text-slate-700">
                              {log.httpStatus > 0 ? log.httpStatus : 'ERR'}
                            </td>
                            <td className="py-2 px-3 font-mono text-slate-600 max-w-[220px] truncate">
                              {log.responseExcerpt}
                            </td>
                            <td className="py-2 px-3 text-right font-mono tabular-nums text-slate-500 whitespace-nowrap">
                              {new Date(log.triggeredAt).toLocaleString()}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}
              </div>
            </div>
          </div>
        </div>
      )}
    </section>
  );
}
