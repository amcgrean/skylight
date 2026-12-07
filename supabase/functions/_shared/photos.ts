// Helpers for copying Open*Facts product photos into the inventory-photos bucket.

const OPEN_FACTS_IMAGE_HOSTS = [
  "images.openfoodfacts.org",
  "static.openfoodfacts.org",
  "images.openproductsfacts.org",
  "images.openpetfoodfacts.org",
  "images.openbeautyfacts.org",
];

const MAX_BYTES = 2 * 1024 * 1024; // matches the bucket's file size limit

/** True for a photo still hosted by an Open*Facts database (not yet copied). */
export function isOpenFactsImage(url: string | null | undefined): boolean {
  if (!url) return false;
  try {
    const u = new URL(url);
    return u.protocol === "https:" && OPEN_FACTS_IMAGE_HOSTS.includes(u.hostname);
  } catch {
    return false;
  }
}

/** Where an item's copy lives: one file per product code, shared by items with that code. */
export function photoPath(householdId: string, item: { id: string; off_code?: string | null; upc?: string | null }): string {
  const code = (item.off_code ?? item.upc ?? "").replace(/\D/g, "");
  return `${householdId}/off/${code || item.id}.jpg`;
}

export type Fetched = { ok: true; bytes: Uint8Array; type: string } | { ok: false; reason: string };

/** Downloads an image, refusing anything that isn't a reasonably sized JPEG, PNG or WebP. */
export async function fetchImage(url: string, userAgent: string): Promise<Fetched> {
  try {
    const res = await fetch(url, { headers: { "User-Agent": userAgent }, signal: AbortSignal.timeout(10000) });
    if (!res.ok) return { ok: false, reason: `HTTP ${res.status}` };
    const type = (res.headers.get("content-type") ?? "").split(";")[0].trim();
    if (!["image/jpeg", "image/png", "image/webp"].includes(type)) return { ok: false, reason: `not an image (${type})` };
    const bytes = new Uint8Array(await res.arrayBuffer());
    if (bytes.length > MAX_BYTES) return { ok: false, reason: "larger than 2 MB" };
    return { ok: true, bytes, type };
  } catch (e) {
    return { ok: false, reason: e instanceof Error ? e.message : String(e) };
  }
}

/** The role claim of a bearer JWT, without verifying it (the platform already did). */
export function jwtRole(authorization: string): string | null {
  const token = authorization.replace(/^Bearer\s+/i, "");
  const part = token.split(".")[1];
  if (!part) return null;
  try {
    const padded = part.replace(/-/g, "+").replace(/_/g, "/").padEnd(Math.ceil(part.length / 4) * 4, "=");
    const role = JSON.parse(atob(padded)).role;
    return typeof role === "string" ? role : null;
  } catch {
    return null;
  }
}
