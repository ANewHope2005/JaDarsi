import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  getDisplayBasename,
  inferMimeTypeFromFilename,
  isSupportedImageFile,
  normalizeImageFilename,
} from './imageRefs';

const DB_NAME = 'jadarsi_media_db';
const DB_VERSION = 1;
const STORE_NAME = 'session_images';
const SESSION_INDEX = 'by_session';

export interface SessionImageRecord {
  id: string;
  sessionId: string;
  normalizedName: string;
  filename: string;
  mimeType: string;
  size: number;
  blob: Blob;
  createdAt: string;
}

export interface SessionImageView {
  id: string;
  sessionId: string;
  normalizedName: string;
  filename: string;
  mimeType: string;
  size: number;
  createdAt: string;
  objectUrl: string;
}

export interface UploadSessionImageInput {
  file: File;
  overrideTargetFilename?: string;
}

type StoreListener = (sessionId?: string) => void;
const listeners = new Set<StoreListener>();

function notifyImageStoreChanged(sessionId?: string) {
  listeners.forEach((listener) => {
    try {
      listener(sessionId);
    } catch {
      // ignore subscriber errors
    }
  });
}

export function subscribeImageStore(listener: StoreListener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

let cachedDbPromise: Promise<IDBDatabase> | null = null;

function openImageDb(): Promise<IDBDatabase> {
  if (typeof window === 'undefined' || !('indexedDB' in window)) {
    return Promise.reject(new Error('IndexedDB در این مرورگر پشتیبانی نمی‌شود.'));
  }

  if (cachedDbPromise) return cachedDbPromise;

  cachedDbPromise = new Promise<IDBDatabase>((resolve, reject) => {
    const request = window.indexedDB.open(DB_NAME, DB_VERSION);

    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(STORE_NAME)) {
        const store = db.createObjectStore(STORE_NAME, { keyPath: 'id' });
        store.createIndex(SESSION_INDEX, 'sessionId', { unique: false });
      }
    };

    request.onsuccess = () => {
      const db = request.result;
      db.onversionchange = () => {
        db.close();
        cachedDbPromise = null;
      };
      db.onclose = () => {
        cachedDbPromise = null;
      };
      resolve(db);
    };

    request.onerror = () => {
      cachedDbPromise = null;
      reject(request.error ?? new Error('خطا در باز کردن پایگاه داده تصاویر (IndexedDB).'));
    };

    request.onblocked = () => {
      cachedDbPromise = null;
      reject(new Error('دسترسی به پایگاه داده تصاویر مسدود شده است.'));
    };
  });

  return cachedDbPromise;
}

export function makeSessionImageKey(sessionId: string, normalizedName: string): string {
  return `${sessionId}::${normalizedName}`;
}

export async function getSessionImages(sessionId: string): Promise<SessionImageRecord[]> {
  if (!sessionId) return [];
  const db = await openImageDb();
  return new Promise<SessionImageRecord[]>((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, 'readonly');
    const store = tx.objectStore(STORE_NAME);
    const index = store.index(SESSION_INDEX);
    const req = index.getAll(IDBKeyRange.only(sessionId));

    req.onsuccess = () => {
      const rows = (req.result as SessionImageRecord[]) ?? [];
      rows.sort((a, b) => a.filename.localeCompare(b.filename, 'fa'));
      resolve(rows);
    };
    req.onerror = () => {
      reject(req.error ?? new Error('خطا در خواندن تصاویر جلسه از IndexedDB.'));
    };
  });
}

