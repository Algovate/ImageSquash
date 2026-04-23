/**
 * ImageSquash — 纯浏览器图像压缩工具
 * 使用 File System Access API + Canvas API
 */

const IMAGE_EXTENSIONS = new Set(['jpg', 'jpeg', 'png', 'webp', 'bmp', 'gif', 'avif']);

// ── State ──
let dirHandle = null;        // FileSystemDirectoryHandle
let imageEntries = [];       // { name, handle, file, size, url, selected }
let selectedCount = 0;

// ── DOM refs ──
const $ = (sel) => document.querySelector(sel);
const emptyState = $('#empty-state');
const workspace = $('#workspace');
const imageGrid = $('#image-grid');
const statsBar = $('#stats-bar');
const breadcrumb = $('#breadcrumb-home');
const selectCountEl = $('#select-count');
const settingsOverlay = $('#settings-overlay');
const progressOverlay = $('#progress-overlay');
const resultsOverlay = $('#results-overlay');
const qualitySlider = $('#quality-slider');
const qualityValue = $('#quality-value');

// ── Init ──
document.addEventListener('DOMContentLoaded', () => {
  if (!('showDirectoryPicker' in window)) {
    emptyState.querySelector('.empty-desc').textContent =
      '您的浏览器不支持 File System Access API，请使用 Chrome 或 Edge 浏览器。';
    $('#btn-open-dir').disabled = true;
    $('#btn-open-dir').style.opacity = '0.4';
    return;
  }
  bindEvents();
});

function bindEvents() {
  // Directory
  $('#btn-open-dir').addEventListener('click', openDirectory);
  $('#btn-change-dir').addEventListener('click', openDirectory);
  $('#btn-refresh').addEventListener('click', () => loadImages());

  // Selection
  $('#btn-select-all').addEventListener('click', () => toggleAll(true));
  $('#btn-deselect-all').addEventListener('click', () => toggleAll(false));

  // Compress flow
  $('#btn-compress').addEventListener('click', openSettings);
  $('#btn-close-settings').addEventListener('click', closeSettings);
  settingsOverlay.addEventListener('click', (e) => { if (e.target === settingsOverlay) closeSettings(); });
  $('#btn-start-compress').addEventListener('click', startCompress);

  // Quality slider
  qualitySlider.addEventListener('input', () => {
    qualityValue.textContent = qualitySlider.value + '%';
  });

  // Radio groups
  document.querySelectorAll('.radio-item').forEach(item => {
    item.addEventListener('click', () => {
      const group = item.closest('.radio-group');
      group.querySelectorAll('.radio-item').forEach(r => r.classList.remove('active'));
      item.classList.add('active');
      item.querySelector('input').checked = true;
    });
  });

  // Results
  $('#btn-close-results').addEventListener('click', () => {
    resultsOverlay.style.display = 'none';
    loadImages(); // refresh to show compressed markers
  });
}

// ── Directory Picker ──
async function openDirectory() {
  try {
    dirHandle = await window.showDirectoryPicker({ mode: 'readwrite' });
    await loadImages();
  } catch (err) {
    if (err.name !== 'AbortError') console.error(err);
  }
}

async function loadImages() {
  if (!dirHandle) return;

  imageEntries = [];
  imageGrid.innerHTML = '';

  // Collect image files
  for await (const [name, handle] of dirHandle.entries()) {
    if (handle.kind !== 'file') continue;
    const ext = name.split('.').pop().toLowerCase();
    if (!IMAGE_EXTENSIONS.has(ext)) continue;
    const file = await handle.getFile();
    imageEntries.push({
      name, handle, file,
      size: file.size,
      selected: true,
      url: null,
    });
  }

  // Sort by name
  imageEntries.sort((a, b) => a.name.localeCompare(b.name));

  if (imageEntries.length === 0) {
    emptyState.style.display = 'flex';
    workspace.style.display = 'none';
    statsBar.style.display = 'none';
    emptyState.querySelector('.empty-title').textContent = '此目录没有图片';
    emptyState.querySelector('.empty-desc').textContent = '请选择一个包含图片文件的目录';
    breadcrumb.textContent = dirHandle.name;
    return;
  }

  // Show workspace
  emptyState.style.display = 'none';
  workspace.style.display = 'block';
  statsBar.style.display = 'flex';
  breadcrumb.textContent = dirHandle.name;

  // Stats
  const totalSize = imageEntries.reduce((s, e) => s + e.size, 0);
  $('#stat-count').textContent = imageEntries.length;
  $('#stat-size').textContent = formatSize(totalSize);

  // Render cards
  imageEntries.forEach((entry, i) => {
    entry.selected = true;
    const card = createImageCard(entry, i);
    imageGrid.appendChild(card);
    // Lazy load thumbnail
    loadThumb(entry, i);
  });

  updateSelectCount();
}

