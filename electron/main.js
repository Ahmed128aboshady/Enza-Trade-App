const { app, BrowserWindow, ipcMain, dialog, shell, net } = require('electron');
const path = require('path');
const fs = require('fs');
const os = require('os');
const { spawn } = require('child_process');

const GITHUB_RELEASES_API = 'https://api.github.com/repos/Ahmed128aboshady/Enza-Trade-App/releases/latest';
const INSTALLER_ASSET_NAME = 'Enza-Setup.exe';

let mainWindow = null;
let cachedOdooUid = null;

// Load Odoo config from bundled electron/odoo-config.json (gitignored) or dev .env.odoo
function loadOdooConfig() {
  const cfg = { url: '', db: '', email: '', password: '' };
  const jsonPaths = [
    path.join(__dirname, 'odoo-config.json'),
    path.join(process.resourcesPath || '', 'odoo-config.json'),
  ];
  for (const p of jsonPaths) {
    try {
      if (fs.existsSync(p)) {
        const parsed = JSON.parse(fs.readFileSync(p, 'utf8'));
        return {
          url: String(parsed.ODOO_URL || parsed.url || '').trim(),
          db: String(parsed.ODOO_DB || parsed.db || '').trim(),
          email: String(parsed.ODOO_EMAIL || parsed.email || '').trim(),
          password: String(parsed.ODOO_PASSWORD || parsed.password || '').trim(),
        };
      }
    } catch (_) {}
  }
  const envPath = path.join(__dirname, '..', '.env.odoo');
  try {
    if (fs.existsSync(envPath)) {
      const lines = fs.readFileSync(envPath, 'utf8').split(/\r?\n/);
      for (const raw of lines) {
        const line = raw.trim();
        if (!line || line.startsWith('#') || !line.includes('=')) continue;
        const idx = line.indexOf('=');
        const k = line.slice(0, idx).trim();
        const v = line.slice(idx + 1).trim().replace(/^["']|["']$/g, '');
        if (k === 'ODOO_URL') cfg.url = v;
        if (k === 'ODOO_DB') cfg.db = v;
        if (k === 'ODOO_EMAIL') cfg.email = v;
        if (k === 'ODOO_PASSWORD') cfg.password = v;
      }
    }
  } catch (_) {}
  return cfg;
}

const ODOO = loadOdooConfig();

function isOdooConfigured() {
  return Boolean(ODOO.url && ODOO.db && ODOO.email && ODOO.password);
}

async function callOdooJsonRpc(service, method, args) {
  const base = ODOO.url.replace(/\/+$/, '');
  const resp = await net.fetch(`${base}/jsonrpc`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      jsonrpc: '2.0',
      method: 'call',
      params: { service, method, args },
      id: Date.now(),
    }),
  });
  if (!resp.ok) {
    throw new Error(`Odoo HTTP ${resp.status}`);
  }
  const json = await resp.json();
  if (json.error) {
    const msg = json.error?.data?.message || json.error?.message || 'خطأ في Odoo RPC';
    throw new Error(msg);
  }
  return json.result;
}

async function authenticateOdoo() {
  if (cachedOdooUid) return cachedOdooUid;
  const uid = await callOdooJsonRpc('common', 'authenticate', [
    ODOO.db,
    ODOO.email,
    ODOO.password,
    {},
  ]);
  if (!uid || typeof uid !== 'number') {
    throw new Error('فشل تسجيل الدخول في Odoo');
  }
  cachedOdooUid = uid;
  return uid;
}

function execOdooKw(uid, model, method, methodArgs, kwargs) {
  return callOdooJsonRpc('object', 'execute_kw', [
    ODOO.db,
    uid,
    ODOO.password,
    model,
    method,
    methodArgs,
    kwargs || {},
  ]);
}

