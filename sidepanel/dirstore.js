/**
 * 目录选择句柄的持久化与文件写入。
 * Chrome 的 chrome.downloads API 不允许传绝对路径，但 File System Access API
 * 在用户通过系统对话框选过目录后，可以直接把文件写入该目录（含任意磁盘路径）。
 *
 * 注意：showDirectoryPicker 在扩展的 popup / sidePanel 上下文存在已知问题，
 * 因此目录选择放在独立的扩展标签页 picker.html 中执行，句柄通过 IndexedDB 共享。
 */

const DB_NAME = 'ecommerce-image-downloader-fs';
// v1.3.6 及更早版本使用过的旧库名；首次读取时会自动把旧句柄迁移到新库
const LEGACY_DB_NAMES = ['jd-image-downloader-fs'];
const DB_VERSION = 1;
const STORE = 'handles';
const KEY = 'targetDir';

function openDBByName(name) {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(name, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE)) db.createObjectStore(STORE);
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

function openDB() {
  return openDBByName(DB_NAME);
}

async function readHandleFrom(name) {
  try {
    const db = await openDBByName(name);
    return await new Promise((resolve, reject) => {
      const tx = db.transaction(STORE, 'readonly');
      const req = tx.objectStore(STORE).get(KEY);
      req.onsuccess = () => resolve(req.result || null);
      req.onerror = () => reject(req.error);
      tx.oncomplete = () => db.close();
    });
  } catch (err) {
    return null;
  }
}

export async function getDirHandle() {
  const cur = await readHandleFrom(DB_NAME);
  if (cur) return cur;
  // 首次升级到新库名：把旧库里保存的目录授权句柄迁移过来，避免用户重新选择文件夹
  for (const legacyName of LEGACY_DB_NAMES) {
    const legacy = await readHandleFrom(legacyName);
    if (legacy) {
      try {
        await setDirHandle(legacy);
      } catch (err) {
        /* 迁移失败不影响本次使用 */
      }
      return legacy;
    }
  }
  return null;
}

export async function setDirHandle(handle) {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE, 'readwrite');
    tx.objectStore(STORE).put(handle || null, KEY);
    tx.oncomplete = () => {
      db.close();
      resolve();
    };
    tx.onerror = () => reject(tx.error);
  });
}

export async function clearDirHandle() {
  return setDirHandle(null);
}

/** 检查目录写权限；request=true 时可在用户手势中弹出授权确认。 */
export async function dirPermission(handle, request = false) {
  if (!handle || typeof handle.queryPermission !== 'function') return 'unsupported';
  const opt = { mode: 'readwrite' };
  try {
    const cur = await handle.queryPermission(opt);
    if (cur === 'granted') return 'granted';
    if (request && typeof handle.requestPermission === 'function') {
      return (await handle.requestPermission(opt)) === 'granted' ? 'granted' : 'denied';
    }
    return cur === 'prompt' ? 'prompt' : 'denied';
  } catch (err) {
    return 'denied';
  }
}

/** 清洗单级目录名或文件名，防止路径穿越与非法字符。 */
export function sanitizeSegment(name, fallback = '未命名', maxLen = 90) {
  const out = String(name || '')
    .replace(/[\\/:*?"<>|\x00-\x1f]/g, '_')
    .replace(/\s+/g, ' ')
    .replace(/^[.\s]+|[.\s]+$/g, '')
    .trim()
    .slice(0, maxLen);
  return out || fallback;
}

/** 在已授权目录下按相对路径写文件；同名文件自动加 _2、_3 后缀，不覆盖。 */
export async function writeFileToDir(root, relativePath, data) {
  const parts = String(relativePath || '')
    .replace(/\\/g, '/')
    .split('/')
    .filter((p) => p && p !== '.' && p !== '..');
  if (!parts.length) throw new Error('文件路径无效');

  let dir = root;
  for (let i = 0; i < parts.length - 1; i++) {
    dir = await dir.getDirectoryHandle(sanitizeSegment(parts[i], `目录${i + 1}`), { create: true });
  }

  const raw = sanitizeSegment(parts[parts.length - 1], '未命名文件', 120);
  const dot = raw.lastIndexOf('.');
  const base = dot > 0 ? raw.slice(0, dot) : raw;
  const ext = dot > 0 ? raw.slice(dot) : '';
  let name = raw;
  for (let n = 2; ; n++) {
    let exists = false;
    try {
      await dir.getFileHandle(name);
      exists = true;
    } catch (err) {
      if (err && err.name !== 'NotFoundError') throw err;
    }
    if (!exists) break;
    name = `${base.slice(0, 110 - String(n).length - ext.length)}_${n}${ext}`;
  }

  const fh = await dir.getFileHandle(name, { create: true });
  const writable = await fh.createWritable();
  try {
    await writable.write(data);
    await writable.close();
  } catch (err) {
    await writable.abort().catch(() => {});
    throw err;
  }
  return name;
}
