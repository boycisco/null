import type { NextConfig } from 'next';

const nextConfig: NextConfig = {
  reactStrictMode: true,
  // Removed the dev-tools "N" badge in the bottom-left corner. It appears
  // only in development but visually distracts from the premium aesthetic.
  devIndicators: false,
  eslint: {
    // Lint is a separate gate (`pnpm lint` / `npx eslint .`).
    ignoreDuringBuilds: true,
  },
  typescript: {
    ignoreBuildErrors: false,
  },
  outputFileTracingRoot: process.cwd(),
};

export default nextConfig;