function createImageCard(entry, index) {
  const card = document.createElement('div');
  card.className = 'image-card selected';
  card.style.animationDelay = `${Math.min(index * 30, 600)}ms`;
  card.dataset.index = index;

  card.innerHTML = `
    <div class="image-thumb">
      <div class="image-check"></div>
      <img alt="${entry.name}" loading="lazy">
    </div>
    <div class="image-info">
      <div class="image-name" title="${entry.name}">${entry.name}</div>
      <div class="image-meta">${formatSize(entry.size)}</div>
    </div>
  `;

  card.addEventListener('click', () => {
    entry.selected = !entry.selected;
    card.classList.toggle('selected', entry.selected);
    updateSelectCount();
  });

  return card;
}

async function loadThumb(entry, index) {
  try {
    entry.url = URL.createObjectURL(entry.file);
    const card = imageGrid.children[index];
    if (card) {
      const img = card.querySelector('img');
      img.src = entry.url;
    }
  } catch (err) {
    console.warn(`Failed to load thumb for ${entry.name}`, err);
  }
}

// ── Selection ──
function toggleAll(select) {
  imageEntries.forEach((entry, i) => {
    entry.selected = select;
    const card = imageGrid.children[i];
    if (card) card.classList.toggle('selected', select);
  });
  updateSelectCount();
}

function updateSelectCount() {
  selectedCount = imageEntries.filter(e => e.selected).length;
  selectCountEl.textContent = selectedCount > 0 ? `${selectedCount} / ${imageEntries.length}` : '';
  $('#btn-compress').disabled = selectedCount === 0;
}

// ── Settings Panel ──
function openSettings() {
  if (selectedCount === 0) return;
  $('#summary-count').textContent = selectedCount;
  settingsOverlay.classList.add('active');
}

function closeSettings() {
  settingsOverlay.classList.remove('active');
}

// ── Compress ──
async function startCompress() {
  closeSettings();

  const quality = parseInt(qualitySlider.value) / 100;
  const formatRadio = document.querySelector('input[name="format"]:checked').value;
  const outputRadio = document.querySelector('input[name="output"]:checked').value;
  const maxWidth = parseInt($('#max-width').value) || null;
  const maxHeight = parseInt($('#max-height').value) || null;
  const targetSizeKB = parseInt($('#target-size').value) || null;

  const selected = imageEntries.filter(e => e.selected);
  const total = selected.length;

  // Show progress
  progressOverlay.style.display = 'flex';
  updateProgress(0, total, '准备中...', 0);

  // Get/create output directory
  let outputDir = dirHandle;
  if (outputRadio === 'subfolder') {
    outputDir = await dirHandle.getDirectoryHandle('compressed', { create: true });
  }

  let totalOriginal = 0;
  let totalCompressed = 0;
  let done = 0;
  let failed = 0;
  const results = [];

  for (const entry of selected) {
    try {
      updateProgress(done, total, `正在压缩: ${entry.name}`, totalOriginal - totalCompressed);

      const result = await compressImage(entry, {
        quality, format: formatRadio, maxWidth, maxHeight, targetSizeKB,
      });

      // Determine output filename
      let outName = entry.name;
      if (formatRadio !== 'original') {
        const baseName = outName.substring(0, outName.lastIndexOf('.'));
        const extMap = { jpeg: 'jpg', webp: 'webp', png: 'png' };
        outName = baseName + '.' + extMap[formatRadio];
      }

      // Write file
      const outHandle = await outputDir.getFileHandle(outName, { create: true });
      const writable = await outHandle.createWritable();
      await writable.write(result.blob);
      await writable.close();

      totalOriginal += entry.size;
      totalCompressed += result.blob.size;

      results.push({
        name: entry.name,
        originalSize: entry.size,
        compressedSize: result.blob.size,
        status: 'ok',
      });
    } catch (err) {
      console.error(`Failed to compress ${entry.name}:`, err);
      failed++;
      results.push({
        name: entry.name,
        originalSize: entry.size,
        compressedSize: entry.size,
        status: 'fail',
        error: err.message,
      });
    }

    done++;
    updateProgress(done, total, done < total ? `正在压缩: ${selected[Math.min(done, total - 1)].name}` : '完成!', totalOriginal - totalCompressed);
  }

  // Hide progress, show results
  progressOverlay.style.display = 'none';
  showResults(results, totalOriginal, totalCompressed, done, failed);
}

