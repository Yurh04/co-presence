'use strict';

const {
  app, BrowserWindow, ipcMain, screen, powerMonitor,
  shell, systemPreferences, Tray, Menu, nativeImage, Notification
} = require('electron');
const path = require('node:path');
const fs = require('node:fs');

const COMPACT = { width: 204, height: 224 };
const EXPANDED = { width: 356, height: 526 };
const SEDENTARY_BREAK_IDLE_SECONDS = 180;

// macOS transparent frameless window triggers GPU process crash (exit_code=15)
app.disableHardwareAcceleration();
app.commandLine.appendSwitch('disable-gpu-process-crash-limit');

let win = null;
let tray = null;
let sampler = null;
let stats = { keys: 0, moves: 0 };
const recent = [];
const hook = { active: false, error: '' };
let clickThrough = false;
let alwaysOnTop = true;
let currentMode = 'auto';
let sedentaryStartedAt = 0;
let nextSedentaryReminderAt = 0;
let sedentaryBusyPostponed = false;
let petActivity = { busy: false, focusActive: false };
const SEDENTARY_BUSY_POSTPONE_MS = 5 * 60 * 1000;

function todayKey() {
  const d = new Date();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${d.getFullYear()}-${m}-${day}`;
}

function configPath() {
  return path.join(app.getPath('userData'), 'config.json');
}

function readConfig() {
  try {
    return JSON.parse(fs.readFileSync(configPath(), 'utf8'));
  } catch (err) {
    return {};
  }
}

function writeConfig(patch) {
  const next = Object.assign({}, readConfig(), patch || {});
  try {
    fs.mkdirSync(path.dirname(configPath()), { recursive: true });
    fs.writeFileSync(configPath(), JSON.stringify(next, null, 2));
  } catch (err) {
    // 写入失败不影响桌宠运行
  }
  return next;
}

function getDailyStats() {
  const cfg = readConfig();
  const today = todayKey();
  const ds = cfg.dailyStats;
  if (ds && ds.date === today) {
    return {
      date: today,
      keys: Number(ds.keys) || 0,
      moves: Number(ds.moves) || 0,
      focusMinutes: Number(ds.focusMinutes) || 0,
    };
  }
  return { date: today, keys: 0, moves: 0, focusMinutes: 0 };
}

function addDailyActivity(keys, moves) {
  if (!keys && !moves) return getDailyStats();
  const ds = getDailyStats();
  ds.keys += keys;
  ds.moves += moves;
  writeConfig({ dailyStats: ds });
  return ds;
}

function startInputHook() {
  if (hook.active) return;
  try {
    const { uIOhook } = require('uiohook-napi');
    if (!hook.bound) {
      let lastMouseEmit = 0;
      uIOhook.on('keydown', () => {
        stats.keys += 1;
        if (win && !win.isDestroyed() && !win.webContents.isDestroyed()) {
          win.webContents.send('pet:key');
        }
      });
      uIOhook.on('mousemove', (e) => {
        stats.moves += 1;
        const now = Date.now();
        if (now - lastMouseEmit > 110 && win && !win.isDestroyed() && !win.webContents.isDestroyed()) {
          lastMouseEmit = now;
          win.webContents.send('pet:mouse', { type: 'move', x: e.x, y: e.y });
        }
      });
      uIOhook.on('mousedown', () => {
        stats.moves += 2;
        if (win && !win.isDestroyed() && !win.webContents.isDestroyed()) {
          win.webContents.send('pet:mouse', { type: 'click' });
        }
      });
      hook.bound = true;
    }
    uIOhook.start();
    hook.active = true;
    hook.error = '';
  } catch (err) {
    hook.error = String((err && err.message) || err || 'unavailable');
  }
}

function sedentarySettings() {
  const cfg = readConfig();
  return {
    enabled: cfg.sedentaryEnabled !== false,
    minutes: Math.min(120, Math.max(5, Math.round(Number(cfg.sedentaryMinutes) || 30)))
  };
}

function isQuietActivity() {
  // 专注计时或手动专注/开会/摸鱼期间不打扰
  return petActivity.focusActive
    || currentMode === 'focus'
    || currentMode === 'meeting'
    || currentMode === 'break';
}

function maybeNotifySedentary(now, isBreak) {
  const settings = sedentarySettings();
  if (isBreak || !settings.enabled || isQuietActivity()) {
    // 安静期不打扰，状态结束后从当下重新起算
    sedentaryStartedAt = 0;
    nextSedentaryReminderAt = 0;
    sedentaryBusyPostponed = false;
    return;
  }

  const intervalMs = settings.minutes * 60 * 1000;

  if (!sedentaryStartedAt) {
    sedentaryStartedAt = now;
    nextSedentaryReminderAt = now + intervalMs;
    sedentaryBusyPostponed = false;
    return;
  }

  if (now < nextSedentaryReminderAt) return;

  // 疯狂输出时顺延：最多再等 5 分钟，之后即使还在输出也提醒
  if (petActivity.busy && !sedentaryBusyPostponed) {
    sedentaryBusyPostponed = true;
    nextSedentaryReminderAt = now + SEDENTARY_BUSY_POSTPONE_MS;
    return;
  }
  sedentaryBusyPostponed = false;

  const hour = new Date(now).getHours();
  const night = hour >= 23 || hour < 7;
  const message = night
    ? '夜深了，也坐了好久了，早点休息吧 🌙'
    : `你已连续久坐 ${settings.minutes} 分钟，起来活动一下吧。`;
  if (Notification.isSupported()) {
    try {
      const notice = new Notification({
        title: '同频桌宠 · 久坐提醒',
        body: message,
        silent: true
      });
      notice.show();
    } catch (err) {
      // 通知失败时继续走 UI 提示兜底
    }
  }

  if (win && !win.isDestroyed() && !win.webContents.isDestroyed()) {
    win.webContents.send('pet:sedentary-reminder', {
      message,
      minutes: settings.minutes,
      startedAt: sedentaryStartedAt,
      remindAt: now
    });
  }

  while (nextSedentaryReminderAt <= now) {
    nextSedentaryReminderAt += intervalMs;
  }
}

function clampBounds(bounds) {
  const display = screen.getDisplayMatching(bounds);
  const wa = display.workArea;
  const x = Math.max(wa.x, Math.min(bounds.x, wa.x + wa.width - bounds.width));
  const y = Math.max(wa.y, Math.min(bounds.y, wa.y + wa.height - bounds.height));
  return { x: Math.round(x), y: Math.round(y), width: bounds.width, height: bounds.height };
}

function createTrayIcon() {
  // 18x18 双圆环同频极简图标（兼容 macOS Template）
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="18" height="18" viewBox="0 0 18 18">
    <circle cx="9" cy="9" r="7" fill="none" stroke="black" stroke-width="1.8"/>
    <circle cx="9" cy="9" r="3" fill="black"/>
  </svg>`;
  const img = nativeImage.createFromDataURL('data:image/svg+xml;base64,' + Buffer.from(svg).toString('base64'));
  if (process.platform === 'darwin') img.setTemplateImage(true);
  return img;
}

