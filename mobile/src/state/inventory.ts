import { create } from 'zustand';

import { inTab, shelfSort, type Area, type InvItem, type InvLocation, type ItemPatch, type ItemStatus, type ScanSession } from '../lib/inventory';
import { errorMessage, type UUID } from '../lib/types';
import type { InventoryApi } from '../services/inventoryApi';
import { useHub } from './household';

type InventoryState = {
  api: InventoryApi | null;
  household: UUID | null;
  locations: InvLocation[];
  items: InvItem[];
  scans: ScanSession[];
  loaded: boolean;
  loadError: string | null;

  start: (api: InventoryApi, household: UUID) => Promise<void>;
  reset: () => void;
  load: () => Promise<void>;

  save: (patch: ItemPatch) => Promise<InvItem | null>;
  adjust: (item: InvItem, delta: number) => Promise<InvItem | null>;
  setStatus: (item: InvItem, status: ItemStatus) => Promise<InvItem | null>;
  remove: (item: InvItem) => Promise<boolean>;
};

let unsubscribe: (() => void) | undefined;
let reloadTimer: ReturnType<typeof setTimeout> | undefined;

const flash = (message: string) => useHub.getState().flash(message);

export const useInventory = create<InventoryState>((set, get) => {
  /** Puts a changed row in place right away, so the screen doesn't wait for the reload. */
  const put = (row: InvItem) =>
    set({ items: get().items.some((i) => i.id === row.id) ? get().items.map((i) => (i.id === row.id ? row : i)) : [...get().items, row] });

  async function run<T>(what: string, fn: (api: InventoryApi, household: UUID) => Promise<T>): Promise<T | null> {
    const { api, household } = get();
    if (!api || !household) return null;
    try {
      return await fn(api, household);
    } catch (e) {
      flash(`Couldn't ${what}: ${errorMessage(e)}`);
      return null;
    }
  }

  return {
    api: null,
    household: null,
    locations: [],
    items: [],
    scans: [],
    loaded: false,
    loadError: null,

    start: async (api, household) => {
      if (get().api === api && get().household === household) return;
      unsubscribe?.();
      set({ api, household, loaded: false, loadError: null });
      unsubscribe = api.subscribe(household, () => {
        clearTimeout(reloadTimer);
        reloadTimer = setTimeout(() => void get().load(), 700);
      });
      await get().load();
    },

    reset: () => {
      unsubscribe?.();
      unsubscribe = undefined;
      set({ api: null, household: null, locations: [], items: [], scans: [], loaded: false, loadError: null });
    },

    load: async () => {
      const { api, household } = get();
      if (!api || !household) return;
      try {
        const data = await api.load(household);
        if (get().api !== api) return;
        set({ ...data, loaded: true, loadError: null });
      } catch (e) {
        set({ loadError: errorMessage(e) });
      }
    },

    save: async (patch) => {
      const rows = await run('save', (api, hh) => api.upsert(hh, [patch]));
      if (rows?.[0]) put(rows[0]);
      return rows?.[0] ?? null;
    },

    adjust: async (item, delta) => {
      put({ ...item, qty: Math.max(0, item.qty + delta) });
      const row = await run('update the count', (api) => api.adjust(item.id, delta));
      put(row ?? item);
      return row;
    },

    setStatus: async (item, status) => {
      put({ ...item, status });
      const row = await run('update it', (api) => api.setStatus(item.id, status));
      put(row ?? item);
      return row;
    },

    remove: async (item) => {
      const ok = await run('remove it', async (api) => {
        await api.remove(item.id);
        return true;
      });
      if (ok) set({ items: get().items.filter((i) => i.id !== item.id) });
      return !!ok;
    },
  };
});

// MARK: - Selectors

type Inv = Pick<InventoryState, 'locations' | 'items' | 'scans'>;

export const zoneOf = (s: Inv, id: UUID | null | undefined) => (id ? s.locations.find((l) => l.id === id) : undefined);

export const zonesIn = (s: Inv, tab: 'pantry' | 'fridge') =>
  s.locations.filter((l) => inTab(tab, l.area)).sort((a, b) => a.sort - b.sort || a.zone.localeCompare(b.zone));

export const itemsIn = (s: Inv, locationId: UUID) => s.items.filter((i) => i.location_id === locationId).sort(shelfSort);

export const areaOf = (s: Inv, item: InvItem): Area | undefined => zoneOf(s, item.location_id)?.area;

export function itemsInTab(s: Inv, tab: 'pantry' | 'fridge'): InvItem[] {
  const ids = new Set(zonesIn(s, tab).map((l) => l.id));
  return s.items.filter((i) => (i.location_id ? ids.has(i.location_id) : tab === 'pantry'));
}

/** Low and out items in walking order: area, then zone, then shelf position. */
export function shoppingList(s: Inv): InvItem[] {
  const order = (i: InvItem) => {
    const z = zoneOf(s, i.location_id);
    return [z ? ['pantry', 'fridge', 'freezer'].indexOf(z.area) : 9, z?.sort ?? 9999, i.shelf_order] as const;
  };
  return s.items
    .filter((i) => i.status !== 'in_stock')
    .sort((a, b) => {
      const [x, y] = [order(a), order(b)];
      return x[0] - y[0] || x[1] - y[1] || x[2] - y[2] || a.name.localeCompare(b.name);
    });
}

/** The newest scan for an area (the fridge walk covers the freezer). */
export const latestScan = (s: Inv, area: 'pantry' | 'fridge') => s.scans.find((x) => x.area === area);
