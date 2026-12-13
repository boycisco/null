# null

**Merchants price locally. Customers pay with crypto. Merchants receive USDC.**

null is a non-custodial checkout for merchants who price in local currencies and want to receive USDC directly on Solana.

A merchant creates a fiat-denominated invoice and shares a payment link. The customer pays with USDC or a supported Solana token. The merchant receives the USDC settlement amount in their verified wallet.

## How it works

1. **Create an invoice.** The merchant sets a price in a supported fiat currency.
2. **Set the settlement amount.** CoinGecko market data is used to calculate the USDC settlement target when the invoice is created.
3. **Choose a payment asset.** The customer selects USDC or a supported Solana token.
4. **Get a payment quote.** Direct USDC payments use the invoice's existing settlement amount. Other supported tokens are quoted through Jupiter ExactOut.
5. **Authorize payment.** The customer reviews and signs the transaction with a connected Solana wallet.
6. **Verify settlement.** The backend checks the on-chain transaction against the invoice.
7. **Receive USDC.** The merchant receives the settlement directly in their verified wallet.

## Technology

- **Backend:** Node.js, TypeScript, Fastify, Drizzle ORM, PostgreSQL, Pino
- **Frontend:** Next.js, React, Tailwind CSS, Solana Wallet Adapter
- **Solana:** Solana web3 libraries, SPL Token, Jupiter Swap API
- **Market data:** CoinGecko API
- **Testing:** Vitest
- **Package manager:** pnpm

## CoinGecko integration

CoinGecko provides the market data used to calculate the USDC settlement target when a merchant creates an invoice from a fiat-denominated price.

At checkout:

- **Direct USDC payments** do not require another CoinGecko lookup. The invoice already contains its USDC settlement target.
- **Non-USDC payments** use Jupiter ExactOut to quote the amount of the selected token needed to produce the required USDC settlement amount.

CoinGecko provides market data. It does not execute swaps, authorize transactions, or settle payments.

**Data by CoinGecko API:** [coingecko.com/en/api](https://www.coingecko.com/en/api)

## Solana integration

null uses Solana for wallet authorization, payment transactions, and settlement verification.

- **Wallet connection and signing:** Customers connect compatible wallets, such as Phantom, Solflare, or Backpack.
- **Direct USDC payments:** A Solana transaction transfers USDC from the customer's token account to the merchant's verified settlement token account.
- **Token swaps:** Jupiter ExactOut is used for supported non-USDC payment assets, with the required USDC output specified by the invoice.
- **On-chain verification:** The backend checks the submitted transaction against the expected destination, token mint, and settlement amount.
- **Direct settlement:** Payments are sent to the merchant's verified wallet. null does not route customer funds through a null-controlled custodial wallet.

## Getting started

### Requirements

- Node.js
- pnpm
- PostgreSQL
- A Solana RPC endpoint
- A CoinGecko API key

### Setup

Clone the repository and install its dependencies:

```bash
git clone https://github.com/<owner>/<repository>.git
cd null
pnpm install
```

Create your local environment file from the example:

```bash
cp .env.example .env
```

Configure the required database, Solana RPC, and CoinGecko settings. Do not commit `.env` or put server-side secrets in frontend variables.

Run the database migrations and start the backend using the scripts defined in the root `package.json`.

The frontend is located in `app/web`. Install its dependencies, configure its local environment file, and start it using the scripts defined in `app/web/package.json`.

See `.env.example` for the configuration variable names and descriptions.

> Setup commands and required environment variables should be kept in sync with the repository's package scripts and `.env.example`.

## Hackathon development

null was developed during the **Superteam × CoinGecko Long Tail hackathon**, which began on 1 December 2026. Development of this project began on 4 December 2026.

The hackathon work includes the merchant checkout backend, invoice and payment lifecycle, customer-facing checkout, CoinGecko market-data integration, Jupiter swap quoting, Solana transaction handling, and on-chain payment verification.

The project includes automated backend and frontend tests. Mainnet payment verification should be considered complete only for the payment paths that have been successfully tested and independently confirmed on-chain.

## License

null is licensed under the **PolyForm Noncommercial License 1.0.0**.

You may use, modify, and distribute the software for permitted noncommercial purposes under the terms of the license.

Commercial use requires a separate written commercial license from the copyright holder.

For commercial licensing inquiries, contact the copyright holder through [GitHub](https://github.com/boycisco).

See [LICENSE](LICENSE) for the complete terms.