function rebuildTrayMenu() {
  if (!tray) return;
  const visible = win && !win.isDestroyed() && win.isVisible();
  const setMode = (mode) => {
    currentMode = mode;
    if (win && !win.isDestroyed()) win.webContents.send('pet:set-mode', mode);
    rebuildTrayMenu();
  };
  const menu = Menu.buildFromTemplate([
    { label: '同频桌宠', enabled: false },
    { type: 'separator' },
    {
      label: visible ? '隐藏桌宠' : '显示桌宠',
      click: () => {
        if (!win || win.isDestroyed()) return;
        if (win.isVisible()) win.hide();
        else { win.show(); win.focus(); }
        rebuildTrayMenu();
      }
    },
    {
      label: '鼠标穿透（防误触）',
      type: 'checkbox',
      checked: clickThrough,
      click: (item) => {
        clickThrough = item.checked;
        if (win && !win.isDestroyed()) {
          win.setIgnoreMouseEvents(clickThrough, { forward: true });
          win.webContents.send('pet:click-through', clickThrough);
        }
      }
    },
    {
      label: '窗口置顶',
      type: 'checkbox',
      checked: alwaysOnTop,
      click: (item) => {
        alwaysOnTop = item.checked;
        if (win && !win.isDestroyed()) {
          win.setAlwaysOnTop(alwaysOnTop, alwaysOnTop ? 'floating' : 'normal');
        }
      }
    },
    { type: 'separator' },
    { label: '状态：自动识别', type: 'radio', checked: currentMode === 'auto', click: () => setMode('auto') },
    { label: '状态：专注中', type: 'radio', checked: currentMode === 'focus', click: () => setMode('focus') },
    { label: '状态：开会中', type: 'radio', checked: currentMode === 'meeting', click: () => setMode('meeting') },
    { label: '状态：摸鱼中', type: 'radio', checked: currentMode === 'break', click: () => setMode('break') },
    { type: 'separator' },
    { label: '退出同频桌宠', click: () => app.quit() }
  ]);
  tray.setContextMenu(menu);
}

