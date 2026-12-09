import Ionicons from '@expo/vector-icons/Ionicons';
import { CameraView, useCameraPermissions } from 'expo-camera';
import * as Haptics from 'expo-haptics';
import { router, Stack, useLocalSearchParams } from 'expo-router';
import { useEffect, useRef, useState } from 'react';
import { ActivityIndicator, Pressable, View } from 'react-native';

import { Card, Eyebrow, Flow, Page, Pill, PrimaryButton, RetroTextField, T, TextButton } from '../components/ui';
import { AREA_LABEL, qtyLabel, type InvItem } from '../lib/inventory';
import { errorMessage, type ProductInfo } from '../lib/types';
import { inventoryApi } from '../services/inventoryApi';
import { useHub } from '../state/household';
import * as inv from '../state/inventory';
import { useInventory } from '../state/inventory';
import { Palette } from '../theme/theme';

type Mode = 'add' | 'use';
type Result = { tone: 'good' | 'warn'; text: string };

/**
 * Barcode modes for the inventory. "Add" counts one more of a known product, or adds a
 * new one (named from the barcode databases, with its Open Food Facts photo). "Used one"
 * takes one away; at zero the item is out and on the shopping list. The camera comes
 * straight back after each scan, so a whole bag can be done in a row.
 */
export default function BarcodeScreen() {
  const params = useLocalSearchParams<{ mode?: string; area?: string }>();
  const s = useInventory();
  const hub = useHub();
  const [mode, setMode] = useState<Mode>(params.mode === 'use' ? 'use' : 'add');
  const [permission, requestPermission] = useCameraPermissions();
  const [typed, setTyped] = useState('');
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<Result | null>(null);
  const [draft, setDraft] = useState<{ code: string; info: ProductInfo | null } | null>(null);
  const [name, setName] = useState('');
  const [count, setCount] = useState(1);
  const fallbackZone = inv.zonesIn(s, params.area === 'fridge' ? 'fridge' : 'pantry')[0]?.id ?? null;
  const [zoneId, setZoneId] = useState<string | null>(fallbackZone);
  const fired = useRef(false);

  useEffect(() => {
    if (permission && !permission.granted && permission.canAskAgain) void requestPermission();
  }, [permission, requestPermission]);

  const household = s.household;
  const done = (r: Result) => {
    setResult(r);
    setBusy(false);
    void useInventory.getState().load();
    setTimeout(() => (fired.current = false), 1200); // a moment before the camera takes the next code
  };

  const handle = async (raw: string) => {
    let code = raw.replace(/\D/g, '');
    if (code.length === 13 && code.startsWith('0')) code = code.slice(1);
    if (code.length < 8 || busy || !household || draft) {
      fired.current = false;
      return;
    }
    fired.current = true;
    setBusy(true);
    setResult(null);
    setTyped('');
    const api = inventoryApi();
    try {
      if (mode === 'use') {
        const row = await api.barcodeUse(household, code, 1);
        if (!row) {
          done({ tone: 'warn', text: `${code} isn't in the inventory. Switch to Add to put it in.` });
        } else {
          done(row.qty <= 0
            ? { tone: 'warn', text: `Used the last ${row.name}: it's on the shopping list` }
            : { tone: 'good', text: `Used one ${row.name}: ${qtyLabel(row)} left` });
        }
        return;
      }
      const known = await api.findByBarcode(household, code);
      if (known) {
        const row = await api.barcodeAdd(household, code, {}, 1);
        done({ tone: 'good', text: `Added one ${row.name}: ${qtyLabel(row)} now${where(row)}` });
        return;
      }
      const info = await hub.lookup(code);
      setDraft({ code, info });
      setCount(1);
      const brand = info?.brand?.trim();
      setName(info?.found && info.name ? (brand && !info.name.toLowerCase().includes(brand.toLowerCase()) ? `${brand} ${info.name}` : info.name) : '');
      setBusy(false);
    } catch (e) {
      done({ tone: 'warn', text: `Couldn't do that: ${errorMessage(e)}` });
    }
  };

  const where = (row: InvItem) => {
    const z = inv.zoneOf(useInventory.getState(), row.location_id);
    return z ? ` (${z.zone})` : '';
  };

  const addNew = async () => {
    if (!draft || !household || !name.trim() || !zoneId) return;
    setBusy(true);
    const { code, info } = draft;
    const api = inventoryApi();
    try {
      const photo = info?.image_url && info.off_code ? { photo_url: info.image_url, off_code: info.off_code, photo_credit: info.photo_credit ?? null } : {};
      const row = await api.barcodeAdd(household, code, {
        name: name.trim(), brand: info?.brand ?? null, location_id: zoneId, ...photo,
      }, count);
      if (!info?.found || info.source === 'household') void hub.rememberName(code, name.trim());
      // keep a copy of the product photo in the family's own storage
      if (photo.photo_url) void api.copyPhotos(household, [row.id]).then(() => useInventory.getState().load()).catch(() => {});
      setDraft(null);
      done({ tone: 'good', text: `Added ${row.name}: ${qtyLabel(row)}${where(row)}` });
    } catch (e) {
      setBusy(false);
      hub.flash(`Couldn't add it: ${errorMessage(e)}`);
    }
  };

  return (
    <>
      <Stack.Screen options={{ title: 'Barcode', headerRight: () => <TextButton title="Done" onPress={() => router.back()} /> }} />
      <Page>
        <Flow>
          <Pill label="Add" icon="add" selected={mode === 'add'} selectedFill={Palette.mintDeep} onPress={() => { setMode('add'); setDraft(null); }} />
          <Pill label="Used one" icon="remove" selected={mode === 'use'} selectedFill={Palette.pinkDeep} onPress={() => { setMode('use'); setDraft(null); }} />
        </Flow>

        {result && (
          <Card fill={result.tone === 'good' ? Palette.mint : Palette.butter} padding={12} style={{ flexDirection: 'row', alignItems: 'center', gap: 10 }}>
            <Ionicons name={result.tone === 'good' ? 'checkmark-circle' : 'alert-circle'} size={20} color={result.tone === 'good' ? Palette.mintDeep : Palette.butterText} />
            <T size={14} weight="bold" color={result.tone === 'good' ? Palette.mintText : Palette.butterText} style={{ flex: 1 }}>{result.text}</T>
          </Card>
        )}

        {draft ? (
          <Card bordered>
            <Eyebrow text={`${draft.info?.found ? 'Found' : 'New product'} · ${draft.code}`} color={Palette.mintDeep} />
            <RetroTextField placeholder="What is it?" value={name} onChangeText={setName} autoFocus={!draft.info?.found} />
            {!draft.info?.found && (
              <T size={13} color={Palette.inkSoft}>
                {draft.info?.incomplete ? "Couldn't reach the barcode databases. Type what it is." : 'Not in the barcode databases. Type what it is once; every phone remembers it.'}
              </T>
            )}
            <Eyebrow text="Where does it go?" />
            <Flow>
              {s.locations
                .slice()
                .sort((a, b) => ['pantry', 'fridge', 'freezer'].indexOf(a.area) - ['pantry', 'fridge', 'freezer'].indexOf(b.area) || a.sort - b.sort)
                .map((z) => (
                  <Pill
                    key={z.id}
                    label={z.area === 'pantry' ? z.zone : `${AREA_LABEL[z.area]}: ${z.zone}`}
                    selected={zoneId === z.id}
                    onPress={() => setZoneId(z.id)}
                  />
                ))}
            </Flow>
            <View style={{ flexDirection: 'row', alignItems: 'center', gap: 12 }}>
              <T size={15} weight="bold" style={{ flex: 1 }}>How many?</T>
              <Stepper value={count} onChange={setCount} />
            </View>
            <PrimaryButton title={busy ? 'Adding…' : `Add ${count}`} fill={Palette.mintDeep} disabled={busy || !name.trim() || !zoneId} onPress={() => void addNew()} />
            <TextButton title="Scan something else" onPress={() => { setDraft(null); fired.current = false; }} />
          </Card>
        ) : (
          <>
            {permission?.granted ? (
              <View style={{ height: 260, borderRadius: 18, overflow: 'hidden', borderWidth: 2, borderColor: mode === 'add' ? Palette.mintDeep : Palette.pinkDeep }}>
                <CameraView
                  style={{ flex: 1 }}
                  facing="back"
                  barcodeScannerSettings={{ barcodeTypes: ['ean13', 'ean8', 'upc_a', 'upc_e'] }}
                  onBarcodeScanned={({ data }) => {
                    if (fired.current) return;
                    fired.current = true;
                    void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
                    void handle(data);
                  }}
                />
                {busy && (
                  <View style={{ position: 'absolute', inset: 0, alignItems: 'center', justifyContent: 'center', backgroundColor: 'rgba(0,0,0,0.25)' }}>
                    <ActivityIndicator color="#FFFFFF" />
                  </View>
                )}
              </View>
            ) : permission ? (
              <T size={14} color={Palette.inkSoft}>{"The camera isn't available (no permission, or a simulator). Type the number instead."}</T>
            ) : null}
            <T size={14} color={Palette.inkSoft}>
              {mode === 'add' ? 'Scan each thing as you put it away.' : 'Scan each thing as you finish it or throw it out.'}
            </T>
            <Card bordered style={{ gap: 8 }}>
              <Eyebrow text="Or type the number" />
              <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8 }}>
                <RetroTextField placeholder="e.g. 036000411287" value={typed} onChangeText={setTyped} onSubmitEditing={() => void handle(typed)} keyboardType="number-pad" style={{ flex: 1 }} />
                <TextButton title="Go" color={Palette.mintDeep} onPress={() => void handle(typed)} />
              </View>
            </Card>
          </>
        )}
      </Page>
    </>
  );
}

function Stepper({ value, onChange }: { value: number; onChange: (n: number) => void }) {
  const button = (icon: 'remove' | 'add', next: number, label: string) => (
    <Pressable
      onPress={() => onChange(Math.max(1, next))}
      accessibilityLabel={label}
      style={{ width: 40, height: 40, borderRadius: 20, alignItems: 'center', justifyContent: 'center', borderWidth: 2, borderColor: Palette.ink, backgroundColor: Palette.paper }}
    >
      <Ionicons name={icon} size={18} color={Palette.ink} />
    </Pressable>
  );
  return (
    <View style={{ flexDirection: 'row', alignItems: 'center', gap: 10 }}>
      {button('remove', value - 1, 'One fewer')}
      <T size={18} weight="bold" style={{ minWidth: 24, textAlign: 'center' }}>{String(value)}</T>
      {button('add', value + 1, 'One more')}
    </View>
  );
}
