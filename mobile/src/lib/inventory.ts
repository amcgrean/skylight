// Pantry, fridge and freezer inventory: row types and pure helpers.
// The tables are in supabase/migrations/20261206000000_inventory.sql; docs/inventory.md explains them.

import { addDays, dayKey, fromKey, startOfDay } from './day';
import type { UUID } from './types';

export type Area = 'pantry' | 'fridge' | 'freezer';
export type ItemStatus = 'in_stock' | 'low' | 'out';
export type Confidence = 'high' | 'medium' | 'low';
export type ScanStatus = 'open' | 'uploaded' | 'processing' | 'reviewed';

export type InvLocation = {
  id: UUID;
  household_id: UUID;
  area: Area;
  zone: string;
  sort: number;
  /** Floor-plan cell, "row / col / row-end / col-end" (pantry only). */
  grid_area: string | null;
};

export type InvItem = {
  id: UUID;
  household_id: UUID;
  name: string;
  brand: string | null;
  category: string | null;
  upc: string | null;
  off_code: string | null;
  photo_url: string | null;
  photo_credit: string | null;
  location_id: UUID | null;
  shelf_order: number;
  qty: number;
  unit: string | null;
  status: ItemStatus;
  confidence: Confidence;
  made_on: string | null;
  opened_on: string | null;
  expires_on: string | null;
  notes: string | null;
  last_seen_at: string | null;
  updated_at: string;
};

export type ScanSession = {
  id: UUID;
  household_id: UUID;
  area: Area;
  status: ScanStatus;
  created_at: string;
  finalized_at: string | null;
  updated_at: string;
};

export type ScanZone = {
  location_id: UUID;
  zone: string;
  sort: number;
  photos: { id: UUID; storage_path: string; uploaded: boolean }[];
};

export type StartedScan = { session: ScanSession; resumed: boolean; zones: ScanZone[] };

export type Connection = { grant_id: UUID; client_name: string | null; connected_at: string; last_used_at: string | null };

/** The fields a new item or an edit can carry (inv_upsert_items reads only the keys present). */
export type ItemPatch = Partial<Omit<InvItem, 'household_id' | 'updated_at'>> & { zone?: string; area?: Area };

/** The Claude connector's address, shown with a link code in Settings. Not a secret. */
export const CONNECTOR_URL = process.env.EXPO_PUBLIC_INVENTORY_CONNECTOR_URL ?? 'https://skylight-mauve.vercel.app/mcp';

export const AREA_LABEL: Record<Area, string> = { pantry: 'Pantry', fridge: 'Fridge', freezer: 'Freezer' };

/** The fridge tab shows the freezer too. */
export const inTab = (tab: 'pantry' | 'fridge', area: Area) => (tab === 'pantry' ? area === 'pantry' : area !== 'pantry');

// MARK: - Use-by dates (same rule as the inv_use_soon view)

const LEFTOVER_DAYS = 4;
const FROZEN_LEFTOVER_DAYS = 90;
const OPENED_FRIDGE_DAYS = 7;

/**
 * The day something should be eaten by: its expiration date, or 4 days after it was
 * made (90 frozen), or 7 days after it was opened in the fridge, whichever is first.
 */
export function eatByDate(item: Pick<InvItem, 'expires_on' | 'made_on' | 'opened_on'>, area: Area | undefined): string | null {
  const dates: string[] = [];
  if (item.expires_on) dates.push(item.expires_on);
  if (item.made_on && area && area !== 'pantry') {
    dates.push(dayKey(addDays(area === 'freezer' ? FROZEN_LEFTOVER_DAYS : LEFTOVER_DAYS, fromKey(item.made_on))));
  }
  if (item.opened_on && area === 'fridge') dates.push(dayKey(addDays(OPENED_FRIDGE_DAYS, fromKey(item.opened_on))));
  return dates.length ? dates.sort()[0] : null;
}

/** Whole days from today until `key` (negative when past). */
export function daysUntil(key: string, today = new Date()): number {
  return Math.round((fromKey(key).getTime() - startOfDay(today).getTime()) / 86_400_000);
}

export function daysLeftLabel(days: number): string {
  if (days < -1) return `${-days} days past`;
  if (days === -1) return 'Yesterday';
  if (days === 0) return 'Today';
  if (days === 1) return 'Tomorrow';
  return `${days} days`;
}

// MARK: - Floor plan

export type GridCell = { row: number; col: number; rowEnd: number; colEnd: number };

/** "1 / 3 / 2 / 8" -> { row: 1, col: 3, rowEnd: 2, colEnd: 8 }; null when missing or malformed. */
export function parseGridArea(value: string | null): GridCell | null {
  if (!value) return null;
  const n = value.split('/').map((p) => Number(p.trim()));
  if (n.length !== 4 || n.some((x) => !Number.isInteger(x) || x < 1)) return null;
  const [row, col, rowEnd, colEnd] = n;
  return rowEnd > row && colEnd > col ? { row, col, rowEnd, colEnd } : null;
}

// MARK: - Display

export function qtyLabel(item: Pick<InvItem, 'qty' | 'unit'>): string {
  const q = Number(item.qty);
  const n = Number.isInteger(q) ? String(q) : q.toFixed(2).replace(/0+$/, '').replace(/\.$/, '');
  return item.unit ? `${n} ${item.unit}` : n;
}

/** Items in shelf order (left to right), then by name. */
export function shelfSort(a: InvItem, b: InvItem): number {
  return a.shelf_order - b.shelf_order || a.name.localeCompare(b.name);
}

export function displayName(item: Pick<InvItem, 'name' | 'brand'>): string {
  const brand = item.brand?.trim();
  return brand && !item.name.toLowerCase().includes(brand.toLowerCase()) ? `${brand} ${item.name}` : item.name;
}

/** Plain-text shopping list, in walking order, for copy and share. */
export function shoppingText(items: InvItem[], zoneOf: (id: UUID | null) => InvLocation | undefined): string {
  const lines = items.map((i) => {
    const z = zoneOf(i.location_id);
    const tag = i.status === 'out' ? '' : ' (low)';
    return `- ${displayName(i)}${tag}${z ? `  [${AREA_LABEL[z.area]}: ${z.zone}]` : ''}`;
  });
  return ['Shopping list', ...lines].join('\n');
}

/** Lowercased words in name, brand and category, for search. */
export function matches(item: InvItem, query: string): boolean {
  const hay = `${item.name} ${item.brand ?? ''} ${item.category ?? ''} ${item.notes ?? ''}`.toLowerCase();
  return query.toLowerCase().split(/\s+/).filter(Boolean).every((w) => hay.includes(w));
}
