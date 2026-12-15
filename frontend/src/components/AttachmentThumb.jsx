import { useEffect, useState } from 'react';
import { getAttachmentSignedUrl, downloadAttachmentBlob } from '../api';
import FileTypeIcon from './FileTypeIcon';

// Small image thumbnail for an attachment row; other file types (and images
// that can't be loaded) fall back to the file-type icon.
//
// Loading order: 1) the signed preview link (browser-cacheable), resolved
// against the API's origin so it never depends on the server's SERVER_URL;
// 2) if that image fails, the authenticated download (same path the preview
// modal uses), at most a few at a time; 3) the icon.
const IMAGE_EXT = /\.(png|jpe?g|gif|webp|svg|bmp|avif)$/i;
const KEY_RE = /\/api\/files\/attachments\/([a-f0-9]{32}\.[a-z0-9]{2,5})$/;
const API_ORIGIN = (() => {
  try { return new URL(import.meta.env.VITE_API_URL || 'http://127.0.0.1:3000/api', window.location.href).origin; }
  catch { return window.location.origin; }
})();

const signedCache = new Map(); // key -> Promise<string>
const blobCache = new Map();   // key -> Promise<string> (object URL)

const signedUrl = (key) => {
  if (!signedCache.has(key)) {
    signedCache.set(key, getAttachmentSignedUrl(key)
      .then(r => (r.data.path ? `${API_ORIGIN}${r.data.path}` : r.data.url))
      .catch(err => { signedCache.delete(key); throw err; }));
  }
  return signedCache.get(key);
};

// Authenticated download, limited to 3 in flight so a long list doesn't flood the server.
let active = 0;
const queue = [];
const runLimited = (fn) => new Promise((resolve, reject) => {
  const start = () => {
    active++;
    fn().then(resolve, reject).finally(() => { active--; queue.shift()?.(); });
  };
  if (active < 3) start(); else queue.push(start);
});
const blobUrl = (key) => {
  if (!blobCache.has(key)) {
    blobCache.set(key, runLimited(() => downloadAttachmentBlob(key))
      .then(r => URL.createObjectURL(r.data))
      .catch(err => { blobCache.delete(key); throw err; }));
  }
  return blobCache.get(key);
};

export default function AttachmentThumb({ att, size = 40, onClick }) {
  const key = att?.path?.match(KEY_RE)?.[1];
  const isImage = !!key && IMAGE_EXT.test(att.name || key);
  const [src, setSrc] = useState(null);
  const [stage, setStage] = useState('signed'); // 'signed' → 'blob' → 'failed'

  useEffect(() => {
    if (!isImage || stage === 'failed') return undefined;
    let alive = true;
    (stage === 'signed' ? signedUrl(key) : blobUrl(key))
      .then(u => { if (alive) setSrc(u); })
      .catch(() => { if (alive) setStage(s => (s === 'signed' ? 'blob' : 'failed')); });
    return () => { alive = false; };
  }, [key, isImage, stage]);

  const onImgError = () => {
    setSrc(null);
    setStage(s => (s === 'signed' ? 'blob' : 'failed'));
  };

  const box = {
    width: size, height: size, flexShrink: 0, borderRadius: 6, overflow: 'hidden',
    display: 'flex', alignItems: 'center', justifyContent: 'center',
    background: 'var(--bg-hover)', cursor: onClick ? 'pointer' : 'default',
  };

  if (!isImage || stage === 'failed') {
    return <div style={{ ...box, background: 'transparent' }} onClick={onClick}><FileTypeIcon name={att?.name} size={Math.round(size * 0.55)} /></div>;
  }
  return (
    <div style={box} onClick={onClick} title="Preview">
      {src && (
        <img src={src} alt={att.name} onError={onImgError}
          style={{ width: '100%', height: '100%', objectFit: 'cover', display: 'block' }} />
      )}
    </div>
  );
}
