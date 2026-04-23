/**
 * ImageSquash — Compression Worker
 * Runs image compression off the main thread.
 */

self.onmessage = async (e) => {
  const { id, action, payload } = e.data;

  if (action === 'compress') {
    try {
      const result = await compressImage(payload);
      self.postMessage({ id, status: 'done', result });
    } catch (err) {
      self.postMessage({ id, status: 'error', error: err.message });
    }
  }
};

async function compressImage({ fileBuffer, fileName, opts }) {
  const { quality, format, maxWidth, maxHeight, targetSizeKB } = opts;

  // Reconstruct blob from ArrayBuffer
  const blob = new Blob([fileBuffer]);
  const img = await createImageBitmap(blob);
  let w = img.width;
  let h = img.height;

  // Resize if needed
  if (maxWidth && w > maxWidth) {
    h = Math.round(h * (maxWidth / w));
    w = maxWidth;
  }
  if (maxHeight && h > maxHeight) {
    w = Math.round(w * (maxHeight / h));
    h = maxHeight;
  }

  // Draw to OffscreenCanvas
  const canvas = new OffscreenCanvas(w, h);
  const ctx = canvas.getContext('2d');
  ctx.drawImage(img, 0, 0, w, h);
  img.close();

  // Determine mime
  let mime = getMime(fileName);
  if (format !== 'original') {
    const mimeMap = { jpeg: 'image/jpeg', webp: 'image/webp', png: 'image/png' };
    mime = mimeMap[format];
  }

  // PNG doesn't support quality
  if (mime === 'image/png') {
    const outBlob = await canvas.convertToBlob({ type: mime });
    const buffer = await outBlob.arrayBuffer();
    return { buffer, size: buffer.byteLength, width: w, height: h };
  }

  // Target size mode: binary search
  if (targetSizeKB) {
    const result = await compressToTargetSize(canvas, mime, targetSizeKB, quality);
    return { buffer: result.buffer, size: result.buffer.byteLength, width: w, height: h };
  }

  // Standard quality compression
  const outBlob = await canvas.convertToBlob({ type: mime, quality });
  const buffer = await outBlob.arrayBuffer();
  return { buffer, size: buffer.byteLength, width: w, height: h };
}

async function compressToTargetSize(canvas, mime, targetKB, initialQuality) {
  const targetBytes = targetKB * 1024;
  let lo = 0.05;
  let hi = initialQuality;
  let bestBuffer = null;

  // First try with given quality
  let blob = await canvas.convertToBlob({ type: mime, quality: hi });
  let buf = await blob.arrayBuffer();
  if (buf.byteLength <= targetBytes) return { buffer: buf };
  bestBuffer = buf;

  // Binary search (8 iterations)
  for (let i = 0; i < 8; i++) {
    const mid = (lo + hi) / 2;
    blob = await canvas.convertToBlob({ type: mime, quality: mid });
    buf = await blob.arrayBuffer();
    if (buf.byteLength <= targetBytes) {
      bestBuffer = buf;
      lo = mid;
    } else {
      hi = mid;
    }
  }

  // Fallback to lowest quality
  if (bestBuffer.byteLength > targetBytes) {
    blob = await canvas.convertToBlob({ type: mime, quality: lo });
    bestBuffer = await blob.arrayBuffer();
  }

  return { buffer: bestBuffer };
}

function getMime(filename) {
  const ext = filename.split('.').pop().toLowerCase();
  const map = {
    jpg: 'image/jpeg', jpeg: 'image/jpeg',
    png: 'image/png', webp: 'image/webp',
    bmp: 'image/bmp', gif: 'image/gif',
    avif: 'image/avif',
  };
  return map[ext] || 'image/jpeg';
}
