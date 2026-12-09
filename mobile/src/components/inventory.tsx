import Ionicons from '@expo/vector-icons/Ionicons';
import { router } from 'expo-router';
import { useState } from 'react';
import { Image, Pressable, View, useWindowDimensions } from 'react-native';

import { fmt, fromKey } from '../lib/day';
import {
  daysLeftLabel,
  daysUntil,
  parseGridArea,
  qtyLabel,
  eatByDate,
  type Area,
  type InvItem,
  type InvLocation,
  type ScanSession,
} from '../lib/inventory';
import type { ScanJob } from '../services/inventoryApi';
import { Palette, withAlpha } from '../theme/theme';
import { Card, T, type IconName } from './ui';

// MARK: - Badges

export function Badge({ label, fill, color }: { label: string; fill: string; color: string }) {
  return (
    <View style={{ paddingHorizontal: 7, paddingVertical: 2, borderRadius: 8, backgroundColor: fill }}>
      <T size={11} weight="bold" color={color}>{label}</T>
    </View>
  );
}

export function StatusBadge({ item }: { item: Pick<InvItem, 'status'> }) {
  if (item.status === 'out') return <Badge label="Out" fill={Palette.pink} color={Palette.pinkText} />;
  if (item.status === 'low') return <Badge label="Low" fill={Palette.butter} color={Palette.butterText} />;
  return null;
}

/** "?" on items Claude (or the import) wasn't sure about. */
export function UnsureMark({ size = 18 }: { size?: number }) {
  return (
    <View
      accessibilityLabel="Not sure what this is"
      style={{
        width: size, height: size, borderRadius: size / 2, backgroundColor: Palette.sky,
        alignItems: 'center', justifyContent: 'center', borderWidth: 1.5, borderColor: Palette.skyText,
      }}
    >
      <T size={size * 0.62} weight="bold" color={Palette.skyText}>?</T>
    </View>
  );
}

// MARK: - Item photo or placeholder

const TINTS = [Palette.mint, Palette.pink, Palette.butter, Palette.sky, Palette.sand];

function tintFor(text: string) {
  let h = 0;
  for (const c of text) h = (h * 31 + c.charCodeAt(0)) >>> 0;
  return TINTS[h % TINTS.length];
}

export function ItemPhoto({ item, size }: { item: Pick<InvItem, 'name' | 'category' | 'photo_url'>; size: number }) {
  const [failed, setFailed] = useState(false);
  if (item.photo_url && !failed) {
    return (
      <Image
        source={{ uri: item.photo_url }}
        onError={() => setFailed(true)}
        resizeMode="contain"
        style={{ width: size, height: size, borderRadius: 12, backgroundColor: '#FFFFFF' }}
        accessibilityIgnoresInvertColors
      />
    );
  }
  return (
    <View style={{ width: size, height: size, borderRadius: 12, backgroundColor: tintFor(item.category ?? item.name), alignItems: 'center', justifyContent: 'center' }}>
      <T size={size * 0.38} weight="bold" color={withAlpha(Palette.ink, 0.55)}>{item.name.slice(0, 1).toUpperCase()}</T>
    </View>
  );
}

// MARK: - Tiles and rows

export function ItemTile({ item, width }: { item: InvItem; width: number }) {
  const dim = item.status === 'out';
  return (
    <Pressable
      onPress={() => router.push({ pathname: '/item', params: { id: item.id } })}
      accessibilityLabel={`${item.name}, ${qtyLabel(item)}${item.status !== 'in_stock' ? `, ${item.status}` : ''}`}
      style={({ pressed }) => ({
        width, padding: 8, gap: 6, borderRadius: 16, backgroundColor: Palette.paper,
        borderWidth: 1, borderColor: Palette.line, opacity: pressed ? 0.8 : 1,
      })}
    >
      <View style={{ alignItems: 'center', opacity: dim ? 0.45 : 1 }}>
        <ItemPhoto item={item} size={width - 16} />
      </View>
      <View style={{ position: 'absolute', top: 12, left: 12, right: 12, flexDirection: 'row', justifyContent: 'space-between' }}>
        <StatusBadge item={item} />
        <View style={{ flex: 1 }} />
        {item.confidence === 'low' && <UnsureMark />}
      </View>
      <T size={13} numberOfLines={2} style={{ minHeight: 34 }}>{item.name}</T>
      <T size={12} weight="bold" color={Palette.inkSoft}>{`Qty ${qtyLabel(item)}`}</T>
    </Pressable>
  );
}

