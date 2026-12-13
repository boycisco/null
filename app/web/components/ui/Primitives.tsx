'use client';

import React, { useEffect, useState } from 'react';
import {
  AlertCircle,
  AlertTriangle,
  Check,
  CheckCircle2,
  Clock,
  Copy,
  ExternalLink,
  Loader2,
  XCircle,
} from 'lucide-react';
import { cn } from '@/lib/utils';
import { truncateAddress } from '@/lib/utils/amounts';
import { getClusterLabel, getSolscanAddressUrl, getSolscanTxUrl } from '@/lib/config/env';

type BadgeTone = 'success' | 'neutral' | 'warning' | 'danger' | 'violet';

const STATUS_META: Record<string, { label: string; tone: BadgeTone }> = {
  // Invoice statuses
  draft: { label: 'DRAFT', tone: 'neutral' },
  open: { label: 'OPEN', tone: 'violet' },
  partially_paid: { label: 'PARTIALLY PAID', tone: 'warning' },
  paid: { label: 'PAID', tone: 'success' },
  expired: { label: 'EXPIRED', tone: 'neutral' },
  cancelled: { label: 'CANCELLED', tone: 'danger' },

  // Merchant statuses
  pending: { label: 'PENDING', tone: 'warning' },
  active: { label: 'ACTIVE', tone: 'success' },
  suspended: { label: 'SUSPENDED', tone: 'danger' },
  disabled: { label: 'DISABLED', tone: 'neutral' },

  // Attempt statuses
  preparing: { label: 'PREPARING', tone: 'neutral' },
  awaiting_signature: { label: 'AWAITING SIGNATURE', tone: 'neutral' },
  submitted: { label: 'SUBMITTED', tone: 'neutral' },
  confirming: { label: 'CONFIRMING', tone: 'warning' },
  succeeded: { label: 'SUCCEEDED', tone: 'success' },
  underpaid: { label: 'UNDERPAID', tone: 'warning' },
  failed: { label: 'FAILED', tone: 'danger' },
  pending_reconciliation: { label: 'PENDING RECONCILIATION', tone: 'warning' },
  customer_rejected: { label: 'REJECTED', tone: 'danger' },
  rejected: { label: 'REJECTED', tone: 'danger' },

  // Refund statuses
  authorized: { label: 'AUTHORIZED', tone: 'violet' },
  completed: { label: 'COMPLETED', tone: 'success' },

  // Settlement / ATA statuses
  verified: { label: 'VERIFIED', tone: 'success' },
  exists: { label: 'ATA READY', tone: 'success' },
  missing: { label: 'ATA MISSING', tone: 'warning' },
  unknown: { label: 'UNKNOWN', tone: 'neutral' },
};

const TONE_CLASSES: Record<BadgeTone, string> = {
  success: 'bg-emerald-50 text-emerald-800 border-emerald-200',
  warning: 'bg-amber-50 text-amber-800 border-amber-200',
  danger: 'bg-red-50 text-red-800 border-red-200',
  violet: 'bg-[#EDE9FE] text-[#5B21B6] border-[#DDD6FE]',
  neutral: 'bg-[#F4F2EE] text-[#5C5C66] border-[#E6E3DE]',
};

export function StatusBadge({ status, className }: { status: string; className?: string }) {
  const meta = STATUS_META[status] ?? { label: status.toUpperCase().replace(/_/g, ' '), tone: 'neutral' as BadgeTone };

  const Icon =
    meta.tone === 'success'
      ? CheckCircle2
      : meta.tone === 'danger'
        ? XCircle
        : meta.tone === 'warning'
          ? AlertTriangle
          : Clock;

  return (
    <span
      className={cn(
        'inline-flex h-6 items-center gap-1.5 rounded-md border px-2 text-[11px] font-semibold tracking-wider uppercase whitespace-nowrap shrink-0',
        TONE_CLASSES[meta.tone],
        className,
      )}
    >
      <Icon className="h-3 w-3 shrink-0" aria-hidden="true" />
      <span>{meta.label}</span>
    </span>
  );
}

