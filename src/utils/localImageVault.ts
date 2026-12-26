import { generateSafeId } from './grimoireLogic';

const DB_NAME = 'nocturne_grimoire_images_v1';
const DB_VERSION = 1;
const STORE_NAME = 'images';
const MAX_INPUT_FILE_BYTES = 15 * 1024 * 1024; // 15 MB raw file limit
const MAX_IMAGE_SIDE_PX = 1600;
const ALLOWED_MIME_TYPES = new Set(['image/jpeg', 'image/png', 'image/webp', 'image/gif']);

interface StoredImageRecord {
  id: string;
  name: string;
  mimeType: string;
  blob: Blob;
  sizeBytes: number;
  createdAt: number;
}

const objectUrlCache = new Map<string, string>();
let dbPromise: Promise<IDBDatabase> | null = null;

export function isIdbImageUrl(url: string): boolean {
  return typeof url === 'string' && url.startsWith('idb://');
}

export function extractIdbKey(url: string): string | null {
  if (!isIdbImageUrl(url)) return null;
  const key = url.slice('idb://'.length).trim();
  return /^[a-zA-Z0-9_-]{4,128}$/.test(key) ? key : null;
}

const FAST_PASS_MAX_BYTES = 1.5 * 1024 * 1024; // Store directly if <= 1.5 MB and within max dimensions

function resolveAllowedMimeType(file: File): string | null {
  if (ALLOWED_MIME_TYPES.has(file.type)) {
    return file.type;
  }
  const lower = (file.name || '').toLowerCase();
  if (lower.endsWith('.jpg') || lower.endsWith('.jpeg')) return 'image/jpeg';
  if (lower.endsWith('.png')) return 'image/png';
  if (lower.endsWith('.webp')) return 'image/webp';
  if (lower.endsWith('.gif')) return 'image/gif';
  return null;
}

function openVaultDb(): Promise<IDBDatabase> {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise<IDBDatabase>((resolve, reject) => {
    if (typeof indexedDB === 'undefined') {
      dbPromise = null;
      reject(new Error('IndexedDB no está disponible en este navegador.'));
      return;
    }
    const request = indexedDB.open(DB_NAME, DB_VERSION);
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(STORE_NAME)) {
        db.createObjectStore(STORE_NAME, { keyPath: 'id' });
      }
    };
    request.onsuccess = () => resolve(request.result);
    request.onblocked = () => {
      dbPromise = null;
      reject(new Error('La bóveda local de imágenes está bloqueada en otra pestaña.'));
    };
    request.onerror = () => {
      dbPromise = null;
      reject(request.error ?? new Error('No se pudo abrir la bóveda local de imágenes.'));
    };
  });
  return dbPromise;
}

async function optimizeImageToBlob(
  file: File,
  mimeType: string
): Promise<{ blob: Blob; mimeType: string }> {
  // Keep animated GIFs intact if reasonably sized
  if (mimeType === 'image/gif' && file.size <= 4 * 1024 * 1024) {
    return { blob: file, mimeType: 'image/gif' };
  }

  return new Promise((resolve, reject) => {
    const tempUrl = URL.createObjectURL(file);
    const img = new Image();
    img.onerror = () => {
      URL.revokeObjectURL(tempUrl);
      reject(new Error('El archivo seleccionado no es una imagen válida.'));
    };
    img.onload = () => {
      let width = img.naturalWidth || img.width;
      let height = img.naturalHeight || img.height;
      if (!width || !height) {
        URL.revokeObjectURL(tempUrl);
        reject(new Error('No se pudieron leer las dimensiones de la imagen.'));
        return;
      }

      // Fast path: already within target dimensions and lightweight -> store original binary directly
      if (
        width <= MAX_IMAGE_SIDE_PX &&
        height <= MAX_IMAGE_SIDE_PX &&
        file.size <= FAST_PASS_MAX_BYTES
      ) {
        URL.revokeObjectURL(tempUrl);
        resolve({ blob: file, mimeType });
        return;
      }

      if (width > MAX_IMAGE_SIDE_PX || height > MAX_IMAGE_SIDE_PX) {
        if (width >= height) {
          height = Math.max(1, Math.round((height * MAX_IMAGE_SIDE_PX) / width));
          width = MAX_IMAGE_SIDE_PX;
        } else {
          width = Math.max(1, Math.round((width * MAX_IMAGE_SIDE_PX) / height));
          height = MAX_IMAGE_SIDE_PX;
        }
      }

      const canvas = document.createElement('canvas');
      canvas.width = width;
      canvas.height = height;
      const ctx = canvas.getContext('2d');
      if (!ctx) {
        URL.revokeObjectURL(tempUrl);
        resolve({ blob: file, mimeType });
        return;
      }

      ctx.drawImage(img, 0, 0, width, height);
      URL.revokeObjectURL(tempUrl);
      const preferredType = mimeType === 'image/png' ? 'image/webp' : 'image/jpeg';

      canvas.toBlob(
        (blob) => {
          if (blob) {
            resolve({ blob, mimeType: blob.type || preferredType });
            return;
          }
          // Fallback to JPEG if WebP encoding is unsupported
          canvas.toBlob(
            (jpgBlob) => {
              if (!jpgBlob) {
                resolve({ blob: file, mimeType });
                return;
              }
              resolve({ blob: jpgBlob, mimeType: 'image/jpeg' });
            },
            'image/jpeg',
            0.84
          );
        },
        preferredType,
        0.84
      );
    };
    img.src = tempUrl;
  });
}

