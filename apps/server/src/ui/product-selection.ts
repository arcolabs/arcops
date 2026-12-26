function rememberedProductKey(workspaceId: string): string {
  return `arcops.current-product.${workspaceId}`;
}

export function readRememberedProductId(workspaceId: string): number | null {
  if (!workspaceId || typeof window === 'undefined') return null;
  try {
    const productId = Number(window.localStorage.getItem(rememberedProductKey(workspaceId)));
    return Number.isInteger(productId) && productId > 0 ? productId : null;
  } catch {
    return null;
  }
}

export function rememberProductId(workspaceId: string, productId: number): void {
  if (!workspaceId || typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(rememberedProductKey(workspaceId), String(productId));
  } catch {
    // Browser storage can be unavailable; the inventory-first fallback remains valid.
  }
}

export function resolveCurrentProductId(
  workspaceId: string,
  products: ReadonlyArray<{ id: number }>,
): number | null {
  const rememberedProductId = readRememberedProductId(workspaceId);
  return (
    products.find((product) => product.id === rememberedProductId)?.id ?? products[0]?.id ?? null
  );
}