export function NetworkBadge({ className }: { className?: string }) {
  const label = getClusterLabel();
  const isDevnet = label === 'devnet';
  return (
    <span
      title={`Solana ${label}`}
      className={cn(
        'inline-flex items-center gap-1.5 rounded-md border px-2 py-0.5 text-[11px] font-medium uppercase tracking-wider whitespace-nowrap shrink-0',
        isDevnet
          ? 'border-amber-300 bg-amber-50 text-amber-900'
          : 'border-emerald-200 bg-emerald-50 text-emerald-800',
        className,
      )}
    >
      <span>{label}</span>
    </span>
  );
}

export function CopyButton({
  value,
  label = 'Copy',
  copiedLabel = 'Copied!',
  ariaLabel,
  className,
  size = 'sm',
}: {
  value: string;
  label?: string;
  copiedLabel?: string;
  ariaLabel?: string;
  className?: string;
  size?: 'sm' | 'md' | 'icon';
}) {
  const [copied, setCopied] = useState(false);

  const handleCopy = async () => {
    try {
      await navigator.clipboard.writeText(value);
      setCopied(true);
    } catch {
      // Fallback for restricted clipboard contexts
      const textarea = document.createElement('textarea');
      textarea.value = value;
      textarea.style.position = 'fixed';
      textarea.style.opacity = '0';
      document.body.appendChild(textarea);
      textarea.select();
      document.execCommand('copy');
      document.body.removeChild(textarea);
      setCopied(true);
    }
  };

  useEffect(() => {
    if (!copied) return;
    const t = setTimeout(() => setCopied(false), 2000);
    return () => clearTimeout(t);
  }, [copied]);

  if (size === 'icon') {
    return (
      <button
        type="button"
        onClick={() => void handleCopy()}
        aria-label={ariaLabel || `Copy ${label}`}
        title={copied ? copiedLabel : `Copy`}
        className={cn(
          'inline-flex h-7 w-7 items-center justify-center rounded-md text-[#5C5C66] hover:bg-[#F4F2EE] hover:text-[#121214] transition-colors shrink-0',
          copied && 'text-emerald-700 bg-emerald-50',
          className,
        )}
      >
        {copied ? <Check className="h-3.5 w-3.5" aria-hidden="true" /> : <Copy className="h-3.5 w-3.5" aria-hidden="true" />}
      </button>
    );
  }

  return (
    <button
      type="button"
      onClick={() => void handleCopy()}
      aria-label={ariaLabel}
      className={cn(
        'inline-flex items-center gap-1.5 rounded-lg border border-[#E6E3DE] bg-white font-medium text-[#121214] hover:bg-[#F4F2EE] transition-colors whitespace-nowrap shrink-0',
        size === 'md' ? 'min-h-[44px] px-4 py-2 text-sm' : 'min-h-[34px] px-3 py-1.5 text-xs',
        copied && 'border-emerald-300 bg-emerald-50 text-emerald-800',
        className,
      )}
    >
      {copied ? <Check className="h-3.5 w-3.5" aria-hidden="true" /> : <Copy className="h-3.5 w-3.5" aria-hidden="true" />}
      <span>{copied ? copiedLabel : label}</span>
    </button>
  );
}

export function AddressDisplay({
  value,
  type = 'address',
  explorerLink = false,
  className,
}: {
  value: string;
  type?: 'address' | 'tx';
  explorerLink?: boolean;
  className?: string;
}) {
  const truncated = truncateAddress(value, 4, 4);
  const href = type === 'tx' ? getSolscanTxUrl(value) : getSolscanAddressUrl(value);

  return (
    <span className={cn('inline-flex items-center gap-1 font-mono text-xs tabular-nums', className)}>
      <span title={value}>{truncated}</span>
      <CopyButton
        value={value}
        size="icon"
        ariaLabel={type === 'tx' ? 'Copy transaction signature' : 'Copy wallet address'}
      />
      {explorerLink && (
        <a
          href={href}
          target="_blank"
          rel="noopener noreferrer"
          aria-label="View on Solscan"
          title="View on Solscan"
          className="inline-flex h-7 w-7 items-center justify-center rounded-md text-[#5C5C66] hover:bg-[#F4F2EE] hover:text-[#7C3AED] transition-colors shrink-0"
        >
          <ExternalLink className="h-3.5 w-3.5" aria-hidden="true" />
        </a>
      )}
    </span>
  );
}

