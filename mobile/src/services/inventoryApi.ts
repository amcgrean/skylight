import type { SupabaseClient } from '@supabase/supabase-js';
import { randomUUID } from 'expo-crypto';
import { FileSystemSessionType, FileSystemUploadType, uploadAsync } from 'expo-file-system/legacy';

import { addDays, dayKey, startOfDay } from '../lib/day';
import type {
  Area,
  Connection,
  InvItem,
  InvLocation,
  ItemPatch,
  ItemStatus,
  ScanSession,
  StartedScan,
} from '../lib/inventory';
import { supabase } from '../lib/supabase';
import { errorMessage, type UUID } from '../lib/types';
import { DEMO_ITEMS, DEMO_ZONES } from './inventoryDemoData';

export type InventoryData = { locations: InvLocation[]; items: InvItem[]; scans: ScanSession[] };

/** One shelf photo waiting to upload. Kept on the phone until it is safely in storage. */
export type ScanJob = {
  localId: string;
  householdId: UUID;
  sessionId: UUID;
  locationId: UUID;
  fileUri: string;
  width: number;
  height: number;
  takenAt: string;
  /** Set once the server has reserved a row and a path for it. */
  photoId?: UUID;
  path?: string;
  attempts: number;
  nextTryAt: number;
  error?: string;
};

export type FinalizeResult = { status: ScanSession['status']; photos: number; missing: UUID[] };

/**
 * Inventory data access. The live version calls the database functions from
 * supabase/migrations/20261207000000_inventory_api.sql as the signed-in member, so
 * row-level security keeps it to their household and every change is logged.
 */
export interface InventoryApi {
  readonly isDemo: boolean;
  load(household: UUID): Promise<InventoryData>;
  upsert(household: UUID, items: ItemPatch[]): Promise<InvItem[]>;
  adjust(itemId: UUID, delta: number): Promise<InvItem>;
  setStatus(itemId: UUID, status: ItemStatus): Promise<InvItem>;
  remove(itemId: UUID): Promise<void>;
  findByBarcode(household: UUID, code: string): Promise<InvItem | null>;
  barcodeAdd(household: UUID, upc: string, item: ItemPatch, qty: number): Promise<InvItem>;
  barcodeUse(household: UUID, upc: string, qty: number): Promise<InvItem | null>;
  /** Copies Open Food Facts photos into the family's bucket (the inventory-photos function). */
  copyPhotos(household: UUID, itemIds: UUID[]): Promise<void>;
  startScan(household: UUID, area: Area): Promise<StartedScan>;
  /** Reserves a photo row and its storage path. Returns the job with both filled in. */
  reserveScanPhoto(job: ScanJob): Promise<ScanJob>;
  /** Uploads a reserved photo (safe to repeat). */
  uploadScanPhoto(job: ScanJob): Promise<void>;
  /** Drops a reserved photo that will never be uploaded. */
  deleteScanPhoto(photoId: UUID): Promise<void>;
  finalizeScan(sessionId: UUID): Promise<FinalizeResult>;
  createLinkCode(household: UUID): Promise<string>;
  listConnections(household: UUID): Promise<Connection[]>;
  revokeConnection(household: UUID, grantId: UUID | null): Promise<number>;
  subscribe(household: UUID, onChange: () => void): () => void;
}

function must<T>(res: { data: T | null; error: unknown }): T {
  if (res.error) throw new Error(errorMessage(res.error));
  return res.data as T;
}

const ITEM_COLUMNS =
  'id, household_id, name, brand, category, upc, off_code, photo_url, photo_credit, location_id, shelf_order, qty, unit, status, confidence, made_on, opened_on, expires_on, notes, last_seen_at, updated_at';

const normalize = (row: InvItem): InvItem => ({ ...row, qty: Number(row.qty) });

export class SupabaseInventoryApi implements InventoryApi {
  readonly isDemo = false;
  constructor(private readonly client: SupabaseClient) {}

  async load(household: UUID): Promise<InventoryData> {
    const [locations, items, scans] = await Promise.all([
      this.client.from('inv_locations').select('id, household_id, area, zone, sort, grid_area').eq('household_id', household).order('sort'),
      this.client.from('inv_items').select(ITEM_COLUMNS).eq('household_id', household),
      this.client.from('inv_scan_sessions').select('id, household_id, area, status, created_at, finalized_at, updated_at')
        .eq('household_id', household).order('created_at', { ascending: false }).limit(10),
    ]);
    return {
      locations: must(locations) as InvLocation[],
      items: (must(items) as InvItem[]).map(normalize),
      scans: must(scans) as ScanSession[],
    };
  }

