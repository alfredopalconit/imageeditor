// ============ State ============
const state = {
  layers: [],            // Array of layer objects (index 0 = bottom, last = top)
  activeLayerId: null,
  nextLayerId: 1,
  docW: 0,
  docH: 0,
  original: null,        // ImageBitmap of the very first loaded image (for Reset)
  history: [],           // snapshots of {layers, activeLayerId, docW, docH}
  fileName: 'image',

  cropping: false,
  cropRect: null,        // {x, y, w, h} in displayed pixels

  activeTool: 'move',
  selectedLayerIds: [],
  zoom: null,            // null = fit, otherwise number (1 = 100%)

  paintMode: 'erase',    // erase|brush|magic|picker|fill
  isDrawing: false,
  lastPoint: null,

  textHistorySessionId: null, // tracks "first edit per active text-layer session"

  // Rulers & guides
  showRulers: true,
  snapEnabled: true,
  guides: { h: [], v: [] },   // canvas-pixel positions

  // Selection (marquee / lasso / magic wand)
  // mask: HTMLCanvasElement at doc resolution; opaque pixels = selected.
  // shape: 'rect'|'ellipse'|'polygon'|'wand' (drives outline rendering).
  // bounds: bounding box of the selected region.
  // points: only for 'polygon' (lasso) — outline path.
  selection: null,
  marqueeMode: 'rect',
};

const MAX_HISTORY = 30;

// ============ DOM ============
const $ = (id) => document.getElementById(id);
const dropzone = $('dropzone');
const fileInput = $('file-input');
const pickBtn = $('pick-btn');
const stage = $('stage');
const canvas = $('preview');
const ctx = canvas.getContext('2d');
const cropOverlay = $('crop-overlay');
const cropBox = $('crop-box');
const dimensions = $('dimensions');
const filesize = $('filesize');

// ============ Layer model ============
function newLayerId() { return 'L' + (state.nextLayerId++); }

function getActive() {
  return state.layers.find(l => l.id === state.activeLayerId) || null;
}
function getActiveImage() {
  const l = getActive();
  return (l && l.type === 'image') ? l : null;
}
function findLayerIdx(id) {
  return state.layers.findIndex(l => l.id === id);
}

function makeBlankCanvas(w, h) {
  const c = document.createElement('canvas');
  c.width = w; c.height = h;
  return c;
}

function createImageLayer(name, source) {
  // source: ImageBitmap or HTMLCanvasElement of any size — gets fit-centered into doc dims.
  const c = makeBlankCanvas(state.docW || source.width, state.docH || source.height);
  const cc = c.getContext('2d');
  if (state.docW && state.docH && (source.width !== state.docW || source.height !== state.docH)) {
    const scale = Math.min(state.docW / source.width, state.docH / source.height);
    const dw = source.width * scale, dh = source.height * scale;
    cc.drawImage(source, (state.docW - dw) / 2, (state.docH - dh) / 2, dw, dh);
  } else {
    cc.drawImage(source, 0, 0);
  }
  return {
    id: newLayerId(), name, type: 'image',
    visible: true, locked: false, opacity: 1, canvas: c,
  };
}

function createFillLayer(name, color) {
  return {
    id: newLayerId(), name, type: 'fill',
    visible: true, locked: false, opacity: 1, color,
  };
}

function createTextLayer(name, opts) {
  return {
    id: newLayerId(), name, type: 'text',
    visible: true, locked: false, opacity: 1,
    text: opts.text || 'Text',
    x: opts.x ?? Math.round(state.docW / 2),
    y: opts.y ?? Math.round(state.docH / 2),
    font: opts.font || 'sans-serif',
    size: opts.size || 64,
    weight: opts.weight || 'bold',
    color: opts.color || '#000000',
  };
}

function addLayer(layer, position = 'top') {
  if (position === 'top') state.layers.push(layer);
  else state.layers.unshift(layer);
  state.activeLayerId = layer.id;
}

function removeLayer(id) {
  const i = findLayerIdx(id);
  if (i === -1) return;
  state.layers.splice(i, 1);
  if (state.activeLayerId === id) {
    state.activeLayerId = state.layers[Math.min(i, state.layers.length - 1)]?.id || null;
  }
}

function moveLayer(id, dir) {
  const i = findLayerIdx(id);
  if (i === -1) return;
  const j = i + dir;
  if (j < 0 || j >= state.layers.length) return;
  [state.layers[i], state.layers[j]] = [state.layers[j], state.layers[i]];
}

// Draws a single layer to a 2D context. The context's filter/alpha/transform should
// already be set by the caller.
function drawLayer(c, layer, w, h) {
  if (layer.type === 'image') {
    c.drawImage(layer.canvas, 0, 0);
  } else if (layer.type === 'fill') {
    c.fillStyle = layer.color;
    c.fillRect(0, 0, w, h);
  } else if (layer.type === 'text') {
    c.font = `${layer.weight} ${layer.size}px ${layer.font}`;
    c.fillStyle = layer.color;
    c.textBaseline = 'top';
    const lines = String(layer.text).split('\n');
    lines.forEach((line, i) => c.fillText(line, layer.x, layer.y + i * layer.size * 1.2));
  }
}

function compositeToCanvas(target, opts = {}) {
  const cctx = target.getContext('2d');
  cctx.clearRect(0, 0, target.width, target.height);
  if (opts.background) {
    cctx.fillStyle = opts.background;
    cctx.fillRect(0, 0, target.width, target.height);
  }
  // If adjustments are pending on the active image layer, swap in the live preview canvas.
  const adjPreview = (typeof getAdjPreviewCanvas === 'function') ? getAdjPreviewCanvas() : null;
  for (const layer of state.layers) {
    if (!layer.visible) continue;
    cctx.save();
    cctx.globalAlpha = layer.opacity;
    if (opts.activeFilter && layer.id === state.activeLayerId) cctx.filter = opts.activeFilter;
    // Live preview while the Move tool is dragging this layer.
    if (state.moveDrag && state.moveDrag.layerIds && state.moveDrag.layerIds.includes(layer.id)) {
      cctx.translate(state.moveDrag.dx, state.moveDrag.dy);
    }
    if (adjPreview && layer.id === state.activeLayerId && layer.type === 'image') {
      cctx.drawImage(adjPreview, 0, 0, layer.canvas.width, layer.canvas.height);
    } else {
      drawLayer(cctx, layer, target.width, target.height);
    }
    cctx.filter = 'none';
    cctx.restore();
  }
}

// ============ Render ============
function render(opts = {}) {
  if (state.docW === 0) return;
  if (canvas.width !== state.docW)  canvas.width = state.docW;
  if (canvas.height !== state.docH) canvas.height = state.docH;
  compositeToCanvas(canvas, opts);
  dimensions.textContent = `${state.docW} × ${state.docH}`;
  $('resize-w').value = state.docW;
  $('resize-h').value = state.docH;
  applyZoomStyles();
  if (!opts.skipPanel) updateLayersPanel();
}

function updateFilesize() {
  if (!state.docW) return;
  canvas.toBlob(blob => {
    if (blob) filesize.textContent = formatBytes(blob.size) + ' (PNG)';
  });
}

function r() { render(); updateFilesize(); }

function formatBytes(n) {
  if (n < 1024) return n + ' B';
  if (n < 1024 * 1024) return (n / 1024).toFixed(1) + ' KB';
  return (n / 1024 / 1024).toFixed(2) + ' MB';
}

// ============ Tool nav ============
const navBtns = document.querySelectorAll('.nav-btn');
const toolGroups = document.querySelectorAll('.tool-group');
navBtns.forEach(btn => {
  btn.addEventListener('click', () => {
    const tool = btn.dataset.tool;
    state.activeTool = tool;
    navBtns.forEach(b => b.classList.toggle('active', b === btn));
    toolGroups.forEach(g => g.classList.toggle('active', g.dataset.tool === tool));
    if (tool !== 'crop' && state.cropping) cancelCrop();
    if (tool !== 'rotate' && parseFloat(rotAngle?.value || 0) !== 0) {
      rotAngle.value = 0;
      rotAngleNum.value = 0;
      r();
    }
    if (tool !== 'adjust' && hasAdjustments()) {
      resetAdjustments();
      r();
    }
    updateCanvasCursor();
    if (tool !== 'erase') {
      hideBrushCursor();
      hidePickerLoupe();
    }
  });
});

// ============ Image load ============
pickBtn.addEventListener('click', () => fileInput.click());
fileInput.addEventListener('change', (e) => {
  if (e.target.files[0]) loadFile(e.target.files[0]);
});

['dragenter', 'dragover'].forEach(ev =>
  dropzone.addEventListener(ev, (e) => {
    e.preventDefault();
    dropzone.classList.add('dragover');
  })
);
['dragleave', 'drop'].forEach(ev =>
  dropzone.addEventListener(ev, (e) => {
    e.preventDefault();
    dropzone.classList.remove('dragover');
  })
);
dropzone.addEventListener('drop', (e) => {
  const file = e.dataTransfer.files[0];
  if (file && file.type.startsWith('image/')) loadFile(file);
});

window.addEventListener('paste', (e) => {
  for (const item of e.clipboardData?.items || []) {
    if (item.type.startsWith('image/')) {
      loadFile(item.getAsFile());
      break;
    }
  }
});

async function loadFile(file) {
  try {
    const bitmap = await createImageBitmap(file);
    state.fileName = file.name.replace(/\.[^/.]+$/, '') || 'image';
    state.original = bitmap;
    state.docW = bitmap.width;
    state.docH = bitmap.height;
    state.layers = [];
    addLayer(createImageLayer('Image', bitmap));
    state.selectedLayerIds = [state.activeLayerId];
    state.history = [];
    state.zoom = null;
    dropzone.classList.add('hidden');
    stage.classList.remove('hidden');
    r();
    enableTools(true);
    updateUndoButton();
    renderHistoryPanel();
  } catch (err) {
    alert('Could not load image: ' + err.message);
  }
}

$('new-btn').addEventListener('click', () => {
  state.original = null;
  state.layers = [];
  state.activeLayerId = null;
  state.selectedLayerIds = [];
  state.docW = 0; state.docH = 0;
  state.history = [];
  state.guides = { h: [], v: [] };
  positionGuides();
  dropzone.classList.remove('hidden');
  stage.classList.add('hidden');
  enableTools(false);
  fileInput.value = '';
  cancelCrop();
  updateLayersPanel();
  updateUndoButton();
  renderHistoryPanel();
});

// ============ History ============
function snapshotLayers() {
  return state.layers.map(l => {
    if (l.type === 'image') {
      const c = makeBlankCanvas(l.canvas.width, l.canvas.height);
      c.getContext('2d').drawImage(l.canvas, 0, 0);
      return { ...l, canvas: c };
    }
    return { ...l };
  });
}
function restoreLayers(snapLayers) {
  return snapLayers.map(l => {
    if (l.type === 'image') {
      const c = makeBlankCanvas(l.canvas.width, l.canvas.height);
      c.getContext('2d').drawImage(l.canvas, 0, 0);
      return { ...l, canvas: c };
    }
    return { ...l };
  });
}

function pushHistory(name = 'Edit') {
  state.history.push({
    name,
    layers: snapshotLayers(),
    activeLayerId: state.activeLayerId,
    docW: state.docW,
    docH: state.docH,
  });
  if (state.history.length > MAX_HISTORY) state.history.shift();
  updateUndoButton();
  renderHistoryPanel();
}

function applySnapshot(snap) {
  state.layers = restoreLayers(snap.layers);
  state.activeLayerId = snap.activeLayerId;
  state.selectedLayerIds = state.activeLayerId ? [state.activeLayerId] : [];
  state.docW = snap.docW;
  state.docH = snap.docH;
  state.textHistorySessionId = null;
  r();
  updateUndoButton();
  cancelCrop();
  renderHistoryPanel();
}

$('undo-btn').addEventListener('click', () => {
  if (state.history.length === 0) return;
  const snap = state.history.pop();
  applySnapshot(snap);
});

// Revert to the state that was captured BEFORE history entry `index`
// (i.e. undo every action from index..end). index is 0-based newest-first.
function revertToHistoryIndex(indexFromNewest) {
  if (indexFromNewest < 0 || indexFromNewest >= state.history.length) return;
  // Drop everything newer; the target entry is the snapshot we restore to.
  const target = state.history[state.history.length - 1 - indexFromNewest];
  state.history.length = state.history.length - 1 - indexFromNewest;
  applySnapshot(target);
}

$('reset-btn').addEventListener('click', () => {
  if (!state.original) return;
  pushHistory('Reset');
  state.docW = state.original.width;
  state.docH = state.original.height;
  state.layers = [];
  addLayer(createImageLayer('Image', state.original));
  cancelCrop();
  r();
});

window.addEventListener('keydown', (e) => {
  if ((e.ctrlKey || e.metaKey) && e.key === 'z') {
    e.preventDefault();
    $('undo-btn').click();
  }
});

function updateUndoButton() {
  $('undo-btn').disabled = state.history.length === 0;
  $('reset-btn').disabled = !state.original;
}

// ============ History panel ============
function renderHistoryPanel() {
  if (typeof window.__refreshHistorySourceSelect === 'function') window.__refreshHistorySourceSelect();
  const list = $('history-list');
  if (!list) return;
  if (!state.original) {
    list.className = 'history-empty';
    list.textContent = 'Open an image to start editing.';
    return;
  }
  list.className = '';
  list.innerHTML = '';
  // Newest first; clicking entry N undoes back to before that action.
  const entries = state.history.slice().reverse();
  // Synthetic "Open" row at the bottom (oldest) — represents the original load,
  // visible but only clickable via "Reset".
  entries.push({ name: 'Open', _initial: true });
  entries.forEach((entry, indexFromNewest) => {
    const row = document.createElement('div');
    row.className = 'history-row';
    if (entry._initial) row.classList.add('initial');
    row.innerHTML = `<span class="history-dot"></span><span class="history-name"></span>`;
    row.querySelector('.history-name').textContent = entry.name;
    if (!entry._initial) {
      row.title = `Revert to before "${entry.name}"`;
      row.addEventListener('click', () => revertToHistoryIndex(indexFromNewest));
    } else {
      row.title = 'Original (use Reset button to revert here)';
    }
    list.appendChild(row);
  });
}

// ============ Tool enable/disable ============
function enableTools(on) {
  const ids = [
    'crop-start','resize-apply','rot-left','rot-right','flip-h','flip-v',
    'rot-angle','rot-angle-num','rot-apply','rot-reset',
    'adj-exposure','adj-contrast','adj-highlights','adj-shadows','adj-whites','adj-blacks',
    'adj-temp','adj-tint','adj-vibrance','adj-saturation',
    'adj-clarity','adj-dehaze','adj-sharpen',
    'adj-auto','adj-apply','adj-reset',
    'brush-size','brush-opacity',
    'shape-width','shape-fill','wand-tol',
    'blur-size','blur-strength','dodge-size','dodge-strength',
    'clone-size','clone-opacity','history-size','history-source','healing-size',
    'pen-width','pen-fill','pen-commit','pen-cancel',
    'zoom-in','zoom-out','zoom-fit',
    'add-image-layer','add-fill-layer','add-text-layer',
    'text-add',
    'export-btn',
    'save-project-btn',
  ];
  ids.forEach(id => $(id).disabled = !on);
  document.querySelectorAll('.filter-btn').forEach(b => b.disabled = !on);
}

// ============ Resize ============
const rw = $('resize-w'), rh = $('resize-h'), rlock = $('resize-lock');
rw.addEventListener('input', () => {
  if (rlock.checked && state.docW) {
    rh.value = Math.max(1, Math.round(rw.value * (state.docH / state.docW)));
  }
});
rh.addEventListener('input', () => {
  if (rlock.checked && state.docW) {
    rw.value = Math.max(1, Math.round(rh.value * (state.docW / state.docH)));
  }
});

$('resize-apply').addEventListener('click', () => {
  const w = parseInt(rw.value), h = parseInt(rh.value);
  if (!w || !h || w < 1 || h < 1) return;
  pushHistory('Resize');
  const sx = w / state.docW;
  const sy = h / state.docH;
  for (const layer of state.layers) {
    if (layer.type === 'image') {
      const nc = makeBlankCanvas(w, h);
      const ncc = nc.getContext('2d');
      ncc.imageSmoothingEnabled = true;
      ncc.imageSmoothingQuality = 'high';
      ncc.drawImage(layer.canvas, 0, 0, w, h);
      layer.canvas = nc;
    } else if (layer.type === 'text') {
      layer.x = Math.round(layer.x * sx);
      layer.y = Math.round(layer.y * sy);
      layer.size = Math.max(1, Math.round(layer.size * Math.min(sx, sy)));
    }
    // fill: just adapts to new doc dims
  }
  state.docW = w;
  state.docH = h;
  r();
});

// ============ Rotate / Flip ============
function rotatedBounds(w, h, rad) {
  const cos = Math.abs(Math.cos(rad));
  const sin = Math.abs(Math.sin(rad));
  return {
    w: Math.max(1, Math.round(w * cos + h * sin)),
    h: Math.max(1, Math.round(w * sin + h * cos)),
  };
}

// Rasterizes a layer (text, fill, image) into an image-type layer of doc size.
function rasterizeLayer(layer) {
  if (layer.type === 'image') return layer;
  const c = makeBlankCanvas(state.docW, state.docH);
  const cc = c.getContext('2d');
  drawLayer(cc, layer, state.docW, state.docH);
  // Mutate in-place to image type
  layer.type = 'image';
  layer.canvas = c;
  delete layer.color; delete layer.text; delete layer.font;
  delete layer.size; delete layer.weight; delete layer.x; delete layer.y;
  return layer;
}

function rotate(deg) {
  if (deg === 0) return;
  pushHistory('Rotate');
  const rad = deg * Math.PI / 180;
  const w = state.docW, h = state.docH;
  const b = rotatedBounds(w, h, rad);
  for (const layer of state.layers) {
    rasterizeLayer(layer);
    const dst = makeBlankCanvas(b.w, b.h);
    const dctx = dst.getContext('2d');
    dctx.translate(b.w / 2, b.h / 2);
    dctx.rotate(rad);
    dctx.drawImage(layer.canvas, -w / 2, -h / 2);
    layer.canvas = dst;
  }
  state.docW = b.w;
  state.docH = b.h;
  r();
}

function flip(axis) {
  pushHistory('Flip');
  for (const layer of state.layers) {
    if (layer.type === 'fill') continue;
    rasterizeLayer(layer);
    const w = layer.canvas.width, h = layer.canvas.height;
    const dst = makeBlankCanvas(w, h);
    const dctx = dst.getContext('2d');
    if (axis === 'h') { dctx.translate(w, 0); dctx.scale(-1, 1); }
    else              { dctx.translate(0, h); dctx.scale(1, -1); }
    dctx.drawImage(layer.canvas, 0, 0);
    layer.canvas = dst;
  }
  r();
}

const rotAngle = $('rot-angle');
const rotAngleNum = $('rot-angle-num');

