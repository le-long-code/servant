'use client';

import React from 'react';
import { LogIn, LogOut, Menu, Play } from 'lucide-react';
import type { NavSection } from './SidebarNav';

interface TopBarProps {
  activeSection: NavSection;
  isBenchmarkRunning: boolean;
  onRunBenchmark: () => void;
  onOpenMobileNav: () => void;
  userEmail: string | null;
  authLoading: boolean;
  onSignIn: () => void;
  onSignOut: () => void;
}

const SECTION_TITLES: Record<NavSection, string> = {
  templates: 'Runtime Templates',
  benchmark: 'Benchmark Lab',
  coolify: 'Coolify Compose Studio',
  plugins: 'Admin Plugin Tester',
  docs: 'Documentation & Agile Plan',
};

export default function TopBar({
  activeSection,
  isBenchmarkRunning,
  onRunBenchmark,
  onOpenMobileNav,
  userEmail,
  authLoading,
  onSignIn,
  onSignOut,
}: TopBarProps) {
  return (
    <header className="sticky top-0 z-30 flex items-center justify-between gap-3 bg-white/95 backdrop-blur-sm border-b border-slate-200 px-4 sm:px-8 h-16">
      <div className="flex items-center gap-3 min-w-0">
        <button
          type="button"
          onClick={onOpenMobileNav}
          aria-label="Open navigation menu"
          className="lg:hidden rounded-md p-2 text-slate-600 hover:bg-slate-100 hover:text-slate-900 focus-visible:outline-2 focus-visible:outline-blue-600"
        >
          <Menu className="h-5 w-5" />
        </button>

        <div className="flex items-center gap-2 text-sm text-slate-500 min-w-0 truncate">
          <span className="font-semibold text-slate-900 whitespace-nowrap shrink-0">
            SERVANT
          </span>
          <span aria-hidden="true">/</span>
          <span className="hidden md:inline whitespace-nowrap shrink-0">
            Stdlib &amp; Production
          </span>
          <span className="hidden md:inline" aria-hidden="true">
            /
          </span>
          <span className="font-medium text-slate-800 truncate">
            {SECTION_TITLES[activeSection]}
          </span>
        </div>
      </div>

      <div className="flex items-center gap-2.5 shrink-0">
        {!authLoading &&
          (userEmail ? (
            <div className="flex items-center gap-2 shrink-0">
              <span
                title={userEmail}
                className="hidden sm:inline text-xs font-mono text-slate-600 max-w-[160px] truncate"
              >
                {userEmail}
              </span>
              <button
                type="button"
                onClick={onSignOut}
                aria-label="Sign out"
                className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3 py-2 text-xs font-medium text-slate-700 hover:bg-slate-50 transition-colors whitespace-nowrap shrink-0"
              >
                <LogOut className="h-3.5 w-3.5" aria-hidden="true" />
                <span className="hidden sm:inline">Sign out</span>
              </button>
            </div>
          ) : (
            <button
              type="button"
              onClick={onSignIn}
              className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3 py-2 text-xs sm:text-sm font-medium text-slate-700 hover:bg-slate-50 transition-colors whitespace-nowrap shrink-0 focus-visible:outline-2 focus-visible:outline-blue-600"
            >
              <LogIn className="h-3.5 w-3.5" aria-hidden="true" />
              <span className="sm:hidden">Sign in</span>
              <span className="hidden sm:inline">Sign in with Google</span>
            </button>
          ))}

        <button
          type="button"
          onClick={onRunBenchmark}
          disabled={isBenchmarkRunning}
          className="inline-flex items-center gap-2 rounded-lg bg-blue-600 px-3.5 sm:px-4 py-2 text-xs sm:text-sm font-medium text-white hover:bg-blue-700 disabled:opacity-60 transition-colors whitespace-nowrap shrink-0 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-blue-600"
        >
          <Play className="h-3.5 w-3.5" aria-hidden="true" />
          <span>{isBenchmarkRunning ? 'Benchmarking...' : 'Run Benchmark'}</span>
        </button>
      </div>
    </header>
  );
}
