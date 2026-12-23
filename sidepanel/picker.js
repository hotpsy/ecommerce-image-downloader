import { getDirHandle, setDirHandle, dirPermission } from './dirstore.js';

const status = document.getElementById('status');
const btnPick = document.getElementById('btnPick');
const btnClose = document.getElementById('btnClose');
const btnDone = document.getElementById('btnDone');
const btnSkip = document.getElementById('btnSkip');
const pathRow = document.getElementById('pathRow');
const dirPathInput = document.getElementById('dirPathInput');

let current = null;
getDirHandle().then((h) => {
  current = h;
}).catch(() => {});

function setStatus(text, kind = '') {
  status.textContent = text;
  status.className = 'status' + (kind ? ' ' + kind : '');
}

function normalizeDirPath(raw) {
  let s = String(raw || '').trim().replace(/^["']|["']$/g, '').replace(/\//g, '\\');
  if (!s) return '';
  const unc = s.startsWith('\\\\');
  const drive = !unc ? s.match(/^[a-zA-Z]:/) : null;
  const prefix = drive ? drive[0] : unc ? '\\\\' : '';
  let rest = drive ? s.slice(2) : unc ? s.slice(2) : s;
  rest = rest.replace(/[:*?"<>|\x00-\x1f]/g, '').replace(/\\+/g, '\\');
  s = prefix + rest;
  if (/^[a-zA-Z]:\\/.test(s) && s.length > 3) s = s.replace(/\\+$/, '');
  return s;
}

async function pickFolder() {
  if (typeof window.showDirectoryPicker !== 'function') {
    setStatus('当前浏览器不支持文件夹选择，请使用侧边栏的「逐文件弹窗选择保存位置」兼容模式。', 'err');
    return;
  }
  btnPick.disabled = true;
  setStatus('请在系统对话框中选择目标文件夹…');
  try {
    let handle = await window.showDirectoryPicker({
      mode: 'readwrite',
      id: 'ecommerce-image-downloader-dir',
      startIn: current || 'downloads',
    });
    // Windows 不允许普通权限直接往盘根目录写文件，自动落到根目录下的专用文件夹
    if (/^(?:[a-zA-Z]:|\\|\/)$/.test(String(handle.name || '').trim())) {
      try {
        handle = await handle.getDirectoryHandle('电商商品图', { create: true });
      } catch (err) {
        setStatus(
          `选中的是磁盘根目录，且无法在其中创建「电商商品图」文件夹（${(err && err.name) || '权限不足'}）。请改选一个普通文件夹，例如 D:\\图片。`,
          'err'
        );
        return;
      }
    }
    const perm = await dirPermission(handle, true);
    if (perm !== 'granted') {
      setStatus('未获得该文件夹的写入权限，请换一个文件夹重试。', 'err');
      return;
    }
    await setDirHandle(handle);
    current = handle;
    await chrome.storage.local.set({ dirPickSignal: Date.now(), dirPickName: handle.name });

    // 若之前标注过同名文件夹的真实路径，预填以便确认；换了文件夹则清空旧路径
    const saved = await chrome.storage.local.get('settings');
    const prev = normalizeDirPath(saved.settings && saved.settings.dirPath);
    const leaf = prev.split('\\').pop();
    if (leaf === handle.name) {
      dirPathInput.value = prev;
    } else {
      dirPathInput.value = '';
      await chrome.storage.local.set({ dirPickPath: '' });
    }
    pathRow.hidden = false;
    btnDone.hidden = false;
    btnSkip.hidden = false;
    btnPick.hidden = true;
    setStatus(`已选择文件夹「${handle.name}」。请在下方粘贴它的真实电脑路径，然后点「完成」。`, 'ok');
    dirPathInput.focus();
  } catch (err) {
    const name = err && err.name;
    if (name === 'AbortError') {
      setStatus('已取消选择。可再次点击按钮重试，或直接关闭本页面。');
    } else {
      setStatus(
        `选择失败：${(err && err.message) || err}。可重试；若反复失败，请在侧边栏使用「逐文件弹窗选择保存位置」。`,
        'err'
      );
    }
  } finally {
    btnPick.disabled = false;
  }
}

btnPick.addEventListener('click', pickFolder);
btnClose.addEventListener('click', () => window.close());
btnDone.addEventListener('click', async () => {
  const path = normalizeDirPath(dirPathInput.value);
  if (!path) {
    setStatus('请先粘贴或输入该文件夹在电脑上的真实路径（可从资源管理器地址栏复制）；不需要显示真实路径可点「暂不填写」。', 'err');
    dirPathInput.focus();
    return;
  }
  await chrome.storage.local.set({ dirPickPath: path });
  window.close();
});
btnSkip.addEventListener('click', async () => {
  await chrome.storage.local.set({ dirPickPath: '' });
  window.close();
});
dirPathInput.addEventListener('keydown', (ev) => {
  if (ev.key === 'Enter') btnDone.click();
});