export function InlineAlert({
  tone = 'error',
  title,
  message,
  action,
  onDismiss,
  className,
}: {
  tone?: 'error' | 'warning' | 'info' | 'success';
  title?: string;
  message: string;
  action?: React.ReactNode;
  onDismiss?: () => void;
  className?: string;
}) {
  const toneStyles = {
    error: 'border-red-200 bg-red-50/90 text-red-950',
    warning: 'border-amber-200 bg-amber-50/90 text-amber-950',
    info: 'border-[#DDD6FE] bg-[#EDE9FE]/60 text-[#121214]',
    success: 'border-emerald-200 bg-emerald-50/90 text-emerald-950',
  };

  const Icon =
    tone === 'success' ? CheckCircle2 : tone === 'warning' ? AlertTriangle : AlertCircle;

  return (
    <div
      role={tone === 'error' ? 'alert' : 'status'}
      aria-live="polite"
      className={cn(
        'flex flex-col gap-3 rounded-xl border p-4 text-sm sm:flex-row sm:items-center sm:justify-between',
        toneStyles[tone],
        className,
      )}
    >
      <div className="flex items-start gap-2.5">
        <Icon className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
        <div>
          {title && <p className="font-semibold">{title}</p>}
          <p className={cn(title ? 'mt-0.5 text-xs opacity-90' : 'font-medium')}>{message}</p>
        </div>
      </div>
      {(action || onDismiss) && (
        <div className="flex items-center gap-2 shrink-0">
          {action}
          {onDismiss && (
            <button
              type="button"
              onClick={onDismiss}
              className="rounded-lg px-2.5 py-1.5 text-xs font-medium hover:bg-black/5 transition-colors"
            >
              Dismiss
            </button>
          )}
        </div>
      )}
    </div>
  );
}

export function Skeleton({ className }: { className?: string }) {
  return (
    <div
      aria-hidden="true"
      className={cn('animate-pulse rounded-lg bg-[#EAE7E1]', className)}
    />
  );
}

export function ConfirmModal({
  open,
  title,
  description,
  confirmLabel,
  destructive = true,
  isBusy = false,
  onConfirm,
  onCancel,
}: {
  open: boolean;
  title: string;
  description: string;
  confirmLabel: string;
  destructive?: boolean;
  isBusy?: boolean;
  onConfirm: () => void;
  onCancel: () => void;
}) {
  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !isBusy) onCancel();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [isBusy, onCancel, open]);

  if (!open) return null;

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby="confirm-modal-title"
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/45 p-4 backdrop-blur-[2px]"
    >
      <div className="w-full max-w-md rounded-2xl border border-[#E6E3DE] bg-white p-6 shadow-xl">
        <h2 id="confirm-modal-title" className="font-serif text-xl font-semibold text-[#121214]">
          {title}
        </h2>
        <p className="mt-2 text-sm leading-relaxed text-[#5C5C66]">{description}</p>
        <div className="mt-6 flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
          <button
            type="button"
            disabled={isBusy}
            onClick={onCancel}
            className="min-h-[44px] rounded-xl border border-[#E6E3DE] bg-white px-4 py-2 text-sm font-medium text-[#121214] hover:bg-[#F4F2EE] disabled:opacity-50 transition-colors"
          >
            Keep it
          </button>
          <button
            type="button"
            disabled={isBusy}
            onClick={onConfirm}
            className={cn(
              'inline-flex min-h-[44px] items-center justify-center gap-2 rounded-xl px-4 py-2 text-sm font-medium text-white disabled:opacity-50 transition-colors',
              destructive
                ? 'bg-red-600 hover:bg-red-700'
                : 'bg-[#7C3AED] hover:bg-[#6D28D9]',
            )}
          >
            {isBusy && <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />}
            <span>{confirmLabel}</span>
          </button>
        </div>
      </div>
    </div>
  );
}