function previewRotation(deg) {
  if (state.layers.length === 0) return;
  const rad = deg * Math.PI / 180;
  const w = state.docW, h = state.docH;
  const b = rotatedBounds(w, h, rad);
  const off = makeBlankCanvas(w, h);
  compositeToCanvas(off);
  canvas.width = b.w;
  canvas.height = b.h;
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.clearRect(0, 0, b.w, b.h);
  ctx.translate(b.w / 2, b.h / 2);
  ctx.rotate(rad);
  ctx.drawImage(off, -w / 2, -h / 2);
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  dimensions.textContent = `${b.w} × ${b.h}`;
  applyZoomStyles();
}

function setAngle(deg) {
  const clamped = Math.max(-180, Math.min(180, deg));
  rotAngle.value = clamped;
  rotAngleNum.value = clamped;
  previewRotation(clamped);
}

function nudgeAngle(delta) {
  const current = parseFloat(rotAngle.value) || 0;
  const wrapped = ((current + delta + 180) % 360 + 360) % 360 - 180;
  setAngle(wrapped);
}

$('rot-left').addEventListener('click', () => nudgeAngle(-90));
$('rot-right').addEventListener('click', () => nudgeAngle(90));
$('flip-h').addEventListener('click', () => flip('h'));
$('flip-v').addEventListener('click', () => flip('v'));

rotAngle.addEventListener('input', () => setAngle(parseFloat(rotAngle.value)));
rotAngleNum.addEventListener('input', () => {
  const v = parseFloat(rotAngleNum.value);
  if (!Number.isNaN(v)) setAngle(v);
});

$('rot-apply').addEventListener('click', () => {
  const deg = parseFloat(rotAngle.value);
  if (deg === 0) return;
  rotate(deg);
  rotAngle.value = 0;
  rotAngleNum.value = 0;
});

$('rot-reset').addEventListener('click', () => {
  rotAngle.value = 0;
  rotAngleNum.value = 0;
  r();
});

// ============ Adjust (Lightroom-style develop) ============
// Slider IDs (and their default-zero baseline). Range: -100..100 except exposure (-500..500 = stops*100).
const ADJ_KEYS = ['exposure','contrast','highlights','shadows','whites','blacks',
                  'temp','tint','vibrance','saturation','clarity','dehaze','sharpen'];
const adjEls = {}, adjValEls = {};
ADJ_KEYS.forEach(k => { adjEls[k] = $(`adj-${k}`); adjValEls[k] = $(`adj-${k}-val`); });

const ADJ_PREVIEW_MAX = 1500;            // max long edge for live-preview pixel math
let adjSourceImageData = null;           // cached source ImageData at preview resolution
let adjPreviewCanvas   = null;           // canvas holding live-preview pixels
let adjSourceLayerId   = null;           // which layer the cache belongs to
let adjScheduled       = false;          // RAF coalescing

function getAdjPreviewCanvas() {
  // Surface to compositeToCanvas: only when adjustments are non-zero on an image layer.
  if (!adjPreviewCanvas) return null;
  if (!hasAdjustments()) return null;
  const active = getActiveImage();
  if (!active || active.id !== adjSourceLayerId) return null;
  return adjPreviewCanvas;
}

function adjValue(key) {
  const v = +adjEls[key].value;
  return key === 'exposure' ? v / 100 : v;       // exposure stored as stops*100 in slider
}
function hasAdjustments() {
  return ADJ_KEYS.some(k => +adjEls[k].value !== 0);
}
function readAdjValues() {
  const out = {};
  ADJ_KEYS.forEach(k => { out[k] = adjValue(k); });
  return out;
}
function updateAdjLabels() {
  ADJ_KEYS.forEach(k => {
    const v = adjValue(k);
    adjValEls[k].textContent = (k === 'exposure') ? v.toFixed(2) : Math.round(v).toString();
  });
}

function ensureAdjSource(layer) {
  if (adjSourceLayerId === layer.id && adjSourceImageData) return;
  const w = layer.canvas.width, h = layer.canvas.height;
  const scale = Math.min(1, ADJ_PREVIEW_MAX / Math.max(w, h));
  const pw = Math.max(1, Math.round(w * scale));
  const ph = Math.max(1, Math.round(h * scale));
  const off = makeBlankCanvas(pw, ph);
  const octx = off.getContext('2d');
  octx.imageSmoothingEnabled = true;
  octx.imageSmoothingQuality = 'high';
  octx.drawImage(layer.canvas, 0, 0, pw, ph);
  adjSourceImageData = octx.getImageData(0, 0, pw, ph);
  adjPreviewCanvas = off;
  adjSourceLayerId = layer.id;
}
function clearAdjSource() {
  adjSourceImageData = null;
  adjPreviewCanvas = null;
  adjSourceLayerId = null;
}

function recomputeAdjPreview() {
  const active = getActiveImage();
  if (!active) return;
  ensureAdjSource(active);
  const id = new ImageData(
    new Uint8ClampedArray(adjSourceImageData.data),
    adjSourceImageData.width,
    adjSourceImageData.height
  );
  applyAdjustmentsToImageData(id, readAdjValues());
  adjPreviewCanvas.getContext('2d').putImageData(id, 0, 0);
}

function previewAdj() {
  updateAdjLabels();
  if (state.layers.length === 0) return;
  if (adjScheduled) return;
  adjScheduled = true;
  requestAnimationFrame(() => {
    adjScheduled = false;
    if (hasAdjustments()) {
      recomputeAdjPreview();
    } else {
      // No adjustments — drop cache so render shows raw layer.canvas.
      clearAdjSource();
    }
    render();
  });
}

ADJ_KEYS.forEach(k => adjEls[k].addEventListener('input', previewAdj));
// Double-click any slider resets it to 0 (Lightroom convention).
ADJ_KEYS.forEach(k => adjEls[k].addEventListener('dblclick', () => {
  adjEls[k].value = 0;
  previewAdj();
}));

$('adj-apply').addEventListener('click', () => {
  const active = getActiveImage();
  if (!active) return;
  if (!hasAdjustments()) return;
  pushHistory('Develop');
  const w = active.canvas.width, h = active.canvas.height;
  const off = makeBlankCanvas(w, h);
  const octx = off.getContext('2d');
  octx.drawImage(active.canvas, 0, 0);
  const id = octx.getImageData(0, 0, w, h);
  applyAdjustmentsToImageData(id, readAdjValues());
  octx.putImageData(id, 0, 0);
  active.canvas = off;
  resetAdjustments();
  clearAdjSource();
  r();
});

$('adj-reset').addEventListener('click', () => {
  resetAdjustments();
  clearAdjSource();
  r();
});

$('adj-auto').addEventListener('click', () => {
  const active = getActiveImage();
  if (!active) return;
  ensureAdjSource(active);
  const auto = computeAutoAdjustments(adjSourceImageData);
  ADJ_KEYS.forEach(k => {
    if (k in auto) adjEls[k].value = (k === 'exposure') ? Math.round(auto[k] * 100) : Math.round(auto[k]);
  });
  previewAdj();
});

function resetAdjustments() {
  ADJ_KEYS.forEach(k => { adjEls[k].value = 0; });
  updateAdjLabels();
}

// ---- Pixel math ----
// Operates in-place on imageData.data (Uint8ClampedArray clamps writes to [0..255]).
function applyAdjustmentsToImageData(imageData, v) {
  const d = imageData.data, len = d.length;
  const w = imageData.width, h = imageData.height;

  const expGain = Math.pow(2, v.exposure);                  // exposure in stops
  const contrastF = 1 + v.contrast / 100;                   // 0..2 (linear contrast around 128)
  const tempK = v.temp / 100 * 30;                          // ±30 R/B push
  const tintK = v.tint / 100 * 30;                          // ±30 G push (- = magenta)
  const vibA = v.vibrance / 100;
  const satF = 1 + v.saturation / 100;
  const hiAmt = -v.highlights / 100;                        // + slider darkens highlights
  const shAmt = v.shadows / 100;                            // + slider lifts shadows
  const whAmt = v.whites / 100;                             // ± lift/lower white point
  const bkAmt = v.blacks / 100;                             // ± lift/lower black point
  const dehazeA = v.dehaze / 100;

  // Pre-compute a tone curve LUT for level-style adjustments (whites/blacks/exposure).
  // out = clamp((in*expGain - blackPt) * 255 / (whitePt - blackPt))
  let useLevels = (v.exposure !== 0 || v.whites !== 0 || v.blacks !== 0);
  let blackPt = -bkAmt * 30;                                // + blacks lifts black point (less black)
  let whitePt = 255 + whAmt * 30;                           // + whites raises white point (less clipping headroom)
  if (whitePt - blackPt < 1) whitePt = blackPt + 1;
  const lutLevels = new Float32Array(256);
  if (useLevels) {
    const range = whitePt - blackPt;
    for (let i = 0; i < 256; i++) {
      const x = i * expGain;
      lutLevels[i] = (x - blackPt) * 255 / range;
    }
  } else {
    for (let i = 0; i < 256; i++) lutLevels[i] = i;
  }

  // Per-pixel pass 1: tone (exposure/whites/blacks via LUT, then highlights/shadows, then contrast,
  // then white balance, then vibrance/saturation, then dehaze).
  for (let i = 0; i < len; i += 4) {
    let r = lutLevels[d[i]], g = lutLevels[d[i+1]], b = lutLevels[d[i+2]];

    // Highlights/Shadows — luminance-weighted
    if (hiAmt !== 0 || shAmt !== 0) {
      const lum = 0.2126 * r + 0.7152 * g + 0.0722 * b;
      const ln = Math.max(0, Math.min(1, lum / 255));
      // Smooth weights peaking at the extremes
      const hw = ln * ln * (3 - 2 * ln);              // smoothstep(0..1) — bias toward bright
      const sw = (1 - ln) * (1 - ln) * (3 - 2*(1 - ln)); // bias toward dark
      const hAdj = hiAmt * 80 * hw;
      const sAdj = shAmt * 80 * sw;
      r += hAdj + sAdj; g += hAdj + sAdj; b += hAdj + sAdj;
    }

    // Contrast — pivot 128
    if (contrastF !== 1) {
      r = (r - 128) * contrastF + 128;
      g = (g - 128) * contrastF + 128;
      b = (b - 128) * contrastF + 128;
    }

    // White balance — Temperature shifts R↔B, Tint shifts G↔M
    if (tempK !== 0) { r += tempK; b -= tempK; }
    if (tintK !== 0) { g -= tintK; r += tintK * 0.5; b += tintK * 0.5; }

    // Vibrance + Saturation — shift toward/away from luminance
    if (satF !== 1 || vibA !== 0) {
      const max = Math.max(r, g, b), min = Math.min(r, g, b);
      const lum = (max + min) * 0.5;
      let factor = satF;
      if (vibA !== 0) {
        // Vibrance: stronger boost on already-muted pixels (Lightroom heuristic)
        const sumLM = (max + min);
        const curSat = (max === min) ? 0 :
          (sumLM <= 255 ? (max - min) / sumLM : (max - min) / Math.max(1, 510 - sumLM));
        const vibBoost = vibA > 0 ? vibA * (1 - Math.min(1, curSat)) : vibA;
        factor *= 1 + vibBoost;
      }
      r = lum + (r - lum) * factor;
      g = lum + (g - lum) * factor;
      b = lum + (b - lum) * factor;
    }

    // Dehaze — pull blacks down + boost saturation in low-luma regions
    if (dehazeA !== 0) {
      const lum = (r + g + b) / 3;
      const lumW = 1 - Math.min(1, Math.max(0, lum / 255));     // weight toward darker pixels
      const sub = dehazeA * 25 * lumW;
      r -= sub; g -= sub; b -= sub;
      const dSat = 1 + dehazeA * 0.35;
      const lAvg = (r + g + b) / 3;
      r = lAvg + (r - lAvg) * dSat;
      g = lAvg + (g - lAvg) * dSat;
      b = lAvg + (b - lAvg) * dSat;
    }

    d[i] = r; d[i+1] = g; d[i+2] = b;
  }

  // Spatial passes — Clarity (midtone unsharp on a wider blur), Sharpen (edge unsharp on a tight blur).
  if (v.clarity !== 0) applyUnsharpMidtone(imageData, v.clarity / 100, Math.max(2, Math.round(Math.min(w, h) / 200)));
  if (v.sharpen !== 0) applyUnsharp(imageData, v.sharpen / 100, 1);
}

// Sliding-window box blur, separable (O(N) per pixel). Returns a new Uint8ClampedArray of same size.
function boxBlurRGB(srcData, w, h, radius) {
  if (radius < 1) return new Uint8ClampedArray(srcData);
  const tmp = new Uint8ClampedArray(srcData.length);
  const out = new Uint8ClampedArray(srcData.length);
  // Horizontal pass
  for (let y = 0; y < h; y++) {
    let rS = 0, gS = 0, bS = 0, n = 0;
    const row = y * w;
    // Initialize window covering [-radius .. radius-1] (only valid entries counted)
    for (let x = 0; x < radius && x < w; x++) {
      const i = (row + x) * 4;
      rS += srcData[i]; gS += srcData[i+1]; bS += srcData[i+2]; n++;
    }
    for (let x = 0; x < w; x++) {
      const xR = x + radius;
      if (xR < w) {
        const i = (row + xR) * 4;
        rS += srcData[i]; gS += srcData[i+1]; bS += srcData[i+2]; n++;
      }
      const j = (row + x) * 4;
      tmp[j] = rS / n; tmp[j+1] = gS / n; tmp[j+2] = bS / n; tmp[j+3] = srcData[j+3];
      const xL = x - radius;
      if (xL >= 0) {
        const i = (row + xL) * 4;
        rS -= srcData[i]; gS -= srcData[i+1]; bS -= srcData[i+2]; n--;
      }
    }
  }
  // Vertical pass
  for (let x = 0; x < w; x++) {
    let rS = 0, gS = 0, bS = 0, n = 0;
    for (let y = 0; y < radius && y < h; y++) {
      const i = (y * w + x) * 4;
      rS += tmp[i]; gS += tmp[i+1]; bS += tmp[i+2]; n++;
    }
    for (let y = 0; y < h; y++) {
      const yR = y + radius;
      if (yR < h) {
        const i = (yR * w + x) * 4;
        rS += tmp[i]; gS += tmp[i+1]; bS += tmp[i+2]; n++;
      }
      const j = (y * w + x) * 4;
      out[j] = rS / n; out[j+1] = gS / n; out[j+2] = bS / n; out[j+3] = tmp[j+3];
      const yL = y - radius;
      if (yL >= 0) {
        const i = (yL * w + x) * 4;
        rS -= tmp[i]; gS -= tmp[i+1]; bS -= tmp[i+2]; n--;
      }
    }
  }
  return out;
}

function applyUnsharp(imageData, amount, radius) {
  const w = imageData.width, h = imageData.height, src = imageData.data;
  const blr = boxBlurRGB(src, w, h, radius);
  const k = amount * 1.5;
  for (let i = 0; i < src.length; i += 4) {
    src[i]   = src[i]   + k * (src[i]   - blr[i]);
    src[i+1] = src[i+1] + k * (src[i+1] - blr[i+1]);
    src[i+2] = src[i+2] + k * (src[i+2] - blr[i+2]);
  }
}

function applyUnsharpMidtone(imageData, amount, radius) {
  const w = imageData.width, h = imageData.height, src = imageData.data;
  const blr = boxBlurRGB(src, w, h, radius);
  for (let i = 0; i < src.length; i += 4) {
    const lum = (src[i] + src[i+1] + src[i+2]) / (3 * 255);
    const midW = 1 - Math.abs(lum - 0.5) * 2;     // 1 at midtone, 0 at extremes
    const k = amount * midW * 1.2;
    src[i]   = src[i]   + k * (src[i]   - blr[i]);
    src[i+1] = src[i+1] + k * (src[i+1] - blr[i+1]);
    src[i+2] = src[i+2] + k * (src[i+2] - blr[i+2]);
  }
}

// Auto: white-balance neutralization + exposure/contrast based on luminance histogram.
function computeAutoAdjustments(srcImageData) {
  const d = srcImageData.data, len = d.length;
  let rSum = 0, gSum = 0, bSum = 0, n = 0;
  const lumHist = new Uint32Array(256);
  for (let i = 0; i < len; i += 4) {
    const r = d[i], g = d[i+1], b = d[i+2];
    rSum += r; gSum += g; bSum += b; n++;
    lumHist[(0.2126*r + 0.7152*g + 0.0722*b) | 0]++;
  }
  const rAvg = rSum / n, gAvg = gSum / n, bAvg = bSum / n;
  const grayAvg = (rAvg + gAvg + bAvg) / 3;
  // Temperature: positive when R > B (image is too warm — auto pulls cooler, so negative slider).
  const tempSlider = Math.max(-100, Math.min(100, -((rAvg - bAvg) / grayAvg) * 200));
  const tintSlider = Math.max(-100, Math.min(100,  ((gAvg - (rAvg + bAvg) * 0.5) / grayAvg) * 200));

  // Exposure: stretch median toward 128.
  let cum = 0, median = 128;
  for (let i = 0; i < 256; i++) { cum += lumHist[i]; if (cum >= n / 2) { median = i; break; } }
  const exposureStops = Math.max(-1.5, Math.min(1.5, Math.log2(128 / Math.max(8, median))));

  // Contrast/Black/White points from low/high percentiles.
  let lo = 0, hi = 255, c2 = 0;
  for (let i = 0; i < 256; i++) { c2 += lumHist[i]; if (c2 >= n * 0.005) { lo = i; break; } }
  c2 = 0;
  for (let i = 255; i >= 0; i--) { c2 += lumHist[i]; if (c2 >= n * 0.005) { hi = i; break; } }
  const blackSlider = Math.max(-100, Math.min(0, -lo / 255 * 200));   // pull blacks down if histogram doesn't reach 0
  const whiteSlider = Math.max(0, Math.min(100, (255 - hi) / 255 * 200));
  const contrastSlider = (hi - lo) < 200 ? 20 : 0;

  return {
    exposure: exposureStops,
    contrast: contrastSlider,
    whites: whiteSlider,
    blacks: blackSlider,
    temp: tempSlider,
    tint: tintSlider,
    vibrance: 10,
  };
}

// ============ Crop ============
$('crop-start').addEventListener('click', () => {
  state.cropping = true;
  $('crop-start').classList.add('hidden');
  $('crop-controls').classList.remove('hidden');
  cropOverlay.classList.remove('hidden');
  positionCropOverlay();
  const rect = canvas.getBoundingClientRect();
  state.cropRect = {
    x: rect.width * 0.2,
    y: rect.height * 0.2,
    w: rect.width * 0.6,
    h: rect.height * 0.6,
  };
  drawCropBox();
});

$('crop-cancel').addEventListener('click', cancelCrop);

function cancelCrop() {
  state.cropping = false;
  $('crop-start').classList.remove('hidden');
  $('crop-controls').classList.add('hidden');
  cropOverlay.classList.add('hidden');
}

