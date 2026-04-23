/**
 * ImageSquash v1.1 — 纯浏览器图像压缩工具
 * File System Access API + Web Worker + Canvas API
 */

const IMAGE_EXTENSIONS = new Set(['jpg', 'jpeg', 'png', 'webp', 'bmp', 'gif', 'avif']);
const SETTINGS_KEY = 'imagesquash_settings';

// ── State ──
let dirHandle = null;
let imageEntries = [];   // { name, handle, file, size, url, selected, path }
let selectedCount = 0;
let compressing = false;
let abortCompress = false;
let sortMode = 'name';   // 'name' | 'size'
let sortAsc = true;
let currentLang = 'zh';

// ── i18n Dictionary ──
const I18N = {
  zh: {
    'no-dir': '未选择目录',
    'empty-title': '选择一个图片目录',
    'empty-desc': '选择一个本地文件夹，批量压缩其中的所有图片<br>也可以直接拖拽文件夹到此页面',
    'open-dir': '打开目录',
    'empty-hint': '支持 Chrome / Edge 浏览器，其他浏览器有基础功能支持'
  },
  en: {
    'no-dir': 'No directory selected',
    'empty-title': 'Select an Image Directory',
    'empty-desc': 'Choose a local folder to batch compress all images inside.<br>You can also drag and drop a folder here.',
    'open-dir': 'Open Directory',
    'empty-hint': 'Supports Chrome / Edge. Basic support on other browsers.'
  }
};

function applyLang() {
  document.querySelectorAll('[data-i18n]').forEach(el => {
    const key = el.dataset.i18n;
    if (I18N[currentLang] && I18N[currentLang][key]) {
      if (key === 'empty-desc') {
        el.innerHTML = I18N[currentLang][key];
      } else {
        el.textContent = I18N[currentLang][key];
      }
    }
  });
}

// ── Worker (inlined as Blob URL to work with file:// protocol) ──
let worker = null;
let workerIdCounter = 0;
const workerCallbacks = new Map();

