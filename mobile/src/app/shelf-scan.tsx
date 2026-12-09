import Ionicons from '@expo/vector-icons/Ionicons';
import { CameraView, useCameraPermissions } from 'expo-camera';
import * as Haptics from 'expo-haptics';
import { router, Stack, useLocalSearchParams } from 'expo-router';
import { useEffect, useRef, useState } from 'react';
import { ActivityIndicator, Image, Pressable, ScrollView, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { Card, OutlineButton, Page, PrimaryButton, T } from '../components/ui';
import type { Area, StartedScan } from '../lib/inventory';
import { errorMessage } from '../lib/types';
import { inventoryApi } from '../services/inventoryApi';
import { useHub } from '../state/household';
import { useInventory } from '../state/inventory';
import { pendingFor, useScanQueue } from '../state/scanQueue';
import { Palette } from '../theme/theme';

/**
 * Guided shelf scan: walk the zones in order and take a still photo of each (two for a
 * wide shelf). Photos upload in the background while you keep going, and keep trying
 * if there is no signal. "Send to Claude" finishes the scan once every photo is up;
 * then ask Claude to read it through the connector.
 */
export default function ShelfScanScreen() {
  const params = useLocalSearchParams<{ area?: string }>();
  const area: Area = params.area === 'fridge' ? 'fridge' : 'pantry';
  const household = useInventory((s) => s.household);
  const flash = useHub((h) => h.flash);
  const queue = useScanQueue();
  const insets = useSafeAreaInsets();
  const [permission, requestPermission] = useCameraPermissions();
  const [scan, setScan] = useState<StartedScan | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [index, setIndex] = useState(0);
  const [finished, setFinished] = useState(false);
  const [capturing, setCapturing] = useState(false);
  const camera = useRef<CameraView>(null);

  useEffect(() => {
    if (permission && !permission.granted && permission.canAskAgain) void requestPermission();
  }, [permission, requestPermission]);

  useEffect(() => {
    if (!household) return;
    void queue.hydrate();
    inventoryApi()
      .startScan(household, area)
      .then((started) => {
        setScan(started);
        // resuming: start at the first zone without a photo
        const local = new Set(useScanQueue.getState().jobs.filter((j) => j.sessionId === started.session.id).map((j) => j.locationId));
        const first = started.zones.findIndex((z) => z.photos.length === 0 && !local.has(z.location_id));
        setIndex(Math.max(0, first));
      })
      .catch((e) => setError(errorMessage(e)));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [household, area]);

  if (error || !scan) {
    return (
      <View style={{ flex: 1, alignItems: 'center', justifyContent: 'center', padding: 32, gap: 16, backgroundColor: Palette.cream }}>
        <Stack.Screen options={{ headerShown: false }} />
        {error ? (
          <>
            <T color={Palette.inkSoft} style={{ textAlign: 'center' }}>{`Couldn't start the scan: ${error}`}</T>
            <OutlineButton title="Close" onPress={() => router.back()} style={{ width: 200 }} />
          </>
        ) : (
          <ActivityIndicator color={Palette.mintDeep} />
        )}
      </View>
    );
  }

  const sessionId = scan.session.id;
  const zones = scan.zones;
  const zone = zones[index];
  const mine = pendingFor(queue.jobs, sessionId);
  const photosFor = (locationId: string) => {
    const z = zones.find((x) => x.location_id === locationId);
    return (z?.photos.length ?? 0) + mine.filter((j) => j.locationId === locationId).length;
  };
  const total = zones.reduce((n, z) => n + photosFor(z.location_id), 0);

  const finish = () => {
    setFinished(true);
    void queue.finish(sessionId);
  };

  const capture = async () => {
    if (!camera.current || capturing || !household || !zone) return;
    setCapturing(true);
    try {
      const photo = await camera.current.takePictureAsync({ quality: 0.9, shutterSound: false });
      void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
      await queue.add(photo, { householdId: household, sessionId, locationId: zone.location_id });
    } catch (e) {
      flash(`Couldn't take the photo: ${errorMessage(e)}`);
    } finally {
      setCapturing(false);
    }
  };

  if (finished) {
    const result = queue.results[sessionId];
    const waiting = mine.length;
    return (
      <>
        <Stack.Screen options={{ headerShown: true, title: 'Scan sent', headerLeft: () => null }} />
        <Page>
          {result?.status === 'uploaded' ? (
            <Card fill={Palette.mint} style={{ gap: 8 }}>
              <T size={18} weight="bold" color={Palette.mintText}>All photos are up</T>
              <T size={14} color={Palette.mintText}>
                {`${result.photos} photos are ready for Claude. In Claude, with the Family Hub connector on, say: "Read my latest ${area} scan and update the inventory."`}
              </T>
            </Card>
          ) : (
            <Card fill={Palette.butter} style={{ gap: 8 }}>
              <View style={{ flexDirection: 'row', alignItems: 'center', gap: 10 }}>
                <ActivityIndicator color={Palette.butterText} />
                <T size={16} weight="bold" color={Palette.butterText}>
                  {waiting ? `Uploading: ${waiting} photo${waiting === 1 ? '' : 's'} to go` : 'Finishing up…'}
                </T>
              </View>
              <T size={13} color={Palette.butterText}>
                {"You can close this. Photos keep uploading in the background and retry when there's signal; the Kitchen tab shows when they're done."}
              </T>
              {mine.some((j) => j.error) && <T size={12} color={Palette.butterText}>{`Last problem: ${mine.find((j) => j.error)?.error}`}</T>}
            </Card>
          )}
          {result && result.missing.length > 0 && (
            <T size={13} color={Palette.pinkText}>{`${result.missing.length} photo${result.missing.length === 1 ? '' : 's'} never arrived. Scan those shelves again.`}</T>
          )}
          <PrimaryButton title="Done" fill={Palette.mintDeep} onPress={() => router.back()} />
        </Page>
      </>
    );
  }

  const zonePhotos = mine.filter((j) => j.locationId === zone?.location_id);
  const sentEarlier = zone?.photos.length ?? 0;
  const last = index === zones.length - 1;

  return (
    <View style={{ flex: 1, backgroundColor: '#000000' }}>
      <Stack.Screen options={{ headerShown: false }} />
      <View style={{ paddingTop: insets.top + 6, paddingHorizontal: 12, gap: 8, backgroundColor: Palette.ink }}>
        <View style={{ flexDirection: 'row', alignItems: 'center' }}>
          <Pressable onPress={() => router.back()} hitSlop={10} style={{ minHeight: 40, justifyContent: 'center' }}>
            <T size={15} weight="bold" color={Palette.cream}>Close</T>
          </Pressable>
          <View style={{ flex: 1, alignItems: 'center' }}>
            <T size={12} weight="bold" color={Palette.lineDark}>{`${scan.resumed ? 'RESUMED · ' : ''}ZONE ${index + 1} OF ${zones.length}`}</T>
          </View>
          <Pressable onPress={finish} hitSlop={10} disabled={total === 0} style={{ minHeight: 40, justifyContent: 'center', opacity: total ? 1 : 0.4 }}>
            <T size={15} weight="bold" color={Palette.mintMid}>Finish</T>
          </Pressable>
        </View>
        <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={{ gap: 6, paddingBottom: 10 }}>
          {zones.map((z, i) => {
            const n = photosFor(z.location_id);
            const current = i === index;
            return (
              <Pressable
                key={z.location_id}
                onPress={() => setIndex(i)}
                style={{
                  flexDirection: 'row', alignItems: 'center', gap: 4, paddingHorizontal: 10, minHeight: 30, borderRadius: 15,
                  backgroundColor: current ? Palette.cream : n ? Palette.mintDeep : 'transparent',
                  borderWidth: 1.5, borderColor: current ? Palette.cream : n ? Palette.mintDeep : Palette.inkSoft,
                }}
              >
                {n > 0 && !current && <Ionicons name="checkmark" size={12} color="#FFFFFF" />}
                <T size={12} weight="bold" color={current ? Palette.ink : '#FFFFFF'}>{z.zone}</T>
              </Pressable>
            );
          })}
        </ScrollView>
      </View>

      <View style={{ flex: 1 }}>
        {permission?.granted ? (
          <CameraView ref={camera} style={{ flex: 1 }} facing="back" animateShutter />
        ) : (
          <View style={{ flex: 1, alignItems: 'center', justifyContent: 'center', padding: 32 }}>
            <T color={Palette.cream} style={{ textAlign: 'center' }}>
              {permission ? 'The camera needs permission: allow it in Settings for Family Hub.' : ''}
            </T>
          </View>
        )}
        <View pointerEvents="none" style={{ position: 'absolute', top: 12, left: 12, right: 12, alignItems: 'center' }}>
          <View style={{ backgroundColor: 'rgba(46,42,38,0.75)', borderRadius: 14, paddingHorizontal: 14, paddingVertical: 8, alignItems: 'center' }}>
            <T size={20} weight="bold" color={Palette.cream}>{zone?.zone ?? ''}</T>
            <T size={12} color={Palette.lineDark}>
              {zone?.zone === 'Freezer'
                ? 'Open the freezer and get every shelf in.'
                : 'Step back so the whole shelf fits. Wide shelf? Take two, left then right.'}
            </T>
          </View>
        </View>
      </View>

      <View style={{ paddingBottom: insets.bottom + 12, paddingTop: 12, paddingHorizontal: 16, gap: 10, backgroundColor: Palette.ink }}>
        <View style={{ flexDirection: 'row', gap: 6, minHeight: 48, alignItems: 'center' }}>
          {zonePhotos.map((j) => (
            <Pressable key={j.localId} onLongPress={() => void queue.discard(j.localId)} accessibilityLabel="Photo taken. Long press to delete">
              <Image source={{ uri: j.fileUri }} style={{ width: 48, height: 48, borderRadius: 8, borderWidth: 1.5, borderColor: Palette.cream }} />
            </Pressable>
          ))}
          <T size={12} color={Palette.lineDark} style={{ flex: 1 }}>
            {zonePhotos.length || sentEarlier
              ? `${zonePhotos.length + sentEarlier} photo${zonePhotos.length + sentEarlier === 1 ? '' : 's'} of this zone${sentEarlier ? ` (${sentEarlier} sent earlier)` : ''}${zonePhotos.length ? '. Long press one to delete it.' : ''}`
              : 'No photo of this zone yet.'}
          </T>
        </View>
        <View style={{ flexDirection: 'row', alignItems: 'center' }}>
          <Pressable onPress={() => setIndex(Math.max(0, index - 1))} disabled={index === 0} hitSlop={10} style={{ flex: 1, opacity: index === 0 ? 0.3 : 1 }}>
            <T size={15} weight="bold" color={Palette.cream}>‹ Back</T>
          </Pressable>
          <Pressable
            onPress={() => void capture()}
            disabled={capturing || !permission?.granted}
            accessibilityLabel={`Take a photo of ${zone?.zone ?? 'this zone'}`}
            style={{ width: 74, height: 74, borderRadius: 37, borderWidth: 4, borderColor: Palette.cream, alignItems: 'center', justifyContent: 'center' }}
          >
            <View style={{ width: 58, height: 58, borderRadius: 29, backgroundColor: capturing ? Palette.lineDark : Palette.cream }} />
          </Pressable>
          <Pressable
            onPress={() => (last ? finish() : setIndex(index + 1))}
            disabled={last && total === 0}
            hitSlop={10}
            style={{ flex: 1, alignItems: 'flex-end', opacity: last && total === 0 ? 0.3 : 1 }}
          >
            <T size={15} weight="bold" color={last ? Palette.mintMid : Palette.cream}>
              {last ? 'Finish' : zonePhotos.length || sentEarlier ? 'Next ›' : 'Skip ›'}
            </T>
          </Pressable>
        </View>
      </View>
    </View>
  );
}
