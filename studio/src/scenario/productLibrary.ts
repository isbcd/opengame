/**
 * My products: a product added once (photos, name, link, details) is reused by every
 * product studio. Photos are real workspace assets. This module keeps the list in this
 * browser; while the merged-site switch is on, `productStore` keeps a signed-in user's list
 * in the product library API instead and imports the browser list once.
 *
 * The legacy host's hand-off page also loads this module on its own, so it stays free of
 * React, network and account-cache modules.
 */
import { normalizeStudioProduct, STUDIO_PRODUCT_LIMITS, type StudioProduct } from '../../../shared/studio-products';
import {
  HANDOFF_PRODUCTS_STORAGE_KEY,
  IMPORTED_PRODUCTS_MARKER_PREFIX,
  PRIVATE_SCOPE_STORAGE_KEY,
} from '../motion/privateAccountStorage';
import { safeLocalStorage } from '../utils/safeStorage';

export type { StudioProduct, StudioProductImage } from '../../../shared/studio-products';

export const MAX_PRODUCT_IMAGES = STUDIO_PRODUCT_LIMITS.images;
const STORAGE_KEY = 'openmotion.studio.products.v1';

function isProduct(value: unknown): value is StudioProduct {
  const item = value as StudioProduct;
  return Boolean(item && typeof item.id === 'string' && typeof item.name === 'string' && Array.isArray(item.images)
    && item.images.every(image => image && typeof image.assetId === 'string' && typeof image.versionId === 'string'));
}

export function readProducts(): StudioProduct[] {
  try {
    const parsed: unknown = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? '[]');
    return Array.isArray(parsed)
      ? parsed.filter(isProduct).map(item => ({ ...item, url: item.url ?? '', description: item.description ?? '' }))
      : [];
  } catch {
    return [];
  }
}

function writeProducts(products: StudioProduct[]) {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(products));
  } catch {
    // Private windows can refuse storage; the product still works for this session.
  }
}

/** Adds or replaces a product and returns the list, newest first. */
export function saveProduct(product: StudioProduct): StudioProduct[] {
  const next = [product, ...readProducts().filter(item => item.id !== product.id)];
  writeProducts(next);
  return next;
}

export function removeProduct(id: string): StudioProduct[] {
  const next = readProducts().filter(item => item.id !== id);
  writeProducts(next);
  return next;
}

/** Brief fields a product fills, for the studios that ask for one. */
export function productBrief(product: StudioProduct, fieldIds: ReadonlySet<string>): Record<string, string> {
  const brief: Record<string, string> = {};
  if (fieldIds.has('productName')) brief.productName = product.name;
  // Write empty values too, so switching products never keeps the previous product's details or link.
  if (fieldIds.has('productDescription')) brief.productDescription = product.description;
  if (fieldIds.has('pageUrl')) brief.pageUrl = product.url;
  return brief;
}

export const studioUsesProduct = (fieldIds: ReadonlySet<string>) => fieldIds.has('productName');

// --- Moving the browser list into the product library -------------------------------------------------------------

/** A product carried from the legacy host, with the user id of the account it belongs to. */
export type HandoffProduct = StudioProduct & { owner: string };

/** The user id part of a `userId:workspaceId` account scope. */
const scopeUserId = (scope: string) => scope.split(':', 1)[0] ?? '';

const importedMarkerKey = (scope: string) => `${IMPORTED_PRODUCTS_MARKER_PREFIX}${scope}`;

function readStoredList(key: string): unknown[] {
  try {
    const parsed: unknown = JSON.parse(safeLocalStorage()?.getItem(key) ?? '[]');
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    // fail-open: a damaged entry is treated as an empty list; the server copy is unaffected.
    return [];
  }
}

function writeStoredList(key: string, items: readonly unknown[]): void {
  try {
    if (items.length) safeLocalStorage()?.setItem(key, JSON.stringify(items));
    else safeLocalStorage()?.removeItem(key);
  } catch {
    // fail-open: storage can be full or refused; the import is keyed by product id and simply runs again.
  }
}

function normalizeHandoffProduct(value: unknown): HandoffProduct | null {
  const owner = (value as { owner?: unknown } | null)?.owner;
  if (typeof owner !== 'string' || !owner || owner.length > 128) return null;
  const product = normalizeStudioProduct(value);
  return product ? { ...product, owner } : null;
}

/**
 * Legacy host hand-off page: the signed-in account's browser-kept products, newest first, for the `products` field
 * of `#og_carry`. Empty for guests and once the list was imported into the product library (the server has it then).
 */
export function collectHandoffProducts(): HandoffProduct[] {
  const scope = safeLocalStorage()?.getItem(PRIVATE_SCOPE_STORAGE_KEY)?.trim();
  const owner = scope ? scopeUserId(scope) : '';
  if (!scope || !owner || isProductListImported(scope)) return [];
  return readStoredList(STORAGE_KEY)
    .map(item => normalizeStudioProduct(item))
    .filter((item): item is StudioProduct => item !== null)
    .sort((a, b) => b.createdAt - a.createdAt)
    .map(item => ({ ...item, owner }));
}

/**
 * Merged host, before any route renders: keeps the carried `products` until the product library imports them for
 * the same account. Invalid entries are dropped and a product already waiting keeps its copy. Returns how many
 * products are waiting.
 */
export function restoreHandoffProducts(value: unknown): number {
  const waiting = readHandoffProducts();
  if (!Array.isArray(value)) return waiting.length;
  const known = new Set(waiting.map(item => `${item.owner}/${item.id}`));
  for (const item of value) {
    const product = normalizeHandoffProduct(item);
    if (!product || known.has(`${product.owner}/${product.id}`)) continue;
    known.add(`${product.owner}/${product.id}`);
    waiting.push(product);
  }
  writeStoredList(HANDOFF_PRODUCTS_STORAGE_KEY, waiting);
  return waiting.length;
}

function readHandoffProducts(): HandoffProduct[] {
  return readStoredList(HANDOFF_PRODUCTS_STORAGE_KEY)
    .map(normalizeHandoffProduct)
    .filter((item): item is HandoffProduct => item !== null);
}

const isProductListImported = (scope: string) => Boolean(safeLocalStorage()?.getItem(importedMarkerKey(scope)));

/**
 * Products of the account `scope` still to be imported: carried ones of the same user, then the browser list unless
 * it was imported before. Deduplicated by id; the server keeps its own copy of a product it already has.
 */
export function productsToImport(scope: string): StudioProduct[] {
  const owner = scopeUserId(scope);
  const carried = readHandoffProducts()
    .filter(item => item.owner === owner)
    .map(({ owner: _owner, ...product }) => product);
  const local = isProductListImported(scope) ? [] : readProducts().map(item => normalizeStudioProduct(item)).filter((item): item is StudioProduct => item !== null);
  return [...new Map([...local, ...carried].map(item => [item.id, item])).values()];
}

/** After a successful import: mark the browser list as imported (it is kept, never deleted) and drop carried copies. */
export function markProductsImported(scope: string): void {
  try {
    safeLocalStorage()?.setItem(importedMarkerKey(scope), String(Date.now()));
  } catch {
    // fail-open: without the marker the next import repeats; it is keyed by product id and changes nothing.
  }
  const owner = scopeUserId(scope);
  writeStoredList(HANDOFF_PRODUCTS_STORAGE_KEY, readHandoffProducts().filter(item => item.owner !== owner));
}