const WORKER_CODE = `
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
  const { quality, format, maxWidth, maxHeight, targetSizeKB, engine } = opts;
  const blob = new Blob([fileBuffer]);
  const img = await createImageBitmap(blob);
  let w = img.width, h = img.height;

  if (maxWidth && w > maxWidth) { h = Math.round(h * (maxWidth / w)); w = maxWidth; }
  if (maxHeight && h > maxHeight) { w = Math.round(w * (maxHeight / h)); h = maxHeight; }

  let mime = getMime(fileName);
  if (format !== 'original') {
    mime = { jpeg: 'image/jpeg', webp: 'image/webp', png: 'image/png' }[format];
  }

  // Handle WASM Depth Mode
  if (engine === 'wasm') {
    try {
      const res = await compressWithWasm(img, w, h, mime, quality, targetSizeKB);
      img.close();
      if (res) return res;
    } catch (e) {
      console.warn('WASM engine failed, falling back to Canvas', e);
    }
  }

  // Fallback to Canvas Speed Mode
  const canvas = new OffscreenCanvas(w, h);
  const ctx = canvas.getContext('2d');
  ctx.drawImage(img, 0, 0, w, h);

  // Apply Watermark
  if (opts.watermarkText) {
    const size = parseInt(opts.watermarkSize) || 48;
    ctx.font = \`bold \${size}px sans-serif\`;
    ctx.fillStyle = opts.watermarkColor || '#ffffff';
    ctx.textAlign = 'right';
    ctx.textBaseline = 'bottom';
    ctx.shadowColor = 'rgba(0,0,0,0.6)';
    ctx.shadowBlur = 4;
    ctx.shadowOffsetX = 2;
    ctx.shadowOffsetY = 2;
    ctx.fillText(opts.watermarkText, w - 20, h - 20);
  }
  img.close();

  if (mime === 'image/png') {
    const b = await canvas.convertToBlob({ type: mime });
    const buf = await b.arrayBuffer();
    return { buffer: buf, size: buf.byteLength, width: w, height: h };
  }

  if (targetSizeKB) {
    const res = await compressToTargetSize(canvas, mime, targetSizeKB, quality);
    return { buffer: res.buffer, size: res.buffer.byteLength, width: w, height: h };
  }

  const b = await canvas.convertToBlob({ type: mime, quality });
  const buf = await b.arrayBuffer();
  return { buffer: buf, size: buf.byteLength, width: w, height: h };
}

async function compressWithWasm(imgBitmap, w, h, mime, quality, targetKB) {
  const canvas = new OffscreenCanvas(w, h);
  const ctx = canvas.getContext('2d');
  ctx.drawImage(imgBitmap, 0, 0, w, h);
  const imageData = ctx.getImageData(0, 0, w, h);
  
  if (targetKB) {
    // Currently JSquash doesn't easily support target size binary search without heavy overhead.
    // For targetSize, we will return null to fallback to Canvas binary search,
    // because loading WASM repeatedly for binary search might be too slow.
    return null;
  }

  let arrayBuffer = null;
  if (mime === 'image/jpeg') {
    const { encode } = await import('https://esm.sh/@jsquash/jpeg');
    arrayBuffer = await encode(imageData, { quality: Math.round(quality * 100) });
  } else if (mime === 'image/webp') {
    const { encode } = await import('https://esm.sh/@jsquash/webp');
    arrayBuffer = await encode(imageData, { quality: Math.round(quality * 100) });
  } else {
    // Other formats (PNG, AVIF) fallback to Canvas
    return null;
  }
  
  return { buffer: arrayBuffer, size: arrayBuffer.byteLength, width: w, height: h };
}

async function compressToTargetSize(canvas, mime, targetKB, initialQuality) {
  const targetBytes = targetKB * 1024;
  let lo = 0.05, hi = initialQuality, bestBuffer = null;
  let blob = await canvas.convertToBlob({ type: mime, quality: hi });
  let buf = await blob.arrayBuffer();
  if (buf.byteLength <= targetBytes) return { buffer: buf };
  bestBuffer = buf;
  for (let i = 0; i < 8; i++) {
    const mid = (lo + hi) / 2;
    blob = await canvas.convertToBlob({ type: mime, quality: mid });
    buf = await blob.arrayBuffer();
    if (buf.byteLength <= targetBytes) { bestBuffer = buf; lo = mid; } else { hi = mid; }
  }
  if (!bestBuffer || bestBuffer.byteLength > targetBytes) {
    blob = await canvas.convertToBlob({ type: mime, quality: lo });
    bestBuffer = await blob.arrayBuffer();
  }
  return { buffer: bestBuffer };
}

function getMime(filename) {
  const ext = filename.split('.').pop().toLowerCase();
  return { jpg:'image/jpeg', jpeg:'image/jpeg', png:'image/png', webp:'image/webp',
           bmp:'image/bmp', gif:'image/gif', avif:'image/avif' }[ext] || 'image/jpeg';
}
`;

function initWorker() {
  const blob = new Blob([WORKER_CODE], { type: 'application/javascript' });
  const url = URL.createObjectURL(blob);
  worker = new Worker(url);
  URL.revokeObjectURL(url); // safe to revoke after Worker is created
  worker.onmessage = (e) => {
    const { id, status, result, error } = e.data;
    const cb = workerCallbacks.get(id);
    if (!cb) return;
    workerCallbacks.delete(id);
    if (status === 'done') cb.resolve(result);
    else cb.reject(new Error(error));
  };
}

function compressInWorker(fileBuffer, fileName, opts) {
  return new Promise((resolve, reject) => {
    const id = ++workerIdCounter;
    workerCallbacks.set(id, { resolve, reject });
    worker.postMessage(
      { id, action: 'compress', payload: { fileBuffer, fileName, opts } },
      [fileBuffer] // transfer
    );
  });
}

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
  const hasAPI = 'showDirectoryPicker' in window;
  // Even without showDirectoryPicker, we support fallback
  if (!hasAPI) {
    // Show fallback input instead
    setupFallbackInput();
  }
  
  // Register Service Worker for PWA
  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.register('./sw.js').catch(err => console.warn('SW registration failed:', err));
  }

  initWorker();
  loadSettings();
  bindEvents();
});

