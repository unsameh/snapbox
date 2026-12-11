// SnapBox — helpers shared by the background worker and the offscreen page.

// What the server actually sent decides the extension (CDNs often serve
// WebP/AVIF at a ".jpg" address, or no extension at all).
const MIME_TO_EXT = {
  'image/jpeg': 'jpg', 'image/png': 'png', 'image/gif': 'gif', 'image/webp': 'webp',
  'image/avif': 'avif', 'image/svg+xml': 'svg', 'image/bmp': 'bmp', 'image/tiff': 'tiff',
  'image/heic': 'heic', 'audio/mpeg': 'mp3', 'audio/wav': 'wav', 'audio/x-wav': 'wav',
  'audio/ogg': 'ogg', 'audio/flac': 'flac', 'audio/mp4': 'm4a', 'audio/x-m4a': 'm4a',
};
const SAME_EXT = { jpeg: 'jpg', tif: 'tiff', oga: 'ogg' };

function fixExtension(filename, mime) {
  const want = MIME_TO_EXT[(mime || '').toLowerCase()];
  if (!want) return filename;
  const m = filename.match(/^(.*)\.([a-z0-9]{2,5})$/i);
  if (!m) return `${filename}.${want}`;
  const have = m[2].toLowerCase();
  if ((SAME_EXT[have] || have) === want) return filename;
  return `${m[1]}.${want}`;
}

/**
 * True for messages from this extension's own pages (popup, settings, offscreen
 * page, background worker), false for content scripts running inside websites.
 * Anything that fetches, downloads or touches Google Drive only answers these.
 */
function fromExtensionPage(sender) {
  // Content scripts report the website's address as their url; extension pages
  // (the settings page opens in a tab, so sender.tab alone can't tell) report ours.
  return sender?.id === chrome.runtime.id &&
    typeof sender.url === 'string' && sender.url.startsWith(chrome.runtime.getURL(''));
}
