import Ionicons from '@expo/vector-icons/Ionicons';
import { router } from 'expo-router';
import { useMemo, useState } from 'react';
import { ActivityIndicator, Pressable, View } from 'react-native';

import { FloorPlan, ItemRow, ScanStatusCard, UseSoonRow, ZoneRow } from '../../components/inventory';
import { Card, Eyebrow, Flow, OutlineButton, Page, Pill, RetroTextField, ScreenHeader, T, type IconName } from '../../components/ui';
import { daysUntil, matches, shelfSort, eatByDate } from '../../lib/inventory';
import * as inv from '../../state/inventory';
import { useInventory } from '../../state/inventory';
import { pendingFor, useScanQueue } from '../../state/scanQueue';
import { Palette } from '../../theme/theme';

type Tab = 'pantry' | 'fridge';

/** Pantry and fridge: where everything is, what's running low, what to eat first. */
export default function InventoryScreen() {
  const s = useInventory();
  const jobs = useScanQueue((q) => q.jobs);
  const [tab, setTab] = useState<Tab>('pantry');
  const [query, setQuery] = useState('');

  const zones = useMemo(() => inv.zonesIn(s, tab), [s, tab]);
  const items = useMemo(() => inv.itemsInTab(s, tab), [s, tab]);
  const shopping = inv.shoppingList(s);
  const scan = inv.latestScan(s, tab);

  const counts = useMemo(() => {
    const c = new Map<string, number>();
    const a = new Map<string, number>();
    for (const i of items) {
      if (!i.location_id) continue;
      c.set(i.location_id, (c.get(i.location_id) ?? 0) + 1);
      if (i.status !== 'in_stock') a.set(i.location_id, (a.get(i.location_id) ?? 0) + 1);
    }
    return { c, a };
  }, [items]);

  const soon = useMemo(
    () =>
      items
        .map((i) => ({ i, by: eatByDate(i, inv.areaOf(s, i)) }))
        .filter((x) => x.by && x.i.status !== 'out' && daysUntil(x.by) <= 7)
        .sort((a, b) => a.by!.localeCompare(b.by!))
        .map((x) => x.i),
    [items, s],
  );

  const found = query.trim() ? s.items.filter((i) => matches(i, query.trim())).sort(shelfSort) : null;

  if (!s.loaded) {
    return (
      <View style={{ flex: 1, alignItems: 'center', justifyContent: 'center', gap: 12, padding: 32 }}>
        {s.loadError ? (
          <>
            <T size={14} color={Palette.inkSoft} style={{ textAlign: 'center' }}>{s.loadError}</T>
            <OutlineButton title="Try again" onPress={() => void s.load()} style={{ width: 200 }} />
          </>
        ) : (
          <ActivityIndicator color={Palette.mintDeep} />
        )}
      </View>
    );
  }

  const startScan = () => router.push({ pathname: '/shelf-scan', params: { area: tab } });

  return (
    <Page>
      <ScreenHeader eyebrow="What's at home" title="Kitchen" />
      <Flow>
        <Pill label={`Pantry · ${inv.itemsInTab(s, 'pantry').length}`} selected={tab === 'pantry'} onPress={() => setTab('pantry')} />
        <Pill label={`Fridge · ${inv.itemsInTab(s, 'fridge').length}`} selected={tab === 'fridge'} onPress={() => setTab('fridge')} />
      </Flow>

      <RetroTextField placeholder="Find something" value={query} onChangeText={setQuery} clearButtonMode="while-editing" returnKeyType="search" />

      {found ? (
        <Card bordered padding={14} style={{ gap: 0 }}>
          <Eyebrow text={`${found.length} found`} />
          {found.map((i) => <ItemRow key={i.id} item={i} zone={inv.zoneOf(s, i.location_id)} />)}
        </Card>
      ) : (
        <>
          <View style={{ flexDirection: 'row', gap: 8 }}>
            <Action icon="camera-outline" label="Scan shelves" fill={Palette.mintDeep} onPress={startScan} />
            <Action icon="barcode-outline" label="Barcode" onPress={() => router.push({ pathname: '/barcode', params: { area: tab } })} />
            <Action
              icon="cart-outline"
              label={shopping.length ? `Shopping · ${shopping.length}` : 'Shopping'}
              onPress={() => router.push('/shopping')}
            />
          </View>

          <ScanStatusCard scan={scan} pending={pendingFor(jobs, scan?.id)} onResume={startScan} />

          {tab === 'pantry' ? (
            <Card bordered padding={14}>
              <Eyebrow text="The pantry, wall by wall" />
              <FloorPlan zones={zones} counts={counts.c} alerts={counts.a} />
              <T size={12} color={Palette.inkSoft}>{"Tap a shelf to see what's on it. A pink dot means something is low or out."}</T>
            </Card>
          ) : (
            <>
              <Card fill={Palette.pink} padding={14} style={{ gap: 0 }}>
                <View style={{ flexDirection: 'row', alignItems: 'center', paddingBottom: 4 }}>
                  <T size={16} weight="bold" style={{ flex: 1 }}>Use soon</T>
                  <Pressable
                    onPress={() => router.push({ pathname: '/item', params: { leftovers: '1' } })}
                    hitSlop={8}
                    style={{ flexDirection: 'row', alignItems: 'center', gap: 4 }}
                  >
                    <Ionicons name="add-circle-outline" size={18} color={Palette.pinkDeep} />
                    <T size={14} weight="bold" color={Palette.pinkDeep}>Leftovers</T>
                  </Pressable>
                </View>
                {soon.length ? (
                  soon.map((i) => <UseSoonRow key={i.id} item={i} area={inv.areaOf(s, i)} />)
                ) : (
                  <T size={13} color={Palette.pinkText}>Nothing due this week. Add leftovers with the day they were made.</T>
                )}
              </Card>
              <Card bordered padding={14} style={{ gap: 0 }}>
                {zones.map((z, n) => (
                  <View key={z.id} style={{ borderTopWidth: n === 0 ? 0 : 1, borderTopColor: Palette.sand }}>
                    <ZoneRow zone={z} items={inv.itemsIn(s, z.id)} />
                  </View>
                ))}
              </Card>
            </>
          )}
        </>
      )}
    </Page>
  );
}

function Action({ icon, label, fill, onPress }: { icon: IconName; label: string; fill?: string; onPress: () => void }) {
  const solid = !!fill;
  return (
    <Pressable
      onPress={onPress}
      accessibilityRole="button"
      style={({ pressed }) => ({
        flex: 1, alignItems: 'center', justifyContent: 'center', gap: 4, minHeight: 64, borderRadius: 14, paddingHorizontal: 4,
        backgroundColor: fill ?? Palette.paper, borderWidth: solid ? 0 : 2, borderColor: Palette.ink, opacity: pressed ? 0.85 : 1,
      })}
    >
      <Ionicons name={icon} size={20} color={solid ? '#FFFFFF' : Palette.ink} />
      <T size={12} weight="bold" color={solid ? '#FFFFFF' : Palette.ink} numberOfLines={1}>{label}</T>
    </Pressable>
  );
}