// ── Settings Persistence ──
function loadSettings() {
  try {
    const saved = JSON.parse(localStorage.getItem(SETTINGS_KEY));
    if (!saved) return;
    if (saved.quality) {
      qualitySlider.value = saved.quality;
      qualityValue.textContent = saved.quality + '%';
    }
    if (saved.format) {
      const radio = document.querySelector(`input[name="format"][value="${saved.format}"]`);
      if (radio) {
        radio.checked = true;
        document.querySelectorAll('.radio-group')[0]
          .querySelectorAll('.radio-item').forEach(r => r.classList.remove('active'));
        radio.closest('.radio-item').classList.add('active');
      }
    }
    if (saved.output) {
      const radio = document.querySelector(`input[name="output"][value="${saved.output}"]`);
      if (radio) {
        radio.checked = true;
        document.querySelectorAll('.radio-group')[1]
          .querySelectorAll('.radio-item').forEach(r => r.classList.remove('active'));
        radio.closest('.radio-item').classList.add('active');
      }
    }
    if (saved.maxWidth) $('#max-width').value = saved.maxWidth;
    if (saved.maxHeight) $('#max-height').value = saved.maxHeight;
    if (saved.targetSize) $('#target-size').value = saved.targetSize;
    if (saved.renamePattern) $('#rename-pattern').value = saved.renamePattern;
    if (saved.watermarkText) $('#watermark-text').value = saved.watermarkText;
    if (saved.watermarkColor) $('#watermark-color').value = saved.watermarkColor;
    if (saved.watermarkSize) $('#watermark-size').value = saved.watermarkSize;
    if (saved.engine) {
      const radio = document.querySelector(`input[name="engine"][value="${saved.engine}"]`);
      if (radio) {
        radio.checked = true;
        document.querySelectorAll('.radio-group')[1].querySelectorAll('.radio-item').forEach(r => r.classList.remove('active'));
        radio.closest('.radio-item').classList.add('active');
      }
    }
    if (saved.lang) {
      currentLang = saved.lang;
      applyLang();
    }
  } catch (e) { /* ignore */ }
}

function saveSettings() {
  const settings = {
    quality: qualitySlider.value,
    format: document.querySelector('input[name="format"]:checked').value,
    engine: document.querySelector('input[name="engine"]:checked').value,
    output: document.querySelector('input[name="output"]:checked').value,
    maxWidth: $('#max-width').value || '',
    maxHeight: $('#max-height').value || '',
    targetSize: $('#target-size').value || '',
    renamePattern: $('#rename-pattern').value || '{name}',
    watermarkText: $('#watermark-text').value || '',
    watermarkColor: $('#watermark-color').value || '#ffffff',
    watermarkSize: $('#watermark-size').value || '48',
    lang: currentLang
  };
  localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings));
}

// ── Fallback input for Firefox/Safari ──
function setupFallbackInput() {
  const desc = emptyState.querySelector('.empty-desc');
  desc.textContent = '选择一个包含图片的文件夹进行批量压缩';
  const hint = emptyState.querySelector('.empty-hint');
  hint.textContent = '支持所有现代浏览器';

  // Create hidden input
  const input = document.createElement('input');
  input.type = 'file';
  input.id = 'fallback-input';
  input.webkitdirectory = true;
  input.multiple = true;
  input.style.display = 'none';
  document.body.appendChild(input);

  input.addEventListener('change', () => {
    if (input.files.length > 0) {
      loadFromFileList(input.files);
    }
  });
}

async function loadFromFileList(fileList) {
  imageEntries = [];
  imageGrid.innerHTML = '';

  for (const file of fileList) {
    const ext = file.name.split('.').pop().toLowerCase();
    if (!IMAGE_EXTENSIONS.has(ext)) continue;
    imageEntries.push({
      name: file.name,
      handle: null,
      file: file,
      size: file.size,
      selected: true,
      url: null,
      path: file.webkitRelativePath || file.name,
    });
  }

  imageEntries.sort((a, b) => a.name.localeCompare(b.name));

  if (imageEntries.length === 0) {
    showEmptyDir('选中的文件中没有图片');
    return;
  }

  breadcrumb.textContent = imageEntries[0].path.split('/')[0] || '已选文件';
  showWorkspace();
}