$('crop-apply').addEventListener('click', () => {
  if (!state.cropRect || !state.docW) return;
  const rect = canvas.getBoundingClientRect();
  if (rect.width === 0 || rect.height === 0) return;
  const scaleX = state.docW / rect.width;
  const scaleY = state.docH / rect.height;
  const sx = Math.max(0, state.cropRect.x * scaleX);
  const sy = Math.max(0, state.cropRect.y * scaleY);
  const sw = Math.min(state.docW - sx, state.cropRect.w * scaleX);
  const sh = Math.min(state.docH - sy, state.cropRect.h * scaleY);
  if (sw < 1 || sh < 1) return;
  pushHistory('Crop');
  const swR = Math.round(sw), shR = Math.round(sh);
  for (const layer of state.layers) {
    if (layer.type === 'image') {
      const nc = makeBlankCanvas(swR, shR);
      nc.getContext('2d').drawImage(layer.canvas, sx, sy, sw, sh, 0, 0, swR, shR);
      layer.canvas = nc;
    } else if (layer.type === 'text') {
      layer.x = Math.round(layer.x - sx);
      layer.y = Math.round(layer.y - sy);
    }
    // fill: just adapts to new doc dims
  }
  state.docW = swR;
  state.docH = shR;
  cancelCrop();
  r();
});

function positionCropOverlay() {
  const wrap = $('canvas-wrap');
  const wrapRect = wrap.getBoundingClientRect();
  const cv = canvas.getBoundingClientRect();
  cropOverlay.style.left = (cv.left - wrapRect.left + wrap.scrollLeft) + 'px';
  cropOverlay.style.top  = (cv.top  - wrapRect.top  + wrap.scrollTop)  + 'px';
  cropOverlay.style.width  = cv.width  + 'px';
  cropOverlay.style.height = cv.height + 'px';
}

function drawCropBox() {
  const r = state.cropRect;
  cropBox.style.left = r.x + 'px';
  cropBox.style.top = r.y + 'px';
  cropBox.style.width = r.w + 'px';
  cropBox.style.height = r.h + 'px';
}

let dragMode = null;
let dragStart = null;
let rectStart = null;

cropBox.addEventListener('pointerdown', (e) => {
  if (e.target.classList.contains('handle')) {
    dragMode = e.target.dataset.dir;
  } else {
    dragMode = 'move';
  }
  dragStart = { x: e.clientX, y: e.clientY };
  rectStart = { ...state.cropRect };
  e.target.setPointerCapture(e.pointerId);
  e.preventDefault();
});

cropBox.addEventListener('pointermove', (e) => {
  if (!dragMode) return;
  const dx = e.clientX - dragStart.x;
  const dy = e.clientY - dragStart.y;
  const overlayRect = cropOverlay.getBoundingClientRect();
  const r = { ...rectStart };
  if (dragMode === 'move') {
    r.x = Math.max(0, Math.min(overlayRect.width - r.w, rectStart.x + dx));
    r.y = Math.max(0, Math.min(overlayRect.height - r.h, rectStart.y + dy));
  } else {
    if (dragMode.includes('w')) { r.x = rectStart.x + dx; r.w = rectStart.w - dx; }
    if (dragMode.includes('e')) { r.w = rectStart.w + dx; }
    if (dragMode.includes('n')) { r.y = rectStart.y + dy; r.h = rectStart.h - dy; }
    if (dragMode.includes('s')) { r.h = rectStart.h + dy; }
    if (r.x < 0) { r.w += r.x; r.x = 0; }
    if (r.y < 0) { r.h += r.y; r.y = 0; }
    if (r.x + r.w > overlayRect.width)  r.w = overlayRect.width  - r.x;
    if (r.y + r.h > overlayRect.height) r.h = overlayRect.height - r.y;
    if (r.w < 10) r.w = 10;
    if (r.h < 10) r.h = 10;
  }
  state.cropRect = r;
  drawCropBox();
});

cropBox.addEventListener('pointerup', () => { dragMode = null; });
cropBox.addEventListener('pointercancel', () => { dragMode = null; });

window.addEventListener('resize', () => {
  if (state.cropping) positionCropOverlay();
  if (state.zoom == null && state.docW) zoomLabel.textContent = 'Fit';
});

// ============ Zoom ============
const ZOOM_STEPS = [0.1, 0.25, 0.5, 0.75, 1, 1.5, 2, 3, 4, 6, 8];
const zoomLabel = $('zoom-label');
const canvasWrap = $('canvas-wrap');

function applyZoomStyles() {
  if (!state.docW) return;
  if (state.zoom == null) {
    canvas.classList.remove('zoomed');
    canvas.style.width = '';
    canvas.style.height = '';
    zoomLabel.textContent = 'Fit';
  } else {
    canvas.classList.add('zoomed');
    canvas.style.width  = (state.docW * state.zoom) + 'px';
    canvas.style.height = (state.docH * state.zoom) + 'px';
    zoomLabel.textContent = Math.round(state.zoom * 100) + '%';
  }
  if (state.cropping) positionCropOverlay();
  requestAnimationFrame(() => {
    drawRulers(); positionGuides();
    if (typeof drawSelectionOutline === 'function') drawSelectionOutline();
    if (typeof window.__refreshOverlays === 'function') window.__refreshOverlays();
  });
}

// ============ Rulers & Guides ============
const rulerH = $('ruler-h');
const rulerV = $('ruler-v');
const guidesOverlay = $('guides-overlay');
const SNAP_DIST = 6;  // canvas-pixel snap radius (computed from screen px below)

function canvasScreenRect() {
  // Canvas position relative to #stage, accounting for canvas-wrap scroll.
  const canvasR = canvas.getBoundingClientRect();
  const stageR  = stage.getBoundingClientRect();
  return {
    left: canvasR.left - stageR.left,
    top:  canvasR.top  - stageR.top,
    width:  canvasR.width,
    height: canvasR.height,
    zoom: canvasR.width / canvas.width,  // screen-px per canvas-px
  };
}

function pickRulerStep(zoom) {
  // Choose a "nice" tick interval (canvas px) so labels are at least ~50 screen-px apart.
  const target = 50 / zoom;  // canvas-px per label
  const candidates = [1, 2, 5, 10, 20, 50, 100, 200, 500, 1000, 2000, 5000];
  for (const c of candidates) if (c >= target) return c;
  return candidates[candidates.length - 1];
}

function drawRulers() {
  if (!state.docW || !state.showRulers) return;
  const r = canvasScreenRect();
  if (!r.width) return;
  const stageR = stage.getBoundingClientRect();
  const dpr = window.devicePixelRatio || 1;
  const step = pickRulerStep(r.zoom);
  const minor = step / 5;
  const styles = getComputedStyle(document.documentElement);
  const fg = styles.getPropertyValue('--text-secondary')?.trim() || 'rgba(255,255,255,0.55)';

  // Horizontal ruler
  const hW = stageR.width - 20, hH = 20;
  rulerH.width = hW * dpr; rulerH.height = hH * dpr;
  rulerH.style.width = hW + 'px'; rulerH.style.height = hH + 'px';
  const hctx = rulerH.getContext('2d');
  hctx.scale(dpr, dpr);
  hctx.clearRect(0, 0, hW, hH);
  hctx.fillStyle = fg; hctx.strokeStyle = fg; hctx.font = '9px system-ui, sans-serif';
  hctx.textBaseline = 'top';
  // Origin in ruler-local space: canvas left edge minus the 20px ruler-corner offset.
  const origX = r.left - 20;
  // Range of canvas px visible: from canvas-x where ruler-local x=0 to where x=hW.
  const startCx = -origX / r.zoom;
  const endCx   = (hW - origX) / r.zoom;
  // Snap start to step
  const firstTick = Math.floor(startCx / minor) * minor;
  for (let cx = firstTick; cx <= endCx; cx += minor) {
    const x = origX + cx * r.zoom;
    if (x < 0 || x > hW) continue;
    const isMajor = Math.abs(cx % step) < 0.001 || Math.abs(cx % step - step) < 0.001;
    const len = isMajor ? 8 : 4;
    hctx.fillRect(Math.round(x), hH - len, 1, len);
    if (isMajor) hctx.fillText(String(Math.round(cx)), Math.round(x) + 2, 2);
  }

  // Vertical ruler
  const vW = 20, vH = stageR.height - 20 - 32; // minus corner + status bar
  rulerV.width = vW * dpr; rulerV.height = vH * dpr;
  rulerV.style.width = vW + 'px'; rulerV.style.height = vH + 'px';
  const vctx = rulerV.getContext('2d');
  vctx.scale(dpr, dpr);
  vctx.clearRect(0, 0, vW, vH);
  vctx.fillStyle = fg; vctx.strokeStyle = fg; vctx.font = '9px system-ui, sans-serif';
  vctx.textBaseline = 'top';
  const origY = r.top - 20;
  const startCy = -origY / r.zoom;
  const endCy   = (vH - origY) / r.zoom;
  const firstTickY = Math.floor(startCy / minor) * minor;
  for (let cy = firstTickY; cy <= endCy; cy += minor) {
    const y = origY + cy * r.zoom;
    if (y < 0 || y > vH) continue;
    const isMajor = Math.abs(cy % step) < 0.001 || Math.abs(cy % step - step) < 0.001;
    const len = isMajor ? 8 : 4;
    vctx.fillRect(vW - len, Math.round(y), len, 1);
    if (isMajor) {
      vctx.save();
      vctx.translate(2, Math.round(y) - 2);
      vctx.rotate(-Math.PI / 2);
      vctx.textBaseline = 'top';
      vctx.fillText(String(Math.round(cy)), -20, 0);
      vctx.restore();
    }
  }
}

function positionGuides() {
  if (!state.docW) return;
  // Position the overlay so it covers exactly the canvas in screen space.
  const wrap = $('canvas-wrap');
  const wrapR = wrap.getBoundingClientRect();
  const canvasR = canvas.getBoundingClientRect();
  const z = canvasR.width / canvas.width;
  guidesOverlay.style.left   = (canvasR.left - wrapR.left + wrap.scrollLeft) + 'px';
  guidesOverlay.style.top    = (canvasR.top  - wrapR.top  + wrap.scrollTop)  + 'px';
  guidesOverlay.style.width  = canvasR.width + 'px';
  guidesOverlay.style.height = canvasR.height + 'px';
  // Render guide elements
  guidesOverlay.innerHTML = '';
  for (let i = 0; i < state.guides.h.length; i++) {
    const cy = state.guides.h[i];
    const div = document.createElement('div');
    div.className = 'guide guide-h';
    div.style.top = (cy * z) + 'px';
    div.dataset.axis = 'h';
    div.dataset.idx = String(i);
    guidesOverlay.appendChild(div);
  }
  for (let i = 0; i < state.guides.v.length; i++) {
    const cx = state.guides.v[i];
    const div = document.createElement('div');
    div.className = 'guide guide-v';
    div.style.left = (cx * z) + 'px';
    div.dataset.axis = 'v';
    div.dataset.idx = String(i);
    guidesOverlay.appendChild(div);
  }
}

function applyRulerVisibility() {
  stage.classList.toggle('has-rulers', state.showRulers);
  stage.classList.toggle('no-rulers', !state.showRulers);
}

// Drag from a ruler to create a new guide. Drag an existing guide to move/remove.
function startGuideDrag(axis, e) {
  e.preventDefault();
  const wrap = $('canvas-wrap');
  const preview = document.createElement('div');
  preview.className = 'guide-preview ' + (axis === 'h' ? 'guide-h' : 'guide-v');
  guidesOverlay.appendChild(preview);
  const onMove = (ev) => {
    const canvasR = canvas.getBoundingClientRect();
    const z = canvasR.width / canvas.width;
    if (axis === 'h') {
      const cy = (ev.clientY - canvasR.top) / z;
      preview.style.top    = (cy * z) + 'px';
      preview.style.left   = '0px';
      preview.style.right  = '0px';
      preview.style.height = '1px';
    } else {
      const cx = (ev.clientX - canvasR.left) / z;
      preview.style.left   = (cx * z) + 'px';
      preview.style.top    = '0px';
      preview.style.bottom = '0px';
      preview.style.width  = '1px';
    }
  };
  const onUp = (ev) => {
    document.removeEventListener('pointermove', onMove);
    document.removeEventListener('pointerup', onUp);
    preview.remove();
    const canvasR = canvas.getBoundingClientRect();
    const z = canvasR.width / canvas.width;
    if (axis === 'h') {
      const cy = (ev.clientY - canvasR.top) / z;
      if (cy >= 0 && cy <= state.docH) state.guides.h.push(Math.round(cy));
    } else {
      const cx = (ev.clientX - canvasR.left) / z;
      if (cx >= 0 && cx <= state.docW) state.guides.v.push(Math.round(cx));
    }
    positionGuides();
  };
  document.addEventListener('pointermove', onMove);
  document.addEventListener('pointerup', onUp);
}

rulerH.addEventListener('pointerdown', (e) => state.docW && startGuideDrag('h', e));
rulerV.addEventListener('pointerdown', (e) => state.docW && startGuideDrag('v', e));

// Drag an existing guide: move it, or drop outside its ruler axis range to delete.
guidesOverlay.addEventListener('pointerdown', (e) => {
  const guide = e.target.closest('.guide');
  if (!guide) return;
  e.preventDefault();
  const axis = guide.dataset.axis;
  const idx = parseInt(guide.dataset.idx, 10);
  guide.classList.add('dragging');
  const onMove = (ev) => {
    const canvasR = canvas.getBoundingClientRect();
    const z = canvasR.width / canvas.width;
    if (axis === 'h') {
      const cy = Math.round((ev.clientY - canvasR.top) / z);
      state.guides.h[idx] = cy;
    } else {
      const cx = Math.round((ev.clientX - canvasR.left) / z);
      state.guides.v[idx] = cx;
    }
    positionGuides();
  };
  const onUp = () => {
    document.removeEventListener('pointermove', onMove);
    document.removeEventListener('pointerup', onUp);
    // Delete if dropped outside the document.
    if (axis === 'h') {
      const cy = state.guides.h[idx];
      if (cy < 0 || cy > state.docH) state.guides.h.splice(idx, 1);
    } else {
      const cx = state.guides.v[idx];
      if (cx < 0 || cx > state.docW) state.guides.v.splice(idx, 1);
    }
    positionGuides();
  };
  document.addEventListener('pointermove', onMove);
  document.addEventListener('pointerup', onUp);
});

// Snap a value (canvas-px) to the nearest guide along the given axis.
function snapToGuide(value, axis) {
  if (!state.snapEnabled || !state.showRulers) return value;
  const r = canvasScreenRect();
  if (!r.zoom) return value;
  const radiusCx = SNAP_DIST / r.zoom;  // convert screen-px to canvas-px
  const list = axis === 'h' ? state.guides.h : state.guides.v;
  let best = value, bestDist = Infinity;
  for (const g of list) {
    const d = Math.abs(g - value);
    if (d < radiusCx && d < bestDist) { best = g; bestDist = d; }
  }
  return best;
}

// Toggle button + keyboard shortcut.
$('toggle-rulers').addEventListener('click', () => {
  state.showRulers = !state.showRulers;
  applyRulerVisibility();
  if (state.showRulers) { drawRulers(); positionGuides(); }
});
$('clear-guides').addEventListener('click', () => {
  state.guides.h = [];
  state.guides.v = [];
  positionGuides();
});

window.addEventListener('resize', () => {
  if (state.docW && state.showRulers) { drawRulers(); positionGuides(); }
});
$('canvas-wrap').addEventListener('scroll', () => {
  if (state.docW && state.showRulers) positionGuides();
}, { passive: true });

applyRulerVisibility();

function setZoom(z) {
  state.zoom = z;
  applyZoomStyles();
}

$('zoom-fit').addEventListener('click', () => setZoom(null));
$('zoom-in').addEventListener('click', () => {
  const cur = state.zoom == null ? currentFitZoom() : state.zoom;
  const next = ZOOM_STEPS.find(s => s > cur + 0.001);
  setZoom(next ?? cur);
});
$('zoom-out').addEventListener('click', () => {
  const cur = state.zoom == null ? currentFitZoom() : state.zoom;
  const prev = [...ZOOM_STEPS].reverse().find(s => s < cur - 0.001);
  setZoom(prev ?? cur);
});

function currentFitZoom() {
  if (!state.docW) return 1;
  return canvas.getBoundingClientRect().width / state.docW;
}

canvasWrap.addEventListener('wheel', (e) => {
  if (!(e.ctrlKey || e.metaKey)) return;
  e.preventDefault();
  if (e.deltaY < 0) $('zoom-in').click();
  else $('zoom-out').click();
}, { passive: false });

// ============ Erase / Paint ============
const brushCursor = $('brush-cursor');
const brushSize = $('brush-size');
const brushSizeVal = $('brush-size-val');
const brushOpacity = $('brush-opacity');
const brushOpacityVal = $('brush-opacity-val');
const brushColor = $('brush-color');
const brushColorHex = $('brush-color-hex');
const brushColorRow = $('brush-color-row');
const magicTol = $('magic-tol');
const magicTolVal = $('magic-tol-val');
const magicTolRow = $('magic-tol-row');
const eraseHint = $('erase-hint');
const modeBtns = document.querySelectorAll('.mode-btn');

brushSize.addEventListener('input', () => {
  brushSizeVal.textContent = brushSize.value;
  updateBrushCursorSize();
});
brushOpacity.addEventListener('input', () => { brushOpacityVal.textContent = brushOpacity.value; });
brushColor.addEventListener('input', () => { brushColorHex.textContent = brushColor.value.toUpperCase(); });
magicTol.addEventListener('input', () => { magicTolVal.textContent = magicTol.value; });

modeBtns.forEach(btn => {
  btn.addEventListener('click', () => {
    state.paintMode = btn.dataset.mode;
    modeBtns.forEach(b => b.classList.toggle('active', b === btn));
    const colorModes = ['brush', 'picker', 'fill'];
    brushColorRow.classList.toggle('hidden', !colorModes.includes(state.paintMode));
    magicTolRow.classList.toggle('hidden', state.paintMode !== 'magic');
    const hints = {
      erase: 'Drag on the active image layer to erase.',
      brush: 'Drag on the active image layer to paint.',
      magic: 'Click on a region of the active image layer to erase similar pixels.',
      picker: 'Click on the canvas to sample a color into the brush.',
      fill:  'Click anywhere to fill the active image layer with the chosen color.',
      gradient: 'Drag from one point to another — fills the active image layer with a Foreground → Background linear gradient.',
    };
    eraseHint.textContent = hints[state.paintMode];
    updateCanvasCursor();
    if (state.paintMode !== 'erase' && state.paintMode !== 'brush') hideBrushCursor();
    if (state.paintMode !== 'picker') hidePickerLoupe();
  });
});