  async upsert(household: UUID, items: ItemPatch[]): Promise<InvItem[]> {
    const rows = must(await this.client.rpc('inv_upsert_items', { p_household: household, p_items: items, p_source: 'manual' }));
    return (rows as InvItem[]).map(normalize);
  }

  async adjust(itemId: UUID, delta: number): Promise<InvItem> {
    return normalize(must(await this.client.rpc('inv_adjust_qty', { p_item: itemId, p_delta: delta, p_source: 'manual' })) as InvItem);
  }

  async setStatus(itemId: UUID, status: ItemStatus): Promise<InvItem> {
    return normalize(must(await this.client.rpc('inv_set_status', { p_item: itemId, p_status: status, p_source: 'manual' })) as InvItem);
  }

  async remove(itemId: UUID): Promise<void> {
    must(await this.client.from('inv_items').delete().eq('id', itemId));
  }

  async findByBarcode(household: UUID, code: string): Promise<InvItem | null> {
    const rows = must(await this.client.rpc('inv_find_by_barcode', { p_household: household, p_code: code })) as InvItem[];
    return rows[0] ? normalize(rows[0]) : null;
  }

  async barcodeAdd(household: UUID, upc: string, item: ItemPatch, qty: number): Promise<InvItem> {
    return normalize(must(await this.client.rpc('inv_barcode_add', { p_household: household, p_upc: upc, p_item: item, p_qty: qty })) as InvItem);
  }

  async barcodeUse(household: UUID, upc: string, qty: number): Promise<InvItem | null> {
    const row = must(await this.client.rpc('inv_barcode_use', { p_household: household, p_upc: upc, p_qty: qty })) as InvItem | null;
    return row?.id ? normalize(row) : null;
  }

  async copyPhotos(household: UUID, itemIds: UUID[]): Promise<void> {
    const { error } = await this.client.functions.invoke('inventory-photos', {
      body: { household_id: household, item_ids: itemIds, source: 'barcode' },
    });
    if (error) throw error;
  }

  async startScan(household: UUID, area: Area): Promise<StartedScan> {
    return must(await this.client.rpc('inv_start_scan', { p_household: household, p_area: area })) as StartedScan;
  }

  async reserveScanPhoto(job: ScanJob): Promise<ScanJob> {
    const row = must(await this.client.rpc('inv_add_scan_photo', {
      p_session: job.sessionId, p_location: job.locationId, p_width: job.width, p_height: job.height, p_taken_at: job.takenAt,
    })) as { id: UUID; storage_path: string };
    return { ...job, photoId: row.id, path: row.storage_path };
  }

  async uploadScanPhoto(job: ScanJob): Promise<void> {
    if (!job.path) throw new Error('Photo not reserved yet');
    const signed = must(await this.client.storage.from('inventory-scans').createSignedUploadUrl(job.path, { upsert: true }));
    // A background upload keeps going if the phone locks or the app is switched away.
    const res = await uploadAsync(signed.signedUrl, job.fileUri, {
      httpMethod: 'PUT',
      uploadType: FileSystemUploadType.BINARY_CONTENT,
      sessionType: FileSystemSessionType.BACKGROUND,
      headers: { 'content-type': 'image/jpeg', 'x-upsert': 'true' },
    });
    if (res.status < 200 || res.status >= 300) throw new Error(`Upload failed (${res.status}): ${res.body.slice(0, 120)}`);
  }

  async deleteScanPhoto(photoId: UUID): Promise<void> {
    must(await this.client.from('inv_scan_photos').delete().eq('id', photoId));
  }

  async finalizeScan(sessionId: UUID): Promise<FinalizeResult> {
    return must(await this.client.rpc('inv_finalize_scan', { p_session: sessionId })) as FinalizeResult;
  }

  async createLinkCode(household: UUID): Promise<string> {
    return must(await this.client.rpc('inv_create_link_code', { p_household: household })) as string;
  }