// ── Bind Events ──
function bindEvents() {
  // Language
  $('#btn-lang').addEventListener('click', () => {
    currentLang = currentLang === 'zh' ? 'en' : 'zh';
    applyLang();
    saveSettings();
  });

  // Directory
  $('#btn-open-dir').addEventListener('click', openDirectory);
  $('#btn-change-dir').addEventListener('click', openDirectory);
  $('#btn-refresh').addEventListener('click', () => loadImages());

  // Selection
  $('#btn-select-all').addEventListener('click', () => toggleAll(true));
  $('#btn-deselect-all').addEventListener('click', () => toggleAll(false));

  // Compress
  $('#btn-compress').addEventListener('click', openSettings);
  $('#btn-close-settings').addEventListener('click', closeSettings);
  settingsOverlay.addEventListener('click', (e) => { if (e.target === settingsOverlay) closeSettings(); });
  $('#btn-start-compress').addEventListener('click', startCompress);
  $('#btn-cancel-compress').addEventListener('click', () => { abortCompress = true; });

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

  // Results & Compare
  $('#btn-close-results').addEventListener('click', () => {
    resultsOverlay.style.display = 'none';
    if (dirHandle) loadImages();
  });
  $('#btn-close-compare').addEventListener('click', () => {
    $('#compare-overlay').style.display = 'none';
  });

  // Presets
  document.querySelectorAll('.preset-btn').forEach(btn => {
    btn.addEventListener('click', () => applyPreset(btn.dataset.preset));
  });

  // Compare Slider
  setupCompareSlider();

  // Sorting
  $('#btn-sort-name').addEventListener('click', () => { setSortMode('name'); });
  $('#btn-sort-size').addEventListener('click', () => { setSortMode('size'); });

  // Keyboard shortcuts
  document.addEventListener('keydown', handleKeyboard);

  // Drag & drop
  setupDragDrop();

  // Subdirectory toggle
  const subDirToggle = $('#subdirectory-toggle');
  if (subDirToggle) {
    subDirToggle.addEventListener('change', () => {
      if (dirHandle) loadImages();
    });
  }
}

// ── V1.2 Features (Presets & Compare) ──
function applyPreset(preset) {
  const presets = {
    web: { quality: 75, format: 'webp', width: 1920, height: null, target: null },
    email: { quality: 60, format: 'jpeg', width: 1280, height: null, target: 500 },
    social: { quality: 80, format: 'jpeg', width: 1080, height: 1080, target: null },
    print: { quality: 100, format: 'jpeg', width: null, height: null, target: null }
  };
  const p = presets[preset];
  if (!p) return;

  qualitySlider.value = p.quality;
  qualityValue.textContent = p.quality + '%';
  
  const formatRadio = document.querySelector(`input[name="format"][value="${p.format}"]`);
  if (formatRadio) {
    formatRadio.checked = true;
    document.querySelectorAll('.radio-group')[0].querySelectorAll('.radio-item').forEach(r => r.classList.remove('active'));
    formatRadio.closest('.radio-item').classList.add('active');
  }

  $('#max-width').value = p.width || '';
  $('#max-height').value = p.height || '';
  $('#target-size').value = p.target || '';
}

function setupCompareSlider() {
  let isDragging = false;
  const container = $('#compare-container');
  const handle = $('#compare-slider-handle');
  const wrapper = $('#compare-before-wrapper');

  handle.addEventListener('mousedown', () => isDragging = true);
  window.addEventListener('mouseup', () => isDragging = false);
  window.addEventListener('mousemove', (e) => {
    if (!isDragging) return;
    const rect = container.getBoundingClientRect();
    let x = e.clientX - rect.left;
    x = Math.max(0, Math.min(x, rect.width));
    const pct = (x / rect.width) * 100;
    wrapper.style.width = pct + '%';
    handle.style.left = pct + '%';
  });
}

function openCompare(result) {
  if (result.status !== 'ok' || !result.compUrl || !result.origUrl) return;
  $('#compare-after').src = result.compUrl;
  $('#compare-before').src = result.origUrl;
  $('#compare-orig-dim').textContent = result.origDim || '';
  $('#compare-comp-dim').textContent = result.compDim || '';
  $('#compare-orig-size').textContent = formatSize(result.originalSize);
  $('#compare-comp-size').textContent = formatSize(result.compressedSize);
  $('#compare-overlay').style.display = 'flex';
  
  const wrapper = $('#compare-before-wrapper');
  const handle = $('#compare-slider-handle');
  wrapper.style.width = '50%';
  handle.style.left = '50%';
}

// ── Keyboard Shortcuts ──
function handleKeyboard(e) {
  // Don't interfere with input fields
  if (e.target.tagName === 'INPUT' || e.target.tagName === 'TEXTAREA') return;

  if (e.key === 'Escape') {
    if (settingsOverlay.classList.contains('active')) closeSettings();
    return;
  }
  if ((e.ctrlKey || e.metaKey) && e.key === 'a') {
    e.preventDefault();
    if (workspace.style.display !== 'none') toggleAll(true);
    return;
  }
}

