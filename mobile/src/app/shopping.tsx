import * as Clipboard from 'expo-clipboard';
import { router, Stack } from 'expo-router';
import { Pressable, Share, View } from 'react-native';

import { ItemRow } from '../components/inventory';
import { Card, OutlineButton, Page, T, TextButton } from '../components/ui';
import { AREA_LABEL, shoppingText } from '../lib/inventory';
import * as inv from '../state/inventory';
import { useInventory } from '../state/inventory';
import { useHub } from '../state/household';
import { Palette } from '../theme/theme';

/** Everything low or out, in the order you walk past it. Copy or share it as text. */
export default function ShoppingScreen() {
  const s = useInventory();
  const flash = useHub((h) => h.flash);
  const list = inv.shoppingList(s);
  const text = shoppingText(list, (id) => inv.zoneOf(s, id));

  const groups: { title: string; items: typeof list }[] = [];
  for (const item of list) {
    const z = inv.zoneOf(s, item.location_id);
    const title = z ? `${AREA_LABEL[z.area]} · ${z.zone}` : 'No place';
    const last = groups[groups.length - 1];
    if (last?.title === title) last.items.push(item);
    else groups.push({ title, items: [item] });
  }

  return (
    <>
      <Stack.Screen options={{ title: 'Shopping list', headerRight: () => <TextButton title="Done" onPress={() => router.back()} /> }} />
      <Page>
        {list.length === 0 ? (
          <T color={Palette.inkSoft}>Nothing is low or out. Mark things as you use them up and they show here.</T>
        ) : (
          <>
            <View style={{ flexDirection: 'row', gap: 8 }}>
              <OutlineButton
                title="Copy"
                icon="copy-outline"
                style={{ flex: 1 }}
                onPress={async () => {
                  await Clipboard.setStringAsync(text);
                  flash('Shopping list copied');
                }}
              />
              <OutlineButton title="Share" icon="share-outline" style={{ flex: 1 }} onPress={() => void Share.share({ message: text })} />
            </View>
            <T size={12} color={Palette.inkSoft}>{'Tap "Got it" when it\'s back home: it goes back in stock.'}</T>
            {groups.map((g) => (
              <Card key={g.title} bordered padding={14} style={{ gap: 0 }}>
                <T size={12} weight="bold" color={Palette.inkSoft}>{g.title.toUpperCase()}</T>
                {g.items.map((item) => (
                  <ItemRow
                    key={item.id}
                    item={item}
                    trailing={
                      <Pressable
                        onPress={() => void (item.qty > 0 ? s.setStatus(item, 'in_stock') : s.adjust(item, 1))}
                        accessibilityLabel={`Got ${item.name}`}
                        style={{ paddingHorizontal: 12, minHeight: 34, borderRadius: 17, justifyContent: 'center', backgroundColor: Palette.mint }}
                      >
                        <T size={12} weight="bold" color={Palette.mintText}>{item.status === 'out' ? 'Out · Got it' : 'Low · Got it'}</T>
                      </Pressable>
                    }
                  />
                ))}
              </Card>
            ))}
          </>
        )}
      </Page>
    </>
  );
}