function updateCanvasCursor() {
  canvas.classList.remove('painting', 'picking', 'magic');
  if (state.activeTool !== 'erase') return;
  if (state.paintMode === 'erase' || state.paintMode === 'brush') canvas.classList.add('painting');
  else if (state.paintMode === 'picker') canvas.classList.add('picking');
  else if (state.paintMode === 'magic')  canvas.classList.add('magic');
}

function canvasCoords(e) {
  const rect = canvas.getBoundingClientRect();
  const scaleX = canvas.width / rect.width;
  const scaleY = canvas.height / rect.height;
  return {
    x: (e.clientX - rect.left) * scaleX,
    y: (e.clientY - rect.top)  * scaleY,
  };
}

function updateBrushCursorSize() {
  const rect = canvas.getBoundingClientRect();
  if (rect.width === 0 || !state.docW) return;
  const scale = rect.width / canvas.width;
  const sizePx = parseFloat(brushSize.value) * scale;
  brushCursor.style.width  = sizePx + 'px';
  brushCursor.style.height = sizePx + 'px';
}

function showBrushCursorAt(clientX, clientY) {
  if (state.activeTool !== 'erase') return;
  if (state.paintMode !== 'erase' && state.paintMode !== 'brush') return;
  const wrap = canvasWrap.getBoundingClientRect();
  brushCursor.classList.remove('hidden');
  brushCursor.style.left = (clientX - wrap.left + canvasWrap.scrollLeft) + 'px';
  brushCursor.style.top  = (clientY - wrap.top  + canvasWrap.scrollTop)  + 'px';
  updateBrushCursorSize();
}
function hideBrushCursor() { brushCursor.classList.add('hidden'); }

canvas.addEventListener('pointermove', (e) => {
  if (state.activeTool !== 'erase') return;
  if (state.paintMode === 'erase' || state.paintMode === 'brush') {
    showBrushCursorAt(e.clientX, e.clientY);
  } else if (state.paintMode === 'picker') {
    const p = canvasCoords(e);
    showPickerLoupeAt(e.clientX, e.clientY, p.x, p.y);
  }
});
canvas.addEventListener('pointerleave', () => {
  hideBrushCursor();
  hidePickerLoupe();
});
canvas.addEventListener('pointerenter', (e) => {
  if (state.activeTool !== 'erase') return;
  if (state.paintMode === 'erase' || state.paintMode === 'brush') {
    showBrushCursorAt(e.clientX, e.clientY);
  } else if (state.paintMode === 'picker') {
    const p = canvasCoords(e);
    showPickerLoupeAt(e.clientX, e.clientY, p.x, p.y);
  }
});

function paintLineOnLayer(layer, x0, y0, x1, y1, pressure = 1) {
  // pressure is 0..1 from a stylus; we use it to scale opacity & width.
  // Mouse events report pressure=0.5 — treat as full pressure (no penalty).
  const p = Math.max(0.05, Math.min(1, pressure));
  const baseOpacity = brushOpacity.value / 100;
  const baseSize = parseFloat(brushSize.value);
  const c = layer.canvas.getContext('2d');
  c.save();
  if (state.paintMode === 'erase') {
    c.globalCompositeOperation = 'destination-out';
    c.strokeStyle = `rgba(0,0,0,${baseOpacity * p})`;
  } else {
    c.globalCompositeOperation = 'source-over';
    c.strokeStyle = brushColor.value;
    c.globalAlpha = baseOpacity * p;
  }
  c.lineCap = 'round';
  c.lineJoin = 'round';
  c.lineWidth = baseSize * (0.4 + 0.6 * p);
  c.beginPath();
  c.moveTo(x0, y0);
  c.lineTo(x1, y1);
  c.stroke();
  c.restore();
}

function eventPressure(e) {
  // Pen / stylus reports real pressure. Mouse always reports 0.5 — ignore that
  // (treat mouse as full pressure so lines look the same as before).
  if (e.pointerType === 'pen' && e.pressure > 0) return e.pressure;
  return 1;
}

canvas.addEventListener('pointerdown', (e) => {
  if (state.activeTool !== 'erase' || !state.docW) return;
  // Gradient is handled by its own dedicated pointerdown handler below.
  if (state.paintMode === 'gradient') return;
  const p = canvasCoords(e);
  if (state.paintMode === 'picker') {
    pickColorAt(p.x, p.y);
    return;
  }
  const active = getActiveImage();
  if (!active) {
    eraseHint.textContent = 'Select an image layer in the Layers tab to paint or erase.';
    return;
  }
  if (active.locked) {
    eraseHint.textContent = 'Layer is locked — click the 🔒 icon to unlock before painting.';
    return;
  }
  if (state.paintMode === 'magic') {
    magicEraseAt(active, p.x, p.y);
    return;
  }
  if (state.paintMode === 'fill') {
    fillAll(active);
    return;
  }
  pushHistory(state.paintMode === 'erase' ? 'Erase stroke' : 'Brush stroke');
  state.isDrawing = true;
  state.lastPoint = p;
  // For selection support: snapshot the layer so we can clip at pointerup.
  if (state.selection) {
    state.brushStrokeSnap = makeBlankCanvas(active.canvas.width, active.canvas.height);
    state.brushStrokeSnap.getContext('2d').drawImage(active.canvas, 0, 0);
  } else {
    state.brushStrokeSnap = null;
  }
  paintLineOnLayer(active, p.x, p.y, p.x, p.y, eventPressure(e));
  render();
  canvas.setPointerCapture(e.pointerId);
});

canvas.addEventListener('pointermove', (e) => {
  if (!state.isDrawing) return;
  const active = getActiveImage();
  if (!active) return;
  const p = canvasCoords(e);
  paintLineOnLayer(active, state.lastPoint.x, state.lastPoint.y, p.x, p.y, eventPressure(e));
  state.lastPoint = p;
  render({ skipPanel: true });
});

['pointerup', 'pointercancel'].forEach(ev =>
  canvas.addEventListener(ev, () => {
    if (!state.isDrawing) return;
    state.isDrawing = false;
    state.lastPoint = null;
    // If a selection was active, clip the freshly-painted stroke to the mask.
    if (state.brushStrokeSnap) {
      const active = getActiveImage();
      if (active) clipLayerToSelectionFromSnap(active, state.brushStrokeSnap);
      state.brushStrokeSnap = null;
      r();
    }
    updateFilesize();
  })
);

// ============ Selections (Marquee / Lasso / Magic Wand) ============
// state.selection = { mask: HTMLCanvasElement, shape: 'rect'|'ellipse'|'polygon'|'wand',
//                     bounds: {x,y,w,h}, points?: [{x,y}] }
// The mask is doc-resolution; opaque pixels = inside selection.
// Drawing/painting/fill/gradient/magic-eraser ops respect the selection if present.

const selectionOverlay = $('selection-overlay');
const selOverlayCtx = selectionOverlay.getContext('2d');

function makeMask(w, h) {
  const c = makeBlankCanvas(w, h);
  return c;
}
function fillMaskRect(mask, x, y, w, h) {
  const c = mask.getContext('2d');
  c.fillStyle = '#fff';
  c.fillRect(x, y, w, h);
}
function fillMaskEllipse(mask, cx, cy, rx, ry) {
  const c = mask.getContext('2d');
  c.fillStyle = '#fff';
  c.beginPath();
  c.ellipse(cx, cy, rx, ry, 0, 0, Math.PI * 2);
  c.fill();
}
function fillMaskPolygon(mask, points) {
  const c = mask.getContext('2d');
  c.fillStyle = '#fff';
  c.beginPath();
  points.forEach((p, i) => i === 0 ? c.moveTo(p.x, p.y) : c.lineTo(p.x, p.y));
  c.closePath();
  c.fill();
}

function selectionPath() {
  // Returns a Path2D for analytical selections (rect/ellipse/polygon), or null for wand.
  const sel = state.selection;
  if (!sel) return null;
  if (sel.shape === 'wand') return null;
  const path = new Path2D();
  const b = sel.bounds;
  if (sel.shape === 'rect') {
    path.rect(b.x, b.y, b.w, b.h);
  } else if (sel.shape === 'ellipse') {
    path.ellipse(b.x + b.w/2, b.y + b.h/2, b.w/2, b.h/2, 0, 0, Math.PI * 2);
  } else if (sel.shape === 'polygon') {
    sel.points.forEach((p, i) => i === 0 ? path.moveTo(p.x, p.y) : path.lineTo(p.x, p.y));
    path.closePath();
  }
  return path;
}

// Composite-trick clip: for any selection type. Restores outside-mask pixels from snap.
function clipLayerToSelectionFromSnap(layer, snap) {
  if (!state.selection) return;
  const w = layer.canvas.width, h = layer.canvas.height;
  // Build inside = post-op layer ∩ mask
  const inside = makeBlankCanvas(w, h);
  const ictx = inside.getContext('2d');
  ictx.drawImage(layer.canvas, 0, 0);
  ictx.globalCompositeOperation = 'destination-in';
  ictx.drawImage(state.selection.mask, 0, 0);
  // Build outside = snap minus mask
  const outside = makeBlankCanvas(w, h);
  const octx = outside.getContext('2d');
  octx.drawImage(snap, 0, 0);
  octx.globalCompositeOperation = 'destination-out';
  octx.drawImage(state.selection.mask, 0, 0);
  // Combine
  const c = layer.canvas.getContext('2d');
  c.clearRect(0, 0, w, h);
  c.drawImage(outside, 0, 0);
  c.drawImage(inside, 0, 0);
}

// Wrapper: call op(ctx) on the layer's canvas. If a selection exists, only inside-mask pixels change.
function paintWithSelection(layer, op) {
  if (!state.selection) {
    op(layer.canvas.getContext('2d'));
    return;
  }
  const path = selectionPath();
  const ctx = layer.canvas.getContext('2d');
  if (path) {
    ctx.save();
    ctx.beginPath();
    ctx.clip(path);
    op(ctx);
    ctx.restore();
    return;
  }
  // Wand selection (bitmap-only): snapshot, op, then restore outside-mask pixels.
  const w = layer.canvas.width, h = layer.canvas.height;
  const snap = makeBlankCanvas(w, h);
  snap.getContext('2d').drawImage(layer.canvas, 0, 0);
  op(ctx);
  clipLayerToSelectionFromSnap(layer, snap);
}

// ----- Selection outline rendering -----
function drawSelectionOutline() {
  if (!state.docW) return;
  if (!state.selection) {
    selectionOverlay.classList.remove('has-selection');
    return;
  }
  const sel = state.selection;
  const wrap = $('canvas-wrap');
  const wrapR = wrap.getBoundingClientRect();
  const canvasR = canvas.getBoundingClientRect();
  const z = canvasR.width / canvas.width;
  selectionOverlay.style.left   = (canvasR.left - wrapR.left + wrap.scrollLeft) + 'px';
  selectionOverlay.style.top    = (canvasR.top  - wrapR.top  + wrap.scrollTop)  + 'px';
  selectionOverlay.style.width  = canvasR.width + 'px';
  selectionOverlay.style.height = canvasR.height + 'px';
  selectionOverlay.width  = canvasR.width;
  selectionOverlay.height = canvasR.height;
  selectionOverlay.classList.add('has-selection');
  const c = selOverlayCtx;
  c.clearRect(0, 0, selectionOverlay.width, selectionOverlay.height);
  c.lineWidth = 1.5;
  c.setLineDash([5, 4]);
  // Two-pass: white under, black on top — visible on any background.
  for (const stroke of ['rgba(255,255,255,0.95)', 'rgba(0,0,0,0.95)']) {
    c.strokeStyle = stroke;
    c.beginPath();
    if (sel.shape === 'rect') {
      c.rect(sel.bounds.x * z, sel.bounds.y * z, sel.bounds.w * z, sel.bounds.h * z);
    } else if (sel.shape === 'ellipse') {
      c.ellipse((sel.bounds.x + sel.bounds.w/2) * z, (sel.bounds.y + sel.bounds.h/2) * z,
                sel.bounds.w/2 * z, sel.bounds.h/2 * z, 0, 0, Math.PI * 2);
    } else if (sel.shape === 'polygon') {
      sel.points.forEach((p, i) => i === 0 ? c.moveTo(p.x * z, p.y * z) : c.lineTo(p.x * z, p.y * z));
      c.closePath();
    } else if (sel.shape === 'wand') {
      // Trace mask edges by stroking around the mask bounds rectangle plus the bitmap.
      // Simpler approach: just outline the bounding box for v1 (good enough visual indicator).
      c.rect(sel.bounds.x * z, sel.bounds.y * z, sel.bounds.w * z, sel.bounds.h * z);
    }
    c.stroke();
    if (stroke.includes('255')) c.lineDashOffset = 5;  // offset second pass for dashed look
  }
  c.lineDashOffset = 0;
}

function deselectAll() {
  state.selection = null;
  drawSelectionOutline();
  document.querySelectorAll('#select-deselect, #select-deselect-lasso, #select-deselect-wand').forEach(b => b.disabled = true);
}
window.__deselectAll = deselectAll;  // accessible from inline keyboard handler

function setSelection(sel) {
  state.selection = sel;
  drawSelectionOutline();
  document.querySelectorAll('#select-deselect, #select-deselect-lasso, #select-deselect-wand').forEach(b => b.disabled = false);
}

// Bounds clamp helper
function clampBounds(b) {
  const x = Math.max(0, Math.min(state.docW, b.x));
  const y = Math.max(0, Math.min(state.docH, b.y));
  const w = Math.max(0, Math.min(state.docW - x, b.w));
  const h = Math.max(0, Math.min(state.docH - y, b.h));
  return { x, y, w, h };
}

// ----- Marquee tool (rect / ellipse) -----
state.marqueeDrag = null;

document.querySelectorAll('.marquee-mode-btn').forEach(btn => {
  btn.addEventListener('click', () => {
    state.marqueeMode = btn.dataset.marqueeMode;
    document.querySelectorAll('.marquee-mode-btn').forEach(b => b.classList.toggle('active', b === btn));
  });
});

canvas.addEventListener('pointerdown', (e) => {
  if (state.activeTool !== 'marquee' || !state.docW) return;
  const p = canvasCoords(e);
  state.marqueeDrag = { x0: p.x, y0: p.y, x1: p.x, y1: p.y };
  canvas.setPointerCapture(e.pointerId);
});
canvas.addEventListener('pointermove', (e) => {
  if (!state.marqueeDrag) return;
  const p = canvasCoords(e);
  state.marqueeDrag.x1 = p.x; state.marqueeDrag.y1 = p.y;
  // Live preview: build a temporary selection
  const { x0, y0, x1, y1 } = state.marqueeDrag;
  const bounds = clampBounds({
    x: Math.min(x0, x1), y: Math.min(y0, y1),
    w: Math.abs(x1 - x0), h: Math.abs(y1 - y0),
  });
  const mask = makeMask(state.docW, state.docH);
  if (state.marqueeMode === 'rect') {
    fillMaskRect(mask, bounds.x, bounds.y, bounds.w, bounds.h);
  } else {
    fillMaskEllipse(mask, bounds.x + bounds.w/2, bounds.y + bounds.h/2, bounds.w/2, bounds.h/2);
  }
  state.selection = { shape: state.marqueeMode, bounds, mask };
  drawSelectionOutline();
});
['pointerup', 'pointercancel'].forEach(ev =>
  canvas.addEventListener(ev, () => {
    if (!state.marqueeDrag) return;
    const { x0, y0, x1, y1 } = state.marqueeDrag;
    state.marqueeDrag = null;
    if (Math.abs(x1 - x0) < 2 && Math.abs(y1 - y0) < 2) { deselectAll(); return; }
    setSelection(state.selection);  // already set in pointermove; just update buttons
  })
);

// ----- Lasso tool -----
state.lassoDrag = null;

canvas.addEventListener('pointerdown', (e) => {
  if (state.activeTool !== 'lasso' || !state.docW) return;
  const p = canvasCoords(e);
  state.lassoDrag = { points: [p] };
  canvas.setPointerCapture(e.pointerId);
});
canvas.addEventListener('pointermove', (e) => {
  if (!state.lassoDrag) return;
  const p = canvasCoords(e);
  // Throttle: only add if moved enough
  const last = state.lassoDrag.points[state.lassoDrag.points.length - 1];
  if (Math.hypot(p.x - last.x, p.y - last.y) < 2) return;
  state.lassoDrag.points.push(p);
  // Live preview
  const points = state.lassoDrag.points;
  const xs = points.map(p => p.x), ys = points.map(p => p.y);
  const bounds = clampBounds({
    x: Math.min(...xs), y: Math.min(...ys),
    w: Math.max(...xs) - Math.min(...xs), h: Math.max(...ys) - Math.min(...ys),
  });
  const mask = makeMask(state.docW, state.docH);
  fillMaskPolygon(mask, points);
  state.selection = { shape: 'polygon', bounds, mask, points: [...points] };
  drawSelectionOutline();
});
['pointerup', 'pointercancel'].forEach(ev =>
  canvas.addEventListener(ev, () => {
    if (!state.lassoDrag) return;
    const points = state.lassoDrag.points;
    state.lassoDrag = null;
    if (points.length < 3) { deselectAll(); return; }
    setSelection(state.selection);
  })
);

// ----- Magic Wand -----
const wandTol = $('wand-tol');
const wandTolVal = $('wand-tol-val');
wandTol?.addEventListener('input', () => { wandTolVal.textContent = wandTol.value; });

function magicWandSelect(layer, sx, sy, tolerance) {
  // Flood-fill on layer pixels; build a mask.
  const w = layer.canvas.width, h = layer.canvas.height;
  const data = layer.canvas.getContext('2d').getImageData(0, 0, w, h);
  const px = data.data;
  const xi = sx | 0, yi = sy | 0;
  if (xi < 0 || yi < 0 || xi >= w || yi >= h) return null;
  const sIdx = (yi * w + xi) * 4;
  const sr = px[sIdx], sg = px[sIdx + 1], sb = px[sIdx + 2], sa = px[sIdx + 3];
  const tol2 = tolerance * tolerance * 3;  // squared distance, RGB sum
  const mask = makeMask(w, h);
  const maskCtx = mask.getContext('2d');
  const maskImg = maskCtx.createImageData(w, h);
  const md = maskImg.data;
  const visited = new Uint8Array(w * h);
  const stack = [yi * w + xi];
  let minX = w, minY = h, maxX = 0, maxY = 0, hits = 0;
  while (stack.length) {
    const idx = stack.pop();
    if (visited[idx]) continue;
    visited[idx] = 1;
    const i = idx * 4;
    const dr = px[i] - sr, dg = px[i+1] - sg, db = px[i+2] - sb;
    if (dr*dr + dg*dg + db*db > tol2) continue;
    md[i] = md[i+1] = md[i+2] = md[i+3] = 255;
    hits++;
    const x = idx % w, y = (idx - x) / w;
    if (x < minX) minX = x; if (x > maxX) maxX = x;
    if (y < minY) minY = y; if (y > maxY) maxY = y;
    if (x > 0)     stack.push(idx - 1);
    if (x < w - 1) stack.push(idx + 1);
    if (y > 0)     stack.push(idx - w);
    if (y < h - 1) stack.push(idx + w);
  }
  if (hits === 0) return null;
  maskCtx.putImageData(maskImg, 0, 0);
  return {
    shape: 'wand', mask,
    bounds: { x: minX, y: minY, w: maxX - minX + 1, h: maxY - minY + 1 },
  };
}

