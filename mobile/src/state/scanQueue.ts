import AsyncStorage from '@react-native-async-storage/async-storage';
import { deleteAsync, documentDirectory, makeDirectoryAsync, moveAsync } from 'expo-file-system/legacy';
import { SaveFormat, manipulateAsync } from 'expo-image-manipulator';
import { randomUUID } from 'expo-crypto';
import { AppState } from 'react-native';
import { create } from 'zustand';

import { errorMessage, type UUID } from '../lib/types';
import { inventoryApi, type FinalizeResult, type ScanJob } from '../services/inventoryApi';
import { useInventory } from './inventory';

// Shelf photos from a guided scan upload in the background, one at a time, and survive
// the app being closed: each photo is copied into the app's documents folder and the
// queue is saved to the phone. Failed uploads retry with a growing wait (up to 5 minutes).
// When the person taps Done and every photo is up, the scan is finalized for Claude.

const STORAGE_KEY = 'inventory-scan-queue-v1';
const MAX_EDGE = 2048;
const folder = () => `${documentDirectory}scan-queue/`;

type QueueState = {
  jobs: ScanJob[];
  /** Sessions the person finished; finalized once their photos are all up. */
  finishing: UUID[];
  results: Record<UUID, FinalizeResult>;
  hydrated: boolean;
  busy: boolean;

  hydrate: () => Promise<void>;
  /** Resizes a camera photo to at most 2048px, keeps a copy and queues it. */
  add: (photo: { uri: string; width: number; height: number }, target: { householdId: UUID; sessionId: UUID; locationId: UUID }) => Promise<ScanJob>;
  discard: (localId: string) => Promise<void>;
  finish: (sessionId: UUID) => Promise<void>;
  kick: () => Promise<void>;
};

let timer: ReturnType<typeof setTimeout> | undefined;

const backoff = (attempts: number) => Math.min(5 * 60_000, 3_000 * 2 ** Math.min(attempts, 7));

export const useScanQueue = create<QueueState>((set, get) => {
  const persist = () => AsyncStorage.setItem(STORAGE_KEY, JSON.stringify({ jobs: get().jobs, finishing: get().finishing })).catch(() => {});
  const update = (patch: Partial<QueueState>) => {
    set(patch);
    void persist();
  };

  function schedule() {
    clearTimeout(timer);
    const next = Math.min(...get().jobs.map((j) => j.nextTryAt));
    if (Number.isFinite(next)) timer = setTimeout(() => void get().kick(), Math.max(1_000, next - Date.now()));
  }

  async function finalizeReady() {
    for (const sessionId of get().finishing) {
      if (get().jobs.some((j) => j.sessionId === sessionId)) continue;
      try {
        const result = await inventoryApi().finalizeScan(sessionId);
        update({ results: { ...get().results, [sessionId]: result }, finishing: get().finishing.filter((s) => s !== sessionId) });
        void useInventory.getState().load();
      } catch {
        // offline: try again on the next kick
      }
    }
  }

  return {
    jobs: [],
    finishing: [],
    results: {},
    hydrated: false,
    busy: false,

    hydrate: async () => {
      if (get().hydrated) return;
      try {
        const saved = JSON.parse((await AsyncStorage.getItem(STORAGE_KEY)) ?? 'null') as Pick<QueueState, 'jobs' | 'finishing'> | null;
        set({ jobs: saved?.jobs ?? [], finishing: saved?.finishing ?? [], hydrated: true });
      } catch {
        set({ hydrated: true });
      }
      AppState.addEventListener('change', (state) => {
        if (state === 'active') void get().kick();
      });
      void get().kick();
    },

    add: async (photo, target) => {
      const scale = MAX_EDGE / Math.max(photo.width, photo.height);
      const resized = await manipulateAsync(
        photo.uri,
        scale < 1 ? [{ resize: photo.width >= photo.height ? { width: MAX_EDGE } : { height: MAX_EDGE } }] : [],
        { compress: 0.8, format: SaveFormat.JPEG },
      );
      const localId = randomUUID();
      await makeDirectoryAsync(folder(), { intermediates: true }).catch(() => {});
      const fileUri = `${folder()}${localId}.jpg`;
      await moveAsync({ from: resized.uri, to: fileUri });
      const job: ScanJob = {
        localId, ...target, fileUri, width: resized.width, height: resized.height,
        takenAt: new Date().toISOString(), attempts: 0, nextTryAt: 0,
      };
      update({ jobs: [...get().jobs, job] });
      void get().kick();
      return job;
    },

    discard: async (localId) => {
      const job = get().jobs.find((j) => j.localId === localId);
      if (!job) return;
      update({ jobs: get().jobs.filter((j) => j.localId !== localId) });
      await deleteAsync(job.fileUri, { idempotent: true }).catch(() => {});
      if (job.photoId) await inventoryApi().deleteScanPhoto(job.photoId).catch(() => {});
    },

    finish: async (sessionId) => {
      if (!get().finishing.includes(sessionId)) update({ finishing: [...get().finishing, sessionId] });
      await get().kick();
    },

    kick: async () => {
      if (get().busy || !get().hydrated) return;
      set({ busy: true });
      try {
        for (;;) {
          const job = get().jobs.find((j) => j.nextTryAt <= Date.now());
          if (!job) break;
          let current = job;
          try {
            if (!current.photoId) {
              // saved straight away, so a retry reuses the same row instead of reserving another
              current = await inventoryApi().reserveScanPhoto(current);
              update({ jobs: get().jobs.map((j) => (j.localId === current.localId ? current : j)) });
            }
            await inventoryApi().uploadScanPhoto(current);
            update({ jobs: get().jobs.filter((j) => j.localId !== current.localId) });
            await deleteAsync(current.fileUri, { idempotent: true }).catch(() => {});
          } catch (e) {
            const message = errorMessage(e);
            if (!current.photoId && /is already/i.test(message)) {
              // the scan was already handed to Claude; this photo can't join it any more
              update({ jobs: get().jobs.filter((j) => j.localId !== current.localId) });
              continue;
            }
            const attempts = current.attempts + 1;
            const failed = { ...current, attempts, nextTryAt: Date.now() + backoff(attempts), error: message };
            update({ jobs: get().jobs.map((j) => (j.localId === current.localId ? failed : j)) });
          }
        }
        await finalizeReady();
      } finally {
        set({ busy: false });
        schedule();
      }
    },
  };
});

/** Photos still on the phone for a session. */
export const pendingFor = (jobs: ScanJob[], sessionId: UUID | undefined) => (sessionId ? jobs.filter((j) => j.sessionId === sessionId) : []);
