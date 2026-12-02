const { contextBridge, ipcRenderer } = require('electron');

// Mark document as desktop Electron app so CSS adapts cleanly to full window
window.addEventListener('DOMContentLoaded', () => {
  document.body.classList.add('desktop-app');
});

contextBridge.exposeInMainWorld('EnzaOdoo', {
  isConfigured: () => ipcRenderer.sendSync('odoo:isConfigured'),
  setProductArchive: (odooVariantId, archived, sbVariantId, callbackId) => {
    ipcRenderer
      .invoke('odoo:setProductArchive', odooVariantId, Boolean(archived), sbVariantId)
      .then((res) => {
        if (typeof window.__enzaOdooCallback === 'function') {
          window.__enzaOdooCallback(callbackId, Boolean(res && res.ok), (res && res.message) || '');
        }
      })
      .catch((err) => {
        if (typeof window.__enzaOdooCallback === 'function') {
          window.__enzaOdooCallback(callbackId, false, (err && err.message) || 'تعذر الاتصال بـ Odoo');
        }
      });
  },
  updateProduct: (odooVariantId, jsonPayload, callbackId) => {
    ipcRenderer
      .invoke('odoo:updateProduct', odooVariantId, jsonPayload)
      .then((res) => {
        if (typeof window.__enzaOdooCallback === 'function') {
          window.__enzaOdooCallback(callbackId, Boolean(res && res.ok), (res && res.message) || '');
        }
      })
      .catch((err) => {
        if (typeof window.__enzaOdooCallback === 'function') {
          window.__enzaOdooCallback(callbackId, false, (err && err.message) || 'تعذر مزامنة التعديل مع Odoo');
        }
      });
  },
});

contextBridge.exposeInMainWorld('EnzaShare', {
  fetchImageDataUrl: (imageUrl) => ipcRenderer.sendSync('share:fetchImageDataUrl', imageUrl),
  saveImageToGallery: (base64DataUrl, fileName) => {
    ipcRenderer.invoke('share:saveImageToGallery', base64DataUrl, fileName);
    return true;
  },
  sharePdf: (base64PngDataUrl, fileName, title) => {
    ipcRenderer.invoke('share:sharePdf', base64PngDataUrl, fileName, title);
    return true;
  },
  shareImage: (base64DataUrl, fileName, title) => {
    ipcRenderer.invoke('share:shareImage', base64DataUrl, fileName, title);
    return true;
  },
});

contextBridge.exposeInMainWorld('EnzaUpdater', {
  getVersion: () => ipcRenderer.sendSync('updater:getVersion'),
  checkForUpdates: () => {
    ipcRenderer.invoke('updater:checkForUpdates');
  },
});
