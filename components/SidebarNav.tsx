'use client';

import React from 'react';
import {
  BarChart3,
  Blocks,
  BookOpen,
  Code2,
  Container,
  Terminal,
  X,
} from 'lucide-react';

export type NavSection = 'templates' | 'benchmark' | 'coolify' | 'plugins' | 'docs';

interface SidebarNavProps {
  activeSection: NavSection;
  onSelectSection: (section: NavSection) => void;
  mobileOpen: boolean;
  onCloseMobile: () => void;
}

const NAV_ITEMS: {
  id: NavSection;
  label: string;
  sublabel: string;
  icon: React.ComponentType<{ className?: string }>;
}[] = [
  {
    id: 'templates',
    label: 'Templates',
    sublabel: 'Stdlib & 5 prod variants',
    icon: Code2,
  },
  {
    id: 'benchmark',
    label: 'Benchmark Lab',
    sublabel: 'LOC, latency & RSS',
    icon: BarChart3,
  },
  {
    id: 'coolify',
    label: 'Coolify Deploy',
    sublabel: 'Compose & cost studio',
    icon: Container,
  },
  {
    id: 'plugins',
    label: 'Plugin Tester',
    sublabel: 'ZIP upload & /p/:id probe',
    icon: Blocks,
  },
  {
    id: 'docs',
    label: 'Docs & Agile Plan',
    sublabel: 'Plugins, docs & roadmap',
    icon: BookOpen,
  },
];

export default function SidebarNav({
  activeSection,
  onSelectSection,
  mobileOpen,
  onCloseMobile,
}: SidebarNavProps) {
  const navContent = (
    <div className="flex h-full flex-col justify-between bg-white border-r border-slate-200 px-4 py-5">
      <div>
        <div className="flex items-center justify-between px-2 pb-6 border-b border-slate-100">
          <div className="flex items-center gap-2.5">
            <div className="flex h-8 w-8 items-center justify-center rounded-lg bg-slate-900 text-white shrink-0">
              <Terminal className="h-4 w-4" aria-hidden="true" />
            </div>
            <div className="min-w-0">
              <div className="text-base font-bold tracking-tight text-slate-900 whitespace-nowrap">
                SERVANT
              </div>
              <div className="text-xs text-slate-500 truncate">
                Agent Native Servers
              </div>
            </div>
          </div>
          <button
            type="button"
            onClick={onCloseMobile}
            aria-label="Close navigation menu"
            className="lg:hidden rounded-md p-2 text-slate-500 hover:bg-slate-100 hover:text-slate-900 focus-visible:outline-2 focus-visible:outline-blue-600"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <nav aria-label="Primary workspace navigation" className="mt-5 space-y-1">
          {NAV_ITEMS.map((item) => {
            const Icon = item.icon;
            const isActive = activeSection === item.id;
            return (
              <button
                key={item.id}
                type="button"
                onClick={() => {
                  onSelectSection(item.id);
                  onCloseMobile();
                }}
                aria-current={isActive ? 'page' : undefined}
                className={`w-full flex items-center gap-3 rounded-lg px-3 py-2.5 text-left transition-colors focus-visible:outline-2 focus-visible:outline-blue-600 ${
                  isActive
                    ? 'bg-blue-50 text-blue-700 font-semibold'
                    : 'text-slate-600 hover:bg-slate-100 hover:text-slate-900 font-medium'
                }`}
              >
                <Icon
                  className={`h-4 w-4 shrink-0 ${
                    isActive ? 'text-blue-600' : 'text-slate-400'
                  }`}
                  aria-hidden="true"
                />
                <div className="min-w-0">
                  <div className="text-sm leading-tight whitespace-nowrap truncate">
                    {item.label}
                  </div>
                  <div
                    className={`text-xs leading-tight mt-0.5 truncate ${
                      isActive ? 'text-blue-600/80' : 'text-slate-400'
                    }`}
                  >
                    {item.sublabel}
                  </div>
                </div>
              </button>
            );
          })}
        </nav>
      </div>

      <div className="border-t border-slate-100 pt-4 px-2 space-y-1.5 text-xs text-slate-500">
        <div className="font-medium text-slate-700">SERvers for Agent Native Teams</div>
        <div>Stdlib &amp; Production · MIT License</div>
      </div>
    </div>
  );

  return (
    <>
      <aside className="hidden lg:block w-60 shrink-0 h-screen sticky top-0">
        {navContent}
      </aside>

      {mobileOpen && (
        <div
          className="fixed inset-0 z-50 lg:hidden flex"
          role="dialog"
          aria-modal="true"
          aria-label="Mobile navigation"
        >
          <div
            className="fixed inset-0 bg-slate-900/40"
            onClick={onCloseMobile}
            aria-hidden="true"
          />
          <div className="relative w-64 max-w-[80vw] h-full z-10">
            {navContent}
          </div>
        </div>
      )}
    </>
  );
}