function createTray() {
  try {
    tray = new Tray(createTrayIcon());
    tray.setToolTip('同频桌宠 · Co-Presence');
    tray.on('click', () => {
      if (process.platform !== 'darwin' && win && !win.isDestroyed()) {
        if (win.isVisible()) win.hide();
        else win.show();
        rebuildTrayMenu();
      }
    });
    rebuildTrayMenu();
  } catch (err) {
    // 托盘创建失败不阻塞主流程
  }
}

function createWindow() {
  const { workArea } = screen.getPrimaryDisplay();
  const saved = readConfig().bounds;
  const hasSaved = saved && Number.isFinite(saved.x) && Number.isFinite(saved.y);
  const initBounds = clampBounds({
    x: hasSaved ? saved.x : workArea.x + workArea.width - COMPACT.width - 24,
    y: hasSaved ? saved.y : workArea.y + workArea.height - COMPACT.height - 24,
    width: COMPACT.width,
    height: COMPACT.height
  });

  win = new BrowserWindow({
    width: initBounds.width,
    height: initBounds.height,
    x: initBounds.x,
    y: initBounds.y,
    frame: false,
    transparent: true,
    hasShadow: false,
    resizable: false,
    maximizable: false,
    fullscreenable: false,
    skipTaskbar: true,
    alwaysOnTop: true,
    backgroundColor: '#00000000',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false
    }
  });

  win.setAlwaysOnTop(true, 'floating');
  win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
  win.loadFile(path.join(__dirname, 'renderer', 'pet.html'));

  let saveTimer = null;
  win.on('moved', () => {
    if (!win || win.isDestroyed()) return;
    clearTimeout(saveTimer);
    saveTimer = setTimeout(() => {
      if (!win || win.isDestroyed()) return;
      const b = win.getBounds();
      writeConfig({ bounds: { x: b.x, y: b.y } });
    }, 400);
  });
}

function startSampler() {
  let saveCounter = 0;
  let pendingKeys = 0;
  let pendingMoves = 0;

  let wasTrusted = systemPreferences.isTrustedAccessibilityClient(false);

  sampler = setInterval(() => {
    if (!win || win.isDestroyed()) return;
    const trusted = systemPreferences.isTrustedAccessibilityClient(false);
    if (trusted && !wasTrusted) {
      startInputHook();
    }
    wasTrusted = trusted;

    const now = Date.now();
    const idleSeconds = powerMonitor.getSystemIdleTime();
    // 若未授权辅助功能权限，利用系统空闲时间归零降级识别「正在操作」
    const inferredActive = (!trusted || !hook.active) && idleSeconds === 0;
    const rawKeys = stats.keys;
    const rawMoves = stats.moves > 0 ? stats.moves : (inferredActive ? 10 : 0);

    const isBreak = idleSeconds >= SEDENTARY_BREAK_IDLE_SECONDS;
    maybeNotifySedentary(now, isBreak);

    recent.push({ at: now, keys: rawKeys, moves: rawMoves });
    while (recent.length && now - recent[0].at > 2500) recent.shift();
    let keys2s = 0;
    let moves2s = 0;
    for (const r of recent) {
      keys2s += r.keys;
      moves2s += r.moves;
    }

    pendingKeys += rawKeys;
    pendingMoves += stats.moves;
    saveCounter += 1;

    let daily = getDailyStats();
    if (saveCounter >= 5 || rawKeys > 0) {
      daily = addDailyActivity(pendingKeys, pendingMoves);
      pendingKeys = 0;
      pendingMoves = 0;
      saveCounter = 0;
    }

    const snapshot = {
      idleSeconds,
      keys: rawKeys,
      moves: rawMoves,
      keys2s,
      moves2s,
      inferredActive,
      dailyKeys: daily.keys,
      dailyMoves: daily.moves,
      dailyFocusMinutes: daily.focusMinutes,
      trusted,
      hookActive: hook.active,
      hookError: hook.error
    };
    stats = { keys: 0, moves: 0 };
    win.webContents.send('pet:signals', snapshot);
  }, 1000);
}