export async function saveSessionImages(
  sessionId: string,
  files: File[],
  options?: { expectedFilename?: string }
): Promise<{ saved: SessionImageRecord[]; skippedNames: string[] }> {
  if (!sessionId) {
    throw new Error('شناسه جلسه معتبر نیست.');
  }

  const validFiles: File[] = [];
  const skippedNames: string[] = [];

  for (const file of files) {
    if (isSupportedImageFile(file)) {
      validFiles.push(file);
    } else {
      skippedNames.push(file.name);
    }
  }

  if (validFiles.length === 0) {
    return { saved: [], skippedNames };
  }

  const now = new Date().toLocaleDateString('fa-IR', {
    year: 'numeric',
    month: 'short',
    day: 'numeric',
  });

  // Read binary data BEFORE opening the IDB readwrite transaction so the transaction never auto-commits during await
  const preparedRecords: SessionImageRecord[] = [];
  const useExpectedAlias =
    validFiles.length === 1 &&
    Boolean(options?.expectedFilename) &&
    normalizeImageFilename(options!.expectedFilename!) !== '';

  for (const file of validFiles) {
    const mimeType = file.type || inferMimeTypeFromFilename(file.name);
    const buffer = await file.arrayBuffer();
    const detachedBlob = new Blob([buffer], { type: mimeType });

    let displayFilename = getDisplayBasename(file.name) || file.name;
    let normalizedName = normalizeImageFilename(file.name);

    if (useExpectedAlias && options?.expectedFilename) {
      const expectedNorm = normalizeImageFilename(options.expectedFilename);
      if (expectedNorm && expectedNorm !== normalizedName) {
        normalizedName = expectedNorm;
        displayFilename = getDisplayBasename(options.expectedFilename) || displayFilename;
      }
    }

    if (!normalizedName) continue;

    preparedRecords.push({
      id: makeSessionImageKey(sessionId, normalizedName),
      sessionId,
      normalizedName,
      filename: displayFilename,
      mimeType,
      size: detachedBlob.size,
      blob: detachedBlob,
      createdAt: now,
    });
  }

  if (preparedRecords.length === 0) {
    return { saved: [], skippedNames };
  }

  const db = await openImageDb();
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, 'readwrite');
    const store = tx.objectStore(STORE_NAME);
    for (const rec of preparedRecords) {
      store.put(rec);
    }
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error ?? new Error('خطا در ذخیره تصویر در IndexedDB.'));
    tx.onabort = () => reject(tx.error ?? new Error('ذخیره‌سازی تصویر در IndexedDB لغو شد.'));
  });

  notifyImageStoreChanged(sessionId);
  return { saved: preparedRecords, skippedNames };
}

export async function deleteSessionImage(
  sessionId: string,
  normalizedName: string
): Promise<void> {
  if (!sessionId || !normalizedName) return;
  const db = await openImageDb();
  const key = makeSessionImageKey(sessionId, normalizedName);

  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, 'readwrite');
    tx.objectStore(STORE_NAME).delete(key);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error ?? new Error('خطا در حذف تصویر از IndexedDB.'));
  });

  notifyImageStoreChanged(sessionId);
}

export async function deleteAllSessionImages(sessionId: string): Promise<void> {
  if (!sessionId) return;
  const db = await openImageDb();

  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, 'readwrite');
    const store = tx.objectStore(STORE_NAME);
    const index = store.index(SESSION_INDEX);
    const req = index.getAllKeys(IDBKeyRange.only(sessionId));

    req.onsuccess = () => {
      const keys = req.result ?? [];
      for (const k of keys) {
        store.delete(k);
      }
    };
    req.onerror = () => {
      reject(req.error ?? new Error('خطا در حذف تصاویر جلسه.'));
    };

    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error ?? new Error('خطا در پاک‌سازی تصاویر جلسه.'));
  });

  notifyImageStoreChanged(sessionId);
}

export async function deleteMultipleSessionImages(sessionIds: string[]): Promise<void> {
  for (const id of sessionIds) {
    await deleteAllSessionImages(id);
  }
}