function compareSemver(a, b) {
  const pa = String(a || '').replace(/^v/i, '').split('.').map((n) => parseInt(n, 10) || 0);
  const pb = String(b || '').replace(/^v/i, '').split('.').map((n) => parseInt(n, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const da = pa[i] || 0;
    const db = pb[i] || 0;
    if (da > db) return 1;
    if (da < db) return -1;
  }
  return 0;
}

async function checkForUpdates(manual = false) {
  try {
    const resp = await net.fetch(GITHUB_RELEASES_API, {
      headers: {
        'Accept': 'application/vnd.github+json',
        'User-Agent': 'Enza-Desktop-Updater',
      },
    });
    if (!resp.ok) {
      if (manual && mainWindow) {
        dialog.showMessageBox(mainWindow, {
          type: 'error',
          title: 'فحص التحديثات',
          message: 'تعذر الاتصال بخادم التحديثات (GitHub). تحقق من الإنترنت وحاول مرة أخرى.',
        });
      }
      return;
    }
    const rel = await resp.json();
    const latestTag = String(rel.tag_name || '').replace(/^v/i, '');
    const currentVer = app.getVersion();
    const assets = Array.isArray(rel.assets) ? rel.assets : [];
    const exeAsset = assets.find((a) => a.name && a.name.toLowerCase() === INSTALLER_ASSET_NAME.toLowerCase())
      || assets.find((a) => a.name && a.name.toLowerCase().endsWith('.exe'));

    if (!latestTag || compareSemver(latestTag, currentVer) <= 0 || !exeAsset) {
      if (manual && mainWindow) {
        dialog.showMessageBox(mainWindow, {
          type: 'info',
          title: 'التطبيق محدّث',
          message: `أنت تستخدم أحدث إصدار من Enza 3D Printing (v${currentVer}).`,
        });
      }
      return;
    }

    if (!mainWindow) return;
    const choice = await dialog.showMessageBox(mainWindow, {
      type: 'info',
      title: `تحديث جديد متاح (v${latestTag})`,
      message: `يتوفر إصدار جديد v${latestTag} (إصدارك الحالي v${currentVer}).\nهل تريد تحميله وتثبيته الآن؟`,
      detail: rel.body ? String(rel.body).slice(0, 600) : undefined,
      buttons: ['تحديث الآن', 'تحميل من المتصفح', 'لاحقاً'],
      defaultId: 0,
      cancelId: 2,
    });

    if (choice.response === 1) {
      shell.openExternal(exeAsset.browser_download_url);
      return;
    }
    if (choice.response !== 0) return;

    mainWindow.setTitle(`ENZA 3D Printing — جاري تحميل التحديث v${latestTag} (0%)...`);
    mainWindow.setProgressBar(0.05);

    const dlResp = await net.fetch(exeAsset.browser_download_url, {
      headers: { 'User-Agent': 'Enza-Desktop-Updater' },
    });
    if (!dlResp.ok) throw new Error(`Download HTTP ${dlResp.status}`);

    const totalBytes = Number(dlResp.headers.get('content-length') || exeAsset.size || 0);
    const outPath = path.join(os.tmpdir(), `Enza-Setup-v${latestTag}.exe`);
    const fileStream = fs.createWriteStream(outPath);
    const reader = dlResp.body.getReader();
    let received = 0;
    let lastUiUpdate = 0;

    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      fileStream.write(Buffer.from(value));
      received += value.length;
      const now = Date.now();
      if (mainWindow && !mainWindow.isDestroyed() && (now - lastUiUpdate > 300 || received === totalBytes)) {
        lastUiUpdate = now;
        const pct = totalBytes > 0 ? Math.min(1, received / totalBytes) : 0.5;
        const pctInt = Math.round(pct * 100);
        const mbDone = (received / (1024 * 1024)).toFixed(1);
        const mbTotal = totalBytes > 0 ? (totalBytes / (1024 * 1024)).toFixed(1) : '?';
        mainWindow.setProgressBar(pct);
        mainWindow.setTitle(`ENZA 3D Printing — جاري تحميل التحديث v${latestTag} (${pctInt}% • ${mbDone}/${mbTotal} MB)`);
      }
    }
    await new Promise((resolve, reject) => {
      fileStream.end();
      fileStream.on('finish', resolve);
      fileStream.on('error', reject);
    });

    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.setProgressBar(-1);
      mainWindow.setTitle('ENZA 3D Printing — جاري فتح المثبت...');
    }

    const openErr = await shell.openPath(outPath);
    if (openErr) {
      spawn(outPath, [], { detached: true, stdio: 'ignore' }).unref();
    }
    setTimeout(() => app.quit(), 900);
  } catch (err) {
    if (mainWindow) {
      mainWindow.setProgressBar(-1);
      mainWindow.setTitle('ENZA 3D Printing');
      if (manual) {
        dialog.showMessageBox(mainWindow, {
          type: 'error',
          title: 'خطأ في التحديث',
          message: `تعذر إكمال التحديث: ${err.message || err}`,
        });
      }
    }
  }
}