/** Tiles in rows of three that fill the screen width. */
export function TileGrid({ items }: { items: InvItem[] }) {
  const { width } = useWindowDimensions();
  const tile = Math.floor((Math.min(width, 600) - 32 - 16) / 3);
  return (
    <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 8 }}>
      {items.map((i) => <ItemTile key={i.id} item={i} width={tile} />)}
    </View>
  );
}

export function ItemRow({ item, zone, trailing }: { item: InvItem; zone?: InvLocation; trailing?: React.ReactNode }) {
  return (
    <Pressable
      onPress={() => router.push({ pathname: '/item', params: { id: item.id } })}
      style={{ flexDirection: 'row', alignItems: 'center', gap: 12, minHeight: 56, paddingVertical: 6 }}
    >
      <ItemPhoto item={item} size={42} />
      <View style={{ flex: 1, gap: 2 }}>
        <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6 }}>
          <T size={15} numberOfLines={1} style={{ flexShrink: 1 }}>{item.name}</T>
          {item.confidence === 'low' && <UnsureMark size={16} />}
        </View>
        <T size={12} color={Palette.inkSoft} numberOfLines={1}>
          {[qtyLabel(item), item.brand, zone?.zone].filter(Boolean).join(' · ')}
        </T>
      </View>
      {trailing ?? <StatusBadge item={item} />}
    </Pressable>
  );
}

// MARK: - Use soon

export function UseSoonRow({ item, area }: { item: InvItem; area: Area | undefined }) {
  const by = eatByDate(item, area);
  if (!by) return null;
  const days = daysUntil(by);
  const urgent = days <= 1;
  const why = item.expires_on === by ? 'expires' : item.made_on && !item.opened_on ? 'made' : 'opened';
  return (
    <ItemRow
      item={item}
      trailing={
        <View style={{ alignItems: 'flex-end', gap: 2 }}>
          <Badge label={daysLeftLabel(days)} fill={urgent ? Palette.pink : Palette.mint} color={urgent ? Palette.pinkText : Palette.mintText} />
          <T size={11} color={Palette.inkSoft}>{why === 'expires' ? `exp ${fmt.monthDay(fromKey(by))}` : `use by ${fmt.monthDay(fromKey(by))}`}</T>
        </View>
      }
    />
  );
}

// MARK: - Pantry floor plan

const ROW_HEIGHT = 74;

/** The pantry's three walls unfolded: each zone sits where it is on the wall. */
export function FloorPlan({ zones, counts, alerts }: {
  zones: InvLocation[];
  counts: Map<string, number>;
  alerts: Map<string, number>;
}) {
  const { width: screen } = useWindowDimensions();
  const placed = zones.map((z) => ({ z, cell: parseGridArea(z.grid_area) })).filter((p) => p.cell);
  if (!placed.length) return null;
  const cols = Math.max(...placed.map((p) => p.cell!.colEnd)) - 1;
  const rows = Math.max(...placed.map((p) => p.cell!.rowEnd)) - 1;
  const width = Math.min(screen, 600) - 32;
  const colW = width / cols;
  const gap = 3;

  return (
    <View>
      <View style={{ width, height: rows * ROW_HEIGHT }}>
        {placed.map(({ z, cell }) => {
          const n = counts.get(z.id) ?? 0;
          const warn = alerts.get(z.id) ?? 0;
          const w = (cell!.colEnd - cell!.col) * colW - gap;
          const h = (cell!.rowEnd - cell!.row) * ROW_HEIGHT - gap;
          // one-column shelves are too narrow to read across: their label runs up the tile
          const sideways = w < 48 && h > w;
          return (
            <Pressable
              key={z.id}
              onPress={() => router.push({ pathname: '/zone', params: { id: z.id } })}
              accessibilityLabel={`${z.zone}, ${n} items${warn ? `, ${warn} low or out` : ''}`}
              style={({ pressed }) => ({
                position: 'absolute', left: (cell!.col - 1) * colW, top: (cell!.row - 1) * ROW_HEIGHT,
                width: w, height: h,
                borderRadius: 10, padding: 5, backgroundColor: pressed ? Palette.mint : Palette.paper,
                borderWidth: 1.5, borderColor: Palette.lineDark, justifyContent: 'space-between', overflow: 'hidden',
              })}
            >
              {sideways ? (
                <View style={{ flex: 1, alignItems: 'center', justifyContent: 'center' }}>
                  <View style={{ width: h - 34, transform: [{ rotate: '-90deg' }] }}>
                    <T size={11} weight="bold" numberOfLines={2} style={{ textAlign: 'center' }}>{z.zone}</T>
                  </View>
                </View>
              ) : (
                <T size={11} weight="bold" numberOfLines={3}>{z.zone}</T>
              )}
              <View style={{ flexDirection: 'row', alignItems: 'center', gap: 4, flexWrap: 'wrap' }}>
                <T size={11} weight="bold" color={Palette.inkSoft}>{String(n)}</T>
                {warn > 0 && <View style={{ width: 8, height: 8, borderRadius: 4, backgroundColor: Palette.pinkDeep }} />}
              </View>
            </Pressable>
          );
        })}
      </View>
      <View style={{ flexDirection: 'row', marginTop: 6 }}>
        <WallLabel text="Left wall" flex={2} />
        <WallLabel text="Back wall" flex={5} />
        <WallLabel text="Right wall" flex={5} />
      </View>
    </View>
  );
}