canvas.addEventListener('pointerdown', (e) => {
  if (state.activeTool !== 'magic-wand' || !state.docW) return;
  const active = getActiveImage();
  if (!active) return;
  const p = canvasCoords(e);
  const tol = parseInt(wandTol.value, 10) || 30;
  const sel = magicWandSelect(active, p.x, p.y, tol);
  if (sel) setSelection(sel);
  else deselectAll();
});

// Deselect buttons in tool panels
document.querySelectorAll('#select-deselect, #select-deselect-lasso, #select-deselect-wand').forEach(b => {
  b.addEventListener('click', deselectAll);
});

// ----- Hooking selections into existing destructive ops -----
// Brush stroke: snapshot at down, paint freely, clip at up.
state.brushStrokeSnap = null;

// Re-render selection overlay when render runs (via applyZoomStyles → drawRulers → ours).
// (drawSelectionOutline reads canvas bounding rect; needs the canvas to be sized.)
const _origApplyZoomStyles = applyZoomStyles;
// We can't easily monkey-patch a const declaration. Instead, expose a hook:
function refreshOverlays() { drawRulers(); positionGuides(); drawSelectionOutline(); }
window.__refreshOverlays = refreshOverlays;

// ============ Phase 4a: Slice / Notes / Clone Stamp / History Brush ============

// ----- Slice tool -----
state.slices = [];  // [{ x, y, w, h }]
state.sliceDrag = null;
const slicesOverlay = $('slices-overlay');
const slicesCtx = slicesOverlay.getContext('2d');
const sliceCount = $('slice-count');
const sliceExportBtn = $('slice-export');
const sliceClearBtn = $('slice-clear');
const sliceFormat = $('slice-format');

function drawSlices() {
  if (!state.docW) return;
  const wrap = $('canvas-wrap');
  const wrapR = wrap.getBoundingClientRect();
  const canvasR = canvas.getBoundingClientRect();
  const z = canvasR.width / canvas.width;
  slicesOverlay.style.left   = (canvasR.left - wrapR.left + wrap.scrollLeft) + 'px';
  slicesOverlay.style.top    = (canvasR.top  - wrapR.top  + wrap.scrollTop)  + 'px';
  slicesOverlay.style.width  = canvasR.width + 'px';
  slicesOverlay.style.height = canvasR.height + 'px';
  slicesOverlay.width  = canvasR.width;
  slicesOverlay.height = canvasR.height;
  slicesOverlay.classList.toggle('has-slices', state.slices.length > 0);
  const c = slicesCtx;
  c.clearRect(0, 0, slicesOverlay.width, slicesOverlay.height);
  c.lineWidth = 2;
  c.strokeStyle = 'rgba(255, 165, 0, 0.95)';
  c.fillStyle = 'rgba(255, 165, 0, 0.10)';
  c.font = 'bold 11px system-ui, sans-serif';
  c.textBaseline = 'top';
  state.slices.forEach((s, i) => {
    const x = s.x * z, y = s.y * z, w = s.w * z, h = s.h * z;
    c.fillRect(x, y, w, h);
    c.strokeRect(x, y, w, h);
    c.fillStyle = 'rgba(255, 165, 0, 0.95)';
    c.fillText(`slice-${i + 1}  ${Math.round(s.w)}×${Math.round(s.h)}`, x + 4, y + 4);
    c.fillStyle = 'rgba(255, 165, 0, 0.10)';
  });
}
function updateSliceUi() {
  sliceCount.textContent = state.slices.length + ' slice' + (state.slices.length === 1 ? '' : 's');
  sliceExportBtn.disabled = state.slices.length === 0;
  sliceClearBtn.disabled = state.slices.length === 0;
}
canvas.addEventListener('pointerdown', (e) => {
  if (state.activeTool !== 'slice' || !state.docW) return;
  const p = canvasCoords(e);
  state.sliceDrag = { x0: p.x, y0: p.y, x1: p.x, y1: p.y };
  canvas.setPointerCapture(e.pointerId);
});
canvas.addEventListener('pointermove', (e) => {
  if (!state.sliceDrag) return;
  const p = canvasCoords(e);
  state.sliceDrag.x1 = p.x; state.sliceDrag.y1 = p.y;
  // Live: replace the last "preview" slice
  const { x0, y0, x1, y1 } = state.sliceDrag;
  const x = Math.max(0, Math.min(x0, x1)), y = Math.max(0, Math.min(y0, y1));
  const w = Math.min(state.docW - x, Math.abs(x1 - x0));
  const h = Math.min(state.docH - y, Math.abs(y1 - y0));
  state.sliceDrag.preview = { x, y, w, h };
  // Draw preview
  drawSlices();
  // overlay the active drag
  const canvasR = canvas.getBoundingClientRect();
  const z = canvasR.width / canvas.width;
  slicesCtx.strokeStyle = 'rgba(255, 200, 50, 1)';
  slicesCtx.setLineDash([4, 3]);
  slicesCtx.strokeRect(x * z, y * z, w * z, h * z);
  slicesCtx.setLineDash([]);
});
['pointerup', 'pointercancel'].forEach(ev =>
  canvas.addEventListener(ev, () => {
    if (!state.sliceDrag) return;
    const pv = state.sliceDrag.preview;
    state.sliceDrag = null;
    if (pv && pv.w > 4 && pv.h > 4) {
      state.slices.push(pv);
      updateSliceUi();
    }
    drawSlices();
  })
);
sliceClearBtn?.addEventListener('click', () => {
  state.slices = [];
  updateSliceUi();
  drawSlices();
});
sliceExportBtn?.addEventListener('click', async () => {
  if (!state.docW || state.slices.length === 0) return;
  // Render the current composite at doc resolution.
  const composite = makeBlankCanvas(state.docW, state.docH);
  compositeToCanvas(composite, {});
  const fmt = sliceFormat.value;
  const ext = fmt === 'image/png' ? 'png' : (fmt === 'image/jpeg' ? 'jpg' : 'webp');
  for (let i = 0; i < state.slices.length; i++) {
    const s = state.slices[i];
    const sw = Math.round(s.w), sh = Math.round(s.h);
    const out = makeBlankCanvas(sw, sh);
    out.getContext('2d').drawImage(composite, s.x, s.y, sw, sh, 0, 0, sw, sh);
    const blob = await new Promise(r => out.toBlob(r, fmt, 0.92));
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `${state.fileName || 'image'}_slice-${i + 1}.${ext}`;
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }
});

// ----- Notes tool -----
state.notes = [];  // [{ id, x, y, text }]
let _nextNoteId = 1;
const notesOverlay = $('notes-overlay');
const notesCount = $('notes-count');
const notesClearBtn = $('notes-clear');

function positionNotesOverlay() {
  if (!state.docW) return;
  const wrap = $('canvas-wrap');
  const wrapR = wrap.getBoundingClientRect();
  const canvasR = canvas.getBoundingClientRect();
  notesOverlay.style.left   = (canvasR.left - wrapR.left + wrap.scrollLeft) + 'px';
  notesOverlay.style.top    = (canvasR.top  - wrapR.top  + wrap.scrollTop)  + 'px';
  notesOverlay.style.width  = canvasR.width + 'px';
  notesOverlay.style.height = canvasR.height + 'px';
}
function renderNotes() {
  positionNotesOverlay();
  notesOverlay.innerHTML = '';
  if (!state.docW) return;
  const canvasR = canvas.getBoundingClientRect();
  const z = canvasR.width / canvas.width;
  for (const note of state.notes) {
    const div = document.createElement('div');
    div.className = 'editor-note';
    div.style.left = (note.x * z) + 'px';
    div.style.top  = (note.y * z) + 'px';
    div.dataset.noteId = String(note.id);
    div.innerHTML = `<button class="note-close" title="Delete note">×</button><span class="note-text" contenteditable="true">${escapeHtml(note.text)}</span>`;
    notesOverlay.appendChild(div);
  }
  notesCount.textContent = state.notes.length + ' note' + (state.notes.length === 1 ? '' : 's');
  notesClearBtn.disabled = state.notes.length === 0;
}
canvas.addEventListener('pointerdown', (e) => {
  if (state.activeTool !== 'notes' || !state.docW) return;
  const p = canvasCoords(e);
  const note = { id: _nextNoteId++, x: Math.round(p.x), y: Math.round(p.y), text: 'Note' };
  state.notes.push(note);
  renderNotes();
  // Auto-focus the new note for typing
  setTimeout(() => {
    const el = notesOverlay.querySelector(`[data-note-id="${note.id}"] .note-text`);
    if (el) { el.focus(); document.execCommand('selectAll', false, null); }
  }, 50);
});
// Note interactions: text edit, delete, drag
notesOverlay.addEventListener('input', (e) => {
  if (!e.target.classList.contains('note-text')) return;
  const noteEl = e.target.closest('.editor-note');
  const id = parseInt(noteEl.dataset.noteId, 10);
  const note = state.notes.find(n => n.id === id);
  if (note) note.text = e.target.textContent;
  notesCount.textContent = state.notes.length + ' note' + (state.notes.length === 1 ? '' : 's');
});
notesOverlay.addEventListener('click', (e) => {
  if (!e.target.classList.contains('note-close')) return;
  const noteEl = e.target.closest('.editor-note');
  const id = parseInt(noteEl.dataset.noteId, 10);
  state.notes = state.notes.filter(n => n.id !== id);
  renderNotes();
});
notesOverlay.addEventListener('pointerdown', (e) => {
  if (e.target.classList.contains('note-close') || e.target.classList.contains('note-text')) return;
  const noteEl = e.target.closest('.editor-note');
  if (!noteEl) return;
  e.preventDefault();
  const id = parseInt(noteEl.dataset.noteId, 10);
  const note = state.notes.find(n => n.id === id);
  if (!note) return;
  const startX = e.clientX, startY = e.clientY;
  const sx = note.x, sy = note.y;
  const canvasR = canvas.getBoundingClientRect();
  const z = canvasR.width / canvas.width;
  const onMove = (ev) => {
    note.x = Math.max(0, Math.min(state.docW, sx + (ev.clientX - startX) / z));
    note.y = Math.max(0, Math.min(state.docH, sy + (ev.clientY - startY) / z));
    noteEl.style.left = (note.x * z) + 'px';
    noteEl.style.top  = (note.y * z) + 'px';
  };
  const onUp = () => {
    document.removeEventListener('pointermove', onMove);
    document.removeEventListener('pointerup', onUp);
  };
  document.addEventListener('pointermove', onMove);
  document.addEventListener('pointerup', onUp);
});
notesClearBtn?.addEventListener('click', () => {
  state.notes = [];
  renderNotes();
});

// ----- Clone Stamp -----
state.cloneSource = null;  // { layerId, snapCanvas, sx, sy }
state.cloneDrag = null;    // { layer, offsetX, offsetY, snap?, sourceCanvas, last }
const cloneSourceStatus = $('clone-source-status');
const cloneSize = $('clone-size'), cloneSizeVal = $('clone-size-val');
const cloneOpacity = $('clone-opacity'), cloneOpacityVal = $('clone-opacity-val');
cloneSize?.addEventListener('input', () => { cloneSizeVal.textContent = cloneSize.value; });
cloneOpacity?.addEventListener('input', () => { cloneOpacityVal.textContent = cloneOpacity.value; });

function cloneDab(targetLayer, sourceCanvas, dstX, dstY, srcOffsetX, srcOffsetY, radius, opacity) {
  // Draw a circular sample of sourceCanvas (centered at dstX-srcOffsetX, dstY-srcOffsetY)
  // onto targetLayer at (dstX, dstY), masked by a soft circle.
  const c = targetLayer.canvas.getContext('2d');
  c.save();
  c.globalAlpha = opacity;
  // Use clip with circular path
  c.beginPath();
  c.arc(dstX, dstY, radius, 0, Math.PI * 2);
  c.clip();
  // Draw source aligned: source pixel (px, py) → target pixel (px + offsetX, py + offsetY)
  c.drawImage(sourceCanvas, -srcOffsetX, -srcOffsetY);
  c.restore();
}
function cloneStroke(targetLayer, sourceCanvas, x0, y0, x1, y1, offX, offY, radius, opacity) {
  const dist = Math.hypot(x1 - x0, y1 - y0);
  const step = Math.max(1, radius * 0.25);
  const n = Math.max(1, Math.ceil(dist / step));
  for (let i = 1; i <= n; i++) {
    const t = i / n;
    cloneDab(targetLayer, sourceCanvas, x0 + (x1 - x0) * t, y0 + (y1 - y0) * t, offX, offY, radius, opacity);
  }
}
canvas.addEventListener('pointerdown', (e) => {
  if (state.activeTool !== 'clone' || !state.docW) return;
  const active = getActiveImage();
  if (!active) return;
  const p = canvasCoords(e);
  if (e.altKey) {
    // Sample: snapshot the active layer at this point as the source.
    const snap = makeBlankCanvas(active.canvas.width, active.canvas.height);
    snap.getContext('2d').drawImage(active.canvas, 0, 0);
    state.cloneSource = { layerId: active.id, snapCanvas: snap, sx: p.x, sy: p.y };
    cloneSourceStatus.textContent = `Source set @ (${Math.round(p.x)}, ${Math.round(p.y)})`;
    return;
  }
  if (!state.cloneSource) {
    cloneSourceStatus.textContent = 'No source — Alt-click to sample first.';
    return;
  }
  if (active.locked) return;
  pushHistory('Clone stamp');
  // Source pixel (sx + d, sy + d) → target pixel (px + d, py + d)
  // Offset to apply during draw: we want source(p.x + a, p.y + a) drawn at target(p.x + a, p.y + a),
  // i.e. (cloneSource.sx, cloneSource.sy) maps to (p.x, p.y).
  // drawImage(sourceCanvas, -srcOffsetX, -srcOffsetY) shifts the source so that source pixel (srcOffsetX, srcOffsetY) ends up at target (0, 0).
  // We want source pixel (sx + (dst - p.x + p.x - sx), sy + ...) — easier: srcOffset = sx - p.x, sy - p.y? No.
  // After alt-click: source(sx, sy) should land on target(p.x, p.y). So when target dst = (p.x, p.y), we want source(sx, sy).
  // drawImage shifts source so (srcOffsetX, srcOffsetY) → (0, 0). To make (sx, sy) → (p.x, p.y), shift by (sx - p.x, sy - p.y).
  const offX = state.cloneSource.sx - p.x;
  const offY = state.cloneSource.sy - p.y;
  let snap = null;
  if (state.selection) {
    snap = makeBlankCanvas(active.canvas.width, active.canvas.height);
    snap.getContext('2d').drawImage(active.canvas, 0, 0);
  }
  const radius = parseFloat(cloneSize.value);
  const opacity = parseFloat(cloneOpacity.value) / 100;
  state.cloneDrag = { layer: active, sourceCanvas: state.cloneSource.snapCanvas, offX, offY, radius, opacity, snap, last: p };
  cloneDab(active, state.cloneSource.snapCanvas, p.x, p.y, offX, offY, radius, opacity);
  render({ skipPanel: true });
  canvas.setPointerCapture(e.pointerId);
});
canvas.addEventListener('pointermove', (e) => {
  if (!state.cloneDrag) return;
  const p = canvasCoords(e);
  const { layer, sourceCanvas, offX, offY, radius, opacity, last } = state.cloneDrag;
  cloneStroke(layer, sourceCanvas, last.x, last.y, p.x, p.y, offX, offY, radius, opacity);
  state.cloneDrag.last = p;
  render({ skipPanel: true });
});
['pointerup', 'pointercancel'].forEach(ev =>
  canvas.addEventListener(ev, () => {
    if (!state.cloneDrag) return;
    const { layer, snap } = state.cloneDrag;
    state.cloneDrag = null;
    if (snap) clipLayerToSelectionFromSnap(layer, snap);
    r();
  })
);

// ----- History Brush -----
state.historyBrushDrag = null;
const historySource = $('history-source');
const historyBrushSize = $('history-size'), historyBrushSizeVal = $('history-size-val');
historyBrushSize?.addEventListener('input', () => { historyBrushSizeVal.textContent = historyBrushSize.value; });

function refreshHistorySourceSelect() {
  if (!historySource) return;
  const cur = historySource.value;
  historySource.innerHTML = '';
  // Newest first; index is index in state.history (-1 for "current" placeholder maybe — skip)
  for (let i = state.history.length - 1; i >= 0; i--) {
    const h = state.history[i];
    const opt = document.createElement('option');
    opt.value = String(i);
    opt.textContent = `${state.history.length - i}. ${h.name}`;
    historySource.appendChild(opt);
  }
  if (cur && historySource.querySelector(`option[value="${cur}"]`)) historySource.value = cur;
  historySource.disabled = state.history.length === 0;
}

// Hook: refresh whenever the history panel re-renders (covers all history changes).
window.__refreshHistorySourceSelect = refreshHistorySourceSelect;

function getHistoryBrushSourceCanvas(activeLayerId) {
  if (!historySource.value) return null;
  const idx = parseInt(historySource.value, 10);
  const snap = state.history[idx];
  if (!snap) return null;
  const layer = snap.layers.find(l => l.id === activeLayerId);
  if (!layer || layer.type !== 'image') return null;
  return layer.canvas;
}

canvas.addEventListener('pointerdown', (e) => {
  if (state.activeTool !== 'history-brush' || !state.docW) return;
  const active = getActiveImage();
  if (!active || active.locked) return;
  const sourceCanvas = getHistoryBrushSourceCanvas(active.id);
  if (!sourceCanvas) return;
  const p = canvasCoords(e);
  pushHistory('History brush');
  let snap = null;
  if (state.selection) {
    snap = makeBlankCanvas(active.canvas.width, active.canvas.height);
    snap.getContext('2d').drawImage(active.canvas, 0, 0);
  }
  const radius = parseFloat(historyBrushSize.value);
  state.historyBrushDrag = { layer: active, sourceCanvas, radius, snap, last: p };
  // Clone-style dab (no offset): copy source pixel at dst → dst.
  cloneDab(active, sourceCanvas, p.x, p.y, 0, 0, radius, 1);
  render({ skipPanel: true });
  canvas.setPointerCapture(e.pointerId);
});
canvas.addEventListener('pointermove', (e) => {
  if (!state.historyBrushDrag) return;
  const p = canvasCoords(e);
  const { layer, sourceCanvas, radius, last } = state.historyBrushDrag;
  cloneStroke(layer, sourceCanvas, last.x, last.y, p.x, p.y, 0, 0, radius, 1);
  state.historyBrushDrag.last = p;
  render({ skipPanel: true });
});
['pointerup', 'pointercancel'].forEach(ev =>
  canvas.addEventListener(ev, () => {
    if (!state.historyBrushDrag) return;
    const { layer, snap } = state.historyBrushDrag;
    state.historyBrushDrag = null;
    if (snap) clipLayerToSelectionFromSnap(layer, snap);
    r();
  })
);

