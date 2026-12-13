import type { Metadata, Viewport } from 'next';
import { Fraunces, JetBrains_Mono, Plus_Jakarta_Sans } from 'next/font/google';
import './globals.css';
import { SolanaWalletProvider } from '@/components/providers/SolanaWalletProvider';
import { AuthProvider } from '@/lib/auth/AuthContext';
import { ErrorBoundary } from '@/components/providers/ErrorBoundary';
import { PWALifecycleManager } from '@/components/pwa/PWAShell';
import { ENV } from '@/lib/config/env';

const fraunces = Fraunces({
  subsets: ['latin'],
  variable: '--font-fraunces',
  display: 'swap',
});

const plusJakarta = Plus_Jakarta_Sans({
  subsets: ['latin'],
  variable: '--font-plus-jakarta',
  display: 'swap',
});

const jetbrainsMono = JetBrains_Mono({
  subsets: ['latin'],
  variable: '--font-jetbrains-mono',
  display: 'swap',
});

export const viewport: Viewport = {
  themeColor: '#121214',
  width: 'device-width',
  initialScale: 1,
};

export const metadata: Metadata = {
  title: 'null',
  description:
    'Global, non-custodial Solana checkout infrastructure. Merchants price locally, customers pay with crypto, and merchants receive USDC.',
  openGraph: {
    title: 'null',
    description:
      'Merchants price locally. Customers pay with crypto. Merchants receive USDC.',
    type: 'website',
    url: ENV.appUrl,
  },
  twitter: {
    card: 'summary_large_image',
    title: 'null',
    description:
      'Merchants price locally. Customers pay with crypto. Merchants receive USDC.',
  },
  appleWebApp: {
    capable: true,
    statusBarStyle: 'default',
    title: 'null',
  },
  icons: {
    icon: [
      { url: '/icon.svg', type: 'image/svg+xml' },
      { url: '/icons/icon-192.png', sizes: '192x192', type: 'image/png' },
    ],
    apple: '/apple-touch-icon.png',
  },
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html
      lang="en"
      className={`${fraunces.variable} ${plusJakarta.variable} ${jetbrainsMono.variable}`}
    >
      <body suppressHydrationWarning className="min-h-screen bg-[#FAF9F7] text-[#121214] antialiased">
        <ErrorBoundary>
          <SolanaWalletProvider>
            <AuthProvider>
              <PWALifecycleManager />
              {children}
            </AuthProvider>
          </SolanaWalletProvider>
        </ErrorBoundary>
      </body>
    </html>
  );
}