// ── Drag & Drop ──
function setupDragDrop() {
  const dropZone = document.body;
  let dragCount = 0;

  dropZone.addEventListener('dragenter', (e) => {
    e.preventDefault();
    dragCount++;
    document.body.classList.add('drag-over');
  });
  dropZone.addEventListener('dragleave', (e) => {
    e.preventDefault();
    dragCount--;
    if (dragCount <= 0) {
      dragCount = 0;
      document.body.classList.remove('drag-over');
    }
  });
  dropZone.addEventListener('dragover', (e) => {
    e.preventDefault();
  });
  dropZone.addEventListener('drop', async (e) => {
    e.preventDefault();
    dragCount = 0;
    document.body.classList.remove('drag-over');

    const items = [...e.dataTransfer.items];
    // Try to get directory handles (Chrome)
    const handles = [];
    for (const item of items) {
      if (item.kind === 'file') {
        const handle = await item.getAsFileSystemHandle?.();
        if (handle) handles.push(handle);
      }
    }

    if (handles.length > 0) {
      // Find a directory handle
      const dirH = handles.find(h => h.kind === 'directory');
      if (dirH) {
        dirHandle = dirH;
        await loadImages();
        return;
      }
      // All files — load them directly
      const files = [];
      for (const h of handles) {
        if (h.kind === 'file') files.push(await h.getFile());
      }
      if (files.length > 0) loadFromRawFiles(files);
      return;
    }

    // Fallback: use dataTransfer.files
    if (e.dataTransfer.files.length > 0) {
      loadFromFileList(e.dataTransfer.files);
    }
  });
}

function loadFromRawFiles(files) {
  imageEntries = [];
  imageGrid.innerHTML = '';

  for (const file of files) {
    const ext = file.name.split('.').pop().toLowerCase();
    if (!IMAGE_EXTENSIONS.has(ext)) continue;
    imageEntries.push({
      name: file.name, handle: null, file, size: file.size,
      selected: true, url: null, path: file.name,
    });
  }
  imageEntries.sort((a, b) => a.name.localeCompare(b.name));
  if (imageEntries.length === 0) {
    showEmptyDir('拖入的文件中没有图片');
    return;
  }
  breadcrumb.textContent = '拖入的文件';
  showWorkspace();
}

// ── Sorting ──
function setSortMode(mode) {
  if (sortMode === mode) {
    sortAsc = !sortAsc;
  } else {
    sortMode = mode;
    sortAsc = true;
  }
  // Update button states
  $('#btn-sort-name').classList.toggle('active', mode === 'name');
  $('#btn-sort-size').classList.toggle('active', mode === 'size');

  sortAndRender();
}

function sortAndRender() {
  imageEntries.sort((a, b) => {
    let cmp = 0;
    if (sortMode === 'name') cmp = a.name.localeCompare(b.name);
    else cmp = a.size - b.size;
    return sortAsc ? cmp : -cmp;
  });

  imageGrid.innerHTML = '';
  imageEntries.forEach((entry, i) => {
    const card = createImageCard(entry, i);
    imageGrid.appendChild(card);
    loadThumb(entry, i);
  });
  updateSelectCount();
}

// ── Directory Picker ──
async function openDirectory() {
  if ('showDirectoryPicker' in window) {
    try {
      dirHandle = await window.showDirectoryPicker({ mode: 'readwrite' });
      await loadImages();
    } catch (err) {
      if (err.name !== 'AbortError') console.error(err);
    }
  } else {
    // Fallback
    const input = document.getElementById('fallback-input');
    if (input) input.click();
  }
}

async function loadImages() {
  if (!dirHandle) return;

  imageEntries = [];
  imageGrid.innerHTML = '';

  const scanSubDirs = $('#subdirectory-toggle')?.checked || false;
  await scanDirectory(dirHandle, '', scanSubDirs);

  // Sort
  imageEntries.sort((a, b) => {
    if (sortMode === 'name') return sortAsc ? a.name.localeCompare(b.name) : b.name.localeCompare(a.name);
    return sortAsc ? a.size - b.size : b.size - a.size;
  });

  if (imageEntries.length === 0) {
    showEmptyDir('此目录没有图片');
    breadcrumb.textContent = dirHandle.name;
    return;
  }

  breadcrumb.textContent = dirHandle.name;
  showWorkspace();
}