function bindPower() {
  const notify = (state) => {
    if (win && !win.isDestroyed()) win.webContents.send('pet:power', state);
  };
  powerMonitor.on('suspend', () => {
    maybeNotifySedentary(Date.now(), true);
    notify('sleep');
  });
  powerMonitor.on('resume', () => notify('awake'));
  powerMonitor.on('lock-screen', () => {
    maybeNotifySedentary(Date.now(), true);
    notify('locked');
  });
  powerMonitor.on('unlock-screen', () => notify('unlocked'));
  powerMonitor.on('shutdown', () => {
    maybeNotifySedentary(Date.now(), true);
    notify('shutdown');
  });
}

function bindIpc() {
  ipcMain.handle('pet:config:get', () => readConfig());
  ipcMain.handle('pet:config:set', (_event, patch) => {
    const next = writeConfig(patch);
    if (patch && (patch.sedentaryEnabled !== undefined || patch.sedentaryMinutes !== undefined)) {
      // 久坐设置变更后重新起算计时
      sedentaryStartedAt = 0;
      nextSedentaryReminderAt = 0;
    }
    return next;
  });
  ipcMain.handle('pet:stats:get', () => getDailyStats());
  ipcMain.handle('pet:stats:add-focus', (_event, minutes) => {
    const ds = getDailyStats();
    ds.focusMinutes += Math.max(0, Number(minutes) || 0);
    writeConfig({ dailyStats: ds });
    return ds;
  });

  ipcMain.handle('pet:resize', (_event, expanded) => {
    if (!win || win.isDestroyed()) return null;
    const target = expanded ? EXPANDED : COMPACT;
    const b = win.getBounds();
    const bottom = b.y + b.height;
    const next = clampBounds({
      x: b.x,
      y: Math.round(bottom - target.height),
      width: target.width,
      height: target.height
    });
    win.setBounds(next);
    return win.getBounds();
  });

  ipcMain.on('pet:mode-sync', (_event, mode) => {
    if (typeof mode === 'string') {
      currentMode = mode;
      rebuildTrayMenu();
    }
  });

  // 渲染进程同步实时活动状态（是否疯狂输出/专注计时中），供久坐提醒自适应节奏
  ipcMain.on('pet:activity-sync', (_event, st) => {
    st = st && typeof st === 'object' ? st : {};
    petActivity.busy = !!st.busy;
    petActivity.focusActive = !!st.focusActive;
  });

  ipcMain.on('pet:ignore-mouse', (_event, ignore) => {
    if (clickThrough || !win || win.isDestroyed()) return;
    if (ignore) win.setIgnoreMouseEvents(true, { forward: true });
    else win.setIgnoreMouseEvents(false);
  });

  ipcMain.on('pet:open-accessibility', () => {
    if (process.platform === 'darwin') {
      systemPreferences.isTrustedAccessibilityClient(true);
      shell.openExternal('x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility');
    }
  });

  let dragBase = null;

  ipcMain.on('pet:drag:start', () => {
    if (win && !win.isDestroyed()) dragBase = win.getPosition();
  });

  ipcMain.on('pet:drag:move', (_event, delta) => {
    if (!win || win.isDestroyed() || !dragBase) return;
    const dx = Number(delta && delta.dx) || 0;
    const dy = Number(delta && delta.dy) || 0;
    win.setPosition(dragBase[0] + Math.round(dx), dragBase[1] + Math.round(dy));
  });

  ipcMain.on('pet:drag:end', () => {
    dragBase = null;
  });

  ipcMain.on('pet:open-external', (_event, url) => {
    if (typeof url === 'string' && /^https?:\/\//.test(url)) shell.openExternal(url);
  });

  ipcMain.on('pet:quit', () => app.quit());
}

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (win && !win.isDestroyed()) win.show();
  });

  app.whenReady().then(() => {
    if (process.platform === 'darwin' && app.dock) app.dock.hide();
    bindIpc();
    createWindow();
    createTray();
    bindPower();
    startInputHook();
    startSampler();
  });

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
    else if (win && !win.isDestroyed()) win.show();
  });

  app.on('window-all-closed', () => app.quit());

  app.on('will-quit', () => {
    if (sampler) clearInterval(sampler);
  });
}
