import type { MetadataRoute } from 'next';
import { ENV } from '@/lib/config/env';

export default function manifest(): MetadataRoute.Manifest {
  return {
    id: '/',
    name: ENV.appName,
    short_name: 'null',
    description: 'Global, non-custodial Solana checkout infrastructure.',
    start_url: '/',
    scope: '/',
    display: 'standalone',
    orientation: 'portrait-primary',
    background_color: '#FAF9F7',
    theme_color: '#121214',
    icons: [
      {
        src: '/icons/icon-192.png',
        sizes: '192x192',
        type: 'image/png',
        purpose: 'any',
      },
      {
        src: '/icons/icon-512.png',
        sizes: '512x512',
        type: 'image/png',
        purpose: 'any',
      },
      {
        src: '/icons/icon-maskable-512.png',
        sizes: '512x512',
        type: 'image/png',
        purpose: 'maskable',
      },
    ],
  };
}