async function scanDirectory(handle, prefix, recursive) {
  for await (const [name, entryHandle] of handle.entries()) {
    if (entryHandle.kind === 'directory') {
      if (name === 'compressed') continue; // skip output dir
      if (recursive) {
        await scanDirectory(entryHandle, prefix ? `${prefix}/${name}` : name, true);
      }
      continue;
    }
    const ext = name.split('.').pop().toLowerCase();
    if (!IMAGE_EXTENSIONS.has(ext)) continue;
    const file = await entryHandle.getFile();
    imageEntries.push({
      name, handle: entryHandle, file, size: file.size,
      selected: true, url: null,
      path: prefix ? `${prefix}/${name}` : name,
      parentHandle: handle,
      width: 0, height: 0
    });
  }
}

function showEmptyDir(msg) {
  emptyState.style.display = 'flex';
  workspace.style.display = 'none';
  statsBar.style.display = 'none';
  emptyState.querySelector('.empty-title').textContent = msg;
  emptyState.querySelector('.empty-desc').textContent = '请选择一个包含图片文件的目录';
}

function showWorkspace() {
  emptyState.style.display = 'none';
  workspace.style.display = 'block';
  statsBar.style.display = 'flex';

  const totalSize = imageEntries.reduce((s, e) => s + e.size, 0);
  $('#stat-count').textContent = imageEntries.length;
  $('#stat-size').textContent = formatSize(totalSize);

  imageGrid.innerHTML = '';
  imageEntries.forEach((entry, i) => {
    entry.selected = true;
    const card = createImageCard(entry, i);
    imageGrid.appendChild(card);
    loadThumb(entry, i);
  });
  updateSelectCount();
}