function WallLabel({ text, flex }: { text: string; flex: number }) {
  return (
    <View style={{ flex, alignItems: 'center', borderTopWidth: 2, borderTopColor: Palette.lineDark, marginHorizontal: 2, paddingTop: 3 }}>
      <T size={10} weight="bold" color={Palette.inkSoft}>{text.toUpperCase()}</T>
    </View>
  );
}

// MARK: - Zone list (fridge)

export function ZoneRow({ zone, items }: { zone: InvLocation; items: InvItem[] }) {
  const warn = items.filter((i) => i.status !== 'in_stock').length;
  return (
    <Pressable
      onPress={() => router.push({ pathname: '/zone', params: { id: zone.id } })}
      style={{ flexDirection: 'row', alignItems: 'center', gap: 12, minHeight: 56, paddingVertical: 6 }}
    >
      <View style={{ flex: 1, gap: 2 }}>
        <T size={15} weight="bold">{zone.zone}</T>
        <T size={12} color={Palette.inkSoft} numberOfLines={1}>
          {items.length ? items.slice(0, 4).map((i) => i.name.split(',')[0]).join(', ') : 'Empty'}
        </T>
      </View>
      {warn > 0 && <Badge label={`${warn} low`} fill={Palette.butter} color={Palette.butterText} />}
      <T size={14} weight="bold" color={Palette.inkSoft}>{String(items.length)}</T>
      <Ionicons name="chevron-forward" size={16} color={Palette.inkSoft} />
    </Pressable>
  );
}

// MARK: - Scan status

export function ScanStatusCard({ scan, pending, onResume }: { scan: ScanSession | undefined; pending: ScanJob[]; onResume: () => void }) {
  if (!scan) return null;
  let icon: IconName = 'checkmark-circle';
  let text: string;
  let fill: string = Palette.mint;
  let color: string = Palette.mintText;
  const when = relative(scan.finalized_at ?? scan.created_at);
  if (pending.length) {
    icon = 'cloud-upload-outline';
    const failing = pending.some((j) => j.attempts > 0);
    text = `${pending.length} photo${pending.length === 1 ? '' : 's'} still uploading${failing ? ', retrying when there is signal' : ''}`;
    fill = Palette.butter;
    color = Palette.butterText;
  } else if (scan.status === 'open') {
    icon = 'camera-outline';
    text = `Shelf scan started ${when}, not finished`;
    fill = Palette.butter;
    color = Palette.butterText;
  } else if (scan.status === 'uploaded') {
    icon = 'hourglass-outline';
    text = `Scan sent ${when}. Ask Claude to read it.`;
  } else if (scan.status === 'processing') {
    icon = 'sparkles-outline';
    text = 'Claude is reading the latest scan';
  } else {
    text = `Checked by Claude ${when}`;
  }
  return (
    <Card fill={fill} padding={12} style={{ flexDirection: 'row', alignItems: 'center', gap: 10 }}>
      <Ionicons name={icon} size={20} color={color} />
      <T size={13} weight="bold" color={color} style={{ flex: 1 }}>{text}</T>
      {scan.status === 'open' && !pending.length && (
        <Pressable onPress={onResume} hitSlop={8}>
          <T size={13} weight="bold" color={Palette.pinkDeep}>Resume</T>
        </Pressable>
      )}
    </Card>
  );
}

function relative(iso: string): string {
  const mins = Math.round((Date.now() - new Date(iso).getTime()) / 60_000);
  if (mins < 2) return 'just now';
  if (mins < 60) return `${mins} min ago`;
  const hours = Math.round(mins / 60);
  if (hours < 24) return `${hours} h ago`;
  const days = Math.round(hours / 24);
  return days === 1 ? 'yesterday' : `${days} days ago`;
}
