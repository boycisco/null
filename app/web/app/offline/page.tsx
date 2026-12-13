'use client';

import React from 'react';
import { WifiOff, RefreshCw } from 'lucide-react';

export default function OfflinePage() {
  return (
    <main className="flex min-h-screen items-center justify-center bg-[#FAF9F7] px-4 py-12">
      <div className="w-full max-w-md rounded-2xl border border-[#E6E3DE] bg-white p-8 text-center">
        <div className="mx-auto flex h-12 w-12 items-center justify-center rounded-full bg-amber-50 text-amber-700">
          <WifiOff className="h-6 w-6" aria-hidden="true" />
        </div>
        <h1 className="mt-4 font-serif text-2xl font-semibold text-[#121214]">
          You&apos;re offline
        </h1>
        <p className="mt-2 text-sm leading-relaxed text-[#5C5C66]">
          null needs an active internet connection to fetch live pricing, load checkout details, and verify on-chain settlements.
        </p>
        <p className="mt-2 text-xs text-[#5C5C66]">
          Reconnect and refresh to continue.
        </p>
        <button
          type="button"
          onClick={() => window.location.reload()}
          className="mt-6 inline-flex min-h-[44px] w-full items-center justify-center gap-2 rounded-xl bg-[#121214] px-5 py-2.5 text-sm font-medium text-white hover:bg-[#27272A] transition-colors"
        >
          <RefreshCw className="h-4 w-4" aria-hidden="true" />
          <span>Retry connection</span>
        </button>
      </div>
    </main>
  );
}
