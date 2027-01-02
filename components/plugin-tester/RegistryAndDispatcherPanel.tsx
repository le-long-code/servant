'use client';

import React from 'react';
import {
  CheckCircle2,
  Power,
  PowerOff,
  Send,
  Trash2,
} from 'lucide-react';
import type {
  DispatchMethod,
  InstalledPluginItem,
  RegistryResponse,
} from './types';

interface RegistryAndDispatcherPanelProps {
  loading: boolean;
  registry: RegistryResponse | null;
  installedPlugins: InstalledPluginItem[];
  sandboxDataDir: string;
  isHostSupported: boolean;
  busyAction: string | null;
  dispatchPluginId: string;
  dispatchMethod: DispatchMethod;
  dispatchSubpath: string;
  dispatchPayload: string;
  onSetDispatchPluginId: (value: string) => void;
  onSetDispatchMethod: (method: DispatchMethod) => void;
  onSetDispatchSubpath: (value: string) => void;
  onSetDispatchPayload: (value: string) => void;
  onRunAction: (actionKey: string, payload: Record<string, unknown>) => void;
}

export default function RegistryAndDispatcherPanel({
  loading,
  registry,
  installedPlugins,
  sandboxDataDir,
  isHostSupported,
  busyAction,
  dispatchPluginId,
  dispatchMethod,
  dispatchSubpath,
  dispatchPayload,
  onSetDispatchPluginId,
  onSetDispatchMethod,
  onSetDispatchSubpath,
  onSetDispatchPayload,
  onRunAction,
}: RegistryAndDispatcherPanelProps) {
  return (
    <div className="xl:col-span-7 min-w-0 space-y-6">
      {/* Installed Plugins Table */}
      <div className="rounded-xl border border-slate-200 bg-white overflow-hidden">
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-200 px-5 py-3 bg-slate-50/70">
          <div className="min-w-0">
            <h2 className="text-sm font-semibold text-slate-900">
              02. Persistent Registry State (/app/data/registry.json)
            </h2>
            <div className="text-[11px] font-mono text-slate-500 mt-0.5 tabular-nums break-all">
              Revision #{registry?.revision ?? 0} · {installedPlugins.length} installed ·{' '}
              {sandboxDataDir || '/tmp/servant-studio-plugin-sandbox'}
            </div>
          </div>
        </div>

        {loading ? (
          <div className="p-5 space-y-2">
            <div className="h-8 rounded bg-slate-100 animate-pulse" />
            <div className="h-8 rounded bg-slate-100 animate-pulse" />
          </div>
        ) : installedPlugins.length === 0 ? (
          <div className="p-6 text-center space-y-2">
            <p className="text-sm font-medium text-slate-700">
              No plugins installed in this sandbox yet.
            </p>
            <p className="text-xs text-slate-500">
              Upload a valid fixture ZIP on the left or run the full smoke suite to test upload, activation, dispatch, and cleanup.
            </p>
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left border-collapse">
              <thead>
                <tr className="border-b border-slate-200 text-xs font-semibold text-slate-600">
                  <th className="py-2.5 px-5">Plugin</th>
                  <th className="py-2.5 px-3">Version</th>
                  <th className="py-2.5 px-3">Status</th>
                  <th className="py-2.5 px-3">Routes</th>
                  <th className="py-2.5 px-5 text-right">Lifecycle Actions</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 text-xs">
                {installedPlugins.map((plugin) => {
                  const ver =
                    plugin.activeVersion ??
                    plugin.version ??
                    plugin.installedVersions?.[0] ??
                    '1.0.0';
                  const isActive = plugin.status === 'active';
                  return (
                    <tr key={plugin.id} className="hover:bg-slate-50/70">
                      <td className="py-2.5 px-5 font-mono font-semibold text-slate-900">
                        {plugin.id}
                      </td>
                      <td className="py-2.5 px-3 font-mono tabular-nums text-slate-700">
                        {ver}
                      </td>
                      <td className="py-2.5 px-3">
                        <span
                          className={`inline-flex items-center gap-1 font-medium ${
                            isActive ? 'text-emerald-700' : 'text-slate-600'
                          }`}
                        >
                          {isActive ? (
                            <CheckCircle2 className="h-3.5 w-3.5" aria-hidden="true" />
                          ) : (
                            <PowerOff className="h-3.5 w-3.5" aria-hidden="true" />
                          )}
                          <span>{isActive ? 'Active' : 'Inactive'}</span>
                        </span>
                      </td>
                      <td className="py-2.5 px-3 font-mono text-[11px] text-slate-600">
                        {(plugin.routes ?? [])
                          .map((r) => `${r.method} ${r.path}`)
                          .join(', ') || '/status'}
                      </td>
                      <td className="py-2.5 px-5 text-right">
                        <div className="inline-flex items-center justify-end gap-1.5">
                          {isActive ? (
                            <button
                              type="button"
                              disabled={busyAction !== null}
                              onClick={() =>
                                onRunAction(`deactivate-${plugin.id}`, {
                                  action: 'deactivate',
                                  pluginId: plugin.id,
                                })
                              }
                              className="inline-flex items-center gap-1 rounded-md border border-slate-200 bg-white px-2.5 py-1 text-xs font-medium text-slate-700 hover:bg-slate-50 whitespace-nowrap"
                            >
                              <PowerOff className="h-3 w-3" aria-hidden="true" />
                              <span>Deactivate</span>
                            </button>
                          ) : (
                            <button
                              type="button"
                              disabled={busyAction !== null}
                              onClick={() =>
                                onRunAction(`activate-${plugin.id}`, {
                                  action: 'activate',
                                  pluginId: plugin.id,
                                  version: ver,
                                })
                              }
                              className="inline-flex items-center gap-1 rounded-md bg-blue-600 px-2.5 py-1 text-xs font-medium text-white hover:bg-blue-700 whitespace-nowrap"
                            >
                              <Power className="h-3 w-3" aria-hidden="true" />
                              <span>Activate</span>
                            </button>
                          )}

                          <button
                            type="button"
                            onClick={() => onSetDispatchPluginId(plugin.id)}
                            className="inline-flex items-center gap-1 rounded-md border border-slate-200 bg-white px-2 py-1 text-xs font-medium text-slate-700 hover:bg-slate-50 whitespace-nowrap"
                          >
                            Target
                          </button>

                          <button
                            type="button"
                            disabled={busyAction !== null}
                            onClick={() =>
                              onRunAction(`uninstall-${plugin.id}`, {
                                action: 'uninstall',
                                pluginId: plugin.id,
                              })
                            }
                            aria-label={`Uninstall ${plugin.id}`}
                            className="inline-flex items-center gap-1 rounded-md border border-red-200 bg-white px-2 py-1 text-xs font-medium text-red-700 hover:bg-red-50 whitespace-nowrap"
                          >
                            <Trash2 className="h-3 w-3" aria-hidden="true" />
                            <span>Uninstall</span>
                          </button>
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {/* /p/:pluginId/* Dispatcher Console */}
      <div className="rounded-xl border border-slate-200 bg-white p-5 space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h2 className="text-sm font-semibold text-slate-900">
            03. Catch-All Dispatcher Probe (/p/:pluginId/*)
          </h2>
          <span className="text-xs font-mono text-slate-500">
            /p/{dispatchPluginId || '<id>'}
            {dispatchSubpath}
          </span>
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-12 gap-2.5">
          <div className="sm:col-span-2">
            <label htmlFor="dispatch-method" className="sr-only">
              HTTP Method
            </label>
            <select
              id="dispatch-method"
              value={dispatchMethod}
              onChange={(e) => onSetDispatchMethod(e.target.value as DispatchMethod)}
              className="w-full rounded-lg border border-slate-300 bg-white px-2.5 py-2 text-xs font-mono font-semibold text-slate-900 focus:border-blue-600 focus:outline-none"
            >
              <option value="GET">GET</option>
              <option value="POST">POST</option>
              <option value="PUT">PUT</option>
              <option value="DELETE">DELETE</option>
            </select>
          </div>
          <div className="sm:col-span-4">
            <label htmlFor="dispatch-plugin-id" className="sr-only">
              Plugin ID
            </label>
            <input
              id="dispatch-plugin-id"
              type="text"
              value={dispatchPluginId}
              onChange={(e) => onSetDispatchPluginId(e.target.value)}
              placeholder="audit-webhook"
              className="w-full rounded-lg border border-slate-300 px-3 py-2 text-xs font-mono text-slate-900 focus:border-blue-600 focus:outline-none"
            />
          </div>
          <div className="sm:col-span-4">
            <label htmlFor="dispatch-subpath" className="sr-only">
              Plugin Subpath
            </label>
            <input
              id="dispatch-subpath"
              type="text"
              value={dispatchSubpath}
              onChange={(e) => onSetDispatchSubpath(e.target.value)}
              placeholder="/status"
              className="w-full rounded-lg border border-slate-300 px-3 py-2 text-xs font-mono text-slate-900 focus:border-blue-600 focus:outline-none"
            />
          </div>
          <div className="sm:col-span-2">
            <button
              type="button"
              disabled={!isHostSupported || busyAction !== null}
              onClick={() =>
                onRunAction('invoke', {
                  action: 'invoke',
                  pluginId: dispatchPluginId,
                  method: dispatchMethod,
                  subpath: dispatchSubpath,
                  payload: dispatchPayload,
                })
              }
              className="w-full inline-flex items-center justify-center gap-1.5 rounded-lg bg-slate-900 px-3 py-2 text-xs font-medium text-white hover:bg-slate-800 disabled:opacity-50 whitespace-nowrap"
            >
              <Send className="h-3.5 w-3.5" aria-hidden="true" />
              <span>Send</span>
            </button>
          </div>
        </div>

        {dispatchMethod !== 'GET' && (
          <div className="space-y-1">
            <label
              htmlFor="dispatch-json-body"
              className="block text-xs font-semibold text-slate-700"
            >
              JSON Request Body
            </label>
            <textarea
              id="dispatch-json-body"
              rows={2}
              value={dispatchPayload}
              onChange={(e) => onSetDispatchPayload(e.target.value)}
              spellCheck={false}
              className="w-full rounded-lg border border-slate-300 px-3 py-2 text-xs font-mono text-slate-900 focus:border-blue-600 focus:outline-none"
            />
          </div>
        )}
      </div>
    </div>
  );
}
