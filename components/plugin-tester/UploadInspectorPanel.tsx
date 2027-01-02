'use client';

import React from 'react';
import { FileArchive, Upload } from 'lucide-react';
import type { FixtureMeta, UploadTab, VariantMeta } from './types';

interface UploadInspectorPanelProps {
  uploadTab: UploadTab;
  fixtures: FixtureMeta[];
  selectedFixture: string;
  activeFixtureMeta: FixtureMeta | null;
  localZipFile: File | null;
  customId: string;
  customName: string;
  customVersion: string;
  customCode: string;
  activeVariantMeta: VariantMeta | null;
  isHostSupported: boolean;
  busyAction: string | null;
  onSetUploadTab: (tab: UploadTab) => void;
  onSetSelectedFixture: (filename: string) => void;
  onSetLocalZipFile: (file: File | null) => void;
  onSetCustomId: (value: string) => void;
  onSetCustomName: (value: string) => void;
  onSetCustomVersion: (value: string) => void;
  onSetCustomCode: (value: string) => void;
  onUploadLocalFile: () => void;
  onRunAction: (actionKey: string, payload: Record<string, unknown>) => void;
}

export default function UploadInspectorPanel({
  uploadTab,
  fixtures,
  selectedFixture,
  activeFixtureMeta,
  localZipFile,
  customId,
  customName,
  customVersion,
  customCode,
  activeVariantMeta,
  isHostSupported,
  busyAction,
  onSetUploadTab,
  onSetSelectedFixture,
  onSetLocalZipFile,
  onSetCustomId,
  onSetCustomName,
  onSetCustomVersion,
  onSetCustomCode,
  onUploadLocalFile,
  onRunAction,
}: UploadInspectorPanelProps) {
  return (
    <div className="xl:col-span-5 min-w-0 rounded-xl border border-slate-200 bg-white p-5 space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="text-sm font-semibold text-slate-900">
          01. Plugin ZIP Upload &amp; Contract Inspector
        </h2>
        <div
          role="tablist"
          aria-label="Upload source"
          className="inline-flex flex-wrap items-center gap-1 p-1 bg-slate-100 rounded-lg max-w-full"
        >
          {(
            [
              { id: 'fixtures', label: 'Fixtures (13)' },
              { id: 'file', label: 'Upload .zip' },
              { id: 'custom', label: 'Custom Code' },
            ] as const
          ).map((tab) => (
            <button
              key={tab.id}
              type="button"
              role="tab"
              aria-selected={uploadTab === tab.id}
              onClick={() => onSetUploadTab(tab.id)}
              className={`px-2.5 py-1 text-xs font-medium rounded-md transition-colors whitespace-nowrap shrink-0 ${
                uploadTab === tab.id
                  ? 'bg-white text-slate-900 shadow-sm'
                  : 'text-slate-600 hover:text-slate-900'
              }`}
            >
              {tab.label}
            </button>
          ))}
        </div>
      </div>

      {uploadTab === 'fixtures' && (
        <div className="space-y-4">
          <div className="space-y-1.5">
            <label
              htmlFor="fixture-select"
              className="block text-xs font-semibold text-slate-700"
            >
              Select Contract ZIP Fixture
            </label>
            <select
              id="fixture-select"
              value={selectedFixture}
              onChange={(e) => onSetSelectedFixture(e.target.value)}
              className="w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-xs font-mono text-slate-900 focus:border-blue-600 focus:outline-none"
            >
              {fixtures.map((f) => (
                <option key={f.filename} value={f.filename}>
                  {f.filename} ({f.expectedStatus} {f.expectedCode})
                </option>
              ))}
            </select>
          </div>

          {activeFixtureMeta && (
            <div className="rounded-lg bg-slate-50 border border-slate-200/80 p-3.5 space-y-1.5 text-xs">
              <div className="flex flex-wrap items-center gap-2 text-slate-600 font-mono">
                <span className="font-semibold text-slate-900">
                  {activeFixtureMeta.category}
                </span>
                <span aria-hidden="true">·</span>
                <span>Runtime: {activeFixtureMeta.runtimeHint}</span>
                <span aria-hidden="true">·</span>
                <span className="tabular-nums">
                  {(activeFixtureMeta.sizeBytes / 1024).toFixed(1)} KB
                </span>
                <span aria-hidden="true">·</span>
                <span className="tabular-nums">
                  Expect HTTP {activeFixtureMeta.expectedStatus}
                </span>
              </div>
              <p className="text-slate-600 leading-relaxed">
                {activeFixtureMeta.description}
              </p>
            </div>
          )}

          <div className="flex flex-wrap items-center gap-2">
            {isHostSupported && (
              <button
                type="button"
                disabled={busyAction !== null}
                onClick={() =>
                  onRunAction('upload-fixture', {
                    action: 'upload-fixture',
                    fixtureName: selectedFixture,
                  })
                }
                className="inline-flex items-center gap-1.5 rounded-lg bg-slate-900 px-3.5 py-2 text-xs font-medium text-white hover:bg-slate-800 disabled:opacity-50 whitespace-nowrap shrink-0"
              >
                <Upload className="h-3.5 w-3.5" aria-hidden="true" />
                <span>
                  {busyAction === 'upload-fixture'
                    ? 'Uploading...'
                    : 'Upload to /admin/plugins/upload'}
                </span>
              </button>
            )}

            <button
              type="button"
              disabled={busyAction !== null}
              onClick={() =>
                onRunAction('inspect-fixture', {
                  action: 'inspect-fixture',
                  fixtureName: selectedFixture,
                })
              }
              className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3.5 py-2 text-xs font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-50 whitespace-nowrap shrink-0"
            >
              <FileArchive className="h-3.5 w-3.5" aria-hidden="true" />
              <span>Inspect ZIP Contents</span>
            </button>
          </div>
        </div>
      )}

      {uploadTab === 'file' && (
        <div className="space-y-4">
          <div className="space-y-1.5">
            <label
              htmlFor="local-zip-upload"
              className="block text-xs font-semibold text-slate-700"
            >
              Choose Local Plugin Archive (.zip, max 5 MiB)
            </label>
            <input
              id="local-zip-upload"
              type="file"
              accept=".zip,application/zip"
              onChange={(e) => onSetLocalZipFile(e.target.files?.[0] ?? null)}
              className="block w-full text-xs text-slate-600 file:mr-3 file:rounded-md file:border file:border-slate-300 file:bg-white file:px-3 file:py-1.5 file:text-xs file:font-medium file:text-slate-700 hover:file:bg-slate-50"
            />
          </div>

          <button
            type="button"
            disabled={!localZipFile || busyAction !== null}
            onClick={onUploadLocalFile}
            className="inline-flex items-center gap-1.5 rounded-lg bg-slate-900 px-3.5 py-2 text-xs font-medium text-white hover:bg-slate-800 disabled:opacity-50 whitespace-nowrap shrink-0"
          >
            <Upload className="h-3.5 w-3.5" aria-hidden="true" />
            <span>
              {busyAction === 'upload-file'
                ? 'Uploading...'
                : isHostSupported
                ? 'Upload & Validate ZIP'
                : 'Inspect Local ZIP'}
            </span>
          </button>
        </div>
      )}

      {uploadTab === 'custom' && (
        <div className="space-y-3.5">
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
            <div className="space-y-1">
              <label
                htmlFor="custom-plugin-id"
                className="block text-xs font-semibold text-slate-700"
              >
                Plugin ID
              </label>
              <input
                id="custom-plugin-id"
                type="text"
                value={customId}
                onChange={(e) => onSetCustomId(e.target.value)}
                className="w-full rounded-lg border border-slate-300 px-2.5 py-1.5 text-xs font-mono text-slate-900 focus:border-blue-600 focus:outline-none"
              />
            </div>
            <div className="space-y-1">
              <label
                htmlFor="custom-plugin-name"
                className="block text-xs font-semibold text-slate-700"
              >
                Display Name
              </label>
              <input
                id="custom-plugin-name"
                type="text"
                value={customName}
                onChange={(e) => onSetCustomName(e.target.value)}
                className="w-full rounded-lg border border-slate-300 px-2.5 py-1.5 text-xs text-slate-900 focus:border-blue-600 focus:outline-none"
              />
            </div>
            <div className="space-y-1">
              <label
                htmlFor="custom-plugin-version"
                className="block text-xs font-semibold text-slate-700"
              >
                SemVer
              </label>
              <input
                id="custom-plugin-version"
                type="text"
                value={customVersion}
                onChange={(e) => onSetCustomVersion(e.target.value)}
                className="w-full rounded-lg border border-slate-300 px-2.5 py-1.5 text-xs font-mono text-slate-900 focus:border-blue-600 focus:outline-none"
              />
            </div>
          </div>

          <div className="space-y-1">
            <label
              htmlFor="custom-plugin-code"
              className="block text-xs font-semibold text-slate-700"
            >
              Entrypoint Code ({activeVariantMeta?.runtimeEnum === 'python-3.15' ? 'main.py' : 'index.mjs'})
            </label>
            <textarea
              id="custom-plugin-code"
              rows={7}
              value={customCode}
              onChange={(e) => onSetCustomCode(e.target.value)}
              spellCheck={false}
              className="w-full rounded-lg border border-slate-300 bg-slate-900 text-slate-100 p-3 text-xs font-mono leading-relaxed focus:border-blue-600 focus:outline-none"
            />
          </div>

          <button
            type="button"
            disabled={!isHostSupported || busyAction !== null}
            onClick={() =>
              onRunAction('upload-custom', {
                action: 'upload-custom',
                id: customId,
                name: customName,
                version: customVersion,
                runtime: activeVariantMeta?.runtimeEnum ?? 'node-26',
                code: customCode,
              })
            }
            className="inline-flex items-center gap-1.5 rounded-lg bg-slate-900 px-3.5 py-2 text-xs font-medium text-white hover:bg-slate-800 disabled:opacity-50 whitespace-nowrap shrink-0"
          >
            <Upload className="h-3.5 w-3.5" aria-hidden="true" />
            <span>
              {busyAction === 'upload-custom'
                ? 'Packing & Uploading...'
                : 'Pack Signed .zip & Upload'}
            </span>
          </button>
        </div>
      )}
    </div>
  );
}
