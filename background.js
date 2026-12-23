/**
 * Service worker：下载调度。
 * 侧边栏把任务列表发过来，这里按顺序交给 chrome.downloads，并应用用户设置的
 * 下载子目录与「下载时选择保存位置」。
 */
'use strict';

chrome.sidePanel
  .setPanelBehavior({ openPanelOnActionClick: true })
  .catch(() => {});

chrome.runtime.onInstalled.addListener(() => {
  chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true }).catch(() => {});
});

/** Chrome 的 downloads.filename 只接受相对路径：过滤绝对路径、盘符、.. 和非法字符。 */
function normalizeDir(dir) {
  if (typeof dir !== 'string') return '';
  return dir
    .replace(/\\/g, '/')
    .split('/')
    .map((part) => part.replace(/[\\/:*?"<>|\x00-\x1f]/g, '_').trim())
    .filter((part) => part && part !== '.' && part !== '..' && !/^[a-zA-Z]:$/.test(part))
    .slice(0, 4)
    .join('/');
}

const queue = [];
let running = false;

function notify(message) {
  chrome.runtime.sendMessage(message).catch(() => {});
}

async function runQueue() {
  if (running) return;
  running = true;
  while (queue.length) {
    const job = queue.shift();
    let ok = 0;
    let failed = 0;
    const errors = [];
    for (let i = 0; i < job.tasks.length; i++) {
      const task = job.tasks[i];
      const filename = job.dir ? `${job.dir}/${task.filename}` : task.filename;
      try {
        await chrome.downloads.download({
          url: task.url,
          filename,
          saveAs: job.saveAs,
          conflictAction: 'uniquify',
        });
        ok++;
      } catch (err) {
        failed++;
        if (errors.length < 3) errors.push(`${filename}：${(err && err.message) || '下载失败'}`);
      }
      notify({ type: 'downloadProgress', jobId: job.jobId, done: i + 1, total: job.tasks.length });
    }
    notify({ type: 'downloadDone', jobId: job.jobId, ok, failed, errors });
  }
  running = false;
}

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (!msg || typeof msg !== 'object') return;
  if (msg.type === 'downloadTasks' && Array.isArray(msg.tasks)) {
    const tasks = msg.tasks.filter((t) => t && typeof t.url === 'string' && typeof t.filename === 'string');
    if (!tasks.length) {
      sendResponse({ success: false, error: '没有可下载的任务' });
      return;
    }
    queue.push({
      jobId: msg.jobId || String(Date.now()),
      tasks,
      dir: normalizeDir(msg.downloadDir),
      saveAs: !!msg.saveAs,
    });
    notify({ type: 'downloadQueued', jobId: msg.jobId, total: tasks.length });
    runQueue();
    sendResponse({ success: true, total: tasks.length });
  }
});