  async listConnections(household: UUID): Promise<Connection[]> {
    return must(await this.client.rpc('inv_list_connections', { p_household: household })) as Connection[];
  }

  async revokeConnection(household: UUID, grantId: UUID | null): Promise<number> {
    return must(await this.client.rpc('inv_revoke_connection', { p_household: household, p_grant: grantId })) as number;
  }

  subscribe(household: UUID, onChange: () => void): () => void {
    const filter = `household_id=eq.${household}`;
    const channel = this.client
      .channel(`inventory-${household}`)
      .on('postgres_changes', { event: '*', schema: 'public', table: 'inv_items', filter }, onChange)
      .on('postgres_changes', { event: '*', schema: 'public', table: 'inv_scan_sessions', filter }, onChange)
      .on('postgres_changes', { event: '*', schema: 'public', table: 'inv_locations', filter }, onChange)
      .subscribe();
    return () => {
      void this.client.removeChannel(channel);
    };
  }
}

// MARK: - Demo

const daysFromToday = (n: number) => dayKey(addDays(n, startOfDay(new Date())));

/** Sample inventory kept in memory, for Demo mode and the simulator. */
export class DemoInventoryApi implements InventoryApi {
  readonly isDemo = true;
  private locations: InvLocation[] = [];
  private items: InvItem[] = [];
  private scans: ScanSession[] = [];
  private seeded: UUID | null = null;
  private listeners = new Set<() => void>();

  private seed(household: UUID) {
    if (this.seeded === household) return;
    this.seeded = household;
    this.locations = DEMO_ZONES.map(([area, zone, sort, grid_area]) => ({ id: randomUUID(), household_id: household, area, zone, sort, grid_area }));
    const now = new Date().toISOString();
    this.items = DEMO_ITEMS.map((d) => {
      const loc = this.locations.find((l) => l.zone === d.zone && l.area === (d.area ?? 'pantry'));
      return {
        id: randomUUID(), household_id: household, name: d.name, brand: d.brand, category: d.category, upc: null,
        off_code: d.off_code ?? null, photo_url: d.photo_url ?? null, photo_credit: d.photo_credit ?? null,
        location_id: loc?.id ?? null, shelf_order: d.shelf_order, qty: d.qty, unit: d.unit ?? null,
        status: d.status ?? (d.qty === 0 ? 'out' : 'in_stock'), confidence: d.confidence ?? 'high',
        made_on: d.made_days_ago != null ? daysFromToday(-d.made_days_ago) : null,
        opened_on: d.opened_days_ago != null ? daysFromToday(-d.opened_days_ago) : null,
        expires_on: d.expires_in_days != null ? daysFromToday(d.expires_in_days) : null,
        notes: d.notes ?? null, last_seen_at: '2026-11-28T12:00:00Z', updated_at: now,
      };
    });
    const created = addDays(-2, new Date()).toISOString();
    this.scans = [{ id: randomUUID(), household_id: household, area: 'pantry', status: 'reviewed', created_at: created, finalized_at: created, updated_at: created }];
  }

  private changed() {
    for (const l of this.listeners) l();
  }

  private find(id: UUID): InvItem {
    const item = this.items.find((i) => i.id === id);
    if (!item) throw new Error('That item is gone');
    return item;
  }

  private write(item: InvItem, patch: Partial<InvItem>): InvItem {
    const next = { ...item, ...patch, updated_at: new Date().toISOString() };
    if (patch.qty !== undefined && patch.status === undefined) {
      if (next.qty === 0) next.status = 'out';
      else if (item.qty === 0 && item.status === 'out') next.status = 'in_stock';
    }
    this.items = this.items.map((i) => (i.id === item.id ? next : i));
    this.changed();
    return next;
  }

  async load(household: UUID): Promise<InventoryData> {
    this.seed(household);
    return { locations: [...this.locations], items: [...this.items], scans: [...this.scans] };
  }

