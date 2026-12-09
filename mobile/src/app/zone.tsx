import { router, Stack, useLocalSearchParams } from 'expo-router';

import { TileGrid } from '../components/inventory';
import { OutlineButton, Page, T, TextButton } from '../components/ui';
import { AREA_LABEL } from '../lib/inventory';
import * as inv from '../state/inventory';
import { useInventory } from '../state/inventory';
import { Palette } from '../theme/theme';

/** One shelf or drawer: its items left to right. */
export default function ZoneScreen() {
  const { id } = useLocalSearchParams<{ id: string }>();
  const s = useInventory();
  const zone = inv.zoneOf(s, id);
  const items = zone ? inv.itemsIn(s, zone.id) : [];
  const unsure = items.filter((i) => i.confidence === 'low').length;

  return (
    <>
      <Stack.Screen
        options={{
          title: zone ? `${AREA_LABEL[zone.area]}: ${zone.zone}` : 'Shelf',
          headerRight: () => <TextButton title="Done" onPress={() => router.back()} />,
        }}
      />
      <Page>
        <T size={13} color={Palette.inkSoft}>
          {items.length
            ? `${items.length} item${items.length === 1 ? '' : 's'}, left to right.${unsure ? ` "?" marks ${unsure} Claude wasn't sure about: tap to check.` : ''}`
            : 'Nothing here yet.'}
        </T>
        <TileGrid items={items} />
        {zone && (
          <OutlineButton
            title="Add an item here"
            icon="add"
            onPress={() => router.push({ pathname: '/item', params: { zone: zone.id } })}
          />
        )}
      </Page>
    </>
  );
}
