import Ionicons from '@expo/vector-icons/Ionicons';
import { router, Stack, useLocalSearchParams } from 'expo-router';
import { useMemo, useState } from 'react';
import { Alert, Pressable, View } from 'react-native';

import { DateField } from '../components/DateField';
import { ItemPhoto, UnsureMark } from '../components/inventory';
import { Card, Eyebrow, Flow, Page, Pill, PrimaryButton, RetroTextField, T, TextButton } from '../components/ui';
import { dayKey, fmt, fromKey } from '../lib/day';
import { AREA_LABEL, qtyLabel, type Area, type InvItem, type ItemPatch, type ItemStatus } from '../lib/inventory';
import * as inv from '../state/inventory';
import { useInventory } from '../state/inventory';
import { useHub } from '../state/household';
import { Palette } from '../theme/theme';

type DateKey = 'made_on' | 'opened_on' | 'expires_on';

/**
 * One item: count, status, where it lives, dates and notes. Also adds new items
 * (from a shelf, or "Leftovers" in the fridge, which starts with today's date).
 */
export default function ItemScreen() {
  const params = useLocalSearchParams<{ id?: string; zone?: string; leftovers?: string }>();
  const s = useInventory();
  const flash = useHub((h) => h.flash);
  const item = params.id ? s.items.find((i) => i.id === params.id) : undefined;
  const isNew = !params.id;
  const leftovers = params.leftovers === '1';

  const defaultZone = useMemo(() => {
    if (params.zone) return params.zone;
    if (leftovers) return inv.zonesIn(s, 'fridge').find((z) => z.zone === 'Middle shelf')?.id ?? inv.zonesIn(s, 'fridge')[0]?.id;
    return undefined;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const [name, setName] = useState(item?.name ?? '');
  const [brand, setBrand] = useState(item?.brand ?? '');
  const [unit, setUnit] = useState(item?.unit ?? (leftovers ? 'container' : ''));
  const [notes, setNotes] = useState(item?.notes ?? '');
  const [locationId, setLocationId] = useState<string | null>(item?.location_id ?? defaultZone ?? null);
  const [qty, setQty] = useState(item?.qty ?? 1);
  const [dates, setDates] = useState<Record<DateKey, string | null>>({
    made_on: item?.made_on ?? (leftovers ? dayKey(new Date()) : null),
    opened_on: item?.opened_on ?? null,
    expires_on: item?.expires_on ?? null,
  });
  const [confirmed, setConfirmed] = useState(false);
  const [picking, setPicking] = useState(!locationId);
  const [saving, setSaving] = useState(false);

  if (!isNew && !item) {
    return (
      <Page>
        <Stack.Screen options={{ title: 'Item', headerRight: () => <TextButton title="Done" onPress={() => router.back()} /> }} />
        <T color={Palette.inkSoft}>This item was removed.</T>
      </Page>
    );
  }

  const zone = inv.zoneOf(s, locationId);
  const area: Area | undefined = zone?.area;

  const patch = (): ItemPatch => {
    const p: ItemPatch = {};
    const text = (v: string) => (v.trim() ? v.trim() : null);
    if (isNew || name.trim() !== item!.name) p.name = name.trim();
    if (isNew || text(brand) !== item!.brand) p.brand = text(brand);
    if (isNew || text(unit) !== item!.unit) p.unit = text(unit);
    if (isNew || text(notes) !== item!.notes) p.notes = text(notes);
    if (isNew || locationId !== item!.location_id) p.location_id = locationId;
    for (const k of ['made_on', 'opened_on', 'expires_on'] as DateKey[]) if (isNew || dates[k] !== item![k]) p[k] = dates[k];
    if (isNew) {
      p.qty = qty;
      p.category = leftovers ? 'Leftovers' : null;
      p.shelf_order = Math.max(0, ...inv.itemsIn(s, locationId ?? '').map((i) => i.shelf_order)) + 10;
    }
    if (confirmed) p.confidence = 'high';
    if (!isNew && Object.keys(p).length) p.id = item!.id;
    return p;
  };

  const save = async () => {
    if (!name.trim()) return flash('Give it a name first');
    if (!locationId) return flash('Pick where it lives');
    const p = patch();
    if (!isNew && Object.keys(p).length === 0) return router.back();
    setSaving(true);
    const row = await s.save(p);
    setSaving(false);
    if (row) {
      flash(isNew ? `Added ${row.name}` : 'Saved');
      router.back();
    }
  };

  const remove = () =>
    Alert.alert(`Remove ${item!.name}?`, 'It comes off the inventory. Use this for things that are gone for good, not just used up.', [
      { text: 'Cancel', style: 'cancel' },
      {
        text: 'Remove',
        style: 'destructive',
        onPress: async () => {
          if (await s.remove(item!)) {
            flash(`Removed ${item!.name}`);
            router.back();
          }
        },
      },
    ]);

  const setStatus = async (status: ItemStatus) => {
    if (item && item.status !== status) await s.setStatus(item, status);
  };

  return (
    <>
      <Stack.Screen
        options={{
          title: isNew ? (leftovers ? 'Add leftovers' : 'Add an item') : 'Item',
          headerLeft: () => <TextButton title="Cancel" color={Palette.inkSoft} onPress={() => router.back()} />,
          headerRight: () => <TextButton title={saving ? 'Saving…' : 'Save'} onPress={() => void save()} />,
        }}
      />
      <Page>
        {item && (
          <View style={{ flexDirection: 'row', gap: 14, alignItems: 'center' }}>
            <ItemPhoto item={item} size={96} />
            <View style={{ flex: 1, gap: 6 }}>
              <T size={13} color={Palette.inkSoft}>{zone ? `${AREA_LABEL[zone.area]} · ${zone.zone}` : 'No place yet'}</T>
              <QtyStepper item={item} />
              {item.last_seen_at && (
                <T size={12} color={Palette.inkSoft}>{`Last seen ${fmt.monthDay(new Date(item.last_seen_at))}`}</T>
              )}
            </View>
          </View>
        )}
        {item?.photo_credit && <T size={10} color={Palette.inkSoft} selectable>{item.photo_credit}</T>}

        {item?.confidence === 'low' && !confirmed && (
          <Card fill={Palette.sky} padding={12} style={{ flexDirection: 'row', alignItems: 'center', gap: 10 }}>
            <UnsureMark />
            <T size={13} weight="bold" color={Palette.skyText} style={{ flex: 1 }}>
              {"Claude wasn't sure what this is. Fix the name if it's wrong."}
            </T>
            <Pressable onPress={() => setConfirmed(true)} hitSlop={8}>
              <T size={13} weight="bold" color={Palette.pinkDeep}>Looks right</T>
            </Pressable>
          </Card>
        )}

        {item && (
          <Flow>
            <Pill label="In stock" selected={item.status === 'in_stock'} selectedFill={Palette.mintDeep} onPress={() => void setStatus('in_stock')} />
            <Pill label="Running low" selected={item.status === 'low'} selectedFill={Palette.butterText} onPress={() => void setStatus('low')} />
            <Pill label="Out" selected={item.status === 'out'} selectedFill={Palette.pinkDeep} onPress={() => void setStatus('out')} />
          </Flow>
        )}

        <Card bordered style={{ gap: 10 }}>
          <RetroTextField placeholder={leftovers ? 'What is it? e.g. Chili' : 'Name'} value={name} onChangeText={setName} autoFocus={isNew} />
          <RetroTextField placeholder="Brand (optional)" value={brand} onChangeText={setBrand} />
          <View style={{ flexDirection: 'row', gap: 8, alignItems: 'center' }}>
            {isNew && (
              <>
                <T size={15} weight="bold">How many</T>
                <MiniStepper value={qty} onChange={setQty} />
              </>
            )}
            <RetroTextField placeholder="Unit (jar, bag…)" value={unit} onChangeText={setUnit} style={{ flex: 1 }} />
          </View>
        </Card>

        <Card bordered style={{ gap: 8 }}>
          <View style={{ flexDirection: 'row', alignItems: 'center' }}>
            <Eyebrow text="Where it lives" />
            <View style={{ flex: 1 }} />
            {zone && <TextButton title={picking ? 'Close' : 'Move'} onPress={() => setPicking(!picking)} />}
          </View>
          {zone && !picking && <T size={15} weight="bold">{`${AREA_LABEL[zone.area]} · ${zone.zone}`}</T>}
          {picking && <ZonePicker value={locationId} onChange={(id) => { setLocationId(id); setPicking(false); }} />}
        </Card>

        <Card bordered style={{ gap: 4 }}>
          <Eyebrow text="Dates" />
          <OptionalDate label="Made" hint={area === 'pantry' ? undefined : 'Leftovers: good for 4 days in the fridge, 90 frozen'} value={dates.made_on} onChange={(v) => setDates({ ...dates, made_on: v })} />
          <OptionalDate label="Opened" hint={area === 'fridge' ? 'Good for about a week once opened' : undefined} value={dates.opened_on} onChange={(v) => setDates({ ...dates, opened_on: v })} />
          <OptionalDate label="Expires" value={dates.expires_on} onChange={(v) => setDates({ ...dates, expires_on: v })} />
        </Card>

        <RetroTextField placeholder="Notes" value={notes} onChangeText={setNotes} multiline style={{ minHeight: 70, paddingTop: 12 }} />

        <PrimaryButton title={saving ? 'Saving…' : isNew ? 'Add' : 'Save'} fill={Palette.mintDeep} disabled={saving} onPress={() => void save()} />
        {item && <TextButton title="Remove from inventory" color={Palette.pinkDeep} onPress={remove} />}
      </Page>
    </>
  );
}

/** Changes the count right away (each tap is logged), like using one up. */
function QtyStepper({ item }: { item: InvItem }) {
  const adjust = useInventory((s) => s.adjust);
  return (
    <View style={{ flexDirection: 'row', alignItems: 'center', gap: 10 }}>
      <RoundButton icon="remove" label="Used one" onPress={() => void adjust(item, -1)} disabled={item.qty <= 0} />
      <T size={20} weight="bold" style={{ minWidth: 44, textAlign: 'center' }}>{qtyLabel(item)}</T>
      <RoundButton icon="add" label="Add one" onPress={() => void adjust(item, 1)} />
    </View>
  );
}

function MiniStepper({ value, onChange }: { value: number; onChange: (n: number) => void }) {
  return (
    <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6 }}>
      <RoundButton icon="remove" label="One fewer" onPress={() => onChange(Math.max(1, value - 1))} />
      <T size={17} weight="bold" style={{ minWidth: 22, textAlign: 'center' }}>{String(value)}</T>
      <RoundButton icon="add" label="One more" onPress={() => onChange(value + 1)} />
    </View>
  );
}