export async function moveSessionImages(
  fromSessionId: string,
  toSessionId: string
): Promise<void> {
  if (!fromSessionId || !toSessionId || fromSessionId === toSessionId) return;
  const records = await getSessionImages(fromSessionId);
  if (records.length === 0) return;

  const db = await openImageDb();
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, 'readwrite');
    const store = tx.objectStore(STORE_NAME);

    for (const rec of records) {
      store.put({
        ...rec,
        id: makeSessionImageKey(toSessionId, rec.normalizedName),
        sessionId: toSessionId,
      });
      store.delete(rec.id);
    }

    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error ?? new Error('خطا در انتقال تصاویر جلسه.'));
  });

  notifyImageStoreChanged(fromSessionId);
  notifyImageStoreChanged(toSessionId);
}

export function useSessionImages(sessionId: string | null) {
  const [images, setImages] = useState<SessionImageView[]>([]);
  const [isLoading, setIsLoading] = useState<boolean>(Boolean(sessionId));
  const [error, setError] = useState<string | null>(null);
  const prevImagesRef = useRef<SessionImageView[]>([]);

  // Revoke superseded Object URLs safely after React commits the updated list
  useEffect(() => {
    const prev = prevImagesRef.current;
    prevImagesRef.current = images;
    const activeSet = new Set(images.map((item) => item.objectUrl));
    for (const oldItem of prev) {
      if (!activeSet.has(oldItem.objectUrl)) {
        URL.revokeObjectURL(oldItem.objectUrl);
      }
    }
  }, [images]);

  // Final cleanup on unmount
  useEffect(() => {
    return () => {
      for (const item of prevImagesRef.current) {
        URL.revokeObjectURL(item.objectUrl);
      }
      prevImagesRef.current = [];
    };
  }, []);

  useEffect(() => {
    let cancelled = false;

    const load = async () => {
      if (!sessionId) {
        setImages([]);
        setIsLoading(false);
        setError(null);
        return;
      }

      setIsLoading(true);
      try {
        const records = await getSessionImages(sessionId);
        if (cancelled) return;
        const nextViews: SessionImageView[] = records.map((rec) => ({
          id: rec.id,
          sessionId: rec.sessionId,
          normalizedName: rec.normalizedName,
          filename: rec.filename,
          mimeType: rec.mimeType,
          size: rec.size,
          createdAt: rec.createdAt,
          objectUrl: URL.createObjectURL(rec.blob),
        }));
        if (cancelled) {
          nextViews.forEach((v) => URL.revokeObjectURL(v.objectUrl));
          return;
        }
        setImages(nextViews);
        setError(null);
      } catch (err) {
        if (!cancelled) {
          setImages([]);
          setError(err instanceof Error ? err.message : 'خطا در بارگذاری تصاویر جلسه.');
        }
      } finally {
        if (!cancelled) {
          setIsLoading(false);
        }
      }
    };

    void load();
    const unsubscribe = subscribeImageStore((changedSessionId) => {
      if (!changedSessionId || changedSessionId === sessionId) {
        void load();
      }
    });

    return () => {
      cancelled = true;
      unsubscribe();
    };
  }, [sessionId]);

  const imagesByKey = useMemo(() => {
    const map = new Map<string, SessionImageView>();
    for (const img of images) {
      map.set(img.normalizedName, img);
    }
    return map;
  }, [images]);

  const uploadImages = useCallback(
    async (fileList: FileList | File[], expectedFilename?: string) => {
      if (!sessionId) return { saved: [], skippedNames: [] };
      const arr = Array.isArray(fileList) ? fileList : Array.from(fileList);
      return saveSessionImages(sessionId, arr, { expectedFilename });
    },
    [sessionId]
  );

  const removeImage = useCallback(
    async (normalizedName: string) => {
      if (!sessionId) return;
      await deleteSessionImage(sessionId, normalizedName);
    },
    [sessionId]
  );

  const clearImages = useCallback(async () => {
    if (!sessionId) return;
    await deleteAllSessionImages(sessionId);
  }, [sessionId]);

  return {
    images,
    imagesByKey,
    isLoading,
    error,
    uploadImages,
    removeImage,
    clearImages,
  };
}