function createWindow() {
  const iconPath = path.join(__dirname, '..', 'build', 'icon.ico');
  mainWindow = new BrowserWindow({
    width: 1180,
    height: 820,
    minWidth: 440,
    minHeight: 680,
    title: 'ENZA 3D Printing',
    icon: fs.existsSync(iconPath) ? iconPath : undefined,
    backgroundColor: '#f7f6f3',
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
    },
  });

  mainWindow.loadFile(path.join(__dirname, '..', 'index.html'));

  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (url && /^https?:\/\//i.test(url)) {
      shell.openExternal(url);
    }
    return { action: 'deny' };
  });

  mainWindow.on('closed', () => {
    mainWindow = null;
  });

  // Silent update check 5 seconds after launch
  setTimeout(() => checkForUpdates(false), 5000);
}

// IPC: Odoo Bridge
ipcMain.on('odoo:isConfigured', (event) => {
  event.returnValue = isOdooConfigured();
});

ipcMain.handle('odoo:setProductArchive', async (_event, odooVariantId, archived) => {
  try {
    if (!isOdooConfigured()) {
      return { ok: false, message: 'إعدادات Odoo غير مكتملة في التطبيق' };
    }
    const recId = parseInt(String(odooVariantId).trim(), 10);
    if (!Number.isFinite(recId)) {
      return { ok: false, message: 'معرف المنتج غير صالح' };
    }
    const uid = await authenticateOdoo();
    const kwargs = { context: { active_test: false } };

    let tmplId = -1;
    try {
      const readRes = await execOdooKw(uid, 'product.product', 'read', [[recId], ['id', 'product_tmpl_id']], kwargs);
      if (Array.isArray(readRes) && readRes.length > 0 && Array.isArray(readRes[0].product_tmpl_id)) {
        tmplId = readRes[0].product_tmpl_id[0];
      }
    } catch (_) {}

    await execOdooKw(uid, 'product.product', 'write', [[recId], { active: !archived }], kwargs);

    if (tmplId > 0) {
      try {
        const tRes = await execOdooKw(uid, 'product.template', 'read', [[tmplId], ['id', 'product_variant_count']], kwargs);
        const varCount = (Array.isArray(tRes) && tRes.length > 0) ? (tRes[0].product_variant_count ?? 2) : 2;
        if (varCount <= 1) {
          await execOdooKw(uid, 'product.template', 'write', [[tmplId], { active: !archived, is_published: !archived }], kwargs);
        } else if (!archived) {
          await execOdooKw(uid, 'product.template', 'write', [[tmplId], { active: true, is_published: true }], kwargs);
        }
      } catch (_) {}
    }

    return {
      ok: true,
      message: archived ? 'تمت الأرشفة على Odoo والموقع بنجاح' : 'تم إلغاء الأرشفة وإعادة النشر على Odoo بنجاح',
    };
  } catch (err) {
    cachedOdooUid = null;
    return { ok: false, message: err.message || 'تعذر الاتصال بـ Odoo' };
  }
});

ipcMain.handle('odoo:updateProduct', async (_event, odooVariantId, jsonPayload) => {
  try {
    if (!isOdooConfigured()) {
      return { ok: false, message: 'إعدادات Odoo غير مكتملة في التطبيق' };
    }
    const recId = parseInt(String(odooVariantId).trim(), 10);
    const input = typeof jsonPayload === 'string' ? JSON.parse(jsonPayload) : (jsonPayload || {});
    const values = {};
    if (Object.prototype.hasOwnProperty.call(input, 'active')) values.active = Boolean(input.active);
    if (Object.prototype.hasOwnProperty.call(input, 'is_published')) values.is_published = Boolean(input.is_published);
    if (input.list_price !== undefined && input.list_price !== null) values.list_price = Number(input.list_price);
    if (input.barcode !== undefined && input.barcode !== null) {
      const bc = String(input.barcode).trim();
      if (bc) values.barcode = bc;
    }
    if (Object.keys(values).length === 0) {
      return { ok: true, message: 'لا توجد تعديلات لإرسالها' };
    }
    const uid = await authenticateOdoo();
    await execOdooKw(uid, 'product.product', 'write', [[recId], values], { context: { active_test: false } });
    return { ok: true, message: 'تمت مزامنة التعديل مع Odoo بنجاح' };
  } catch (err) {
    cachedOdooUid = null;
    return { ok: false, message: err.message || 'تعذر مزامنة التعديل مع Odoo' };
  }
});