// ----- Healing Brush -----
// MVP "spot heal": like Clone Stamp but blends each dab so its mean color matches
// the destination's mean color. Source pixel = sourceCanvas(p - offset). For each
// pixel inside the brush radius:
//   shifted = source + (dstMean - srcMean)
//   final   = shifted * w + dst * (1-w)  where w is the soft circular falloff
// This gives "patch with neighborhood texture, but in surrounding color" — fine
// for blemish removal; not Poisson-quality but very fast.
state.healSource = null;
state.healDrag = null;
const healSourceStatus = $('healing-source-status');
const healSize = $('healing-size'), healSizeVal = $('healing-size-val');
healSize?.addEventListener('input', () => { healSizeVal.textContent = healSize.value; });

function healDab(targetLayer, sourceCanvas, dstX, dstY, srcOffX, srcOffY, radius) {
  const w = targetLayer.canvas.width, h = targetLayer.canvas.height;
  const r = Math.ceil(radius);
  const x0 = Math.max(0, Math.floor(dstX) - r), y0 = Math.max(0, Math.floor(dstY) - r);
  const x1 = Math.min(w, Math.floor(dstX) + r + 1), y1 = Math.min(h, Math.floor(dstY) + r + 1);
  const rw = x1 - x0, rh = y1 - y0;
  if (rw <= 0 || rh <= 0) return;
  // Source ROI in source-canvas coords
  const sx0 = x0 - srcOffX, sy0 = y0 - srcOffY;
  // Clamp the source ROI to the source canvas
  const ssx0 = Math.max(0, sx0), ssy0 = Math.max(0, sy0);
  const ssw = Math.min(sourceCanvas.width  - ssx0, rw - (ssx0 - sx0));
  const ssh = Math.min(sourceCanvas.height - ssy0, rh - (ssy0 - sy0));
  if (ssw <= 0 || ssh <= 0) return;
  // Read both
  const tctx = targetLayer.canvas.getContext('2d');
  const dst = tctx.getImageData(x0, y0, rw, rh);
  const sctx = sourceCanvas.getContext('2d');
  const srcRoi = sctx.getImageData(ssx0, ssy0, ssw, ssh);
  // Compute means inside the brush circle, using overlap region.
  let sR = 0, sG = 0, sB = 0, dR = 0, dG = 0, dB = 0, n = 0;
  // Iterate pixels of overlap (target coords)
  const ox0 = ssx0 + srcOffX, oy0 = ssy0 + srcOffY;  // overlap origin in target ROI
  for (let py = 0; py < ssh; py++) {
    const dy = (oy0 - x0) + py - 0;  // wrong var — should be offset Y
  }
  // Simpler: compute means by iterating target ROI and only counting pixels where
  // source overlap is valid AND inside the brush circle.
  sR = sG = sB = dR = dG = dB = n = 0;
  for (let py = 0; py < rh; py++) {
    const ay = (py + y0) - dstY;
    for (let px = 0; px < rw; px++) {
      const ax = (px + x0) - dstX;
      if (ax * ax + ay * ay > radius * radius) continue;
      // Source pixel in srcRoi coords
      const sxAbs = (px + x0) - srcOffX, syAbs = (py + y0) - srcOffY;
      const srcRoiX = sxAbs - ssx0, srcRoiY = syAbs - ssy0;
      if (srcRoiX < 0 || srcRoiY < 0 || srcRoiX >= ssw || srcRoiY >= ssh) continue;
      const di = (py * rw + px) * 4;
      const si = (srcRoiY * ssw + srcRoiX) * 4;
      dR += dst.data[di];     dG += dst.data[di+1];     dB += dst.data[di+2];
      sR += srcRoi.data[si];  sG += srcRoi.data[si+1];  sB += srcRoi.data[si+2];
      n++;
    }
  }
  if (n < 1) return;
  const dxR = dR/n - sR/n, dxG = dG/n - sG/n, dxB = dB/n - sB/n;
  // Now blend: final = (source + colorShift) * w + dst * (1-w), where w is cosine falloff.
  for (let py = 0; py < rh; py++) {
    const ay = (py + y0) - dstY;
    for (let px = 0; px < rw; px++) {
      const ax = (px + x0) - dstX;
      const dist = Math.hypot(ax, ay);
      if (dist > radius) continue;
      const sxAbs = (px + x0) - srcOffX, syAbs = (py + y0) - srcOffY;
      const srcRoiX = sxAbs - ssx0, srcRoiY = syAbs - ssy0;
      if (srcRoiX < 0 || srcRoiY < 0 || srcRoiX >= ssw || srcRoiY >= ssh) continue;
      const w_ = (1 + Math.cos(Math.PI * dist / radius)) * 0.5;  // soft cosine
      const inv = 1 - w_;
      const di = (py * rw + px) * 4;
      const si = (srcRoiY * ssw + srcRoiX) * 4;
      const sr = srcRoi.data[si]   + dxR;
      const sg = srcRoi.data[si+1] + dxG;
      const sb = srcRoi.data[si+2] + dxB;
      dst.data[di]   = Math.max(0, Math.min(255, dst.data[di]   * inv + sr * w_));
      dst.data[di+1] = Math.max(0, Math.min(255, dst.data[di+1] * inv + sg * w_));
      dst.data[di+2] = Math.max(0, Math.min(255, dst.data[di+2] * inv + sb * w_));
    }
  }
  tctx.putImageData(dst, x0, y0);
}
function healStroke(targetLayer, sourceCanvas, x0, y0, x1, y1, srcOffX, srcOffY, radius) {
  const dist = Math.hypot(x1 - x0, y1 - y0);
  const step = Math.max(1, radius * 0.25);
  const n = Math.max(1, Math.ceil(dist / step));
  for (let i = 1; i <= n; i++) {
    const t = i / n;
    healDab(targetLayer, sourceCanvas, x0 + (x1 - x0) * t, y0 + (y1 - y0) * t, srcOffX, srcOffY, radius);
  }
}

canvas.addEventListener('pointerdown', (e) => {
  if (state.activeTool !== 'healing' || !state.docW) return;
  const active = getActiveImage();
  if (!active) return;
  const p = canvasCoords(e);
  if (e.altKey) {
    const snap = makeBlankCanvas(active.canvas.width, active.canvas.height);
    snap.getContext('2d').drawImage(active.canvas, 0, 0);
    state.healSource = { layerId: active.id, snapCanvas: snap, sx: p.x, sy: p.y };
    healSourceStatus.textContent = `Source set @ (${Math.round(p.x)}, ${Math.round(p.y)})`;
    return;
  }
  if (!state.healSource) {
    healSourceStatus.textContent = 'No source — Alt-click to sample first.';
    return;
  }
  if (active.locked) return;
  pushHistory('Healing brush');
  // Same offset math as Clone Stamp.
  const offX = state.healSource.sx - p.x;
  const offY = state.healSource.sy - p.y;
  let snap = null;
  if (state.selection) {
    snap = makeBlankCanvas(active.canvas.width, active.canvas.height);
    snap.getContext('2d').drawImage(active.canvas, 0, 0);
  }
  const radius = parseFloat(healSize.value);
  state.healDrag = { layer: active, sourceCanvas: state.healSource.snapCanvas, offX, offY, radius, snap, last: p };
  healDab(active, state.healSource.snapCanvas, p.x, p.y, offX, offY, radius);
  render({ skipPanel: true });
  canvas.setPointerCapture(e.pointerId);
});
canvas.addEventListener('pointermove', (e) => {
  if (!state.healDrag) return;
  const p = canvasCoords(e);
  const { layer, sourceCanvas, offX, offY, radius, last } = state.healDrag;
  healStroke(layer, sourceCanvas, last.x, last.y, p.x, p.y, offX, offY, radius);
  state.healDrag.last = p;
  render({ skipPanel: true });
});
['pointerup', 'pointercancel'].forEach(ev =>
  canvas.addEventListener(ev, () => {
    if (!state.healDrag) return;
    const { layer, snap } = state.healDrag;
    state.healDrag = null;
    if (snap) clipLayerToSelectionFromSnap(layer, snap);
    r();
  })
);

// ----- Pen + Path Selection -----
// Simple polyline path: an array of {x, y} anchors. Click to add anchors.
// Enter strokes (and optionally fills) onto the active image layer; Esc cancels.
// Path Selection lets you drag any anchor of the active path to reshape it.
state.penPath = null;  // { points: [...], width, fill }
const penOverlay = $('pen-overlay');
const penOverlayCtx = penOverlay.getContext('2d');
const penStatus = $('pen-status');
const penWidth = $('pen-width'), penWidthVal = $('pen-width-val');
const penFill = $('pen-fill');
const penCommitBtn = $('pen-commit'), penCancelBtn = $('pen-cancel');
const pathSelectStatus = $('path-select-status');
penWidth?.addEventListener('input', () => { penWidthVal.textContent = penWidth.value; });

function ensurePenPath() {
  if (state.penPath) return;
  state.penPath = { points: [], width: parseFloat(penWidth.value || 3), fill: !!penFill.checked };
}
function updatePenButtons() {
  const has = state.penPath && state.penPath.points.length > 0;
  penCommitBtn.disabled = !has;
  penCancelBtn.disabled = !state.penPath;
  if (state.penPath) {
    penStatus.textContent = `${state.penPath.points.length} anchor${state.penPath.points.length === 1 ? '' : 's'}`;
    pathSelectStatus.textContent = `${state.penPath.points.length} anchor${state.penPath.points.length === 1 ? '' : 's'} — drag any to reshape`;
  } else {
    penStatus.textContent = 'Click to start a path';
    pathSelectStatus.textContent = 'No active path';
  }
}
function drawPenPath() {
  if (!state.docW) return;
  const wrap = $('canvas-wrap');
  const wrapR = wrap.getBoundingClientRect();
  const canvasR = canvas.getBoundingClientRect();
  const z = canvasR.width / canvas.width;
  penOverlay.style.left   = (canvasR.left - wrapR.left + wrap.scrollLeft) + 'px';
  penOverlay.style.top    = (canvasR.top  - wrapR.top  + wrap.scrollTop)  + 'px';
  penOverlay.style.width  = canvasR.width + 'px';
  penOverlay.style.height = canvasR.height + 'px';
  penOverlay.width  = canvasR.width;
  penOverlay.height = canvasR.height;
  const c = penOverlayCtx;
  c.clearRect(0, 0, penOverlay.width, penOverlay.height);
  if (!state.penPath || state.penPath.points.length === 0) return;
  const pts = state.penPath.points;
  // Path
  c.lineWidth = 1.5;
  c.strokeStyle = 'rgba(20, 115, 230, 0.9)';
  c.beginPath();
  pts.forEach((p, i) => i === 0 ? c.moveTo(p.x * z, p.y * z) : c.lineTo(p.x * z, p.y * z));
  if (state.penPath.fill) c.closePath();
  c.stroke();
  // Anchors
  for (const p of pts) {
    c.fillStyle = '#fff';
    c.strokeStyle = '#1473e6';
    c.lineWidth = 1;
    c.beginPath();
    c.rect(p.x * z - 3, p.y * z - 3, 6, 6);
    c.fill(); c.stroke();
  }
}
function commitPenPath() {
  if (!state.penPath || state.penPath.points.length < 2) return false;
  const active = getActiveImage();
  if (!active || active.locked) { state.penPath = null; drawPenPath(); updatePenButtons(); return true; }
  pushHistory('Pen path');
  paintWithSelection(active, (ctx) => {
    ctx.save();
    ctx.lineCap = 'round'; ctx.lineJoin = 'round';
    ctx.lineWidth = state.penPath.width;
    ctx.strokeStyle = $('brush-color').value;
    ctx.fillStyle   = $('brush-color').value;
    ctx.beginPath();
    state.penPath.points.forEach((p, i) => i === 0 ? ctx.moveTo(p.x, p.y) : ctx.lineTo(p.x, p.y));
    if (state.penPath.fill) { ctx.closePath(); ctx.fill(); }
    ctx.stroke();
    ctx.restore();
  });
  state.penPath = null;
  drawPenPath();
  updatePenButtons();
  r();
  return true;
}
function cancelPenPath() {
  if (!state.penPath) return false;
  state.penPath = null;
  drawPenPath();
  updatePenButtons();
  return true;
}
window.__commitPenPath = commitPenPath;
window.__cancelPenPath = cancelPenPath;

penCommitBtn?.addEventListener('click', commitPenPath);
penCancelBtn?.addEventListener('click', cancelPenPath);
penFill?.addEventListener('change', () => { if (state.penPath) { state.penPath.fill = penFill.checked; drawPenPath(); } });
penWidth?.addEventListener('input', () => { if (state.penPath) state.penPath.width = parseFloat(penWidth.value); });

canvas.addEventListener('pointerdown', (e) => {
  if (state.activeTool !== 'pen' || !state.docW) return;
  const p = canvasCoords(e);
  ensurePenPath();
  state.penPath.points.push({ x: Math.round(p.x), y: Math.round(p.y) });
  drawPenPath();
  updatePenButtons();
});

// Path Selection: drag anchors of the active pen path.
state.pathDrag = null;
canvas.addEventListener('pointerdown', (e) => {
  if (state.activeTool !== 'path-select' || !state.docW || !state.penPath) return;
  const p = canvasCoords(e);
  const HIT = 10;  // canvas px
  const idx = state.penPath.points.findIndex(pt => Math.hypot(pt.x - p.x, pt.y - p.y) < HIT);
  if (idx < 0) return;
  state.pathDrag = { idx };
  canvas.setPointerCapture(e.pointerId);
});
canvas.addEventListener('pointermove', (e) => {
  if (!state.pathDrag) return;
  const p = canvasCoords(e);
  state.penPath.points[state.pathDrag.idx] = { x: Math.round(p.x), y: Math.round(p.y) };
  drawPenPath();
});
['pointerup', 'pointercancel'].forEach(ev =>
  canvas.addEventListener(ev, () => { if (state.pathDrag) state.pathDrag = null; })
);

// Refresh notes/slices/pen overlay position on zoom/scroll/resize.
const _origRefreshOverlays = window.__refreshOverlays;
window.__refreshOverlays = function() {
  if (typeof _origRefreshOverlays === 'function') _origRefreshOverlays();
  drawSlices(); renderNotes(); drawPenPath();
};

// ============ Filter brushes (Blur/Sharpen + Dodge/Burn/Sponge) ============
// Each brush filters pixels within a circular radius around the cursor on every
// pointermove. Falloff is linear from cursor center to brush edge.

state.blurMode = 'blur';
state.dodgeMode = 'dodge';
state.filterBrushDrag = null;  // { layer, mode, radius, strength, snap?, last: {x,y} }

const blurSize = $('blur-size'), blurSizeVal = $('blur-size-val');
const blurStrength = $('blur-strength'), blurStrengthVal = $('blur-strength-val');
const dodgeSize = $('dodge-size'), dodgeSizeVal = $('dodge-size-val');
const dodgeStrength = $('dodge-strength'), dodgeStrengthVal = $('dodge-strength-val');

blurSize?.addEventListener('input', () => { blurSizeVal.textContent = blurSize.value; });
blurStrength?.addEventListener('input', () => { blurStrengthVal.textContent = blurStrength.value; });
dodgeSize?.addEventListener('input', () => { dodgeSizeVal.textContent = dodgeSize.value; });
dodgeStrength?.addEventListener('input', () => { dodgeStrengthVal.textContent = dodgeStrength.value; });

document.querySelectorAll('.blur-mode-btn').forEach(btn => {
  btn.addEventListener('click', () => {
    state.blurMode = btn.dataset.blurMode;
    document.querySelectorAll('.blur-mode-btn').forEach(b => b.classList.toggle('active', b === btn));
  });
});
document.querySelectorAll('.dodge-mode-btn').forEach(btn => {
  btn.addEventListener('click', () => {
    state.dodgeMode = btn.dataset.dodgeMode;
    document.querySelectorAll('.dodge-mode-btn').forEach(b => b.classList.toggle('active', b === btn));
  });
});

// --- pixel filters: each takes (data: Uint8ClampedArray, w, h) and mutates in place ---
function _box3Blur(data, w, h) {
  const src = new Uint8ClampedArray(data);
  for (let y = 1; y < h - 1; y++) {
    for (let x = 1; x < w - 1; x++) {
      let r = 0, g = 0, b = 0;
      for (let dy = -1; dy <= 1; dy++) {
        for (let dx = -1; dx <= 1; dx++) {
          const j = ((y + dy) * w + (x + dx)) * 4;
          r += src[j]; g += src[j+1]; b += src[j+2];
        }
      }
      const i = (y * w + x) * 4;
      data[i] = r / 9; data[i+1] = g / 9; data[i+2] = b / 9;
    }
  }
}
function _sharpen3(data, w, h) {
  const src = new Uint8ClampedArray(data);
  for (let y = 1; y < h - 1; y++) {
    for (let x = 1; x < w - 1; x++) {
      const i = (y * w + x) * 4;
      const u = ((y-1) * w + x) * 4, d = ((y+1) * w + x) * 4;
      const l = (y * w + (x-1)) * 4, rr = (y * w + (x+1)) * 4;
      data[i]   = 5 * src[i]   - src[u]   - src[d]   - src[l]   - src[rr];
      data[i+1] = 5 * src[i+1] - src[u+1] - src[d+1] - src[l+1] - src[rr+1];
      data[i+2] = 5 * src[i+2] - src[u+2] - src[d+2] - src[l+2] - src[rr+2];
    }
  }
}
function _dodge(data) {
  for (let i = 0; i < data.length; i += 4) {
    data[i]   = Math.min(255, data[i]   + 40);
    data[i+1] = Math.min(255, data[i+1] + 40);
    data[i+2] = Math.min(255, data[i+2] + 40);
  }
}
function _burn(data) {
  for (let i = 0; i < data.length; i += 4) {
    data[i]   = Math.max(0, data[i]   - 40);
    data[i+1] = Math.max(0, data[i+1] - 40);
    data[i+2] = Math.max(0, data[i+2] - 40);
  }
}
function _sponge(data) {
  // Pull color halfway toward grayscale (Rec. 601 luminance).
  for (let i = 0; i < data.length; i += 4) {
    const gray = 0.299 * data[i] + 0.587 * data[i+1] + 0.114 * data[i+2];
    data[i]   = (data[i]   + gray) * 0.5;
    data[i+1] = (data[i+1] + gray) * 0.5;
    data[i+2] = (data[i+2] + gray) * 0.5;
  }
}

const FILTER_FNS = {
  blur:   _box3Blur,
  sharpen: _sharpen3,
  dodge:  _dodge,
  burn:   _burn,
  sponge: _sponge,
};