async function compressImage(entry, opts) {
  const { quality, format, maxWidth, maxHeight, targetSizeKB } = opts;

  // Load image
  const img = await createImageBitmap(entry.file);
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

  // Draw to canvas
  const canvas = new OffscreenCanvas(w, h);
  const ctx = canvas.getContext('2d');
  ctx.drawImage(img, 0, 0, w, h);

  // Determine mime
  let mime = getMime(entry.name);
  if (format !== 'original') {
    const mimeMap = { jpeg: 'image/jpeg', webp: 'image/webp', png: 'image/png' };
    mime = mimeMap[format];
  }
  // PNG doesn't support quality parameter the same way
  if (mime === 'image/png') {
    const blob = await canvas.convertToBlob({ type: mime });
    return { blob };
  }

  // If target size specified, use binary search for quality
  if (targetSizeKB) {
    return await compressToTargetSize(canvas, mime, targetSizeKB, quality);
  }

  const blob = await canvas.convertToBlob({ type: mime, quality });
  return { blob };
}

async function compressToTargetSize(canvas, mime, targetKB, initialQuality) {
  const targetBytes = targetKB * 1024;
  let lo = 0.05;
  let hi = initialQuality;
  let bestBlob = null;

  // First try with given quality
  bestBlob = await canvas.convertToBlob({ type: mime, quality: hi });
  if (bestBlob.size <= targetBytes) return { blob: bestBlob };

  // Binary search
  for (let i = 0; i < 8; i++) {
    const mid = (lo + hi) / 2;
    const blob = await canvas.convertToBlob({ type: mime, quality: mid });
    if (blob.size <= targetBytes) {
      bestBlob = blob;
      lo = mid;
    } else {
      hi = mid;
    }
  }

  // If still too large, use lowest quality
  if (!bestBlob || bestBlob.size > targetBytes) {
    bestBlob = await canvas.convertToBlob({ type: mime, quality: lo });
  }

  return { blob: bestBlob };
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

// ── Progress UI ──
function updateProgress(done, total, detail, savedBytes) {
  const pct = total > 0 ? Math.round((done / total) * 100) : 0;
  $('#progress-percent').textContent = pct + '%';
  $('#progress-bar-fill').style.width = pct + '%';
  $('#progress-detail').textContent = detail;
  $('#progress-done').textContent = done;
  $('#progress-total').textContent = total;
  $('#progress-saved').textContent = formatSize(savedBytes);
}

// ── Results UI ──
function showResults(results, totalOriginal, totalCompressed, count, failed) {
  const savedPct = totalOriginal > 0 ? Math.round((1 - totalCompressed / totalOriginal) * 100) : 0;

  $('#result-saved-percent').textContent = savedPct + '%';
  $('#result-original-size').textContent = formatSize(totalOriginal);
  $('#result-compressed-size').textContent = formatSize(totalCompressed);
  $('#result-count').textContent = count;
  $('#result-failed').textContent = failed;

  // Build table
  const tbody = $('#results-table-body');
  tbody.innerHTML = '';
  results.forEach(r => {
    const shrink = r.originalSize > 0 ? Math.round((1 - r.compressedSize / r.originalSize) * 100) : 0;
    const tr = document.createElement('tr');
    tr.innerHTML = `
      <td title="${r.name}" style="max-width:180px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${r.name}</td>
      <td>${formatSize(r.originalSize)}</td>
      <td>${formatSize(r.compressedSize)}</td>
      <td class="shrink">${r.status === 'ok' ? '-' + shrink + '%' : '-'}</td>
      <td class="${r.status === 'ok' ? 'status-ok' : 'status-fail'}">${r.status === 'ok' ? '✓' : '✗ ' + (r.error || '')}</td>
    `;
    tbody.appendChild(tr);
  });

  resultsOverlay.style.display = 'flex';
}

// ── Helpers ──
function formatSize(bytes) {
  if (bytes < 1024) return bytes + ' B';
  if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(1) + ' KB';
  return (bytes / (1024 * 1024)).toFixed(2) + ' MB';
}
