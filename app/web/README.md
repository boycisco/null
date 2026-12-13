# null — Production Frontend

Global, non-custodial Solana checkout infrastructure.

> Merchants price locally. Customers pay with crypto. Merchants receive USDC.

## Overview

This is the standalone production Next.js 15 (App Router) frontend for **null**. It connects directly to the documented null HTTP backend (`NEXT_PUBLIC_API_BASE_URL`) and Solana wallet extensions via `@solana/wallet-adapter-react`.

### Core Capabilities

- **Merchant Onboarding & Auth**: Ed25519 wallet challenge/verify authentication (`POST /auth/challenge`, `POST /auth/verify`, `POST /auth/logout`) with 30-day `sessionStorage` tokens and distinct `ACCOUNT_INACTIVE` vs `SESSION_EXPIRED` handling.
- **Merchant Profiles & Settlement Wallets**: Profile creation/updates, default currency selection, settlement wallet attachment with USDC Associated Token Account (`usdcAtaStatus`) inspection, and merchant activation.
- **Invoices**: Dynamic currency selection (`GET /currencies`), BigInt-exact minor-unit input parsing, `Idempotency-Key` invoice creation (`POST /invoices`), one-time checkout URL copy banner, status filtering (`?status=`), pagination, detail view, and cancellation.
- **Public Customer Checkout (`/pay/[token]`)**: Anonymous checkout with hero fiat display, outstanding USDC balance, direct USDC and Jupiter swap token paths, 60s quote countdown with `aria-live` announcements, explicit quote confirmation gate, v0 `VersionedTransaction` signing, non-optimistic polling (`submitted` / `confirming` / `pending_reconciliation`), and terminal states (`succeeded`, `underpaid`, `failed`, `expired`).
- **Settlements & Two-Signature Refunds**: Verified settlement history, refundable balance computation (`GET /settlements/:id/refundable`), refund creation, off-chain authorization signature (`GET /refunds/:id/message` + `POST /refunds/:id/authorize`), on-chain transaction prepare/sign/submit, polling, and cancellation.
- **PWA Support**: Web App Manifest (`app/manifest.ts`), icons (`public/icons/*`, `public/apple-touch-icon.png`, `public/icon.svg`), `/offline` fallback route, online/offline indicator blocking financial actions offline, and auditable `public/sw.js` that strictly bypasses API/financial routes.

## Environment Variables

Copy `.env.example` to `.env.local` and configure:

```dotenv
NEXT_PUBLIC_API_BASE_URL="http://localhost:4000"
NEXT_PUBLIC_SOLANA_CLUSTER="devnet"
NEXT_PUBLIC_SOLANA_RPC_URL="https://api.devnet.solana.com"
NEXT_PUBLIC_APP_NAME="null"
NEXT_PUBLIC_APP_URL="http://localhost:3000"
```

- `NEXT_PUBLIC_SOLANA_CLUSTER` (`mainnet-beta` or `devnet`) **must** match the backend's `SOLANA_CLUSTER`.
- Backend secrets (`DATABASE_URL`, `COINGECKO_API_KEY`, `SOLANA_RPC_URL`, etc.) must **never** be added to frontend env files.

## Running Locally

```bash
npm install
npm run dev
```

Open [http://localhost:3000](http://localhost:3000). Ensure the null backend is running at `NEXT_PUBLIC_API_BASE_URL` with `CORS_ORIGIN` permitting `http://localhost:3000`.

## Quality Checks & Build

```bash
npm run typecheck   # TypeScript check (tsc --noEmit)
npm run lint        # ESLint
npm test            # Vitest unit tests
npm run build       # Production Next.js build
npm start           # Start production server
```