function blobToDataUrl(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error('No se pudo convertir la imagen.'));
    reader.onload = () => resolve(String(reader.result || ''));
    reader.readAsDataURL(blob);
  });
}

export async function processAndStoreImageFile(file: File): Promise<{
  id: string;
  name: string;
  url: string;
  sizeBytes: number;
}> {
  const detectedMime = resolveAllowedMimeType(file);
  if (!detectedMime) {
    throw new Error('Formato no permitido. Usa imágenes JPG, PNG, WEBP o GIF.');
  }
  if (file.size > MAX_INPUT_FILE_BYTES) {
    throw new Error('La imagen supera el límite de 15 MB.');
  }

  const { blob, mimeType } = await optimizeImageToBlob(file, detectedMime);
  const id = generateSafeId('img');
  const safeName = (file.name || `imagen_${id.slice(-4)}`).slice(0, 60);

  try {
    const db = await openVaultDb();
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readwrite');
      const store = tx.objectStore(STORE_NAME);
      const record: StoredImageRecord = {
        id,
        name: safeName,
        mimeType,
        blob,
        sizeBytes: blob.size,
        createdAt: Date.now(),
      };
      store.put(record);
      tx.oncomplete = () => resolve();
      tx.onabort = () => reject(tx.error ?? new Error('Transacción abortada en IndexedDB.'));
      tx.onerror = () => reject(tx.error ?? new Error('Error guardando imagen en IndexedDB.'));
    });

    const idbUrl = `idb://${id}`;
    const objectUrl = URL.createObjectURL(blob);
    objectUrlCache.set(id, objectUrl);

    return {
      id,
      name: safeName,
      url: idbUrl,
      sizeBytes: blob.size,
    };
  } catch {
    // Graceful fallback to Data URL only if IndexedDB is blocked in private mode
    const dataUrl = await blobToDataUrl(blob);
    return {
      id,
      name: safeName,
      url: dataUrl,
      sizeBytes: blob.size,
    };
  }
}

export async function resolveVaultImageUrl(url: string): Promise<string | null> {
  const key = extractIdbKey(url);
  if (!key) return url;

  const cached = objectUrlCache.get(key);
  if (cached) return cached;

  try {
    const db = await openVaultDb();
    const record = await new Promise<StoredImageRecord | undefined>((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readonly');
      const req = tx.objectStore(STORE_NAME).get(key);
      req.onsuccess = () => resolve(req.result as StoredImageRecord | undefined);
      req.onerror = () => reject(req.error);
    });

    if (!record || !(record.blob instanceof Blob)) {
      return null;
    }

    const objectUrl = URL.createObjectURL(record.blob);
    objectUrlCache.set(key, objectUrl);
    return objectUrl;
  } catch {
    return null;
  }
}

export async function deleteVaultImage(url: string): Promise<void> {
  const key = extractIdbKey(url);
  if (!key) return;

  const cached = objectUrlCache.get(key);
  if (cached) {
    URL.revokeObjectURL(cached);
    objectUrlCache.delete(key);
  }

  try {
    const db = await openVaultDb();
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readwrite');
      tx.objectStore(STORE_NAME).delete(key);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  } catch {
    // Ignore deletion errors if DB is unavailable
  }
}

export async function getVaultStorageStats(): Promise<{ count: number; totalBytes: number }> {
  try {
    const db = await openVaultDb();
    return await new Promise<{ count: number; totalBytes: number }>((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readonly');
      const req = tx.objectStore(STORE_NAME).getAll();
      req.onsuccess = () => {
        const rows = (req.result as StoredImageRecord[]) || [];
        const totalBytes = rows.reduce((sum, item) => sum + (item.sizeBytes || item.blob?.size || 0), 0);
        resolve({ count: rows.length, totalBytes });
      };
      req.onerror = () => reject(req.error);
    });
  } catch {
    return { count: 0, totalBytes: 0 };
  }
}

export function formatBytesCompact(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 KB';
  if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}