function RoundButton({ icon, label, onPress, disabled = false }: { icon: 'add' | 'remove'; label: string; onPress: () => void; disabled?: boolean }) {
  return (
    <Pressable
      onPress={onPress}
      disabled={disabled}
      accessibilityLabel={label}
      style={{
        width: 40, height: 40, borderRadius: 20, alignItems: 'center', justifyContent: 'center',
        borderWidth: 2, borderColor: Palette.ink, backgroundColor: Palette.paper, opacity: disabled ? 0.4 : 1,
      }}
    >
      <Ionicons name={icon} size={18} color={Palette.ink} />
    </Pressable>
  );
}

function ZonePicker({ value, onChange }: { value: string | null; onChange: (id: string) => void }) {
  const s = useInventory();
  const groups: Area[] = ['pantry', 'fridge', 'freezer'];
  return (
    <View style={{ gap: 10 }}>
      {groups.map((area) => {
        const zones = s.locations.filter((l) => l.area === area).sort((a, b) => a.sort - b.sort);
        if (!zones.length) return null;
        return (
          <View key={area} style={{ gap: 6 }}>
            <T size={12} weight="bold" color={Palette.inkSoft}>{AREA_LABEL[area]}</T>
            <Flow>
              {zones.map((z) => <Pill key={z.id} label={z.zone} selected={z.id === value} onPress={() => onChange(z.id)} />)}
            </Flow>
          </View>
        );
      })}
    </View>
  );
}

function OptionalDate({ label, hint, value, onChange }: { label: string; hint?: string; value: string | null; onChange: (v: string | null) => void }) {
  if (!value) {
    return (
      <View style={{ flexDirection: 'row', alignItems: 'center', minHeight: 44 }}>
        <T size={15} weight="bold" style={{ flex: 1 }} color={Palette.inkSoft}>{label}</T>
        <TextButton title="Add date" color={Palette.mintDeep} onPress={() => onChange(dayKey(new Date()))} />
      </View>
    );
  }
  return (
    <View>
      <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8 }}>
        <View style={{ flex: 1 }}>
          <DateField label={label} mode="date" value={fromKey(value)} onChange={(d) => onChange(dayKey(d))} />
        </View>
        <Pressable onPress={() => onChange(null)} accessibilityLabel={`Clear ${label} date`} hitSlop={8}>
          <Ionicons name="close-circle" size={20} color={Palette.inkSoft} />
        </Pressable>
      </View>
      {hint && <T size={11} color={Palette.inkSoft}>{hint}</T>}
    </View>
  );
}
