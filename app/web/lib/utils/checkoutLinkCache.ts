const createdLinks = new Map<string, string>();

export function rememberCheckoutUrl(invoiceId: string, checkoutUrl: string) {
  createdLinks.set(invoiceId, checkoutUrl);
}

export function getRememberedCheckoutUrl(invoiceId: string): string | null {
  return createdLinks.get(invoiceId) ?? null;
}

export function clearRememberedCheckoutUrls() {
  createdLinks.clear();
}