// Apply a single brush dab: filter within a circular radius around (cx, cy), then blend with falloff.
function applyFilterDab(layer, cx, cy, radius, strength, mode) {
  const fn = FILTER_FNS[mode]; if (!fn) return;
  const w = layer.canvas.width, h = layer.canvas.height;
  // Inflate the ROI by 1px so 3x3 kernels (blur/sharpen) have neighbors at edges.
  const r = Math.ceil(radius) + 2;
  const x0 = Math.max(0, Math.floor(cx) - r);
  const y0 = Math.max(0, Math.floor(cy) - r);
  const x1 = Math.min(w, Math.floor(cx) + r + 1);
  const y1 = Math.min(h, Math.floor(cy) + r + 1);
  const rw = x1 - x0, rh = y1 - y0;
  if (rw <= 0 || rh <= 0) return;
  const ctx = layer.canvas.getContext('2d');
  const orig = ctx.getImageData(x0, y0, rw, rh);
  const filtered = new Uint8ClampedArray(orig.data);
  fn(filtered, rw, rh);
  // Blend filtered → orig with circular falloff weighted by stroke strength.
  const out = orig.data;
  for (let py = 0; py < rh; py++) {
    const ay = (py + y0) - cy;
    for (let px = 0; px < rw; px++) {
      const ax = (px + x0) - cx;
      const dist = Math.hypot(ax, ay);
      if (dist > radius) continue;
      // Smooth-ish falloff: cosine ramp
      const t = (1 + Math.cos(Math.PI * dist / radius)) * 0.5;
      const a = t * strength;
      const inv = 1 - a;
      const i = (py * rw + px) * 4;
      out[i]   = out[i]   * inv + filtered[i]   * a;
      out[i+1] = out[i+1] * inv + filtered[i+1] * a;
      out[i+2] = out[i+2] * inv + filtered[i+2] * a;
    }
  }
  ctx.putImageData(orig, x0, y0);
}

// Stroke between (x0,y0) and (x1,y1) — apply dabs along the line at radius/4 spacing.
function applyFilterStroke(layer, x0, y0, x1, y1, radius, strength, mode) {
  const dist = Math.hypot(x1 - x0, y1 - y0);
  const step = Math.max(1, radius * 0.25);
  const n = Math.max(1, Math.ceil(dist / step));
  for (let i = 1; i <= n; i++) {
    const t = i / n;
    applyFilterDab(layer, x0 + (x1 - x0) * t, y0 + (y1 - y0) * t, radius, strength, mode);
  }
}

function _filterBrushDown(e, toolName) {
  if (state.activeTool !== toolName || !state.docW) return;
  const active = getActiveImage();
  if (!active || active.locked) return;
  const p = canvasCoords(e);
  const isBlur = toolName === 'blur';
  const radius = parseFloat((isBlur ? blurSize : dodgeSize).value);
  const strength = parseFloat((isBlur ? blurStrength : dodgeStrength).value) / 100;
  const mode = isBlur ? state.blurMode : state.dodgeMode;
  pushHistory({ blur: 'Blur', sharpen: 'Sharpen', dodge: 'Dodge', burn: 'Burn', sponge: 'Sponge' }[mode] || 'Filter brush');
  // For selection support: snapshot now, restore-outside-mask at pointerup.
  let snap = null;
  if (state.selection) {
    snap = makeBlankCanvas(active.canvas.width, active.canvas.height);
    snap.getContext('2d').drawImage(active.canvas, 0, 0);
  }
  state.filterBrushDrag = { layer: active, mode, radius, strength, snap, last: p };
  applyFilterDab(active, p.x, p.y, radius, strength, mode);
  render({ skipPanel: true });
  canvas.setPointerCapture(e.pointerId);
}

canvas.addEventListener('pointerdown', (e) => _filterBrushDown(e, 'blur'));
canvas.addEventListener('pointerdown', (e) => _filterBrushDown(e, 'dodge'));

canvas.addEventListener('pointermove', (e) => {
  if (!state.filterBrushDrag) return;
  const p = canvasCoords(e);
  const { layer, mode, radius, strength, last } = state.filterBrushDrag;
  applyFilterStroke(layer, last.x, last.y, p.x, p.y, radius, strength, mode);
  state.filterBrushDrag.last = p;
  render({ skipPanel: true });
});

['pointerup', 'pointercancel'].forEach(ev =>
  canvas.addEventListener(ev, () => {
    if (!state.filterBrushDrag) return;
    const { layer, snap } = state.filterBrushDrag;
    state.filterBrushDrag = null;
    if (snap) clipLayerToSelectionFromSnap(layer, snap);
    r();
  })
);

// ============ Shape tool (Line / Rect / Ellipse) ============
state.shapeMode = 'line';
state.shapeFillEnabled = false;
state.shapeDrag = null;  // { layer, snap, x0, y0, x1, y1 }

const shapeWidth = $('shape-width');
const shapeWidthVal = $('shape-width-val');
const shapeFillCheckbox = $('shape-fill');

shapeWidth?.addEventListener('input', () => { shapeWidthVal.textContent = shapeWidth.value; });
shapeFillCheckbox?.addEventListener('change', () => { state.shapeFillEnabled = shapeFillCheckbox.checked; });

document.querySelectorAll('.shape-mode-btn').forEach(btn => {
  btn.addEventListener('click', () => {
    state.shapeMode = btn.dataset.shapeMode;
    document.querySelectorAll('.shape-mode-btn').forEach(b => b.classList.toggle('active', b === btn));
  });
});

function drawShapeOnContext(c, mode, x0, y0, x1, y1, color, width, fill, shiftKey) {
  // Shift constrains: square / circle / 45°.
  if (shiftKey) {
    if (mode === 'line') {
      const dx = x1 - x0, dy = y1 - y0;
      const ang = Math.round(Math.atan2(dy, dx) / (Math.PI / 4)) * (Math.PI / 4);
      const len = Math.hypot(dx, dy);
      x1 = x0 + Math.cos(ang) * len;
      y1 = y0 + Math.sin(ang) * len;
    } else {
      const side = Math.max(Math.abs(x1 - x0), Math.abs(y1 - y0));
      x1 = x0 + Math.sign(x1 - x0 || 1) * side;
      y1 = y0 + Math.sign(y1 - y0 || 1) * side;
    }
  }
  c.save();
  c.lineCap = 'round';
  c.lineJoin = 'round';
  c.lineWidth = width;
  c.strokeStyle = color;
  c.fillStyle = color;
  if (mode === 'line') {
    c.beginPath();
    c.moveTo(x0, y0); c.lineTo(x1, y1);
    c.stroke();
  } else if (mode === 'rect') {
    const rx = Math.min(x0, x1), ry = Math.min(y0, y1);
    const rw = Math.abs(x1 - x0), rh = Math.abs(y1 - y0);
    if (fill) c.fillRect(rx, ry, rw, rh);
    c.strokeRect(rx, ry, rw, rh);
  } else if (mode === 'ellipse') {
    const cx = (x0 + x1) / 2, cy = (y0 + y1) / 2;
    const rx = Math.abs(x1 - x0) / 2, ry = Math.abs(y1 - y0) / 2;
    c.beginPath();
    c.ellipse(cx, cy, rx, ry, 0, 0, Math.PI * 2);
    if (fill) c.fill();
    c.stroke();
  }
  c.restore();
}

canvas.addEventListener('pointerdown', (e) => {
  if (state.activeTool !== 'shape' || !state.docW) return;
  const active = getActiveImage();
  if (!active) {
    if (toolHintEl) toolHintEl.textContent = 'Shape — select an image layer first.';
    return;
  }
  if (active.locked) return;
  const p = canvasCoords(e);
  // Snapshot the layer canvas so we can restore on each preview redraw.
  const snap = makeBlankCanvas(active.canvas.width, active.canvas.height);
  snap.getContext('2d').drawImage(active.canvas, 0, 0);
  state.shapeDrag = { layer: active, snap, x0: p.x, y0: p.y, x1: p.x, y1: p.y, shift: e.shiftKey };
  canvas.setPointerCapture(e.pointerId);
});

canvas.addEventListener('pointermove', (e) => {
  if (!state.shapeDrag) return;
  const p = canvasCoords(e);
  state.shapeDrag.x1 = p.x; state.shapeDrag.y1 = p.y;
  state.shapeDrag.shift = e.shiftKey;
  // Restore from snapshot, draw current shape preview (clipped to selection if any).
  const { layer, snap, x0, y0, x1, y1, shift } = state.shapeDrag;
  const c = layer.canvas.getContext('2d');
  c.clearRect(0, 0, layer.canvas.width, layer.canvas.height);
  c.drawImage(snap, 0, 0);
  const color = $('brush-color').value;
  const w = parseFloat(shapeWidth.value);
  paintWithSelection(layer, (ctx) => {
    drawShapeOnContext(ctx, state.shapeMode, x0, y0, x1, y1, color, w, state.shapeFillEnabled, shift);
  });
  render({ skipPanel: true });
});

['pointerup', 'pointercancel'].forEach(ev =>
  canvas.addEventListener(ev, () => {
    if (!state.shapeDrag) return;
    const { x0, y0, x1, y1 } = state.shapeDrag;
    state.shapeDrag = null;
    // Skip history if the drag didn't actually move (zero-length click).
    if (Math.abs(x1 - x0) < 1 && Math.abs(y1 - y0) < 1) { render(); return; }
    pushHistory(`Shape: ${state.shapeMode}`);
    r();
  })
);

// ============ Gradient (paintMode === 'gradient' inside Brush/Eraser tool) ============
state.gradientDrag = null;  // { layer, snap, x0, y0, x1, y1 }

function drawLinearGradient(c, w, h, x0, y0, x1, y1, fgColor, bgColor) {
  // If start == end, just fill with FG.
  if (x0 === x1 && y0 === y1) { c.fillStyle = fgColor; c.fillRect(0, 0, w, h); return; }
  const grad = c.createLinearGradient(x0, y0, x1, y1);
  grad.addColorStop(0, fgColor);
  grad.addColorStop(1, bgColor);
  c.fillStyle = grad;
  c.fillRect(0, 0, w, h);
}

canvas.addEventListener('pointerdown', (e) => {
  if (state.activeTool !== 'erase' || state.paintMode !== 'gradient' || !state.docW) return;
  const active = getActiveImage();
  if (!active) { eraseHint.textContent = 'Select an image layer to draw a gradient.'; return; }
  if (active.locked) { eraseHint.textContent = 'Layer is locked.'; return; }
  const p = canvasCoords(e);
  const snap = makeBlankCanvas(active.canvas.width, active.canvas.height);
  snap.getContext('2d').drawImage(active.canvas, 0, 0);
  state.gradientDrag = { layer: active, snap, x0: p.x, y0: p.y, x1: p.x, y1: p.y };
  canvas.setPointerCapture(e.pointerId);
});

canvas.addEventListener('pointermove', (e) => {
  if (!state.gradientDrag) return;
  const p = canvasCoords(e);
  state.gradientDrag.x1 = p.x; state.gradientDrag.y1 = p.y;
  const { layer, snap, x0, y0, x1, y1 } = state.gradientDrag;
  const c = layer.canvas.getContext('2d');
  c.clearRect(0, 0, layer.canvas.width, layer.canvas.height);
  c.drawImage(snap, 0, 0);
  const fgColor = $('fg-swatch')?.value || $('brush-color').value;
  const bgColor = $('bg-swatch')?.value || '#ffffff';
  paintWithSelection(layer, (ctx) => {
    drawLinearGradient(ctx, layer.canvas.width, layer.canvas.height, x0, y0, x1, y1, fgColor, bgColor);
  });
  render({ skipPanel: true });
});

['pointerup', 'pointercancel'].forEach(ev =>
  canvas.addEventListener(ev, () => {
    if (!state.gradientDrag) return;
    state.gradientDrag = null;
    pushHistory('Gradient');
    r();
  })
);

// ============ Move tool ============
// Drags every selected layer (Shift/Cmd-click in the Layers panel to multi-
// select). Image layers shift their canvas pixels; text layers shift their
// (x, y). Content pushed past the canvas edge is clipped — Photoshop's
// fixed-canvas behavior.
state.moveDrag = null; // { startX, startY, dx, dy, layerIds: [...] }
canvas.addEventListener('pointerdown', (e) => {
  if (state.activeTool !== 'move' || !state.docW) return;
  // Move every selected layer (skip fills — they fill the whole doc; skip locked layers).
  const moving = state.layers
    .filter(l => state.selectedLayerIds.includes(l.id) && l.type !== 'fill' && !l.locked)
    .map(l => l.id);
  if (!moving.length) return;
  const p = canvasCoords(e);
  state.moveDrag = { startX: p.x, startY: p.y, dx: 0, dy: 0, layerIds: moving };
  document.body.classList.add('moving');
  canvas.setPointerCapture(e.pointerId);
});
canvas.addEventListener('pointermove', (e) => {
  if (!state.moveDrag) return;
  const p = canvasCoords(e);
  // Snap the cursor's current position to nearby guides so the user's grabbed point
  // lands on the guide (intuitive: "drag to align" works for any point on the layer).
  const snappedX = snapToGuide(p.x, 'v');
  const snappedY = snapToGuide(p.y, 'h');
  state.moveDrag.dx = Math.round(snappedX - state.moveDrag.startX);
  state.moveDrag.dy = Math.round(snappedY - state.moveDrag.startY);
  render({ skipPanel: true });
});
['pointerup', 'pointercancel'].forEach(ev =>
  canvas.addEventListener(ev, () => {
    if (!state.moveDrag) return;
    const { dx, dy, layerIds } = state.moveDrag;
    state.moveDrag = null;
    document.body.classList.remove('moving');
    if (dx === 0 && dy === 0) { render(); return; }
    pushHistory(layerIds.length > 1 ? `Move ${layerIds.length} layers` : 'Move');
    for (const id of layerIds) {
      const layer = state.layers.find(l => l.id === id);
      if (!layer) continue;
      if (layer.type === 'image') {
        const nc = makeBlankCanvas(layer.canvas.width, layer.canvas.height);
        nc.getContext('2d').drawImage(layer.canvas, dx, dy);
        layer.canvas = nc;
      } else if (layer.type === 'text') {
        layer.x = (layer.x || 0) + dx;
        layer.y = (layer.y || 0) + dy;
      }
    }
    r();
  })
);

// ============ Filters ============
function applyImageFilter(name, fn) {
  const active = getActiveImage();
  if (!active) return;
  pushHistory(name);
  const w = active.canvas.width, h = active.canvas.height;
  const out = makeBlankCanvas(w, h);
  fn(active.canvas, out);
  active.canvas = out;
  r();
}

function filterCanvasNative(srcCanvas, dstCanvas, cssFilter) {
  const c = dstCanvas.getContext('2d');
  c.filter = cssFilter;
  c.drawImage(srcCanvas, 0, 0);
}

// 3x3 sharpen convolution — manual because Canvas2D filter has no sharpen.
function filterCanvasSharpen(srcCanvas, dstCanvas) {
  const w = srcCanvas.width, h = srcCanvas.height;
  const sctx = srcCanvas.getContext('2d');
  const src = sctx.getImageData(0, 0, w, h);
  const out = sctx.createImageData(w, h);
  const s = src.data, d = out.data;
  // Kernel:  0 -1  0 / -1 5 -1 / 0 -1 0
  for (let y = 1; y < h - 1; y++) {
    for (let x = 1; x < w - 1; x++) {
      const i = (y * w + x) * 4;
      for (let ch = 0; ch < 3; ch++) {
        const v = 5 * s[i + ch]
                - s[i - 4 + ch] - s[i + 4 + ch]
                - s[i - w * 4 + ch] - s[i + w * 4 + ch];
        d[i + ch] = Math.max(0, Math.min(255, v));
      }
      d[i + 3] = s[i + 3];
    }
  }
  // Copy 1-pixel border untouched
  for (let x = 0; x < w; x++) {
    for (let ch = 0; ch < 4; ch++) {
      d[(0 * w + x) * 4 + ch] = s[(0 * w + x) * 4 + ch];
      d[((h - 1) * w + x) * 4 + ch] = s[((h - 1) * w + x) * 4 + ch];
    }
  }
  for (let y = 0; y < h; y++) {
    for (let ch = 0; ch < 4; ch++) {
      d[(y * w) * 4 + ch] = s[(y * w) * 4 + ch];
      d[(y * w + w - 1) * 4 + ch] = s[(y * w + w - 1) * 4 + ch];
    }
  }
  dstCanvas.getContext('2d').putImageData(out, 0, 0);
}

document.querySelectorAll('.filter-btn').forEach(btn => {
  btn.addEventListener('click', () => {
    const f = btn.dataset.filter;
    if (f === 'blur')    applyImageFilter('Blur',    (s, d) => filterCanvasNative(s, d, 'blur(2px)'));
    if (f === 'sepia')   applyImageFilter('Sepia',   (s, d) => filterCanvasNative(s, d, 'sepia(1)'));
    if (f === 'invert')  applyImageFilter('Invert',  (s, d) => filterCanvasNative(s, d, 'invert(1)'));
    if (f === 'sharpen') applyImageFilter('Sharpen', filterCanvasSharpen);
  });
});

function pickColorAt(x, y) {
  const xi = Math.floor(x), yi = Math.floor(y);
  if (xi < 0 || yi < 0 || xi >= canvas.width || yi >= canvas.height) return;
  const data = ctx.getImageData(xi, yi, 1, 1).data;
  const hex = '#' + [data[0], data[1], data[2]].map(v => v.toString(16).padStart(2, '0')).join('');
  brushColor.value = hex;
  brushColorHex.textContent = hex.toUpperCase();
  document.querySelector('.mode-btn[data-mode="brush"]').click();
}

// ===== Picker loupe =====
const pickerLoupe = $('picker-loupe');
const loupeCanvas = $('picker-loupe-canvas');
const loupeCtx = loupeCanvas.getContext('2d');
const pickerSwatch = document.querySelector('.picker-swatch');
const pickerHexEl = document.querySelector('.picker-hex');
const LOUPE_RADIUS = 6;
const LOUPE_DISPLAY = 140;
const LOUPE_OFFSET = 24;

function hidePickerLoupe() { pickerLoupe.classList.add('hidden'); }