function createImageCard(entry, index) {
  const card = document.createElement('div');
  card.className = 'image-card selected';
  card.dataset.index = index;

  card.innerHTML = `
    <div class="image-thumb">
      <div class="image-check"></div>
      <img alt="${entry.name}" loading="lazy">
    </div>
    <div class="image-info">
      <div class="image-name" title="${entry.path || entry.name}">${entry.name}</div>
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
      img.onload = () => {
        entry.width = img.naturalWidth;
        entry.height = img.naturalHeight;
        const meta = card.querySelector('.image-meta');
        if (meta) {
          meta.textContent = `${entry.width}x${entry.height} • ${formatSize(entry.size)}`;
        }
      };
    }
  } catch (err) {
    console.warn(`Failed to load thumb: ${entry.name}`, err);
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
  saveSettings();

  const quality = parseInt(qualitySlider.value) / 100;
  const formatRadio = document.querySelector('input[name="format"]:checked').value;
  const engineRadio = document.querySelector('input[name="engine"]:checked').value;
  const outputRadio = document.querySelector('input[name="output"]:checked').value;
  const maxWidth = parseInt($('#max-width').value) || null;
  const maxHeight = parseInt($('#max-height').value) || null;
  const targetSizeKB = parseInt($('#target-size').value) || null;
  
  const watermarkText = $('#watermark-text').value || '';
  const watermarkColor = $('#watermark-color').value || '#ffffff';
  const watermarkSize = parseInt($('#watermark-size').value) || 48;

  // Overwrite confirmation
  if (outputRadio === 'overwrite') {
    if (!confirm('确定要覆盖原文件吗？此操作不可撤销。')) return;
  }

  const selected = imageEntries.filter(e => e.selected);
  const total = selected.length;

  compressing = true;
  abortCompress = false;
  progressOverlay.style.display = 'flex';
  updateProgress(0, total, '准备中...', 0);

  // Determine output directory
  let outputDir = dirHandle;
  if (dirHandle && outputRadio === 'subfolder') {
    outputDir = await dirHandle.getDirectoryHandle('compressed', { create: true });
  }

  let totalOriginal = 0;
  let totalCompressed = 0;
  let done = 0;
  let failed = 0;
  const results = [];

  for (const entry of selected) {
    if (abortCompress) {
      results.push({ name: entry.name, originalSize: entry.size, compressedSize: entry.size, status: 'skip' });
      done++;
      continue;
    }

    try {
      updateProgress(done, total, `正在压缩: ${entry.name}`, totalOriginal - totalCompressed);

      // Read file into ArrayBuffer for transfer to worker
      const fileBuffer = await entry.file.arrayBuffer();

      const result = await compressInWorker(fileBuffer, entry.name, {
        quality, format: formatRadio, maxWidth, maxHeight, targetSizeKB, engine: engineRadio,
        watermarkText, watermarkColor, watermarkSize
      });

      // Determine output filename
      const baseName = entry.name.substring(0, entry.name.lastIndexOf('.'));
      const origExt = entry.name.split('.').pop().toLowerCase();
      let outExt = origExt;
      if (formatRadio !== 'original') {
        const extMap = { jpeg: 'jpg', webp: 'webp', png: 'png' };
        outExt = extMap[formatRadio];
      }

      // Parse rename pattern
      const pattern = $('#rename-pattern').value || '{name}';
      const dateStr = new Date().toISOString().split('T')[0].replace(/-/g, '');
      const sizeStr = (result.size / 1024).toFixed(0) + 'KB';
      
      let outName = pattern
        .replace(/{name}/g, baseName)
        .replace(/{ext}/g, outExt)
        .replace(/{date}/g, dateStr)
        .replace(/{size}/g, sizeStr);
        
      if (!outName.toLowerCase().endsWith('.' + outExt)) {
        outName += '.' + outExt;
      }

      // Write file
      let compUrl = null;
      if (dirHandle) {
        const writeDir = outputRadio === 'overwrite'
          ? (entry.parentHandle || dirHandle)
          : outputDir;
        const outHandle = await writeDir.getFileHandle(outName, { create: true });
        const writable = await outHandle.createWritable();
        await writable.write(new Uint8Array(result.buffer));
        await writable.close();
        
        const outBlob = new Blob([result.buffer]);
        compUrl = URL.createObjectURL(outBlob);
      } else {
        // Fallback: trigger download
        const blob = new Blob([result.buffer]);
        compUrl = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = compUrl;
        a.download = outName;
        a.click();
      }

      totalOriginal += entry.size;
      totalCompressed += result.size;

      results.push({
        name: entry.name, originalSize: entry.size,
        compressedSize: result.size, status: 'ok',
        origUrl: entry.url, compUrl: compUrl,
        origDim: `${entry.width}x${entry.height}`,
        compDim: `${result.width}x${result.height}`
      });
    } catch (err) {
      console.error(`Failed: ${entry.name}`, err);
      failed++;
      results.push({
        name: entry.name, originalSize: entry.size,
        compressedSize: entry.size, status: 'fail', error: err.message,
      });
    }

    done++;
    updateProgress(done, total,
      done < total ? `正在压缩: ${selected[Math.min(done, total - 1)].name}` : '完成!',
      totalOriginal - totalCompressed
    );
  }

  compressing = false;
  progressOverlay.style.display = 'none';
  showResults(results, totalOriginal, totalCompressed, done, failed);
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
  const skipped = results.filter(r => r.status === 'skip').length;
  const savedPct = totalOriginal > 0 ? Math.round((1 - totalCompressed / totalOriginal) * 100) : 0;

  $('#result-saved-percent').textContent = savedPct + '%';
  $('#result-original-size').textContent = formatSize(totalOriginal);
  $('#result-compressed-size').textContent = formatSize(totalCompressed);
  $('#result-count').textContent = count - skipped;
  $('#result-failed').textContent = failed + (skipped > 0 ? ` (跳过 ${skipped})` : '');

  const tbody = $('#results-table-body');
  tbody.innerHTML = '';
  results.forEach(r => {
    if (r.status === 'skip') return;
    const shrink = r.originalSize > 0 ? Math.round((1 - r.compressedSize / r.originalSize) * 100) : 0;
    const tr = document.createElement('tr');
    tr.style.cursor = r.status === 'ok' ? 'pointer' : 'default';
    if (r.status === 'ok') tr.title = '点击查看前后对比';
    tr.innerHTML = `
      <td title="${r.name}" style="max-width:180px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${r.name}</td>
      <td>${formatSize(r.originalSize)}</td>
      <td>${formatSize(r.compressedSize)}</td>
      <td class="shrink">${r.status === 'ok' ? '-' + shrink + '%' : '-'}</td>
      <td class="${r.status === 'ok' ? 'status-ok' : 'status-fail'}">${r.status === 'ok' ? '✓' : '✗ ' + (r.error || '')}</td>
    `;
    tr.addEventListener('click', () => {
      if (r.status === 'ok') openCompare(r);
    });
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
