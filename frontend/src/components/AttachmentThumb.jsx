import { useEffect, useState } from 'react';
import { getAttachmentSignedUrl } from '../api';
import FileTypeIcon from './FileTypeIcon';

// Small image thumbnail for an attachment row; other file types (and images
// that can't be loaded) fall back to the file-type icon. Images load through a
// signed, cacheable link, fetched once per file per page load.
const IMAGE_EXT = /\.(png|jpe?g|gif|webp|svg|bmp|avif)$/i;
const KEY_RE = /\/api\/files\/attachments\/([a-f0-9]{32}\.[a-z0-9]{2,5})$/;
const urlCache = new Map(); // key -> Promise<string>

const signedUrl = (key) => {
  if (!urlCache.has(key)) {
    urlCache.set(key, getAttachmentSignedUrl(key).then(r => r.data.url).catch(err => { urlCache.delete(key); throw err; }));
  }
  return urlCache.get(key);
};

export default function AttachmentThumb({ att, size = 40, onClick }) {
  const key = att?.path?.match(KEY_RE)?.[1];
  const isImage = !!key && IMAGE_EXT.test(att.name || key);
  const [src, setSrc] = useState(null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    if (!isImage) return undefined;
    let alive = true;
    signedUrl(key).then(u => { if (alive) setSrc(u); }).catch(() => { if (alive) setFailed(true); });
    return () => { alive = false; };
  }, [key, isImage]);

  const box = {
    width: size, height: size, flexShrink: 0, borderRadius: 6, overflow: 'hidden',
    display: 'flex', alignItems: 'center', justifyContent: 'center',
    background: 'var(--bg-hover)', cursor: onClick ? 'pointer' : 'default',
  };

  if (!isImage || failed) {
    return <div style={{ ...box, background: 'transparent' }} onClick={onClick}><FileTypeIcon name={att?.name} size={Math.round(size * 0.55)} /></div>;
  }
  return (
    <div style={box} onClick={onClick} title="Preview">
      {src && (
        <img src={src} alt={att.name} loading="lazy" onError={() => setFailed(true)}
          style={{ width: '100%', height: '100%', objectFit: 'cover', display: 'block' }} />
      )}
    </div>
  );
}