function showPickerLoupeAt(clientX, clientY, imgX, imgY) {
  if (!state.docW) return;
  pickerLoupe.classList.remove('hidden');

  const wrapRect = canvasWrap.getBoundingClientRect();
  const wrapW = canvasWrap.clientWidth;
  const wrapH = canvasWrap.clientHeight;
  const loupeWidth = 144;
  const loupeHeight = 180;
  let posX = clientX - wrapRect.left + canvasWrap.scrollLeft + LOUPE_OFFSET;
  let posY = clientY - wrapRect.top  + canvasWrap.scrollTop  + LOUPE_OFFSET;
  if (clientX - wrapRect.left + LOUPE_OFFSET + loupeWidth > wrapW) {
    posX = clientX - wrapRect.left + canvasWrap.scrollLeft - loupeWidth - LOUPE_OFFSET;
  }
  if (clientY - wrapRect.top + LOUPE_OFFSET + loupeHeight > wrapH) {
    posY = clientY - wrapRect.top + canvasWrap.scrollTop - loupeHeight - LOUPE_OFFSET;
  }
  pickerLoupe.style.left = posX + 'px';
  pickerLoupe.style.top  = posY + 'px';

  const sx = Math.floor(imgX) - LOUPE_RADIUS;
  const sy = Math.floor(imgY) - LOUPE_RADIUS;
  const sw = LOUPE_RADIUS * 2 + 1;
  const sh = LOUPE_RADIUS * 2 + 1;
  loupeCtx.imageSmoothingEnabled = false;
  loupeCtx.fillStyle = '#1a1a1f';
  loupeCtx.fillRect(0, 0, LOUPE_DISPLAY, LOUPE_DISPLAY);
  loupeCtx.drawImage(canvas, sx, sy, sw, sh, 0, 0, LOUPE_DISPLAY, LOUPE_DISPLAY);

  const pixelSize = LOUPE_DISPLAY / sw;
  const cx = (LOUPE_DISPLAY - pixelSize) / 2;
  loupeCtx.lineWidth = 1;
  loupeCtx.strokeStyle = '#000';
  loupeCtx.strokeRect(cx - 0.5, cx - 0.5, pixelSize + 1, pixelSize + 1);
  loupeCtx.strokeStyle = '#fff';
  loupeCtx.strokeRect(cx + 0.5, cx + 0.5, pixelSize - 1, pixelSize - 1);

  const xi = Math.floor(imgX), yi = Math.floor(imgY);
  if (xi >= 0 && yi >= 0 && xi < canvas.width && yi < canvas.height) {
    const data = ctx.getImageData(xi, yi, 1, 1).data;
    const hex = '#' + [data[0], data[1], data[2]]
      .map(v => v.toString(16).padStart(2, '0')).join('');
    const upper = hex.toUpperCase();
    pickerSwatch.style.background = hex;
    pickerHexEl.textContent = upper;
    brushColor.value = hex;
    brushColorHex.textContent = upper;
  }
}

function fillAll(layer) {
  pushHistory('Fill');
  paintWithSelection(layer, (c) => {
    c.save();
    c.globalCompositeOperation = 'source-over';
    c.globalAlpha = brushOpacity.value / 100;
    c.fillStyle = brushColor.value;
    c.fillRect(0, 0, layer.canvas.width, layer.canvas.height);
    c.restore();
  });
  r();
}

function magicEraseAt(layer, x, y) {
  const w = layer.canvas.width, h = layer.canvas.height;
  const xi = Math.floor(x), yi = Math.floor(y);
  if (xi < 0 || yi < 0 || xi >= w || yi >= h) return;
  pushHistory('Magic erase');
  // ImageData ops bypass canvas clip(), so we always do snapshot+composite for selection.
  let snap = null;
  if (state.selection) {
    snap = makeBlankCanvas(w, h);
    snap.getContext('2d').drawImage(layer.canvas, 0, 0);
  }
  const lctx = layer.canvas.getContext('2d');
  const imgData = lctx.getImageData(0, 0, w, h);
  const data = imgData.data;
  const startIdx = (yi * w + xi) * 4;
  const r0 = data[startIdx], g0 = data[startIdx + 1], b0 = data[startIdx + 2];
  const tol = parseInt(magicTol.value);
  const visited = new Uint8Array(w * h);
  const stack = [yi * w + xi];
  while (stack.length) {
    const idx = stack.pop();
    if (visited[idx]) continue;
    visited[idx] = 1;
    const di = idx * 4;
    if (Math.abs(data[di] - r0)     > tol) continue;
    if (Math.abs(data[di + 1] - g0) > tol) continue;
    if (Math.abs(data[di + 2] - b0) > tol) continue;
    data[di + 3] = 0;
    const px = idx % w;
    const py = (idx - px) / w;
    if (px > 0)       stack.push(idx - 1);
    if (px < w - 1)   stack.push(idx + 1);
    if (py > 0)       stack.push(idx - w);
    if (py < h - 1)   stack.push(idx + w);
  }
  lctx.putImageData(imgData, 0, 0);
  if (snap) clipLayerToSelectionFromSnap(layer, snap);
  r();
}

// ============ Layers panel ============
const layersList = $('layers-list');
const layerControls = $('layer-controls');
const layerOpacity = $('layer-opacity');
const layerOpacityVal = $('layer-opacity-val');
const layerFillRow = $('layer-fill-row');
const layerFillColor = $('layer-fill-color');

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, c => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
  }[c]));
}

function layerIcon(type) {
  return type === 'image' ? '▣' : type === 'fill' ? '■' : 'T';
}

function updateLayersPanel() {
  if (!layersList) return;
  layersList.innerHTML = '';
  for (let i = state.layers.length - 1; i >= 0; i--) {
    const layer = state.layers[i];
    const isActive = layer.id === state.activeLayerId;
    const isSelected = state.selectedLayerIds.includes(layer.id);
    const item = document.createElement('div');
    item.className = 'layer-item' + (isActive ? ' active' : '') + (isSelected && !isActive ? ' selected' : '') + (layer.locked ? ' locked' : '');
    item.dataset.id = layer.id;
    item.innerHTML = `
      <button class="layer-vis" title="Toggle visibility">${layer.visible ? '◉' : '○'}</button>
      <button class="layer-lock" title="${layer.locked ? 'Unlock layer' : 'Lock layer (prevents move, paint, delete)'}">${layer.locked ? '🔒' : '🔓'}</button>
      <span class="layer-icon">${layerIcon(layer.type)}</span>
      <span class="layer-name" title="Double-click to rename">${escapeHtml(layer.name)}</span>
    `;
    item.addEventListener('click', (e) => {
      if (e.target.classList.contains('layer-vis')) {
        layer.visible = !layer.visible;
        r();
      } else if (e.target.classList.contains('layer-lock')) {
        layer.locked = !layer.locked;
        updateLayersPanel();
      } else {
        setActiveLayer(layer.id, {
          additive: e.metaKey || e.ctrlKey,
          range:    e.shiftKey,
        });
      }
    });
    // Double-click name → inline rename
    item.querySelector('.layer-name').addEventListener('dblclick', (e) => {
      e.stopPropagation();
      const nameEl = e.currentTarget;
      const input = document.createElement('input');
      input.className = 'layer-name-input';
      input.type = 'text';
      input.value = layer.name;
      nameEl.replaceWith(input);
      input.focus(); input.select();
      const commit = () => {
        const newName = input.value.trim() || layer.name;
        if (newName !== layer.name) {
          pushHistory('Rename layer');
          layer.name = newName;
        }
        updateLayersPanel();
      };
      input.addEventListener('blur', commit);
      input.addEventListener('keydown', (ev) => {
        if (ev.key === 'Enter')  { ev.preventDefault(); commit(); }
        if (ev.key === 'Escape') { ev.preventDefault(); updateLayersPanel(); }
      });
    });
    layersList.appendChild(item);
  }
  updateLayerControls();
}

function updateLayerControls() {
  const active = getActive();
  if (!active) {
    layerControls.classList.add('hidden');
    return;
  }
  layerControls.classList.remove('hidden');
  layerOpacity.value = Math.round(active.opacity * 100);
  layerOpacityVal.textContent = layerOpacity.value;
  layerFillRow.classList.toggle('hidden', active.type !== 'fill');
  if (active.type === 'fill') layerFillColor.value = active.color;
  $('layer-up').disabled = findLayerIdx(active.id) === state.layers.length - 1;
  $('layer-down').disabled = findLayerIdx(active.id) === 0;
  $('layer-delete').disabled = state.layers.length <= 1;
}

function setActiveLayer(id, opts = {}) {
  // opts.additive (Cmd/Ctrl click) — toggle id in selection
  // opts.range    (Shift click)    — select inclusive range from prev active → id
  if (opts.range && state.activeLayerId && state.activeLayerId !== id) {
    const a = findLayerIdx(state.activeLayerId), b = findLayerIdx(id);
    if (a !== -1 && b !== -1) {
      const lo = Math.min(a, b), hi = Math.max(a, b);
      state.selectedLayerIds = state.layers.slice(lo, hi + 1).map(l => l.id);
    }
    state.activeLayerId = id;
  } else if (opts.additive) {
    if (state.selectedLayerIds.includes(id) && state.selectedLayerIds.length > 1) {
      state.selectedLayerIds = state.selectedLayerIds.filter(x => x !== id);
      if (state.activeLayerId === id) state.activeLayerId = state.selectedLayerIds[0];
    } else if (!state.selectedLayerIds.includes(id)) {
      state.selectedLayerIds.push(id);
      state.activeLayerId = id;
    }
  } else {
    if (state.activeLayerId === id && state.selectedLayerIds.length === 1) return;
    state.activeLayerId = id;
    state.selectedLayerIds = [id];
  }
  state.textHistorySessionId = null;
  updateLayersPanel();
  syncTextInputsFromActive();
}

layerOpacity.addEventListener('input', () => {
  const active = getActive();
  if (!active) return;
  active.opacity = parseInt(layerOpacity.value) / 100;
  layerOpacityVal.textContent = layerOpacity.value;
  r();
});

layerFillColor.addEventListener('input', () => {
  const active = getActive();
  if (!active || active.type !== 'fill') return;
  active.color = layerFillColor.value;
  r();
});

$('layer-up').addEventListener('click', () => {
  pushHistory('Move layer up');
  moveLayer(state.activeLayerId, +1);
  r();
});
$('layer-down').addEventListener('click', () => {
  pushHistory('Move layer down');
  moveLayer(state.activeLayerId, -1);
  r();
});
$('layer-delete').addEventListener('click', () => {
  if (state.layers.length <= 1) return;
  const active = getActive();
  if (active && active.locked) return;  // unlock first
  pushHistory('Delete layer');
  removeLayer(state.activeLayerId);
  r();
});

$('add-fill-layer').addEventListener('click', () => {
  pushHistory('Add fill layer');
  const layer = createFillLayer('Fill', '#ffffff');
  state.layers.unshift(layer);  // bottom
  state.activeLayerId = layer.id;
  r();
});

function addTextLayerFromInputs() {
  pushHistory('Add text layer');
  const opts = readTextInputs();
  if (!opts.x) opts.x = Math.round(state.docW / 2 - opts.size * 2);
  if (!opts.y) opts.y = Math.round(state.docH / 2 - opts.size / 2);
  const layer = createTextLayer(layerLabelForText(opts.text), opts);
  addLayer(layer);
  syncTextInputsFromLayer(layer);
  r();
}
$('add-text-layer').addEventListener('click', addTextLayerFromInputs);
$('text-add').addEventListener('click', addTextLayerFromInputs);

$('add-image-layer').addEventListener('click', () => $('add-image-input').click());
$('add-image-input').addEventListener('change', async (e) => {
  const file = e.target.files[0];
  if (!file) return;
  try {
    const bitmap = await createImageBitmap(file);
    pushHistory('Add image layer');
    const layer = createImageLayer(file.name.replace(/\.[^/.]+$/, '') || 'Image', bitmap);
    addLayer(layer);
    r();
  } catch (err) {
    alert('Could not load image: ' + err.message);
  } finally {
    e.target.value = '';
  }
});

// ============ Text tool ============
const textContent = $('text-content');
const textFont = $('text-font');
const textSize = $('text-size');
const textWeight = $('text-weight');
const textColor = $('text-color');
const textColorHex = $('text-color-hex');
const textX = $('text-x');
const textY = $('text-y');

function readTextInputs() {
  return {
    text: textContent.value || 'Text',
    font: textFont.value,
    size: parseInt(textSize.value) || 64,
    weight: textWeight.value,
    color: textColor.value,
    x: parseInt(textX.value) || 0,
    y: parseInt(textY.value) || 0,
  };
}
function syncTextInputsFromLayer(layer) {
  textContent.value = layer.text;
  textFont.value = layer.font;
  textSize.value = layer.size;
  textWeight.value = layer.weight;
  textColor.value = layer.color;
  textColorHex.textContent = layer.color.toUpperCase();
  textX.value = layer.x;
  textY.value = layer.y;
}
function syncTextInputsFromActive() {
  const a = getActive();
  if (a && a.type === 'text') syncTextInputsFromLayer(a);
}
function layerLabelForText(text) {
  const t = String(text).trim().split('\n')[0];
  return 'Text: ' + (t.length > 20 ? t.slice(0, 20) + '…' : t || 'empty');
}

textColor.addEventListener('input', () => {
  textColorHex.textContent = textColor.value.toUpperCase();
});

// Live edit: changes to inputs while a text layer is selected update it in-place.
[textContent, textFont, textSize, textWeight, textColor, textX, textY].forEach(el => {
  el.addEventListener('input', () => {
    const a = getActive();
    if (!a || a.type !== 'text') return;
    // One history entry per "session" (= per active text layer selection).
    if (state.textHistorySessionId !== a.id) {
      pushHistory('Edit text');
      state.textHistorySessionId = a.id;
    }
    Object.assign(a, readTextInputs());
    a.name = layerLabelForText(a.text);
    r();
  });
});

// ============ Export ============
const formatSel = $('export-format');
const qualitySlider = $('export-quality');
const qualityVal = $('quality-val');
const qualityRow = $('quality-row');

function updateQualityVisibility() {
  qualityRow.style.display = formatSel.value === 'image/png' ? 'none' : 'block';
}
formatSel.addEventListener('change', updateQualityVisibility);
qualitySlider.addEventListener('input', () => { qualityVal.textContent = qualitySlider.value; });
updateQualityVisibility();

$('export-btn').addEventListener('click', () => {
  if (!state.docW) return;
  const format = formatSel.value;
  const quality = parseInt(qualitySlider.value) / 100;
  const off = makeBlankCanvas(state.docW, state.docH);
  compositeToCanvas(off, { background: format === 'image/jpeg' ? '#ffffff' : null });
  off.toBlob((blob) => {
    if (!blob) return;
    const ext = format === 'image/jpeg' ? 'jpg' : format === 'image/webp' ? 'webp' : 'png';
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `${state.fileName}.${ext}`;
    a.click();
    URL.revokeObjectURL(url);
  }, format, format === 'image/png' ? undefined : quality);
});

// ============ Drop image onto canvas → add as layer ============
stage.addEventListener('dragover', (e) => {
  if (!e.dataTransfer || !e.dataTransfer.types.includes('Files')) return;
  e.preventDefault();
  stage.classList.add('drop-target');
});
stage.addEventListener('dragleave', (e) => {
  // Only hide when leaving stage entirely (not when entering a child)
  if (e.relatedTarget && stage.contains(e.relatedTarget)) return;
  stage.classList.remove('drop-target');
});
stage.addEventListener('drop', async (e) => {
  e.preventDefault();
  stage.classList.remove('drop-target');
  const file = e.dataTransfer?.files?.[0];
  if (!file || !file.type.startsWith('image/')) return;
  try {
    const bitmap = await createImageBitmap(file);
    pushHistory('Add image layer');
    const layer = createImageLayer(file.name.replace(/\.[^/.]+$/, '') || 'Image', bitmap);
    addLayer(layer);
    state.selectedLayerIds = [layer.id];
    r();
  } catch (err) {
    alert('Could not add layer: ' + err.message);
  }
});

// ============ Save / restore project (.json) ============
async function saveProject() {
  if (!state.docW) return;
  const data = {
    version: 1,
    exportedAt: new Date().toISOString(),
    docW: state.docW, docH: state.docH,
    activeLayerId: state.activeLayerId,
    fileName: state.fileName || 'project',
    guides: { h: [...state.guides.h], v: [...state.guides.v] },
    layers: state.layers.map(l => {
      const base = { id: l.id, name: l.name, type: l.type, visible: l.visible, locked: !!l.locked, opacity: l.opacity };
      if (l.type === 'image') return { ...base, dataUrl: l.canvas.toDataURL('image/png') };
      if (l.type === 'fill')  return { ...base, color: l.color };
      if (l.type === 'text')  return {
        ...base, text: l.text, x: l.x, y: l.y,
        font: l.font, size: l.size, weight: l.weight, color: l.color,
      };
      return base;
    }),
  };
  const blob = new Blob([JSON.stringify(data)], { type: 'application/json' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = (data.fileName || 'project') + '.editor.json';
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}

function loadImageElement(dataUrl) {
  return new Promise((res, rej) => {
    const img = new Image();
    img.onload = () => res(img);
    img.onerror = () => rej(new Error('image decode failed'));
    img.src = dataUrl;
  });
}

async function loadProject(jsonText) {
  const data = JSON.parse(jsonText);
  if (!data || !Array.isArray(data.layers)) throw new Error('Not a valid project file');
  state.docW = data.docW; state.docH = data.docH;
  state.fileName = data.fileName || 'project';
  state.guides = data.guides && data.guides.h && data.guides.v
    ? { h: [...data.guides.h], v: [...data.guides.v] }
    : { h: [], v: [] };
  state.layers = [];
  state.history = [];
  let firstImage = null;
  for (const ld of data.layers) {
    let layer;
    if (ld.type === 'image') {
      const img = await loadImageElement(ld.dataUrl);
      const c = makeBlankCanvas(img.width, img.height);
      c.getContext('2d').drawImage(img, 0, 0);
      layer = { id: ld.id, name: ld.name, type: 'image', visible: ld.visible, locked: !!ld.locked, opacity: ld.opacity, canvas: c };
      if (!firstImage) firstImage = img;
    } else if (ld.type === 'fill') {
      layer = { id: ld.id, name: ld.name, type: 'fill', visible: ld.visible, locked: !!ld.locked, opacity: ld.opacity, color: ld.color };
    } else if (ld.type === 'text') {
      layer = {
        id: ld.id, name: ld.name, type: 'text', visible: ld.visible, locked: !!ld.locked, opacity: ld.opacity,
        text: ld.text, x: ld.x, y: ld.y,
        font: ld.font, size: ld.size, weight: ld.weight, color: ld.color,
      };
    } else continue;
    state.layers.push(layer);
  }
  state.activeLayerId = data.activeLayerId && state.layers.find(l => l.id === data.activeLayerId)
    ? data.activeLayerId
    : (state.layers[state.layers.length - 1]?.id || null);
  state.selectedLayerIds = state.activeLayerId ? [state.activeLayerId] : [];
  // Reset uses state.original — best-effort: the first image layer at load time.
  state.original = firstImage;
  state.zoom = null;
  dropzone.classList.add('hidden');
  stage.classList.remove('hidden');
  r();
  enableTools(true);
  updateUndoButton();
  renderHistoryPanel();
}

$('save-project-btn').addEventListener('click', saveProject);
$('open-project-btn').addEventListener('click', () => $('open-project-input').click());
$('open-project-input').addEventListener('change', async (e) => {
  const f = e.target.files[0];
  if (!f) return;
  try {
    const text = await f.text();
    await loadProject(text);
  } catch (err) {
    alert('Could not open project: ' + err.message);
  } finally {
    e.target.value = '';
  }
});