  async upsert(household: UUID, patches: ItemPatch[]): Promise<InvItem[]> {
    this.seed(household);
    return patches.map(({ zone, area, ...p }) => {
      const loc = zone ? this.locations.find((l) => l.zone.toLowerCase() === zone.toLowerCase() && (!area || l.area === area)) : undefined;
      if (zone && !loc) throw new Error(`Unknown zone ${zone}`);
      const fields: Partial<InvItem> = { ...p, ...(loc ? { location_id: loc.id } : {}) };
      if (p.id) return this.write(this.find(p.id), fields);
      if (!p.name?.trim()) throw new Error('A new item needs a name');
      const item: InvItem = {
        id: randomUUID(), household_id: household, name: p.name.trim(), brand: null, category: null, upc: null, off_code: null,
        photo_url: null, photo_credit: null, location_id: null, shelf_order: 0, qty: 1, unit: null, status: 'in_stock',
        confidence: 'high', made_on: null, opened_on: null, expires_on: null, notes: null, last_seen_at: null,
        updated_at: new Date().toISOString(), ...fields,
      } as InvItem;
      this.items = [...this.items, item];
      this.changed();
      return item;
    });
  }

  async adjust(itemId: UUID, delta: number): Promise<InvItem> {
    const item = this.find(itemId);
    return this.write(item, { qty: Math.max(0, item.qty + delta) });
  }

  async setStatus(itemId: UUID, status: ItemStatus): Promise<InvItem> {
    return this.write(this.find(itemId), { status });
  }

  async remove(itemId: UUID): Promise<void> {
    this.items = this.items.filter((i) => i.id !== itemId);
    this.changed();
  }

  async findByBarcode(_household: UUID, code: string): Promise<InvItem | null> {
    const bare = code.replace(/^0+/, '');
    return this.items.find((i) => [i.upc, i.off_code].some((c) => c && c.replace(/^0+/, '') === bare)) ?? null;
  }

  async barcodeAdd(household: UUID, upc: string, item: ItemPatch, qty: number): Promise<InvItem> {
    const known = await this.findByBarcode(household, upc);
    if (known) return this.write(known, { qty: known.qty + qty, status: 'in_stock', upc: known.upc ?? upc });
    const [created] = await this.upsert(household, [{ ...item, upc, qty, shelf_order: 999_999 }]);
    return created;
  }

  async barcodeUse(household: UUID, upc: string, qty: number): Promise<InvItem | null> {
    const known = await this.findByBarcode(household, upc);
    return known ? this.adjust(known.id, -qty) : null;
  }

  async copyPhotos(): Promise<void> {}

  async startScan(household: UUID, area: Area): Promise<StartedScan> {
    this.seed(household);
    let session = this.scans.find((s) => s.area === area && s.status === 'open');
    const resumed = !!session;
    if (!session) {
      const now = new Date().toISOString();
      session = { id: randomUUID(), household_id: household, area, status: 'open', created_at: now, finalized_at: null, updated_at: now };
      this.scans = [session, ...this.scans];
    }
    const zones = this.locations
      .filter((l) => l.area === area || (area === 'fridge' && l.area === 'freezer'))
      .map((l) => ({ location_id: l.id, zone: l.zone, sort: l.sort, photos: [] }));
    return { session, resumed, zones };
  }

  async reserveScanPhoto(job: ScanJob): Promise<ScanJob> {
    return { ...job, photoId: randomUUID(), path: `${job.householdId}/${job.sessionId}/${job.localId}.jpg` };
  }

  async uploadScanPhoto(): Promise<void> {
    await new Promise((r) => setTimeout(r, 400));
  }

  async deleteScanPhoto(): Promise<void> {}

  async finalizeScan(sessionId: UUID): Promise<FinalizeResult> {
    const now = new Date().toISOString();
    this.scans = this.scans.map((s) => (s.id === sessionId ? { ...s, status: 'uploaded', finalized_at: now, updated_at: now } : s));
    this.changed();
    return { status: 'uploaded', photos: 1, missing: [] };
  }

  async createLinkCode(): Promise<string> {
    return 'DEMO-CODE';
  }

  async listConnections(): Promise<Connection[]> {
    return [];
  }

  async revokeConnection(): Promise<number> {
    return 0;
  }

  subscribe(_household: UUID, onChange: () => void): () => void {
    this.listeners.add(onChange);
    return () => this.listeners.delete(onChange);
  }
}

let shared: InventoryApi | null = null;
/** The app's one inventory API: live when Supabase is configured, otherwise the demo. */
export function inventoryApi(): InventoryApi {
  shared ??= supabase ? new SupabaseInventoryApi(supabase) : new DemoInventoryApi();
  return shared;
}
