/**
 * Prepares Windows desktop build artifacts before electron-builder runs:
 * 1. Generates build/icon.ico from assets/enza-logo.png (PNG-in-ICO, supported on Windows Vista+).
 * 2. Generates gitignored electron/odoo-config.json from local .env.odoo (never committed to git).
 */
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const root = path.join(__dirname, '..');
const buildDir = path.join(root, 'build');
fs.mkdirSync(buildDir, { recursive: true });

// 1. Resize assets/enza-logo.png to 256x256 and wrap inside a valid Windows .ico container
const pngPath = path.join(root, 'assets', 'enza-logo.png');
const png256Path = path.join(buildDir, 'icon-256.png');
const icoPath = path.join(buildDir, 'icon.ico');
if (!fs.existsSync(pngPath)) {
  throw new Error('Missing assets/enza-logo.png');
}
const psResize = `
Add-Type -AssemblyName System.Drawing
$src = [System.Drawing.Image]::FromFile('${pngPath.replace(/'/g, "''")}')
$bmp = New-Object System.Drawing.Bitmap(256, 256)
$g = [System.Drawing.Graphics]::FromImage($bmp)
$g.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
$g.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::HighQuality
$g.PixelOffsetMode = [System.Drawing.Drawing2D.PixelOffsetMode]::HighQuality
$g.Clear([System.Drawing.Color]::Transparent)
$g.DrawImage($src, 0, 0, 256, 256)
$bmp.Save('${png256Path.replace(/'/g, "''")}', [System.Drawing.Imaging.ImageFormat]::Png)
$g.Dispose(); $bmp.Dispose(); $src.Dispose()
`;
execFileSync('powershell.exe', ['-NoProfile', '-Command', psResize], { stdio: 'inherit' });
const pngBuf = fs.readFileSync(png256Path);
// ICONDIR (6 bytes) + 1 ICONDIRENTRY (16 bytes) + PNG payload
const header = Buffer.alloc(22);
header.writeUInt16LE(0, 0);          // reserved
header.writeUInt16LE(1, 2);          // type = 1 (ICO)
header.writeUInt16LE(1, 4);          // count = 1 image
header.writeUInt8(0, 6);             // width = 0 means 256px
header.writeUInt8(0, 7);             // height = 0 means 256px
header.writeUInt8(0, 8);             // color count
header.writeUInt8(0, 9);             // reserved
header.writeUInt16LE(1, 10);         // color planes
header.writeUInt16LE(32, 12);        // bits per pixel
header.writeUInt32LE(pngBuf.length, 14); // image size
header.writeUInt32LE(22, 18);        // offset to PNG data
fs.writeFileSync(icoPath, Buffer.concat([header, pngBuf]));
console.log('Generated build/icon.ico (' + (pngBuf.length + 22) + ' bytes)');

// 2. Generate gitignored electron/odoo-config.json from .env.odoo
const envPath = path.join(root, '.env.odoo');
const cfgOut = path.join(__dirname, 'odoo-config.json');
const cfg = { ODOO_URL: '', ODOO_DB: '', ODOO_EMAIL: '', ODOO_PASSWORD: '' };
if (fs.existsSync(envPath)) {
  for (const raw of fs.readFileSync(envPath, 'utf8').split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#') || !line.includes('=')) continue;
    const idx = line.indexOf('=');
    const k = line.slice(0, idx).trim();
    const v = line.slice(idx + 1).trim().replace(/^["']|["']$/g, '');
    if (k in cfg) cfg[k] = v;
  }
}
fs.writeFileSync(cfgOut, JSON.stringify(cfg, null, 2));
console.log('Generated electron/odoo-config.json (configured=' + Boolean(cfg.ODOO_URL && cfg.ODOO_DB && cfg.ODOO_EMAIL && cfg.ODOO_PASSWORD) + ')');
