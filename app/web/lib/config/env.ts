import { clusterApiUrl } from '@solana/web3.js';

export type SolanaCluster = 'mainnet-beta' | 'devnet';

function resolveCluster(raw: string | undefined): SolanaCluster {
  if (raw === 'mainnet-beta' || raw === 'devnet') {
    return raw;
  }
  return 'devnet';
}

const rawApiBase = process.env.NEXT_PUBLIC_API_BASE_URL?.trim();
const rawCluster = process.env.NEXT_PUBLIC_SOLANA_CLUSTER?.trim();
const rawRpcUrl = process.env.NEXT_PUBLIC_SOLANA_RPC_URL?.trim();
const rawAppName = process.env.NEXT_PUBLIC_APP_NAME?.trim();
const rawAppUrl = process.env.NEXT_PUBLIC_APP_URL?.trim();

export const ENV = {
  apiBaseUrl: rawApiBase && rawApiBase.length > 0 ? rawApiBase.replace(/\/+$/, '') : 'http://localhost:4000',
  hasExplicitApiBaseUrl: Boolean(rawApiBase && rawApiBase.length > 0),
  solanaCluster: resolveCluster(rawCluster),
  solanaRpcUrl:
    rawRpcUrl && rawRpcUrl.length > 0
      ? rawRpcUrl
      : clusterApiUrl(resolveCluster(rawCluster)),
  appName: rawAppName && rawAppName.length > 0 ? rawAppName : 'null',
  appUrl: rawAppUrl && rawAppUrl.length > 0 ? rawAppUrl.replace(/\/+$/, '') : 'http://localhost:3000',
} as const;

export function getClusterLabel(cluster: SolanaCluster = ENV.solanaCluster): 'mainnet' | 'devnet' {
  return cluster === 'mainnet-beta' ? 'mainnet' : 'devnet';
}

export function getSolscanTxUrl(signature: string, cluster: SolanaCluster = ENV.solanaCluster): string {
  const base = `https://solscan.io/tx/${encodeURIComponent(signature)}`;
  return cluster === 'devnet' ? `${base}?cluster=devnet` : base;
}

export function getSolscanAddressUrl(address: string, cluster: SolanaCluster = ENV.solanaCluster): string {
  const base = `https://solscan.io/account/${encodeURIComponent(address)}`;
  return cluster === 'devnet' ? `${base}?cluster=devnet` : base;
}