// IPC: Share / Save Bridge
ipcMain.on('share:fetchImageDataUrl', async (event, imageUrl) => {
  try {
    if (!imageUrl || !String(imageUrl).startsWith('http')) {
      event.returnValue = '';
      return;
    }
    const resp = await net.fetch(String(imageUrl), {
      headers: { 'User-Agent': 'Enza-Trade-Desktop' },
    });
    if (!resp.ok) {
      event.returnValue = '';
      return;
    }
    const ctHeader = resp.headers.get('content-type') || 'image/png';
    const mime = ctHeader.split(';')[0].trim().startsWith('image/') ? ctHeader.split(';')[0].trim() : 'image/png';
    const buf = Buffer.from(await resp.arrayBuffer());
    if (buf.length > 2 * 1024 * 1024) {
      event.returnValue = '';
      return;
    }
    event.returnValue = `data:${mime};base64,${buf.toString('base64')}`;
  } catch (_) {
    event.returnValue = '';
  }
});

function decodeDataUrl(dataUrl) {
  const str = String(dataUrl || '');
  let ext = '.png';
  if (str.startsWith('data:image/jpeg') || str.startsWith('data:image/jpg')) ext = '.jpg';
  else if (str.startsWith('data:image/webp')) ext = '.webp';
  const comma = str.indexOf(',');
  const b64 = comma >= 0 ? str.slice(comma + 1) : str;
  return { buffer: Buffer.from(b64, 'base64'), ext };
}

function sanitizeFileName(name, fallbackBase, defaultExt) {
  let safe = String(name || fallbackBase).trim().replace(/[^a-zA-Z0-9._-]/g, '_');
  if (!safe) safe = fallbackBase;
  if (!/\.(pdf|png|jpe?g|webp)$/i.test(safe)) safe += defaultExt;
  return safe;
}

ipcMain.handle('share:saveImageToGallery', async (_event, base64DataUrl, fileName) => {
  try {
    const { buffer, ext } = decodeDataUrl(base64DataUrl);
    const safeName = sanitizeFileName(fileName, `ENZA-Waybill-${Date.now()}`, ext);
    const dir = path.join(app.getPath('pictures'), 'Enza-Waybills');
    fs.mkdirSync(dir, { recursive: true });
    const outPath = path.join(dir, safeName);
    fs.writeFileSync(outPath, buffer);
    shell.showItemInFolder(outPath);
    return true;
  } catch (_) {
    return false;
  }
});

ipcMain.handle('share:shareImage', async (_event, base64DataUrl, fileName) => {
  try {
    const { buffer, ext } = decodeDataUrl(base64DataUrl);
    const safeName = sanitizeFileName(fileName, `ENZA-Invoice-${Date.now()}`, ext);
    const dir = path.join(app.getPath('downloads'), 'Enza-Invoices');
    fs.mkdirSync(dir, { recursive: true });
    const outPath = path.join(dir, safeName);
    fs.writeFileSync(outPath, buffer);
    shell.showItemInFolder(outPath);
    return true;
  } catch (_) {
    return false;
  }
});

ipcMain.handle('share:sharePdf', async (_event, base64PngDataUrl, fileName) => {
  let pdfWin = null;
  try {
    const safeName = sanitizeFileName(fileName, `ENZA-Invoice-${Date.now()}`, '.pdf').replace(/\.(png|jpe?g|webp)$/i, '.pdf');
    const dir = path.join(app.getPath('downloads'), 'Enza-Invoices');
    fs.mkdirSync(dir, { recursive: true });
    const outPath = path.join(dir, safeName);

    pdfWin = new BrowserWindow({
      show: false,
      width: 794,
      height: 1123,
      webPreferences: { offscreen: true },
    });

    const html = `<!doctype html><html><head><meta charset="utf-8"><style>
      @page { margin: 0; size: A4; }
      html, body { margin: 0; padding: 0; background: #fff; }
      img { display: block; width: 100%; height: auto; }
    </style></head><body><img src="${base64PngDataUrl}" /></body></html>`;

    await pdfWin.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(html));
    const pdfBuf = await pdfWin.webContents.printToPDF({
      printBackground: true,
      pageSize: 'A4',
      margins: { marginType: 'none' },
    });
    fs.writeFileSync(outPath, pdfBuf);
    await shell.openPath(outPath);
    return true;
  } catch (_) {
    return false;
  } finally {
    if (pdfWin && !pdfWin.isDestroyed()) pdfWin.destroy();
  }
});

// IPC: Updater Bridge
ipcMain.on('updater:getVersion', (event) => {
  event.returnValue = app.getVersion();
});

ipcMain.handle('updater:checkForUpdates', async () => {
  await checkForUpdates(true);
});

app.whenReady().then(() => {
  createWindow();
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});
