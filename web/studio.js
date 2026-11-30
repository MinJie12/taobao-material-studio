const el = (id) => document.getElementById(id);
const [, , taskPart, kind, slot] = location.pathname.split('/');
const taskId = decodeURIComponent(taskPart);
const variant = kind === 'main_mobile' ? 'mobile' : 'pc';
const endpoint = '/api/tasks/' + encodeURIComponent(taskId) + '/main-design/' + kind + '/' + slot;
const fields = el('studioGeometry');
const geometry = ['left', 'top', 'width', 'height'];
const assetLabels = { main: '主图', detail: '详情图', sku: 'SKU 图', review: '待确认' };
const studio = { data: null, canvas: null, objects: new Map(), buttons: new Map(), history: [], index: -1, saved: '', busy: false };
const marquee = el('studioMarquee');
let fromTemplate = false;
let templateProject = null;
let selection = null;
let draggedLayer = null;

el('studioBack').href = '/?' + new URLSearchParams({ task: taskId, slot, variant });
el('studioTitle').textContent = '第 ' + slot + ' 张主图 · ' + (variant === 'mobile' ? '手机端' : '电脑端');

function media(file, revision) {
  const url = '/media/' + encodeURIComponent(taskId) + '/' + file.split('/').map(encodeURIComponent).join('/');
  return revision ? url + '?v=' + encodeURIComponent(revision) : url;
}

async function requestDesign(payload) {
  const options = payload ? {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload),
  } : {};
  const response = await fetch(endpoint, options);
  const result = await response.json();
  if (!response.ok || !result.ok) throw new Error(result.error || '读取成品失败');
  return result.data;
}

function status(message, error = false) {
  el('studioMessage').textContent = message;
  el('studioMessage').dataset.error = String(error);
}

function updateFile(data) {
  studio.data = data;
  el('studioProduct').textContent = data.title;
  const link = el('studioView');
  link.href = media(data.record.file, data.revision);
  link.classList.remove('hidden');
}

function layoutCanvas() {
  if (!studio.canvas) return;
  const { width, height } = studio.data.record.editor;
  const availableWidth = el('studioViewport').clientWidth - 32;
  const availableHeight = Math.max(250, innerHeight - el('studioViewport').getBoundingClientRect().top - 36);
  const zoom = Math.max(0.1, Math.min(1, availableWidth / width, availableHeight / height));
  studio.canvas.setZoom(zoom);
  studio.canvas.setDimensions({ width: Math.max(1, Math.floor(width * zoom)), height: Math.max(1, Math.floor(height * zoom)) });
  studio.canvas.getObjects().forEach((object) => object.setCoords());
  studio.canvas.calcOffset();
  studio.canvas.requestRenderAll();
  el('studioZoom').textContent = Math.round(zoom * 100) + '%';
  renderSelection();
}

function readGeometry(object) {
  return {
    left: Math.round(object.left),
    top: Math.round(object.top),
    width: Math.max(1, Math.round(object.width * object.scaleX)),
    height: Math.max(1, Math.round(object.height * object.scaleY)),
    opacity: Math.round(object.opacity * 100),
    asset: object.layerAsset || '',
    edits: object.layerEdits || [],
    visible: object.visible,
    ...(object.layerTextChange ? { text: object.layerTextChange } : {}),
  };
}

function setGeometry(object, values) {
  const asset = values.asset || '';
  const edits = values.edits || [];
  const imageKey = values.text ? JSON.stringify(values.text) : edits.length ? JSON.stringify([asset, edits]) : asset;
  if (object.layerImages && object.layerImageKey !== imageKey) object.setElement(object.layerImages.get(imageKey));
  object.set({
    left: values.left, top: values.top,
    scaleX: values.width / object.width, scaleY: values.height / object.height,
    opacity: (values.opacity ?? 100) / 100,
    visible: values.visible !== false,
    layerTextChange: values.text || null,
    layerAsset: asset,
    layerEdits: edits,
    layerImageKey: imageKey,
  });
  object.setCoords();
}

function snapshot() {
  const objects = studio.canvas.getObjects();
  return JSON.stringify({
    fromTemplate,
    additions: Object.fromEntries(objects.filter((object) => object.layerAddition)
      .map((object) => [object.layerId, object.layerAddition])),
    layers: Object.fromEntries(objects.filter((object) => object.selectable)
      .map((object) => [object.layerId, readGeometry(object)])),
    order: objects.map((object) => object.layerId),
  });
}

function setOrder(order) {
  const project = fromTemplate ? templateProject : studio.data.record.editor;
  studio.canvas.backgroundColor = 'rgb(' + project.background.join(',') + ')';
  const included = new Set(order);
  for (const object of studio.canvas.getObjects()) {
    if (!included.has(object.layerId)) {
      if (studio.canvas.getActiveObject() === object) studio.canvas.discardActiveObject();
      studio.canvas.remove(object);
    }
  }
  const existing = new Set(studio.canvas.getObjects());
  order.forEach((id, index) => {
    const object = studio.objects.get(id);
    if (!existing.has(object)) studio.canvas.add(object);
    studio.canvas.moveTo(object, index);
  });
  const list = el('studioLayersList');
  list.replaceChildren(...[...order].reverse().map((id) => studio.buttons.get(id).closest('.studio-layer-row')));
  el('studioEmptyLayers').classList.toggle('hidden', order.length > 0);
  studio.canvas.requestRenderAll();
}

function editLayer(object, focusTools = false) {
  if (studio.busy) return;
  clearSelection();
  if (!object.visible) {
    status('请先勾选显示这个图层');
    return;
  }
  studio.canvas.setActiveObject(object);
  studio.canvas.requestRenderAll();
  syncControls();
  if (focusTools) {
    const target = object.layerText ? el('studioTextContent')
      : object.layerReplaceable ? el('studioCutout') : fields.elements.namedItem('width');
    target.focus();
    target.scrollIntoView({ block: 'nearest' });
  }
}

function deleteLayer(object) {
  if (studio.busy) return;
  clearSelection();
  const order = studio.canvas.getObjects().map((layer) => layer.layerId);
  setOrder(order.filter((id) => id !== object.layerId));
  remember();
  status('已移除「' + object.layerName + '」，可撤销。');
  el('studioUndo').focus();
}

function moveSelectedLayer(delta) {
  const active = studio.canvas?.getActiveObject();
  if (!active || studio.busy || selection) return;
  const order = studio.canvas.getObjects().map((object) => object.layerId);
  const index = order.indexOf(active.layerId);
  const neighbour = index + delta;
  if (neighbour < 0 || neighbour >= order.length) return;
  [order[index], order[neighbour]] = [order[neighbour], order[index]];
  setOrder(order);
  remember();
}

const layerList = el('studioLayersList');
function clearDropMarker() {
  layerList.querySelectorAll('.drop-before, .drop-after').forEach((row) =>
    row.classList.remove('drop-before', 'drop-after'));
}
layerList.addEventListener('dragstart', (event) => {
  const row = event.target.closest('[data-layer]');
  if (!row || studio.busy || selection || !row.draggable) {
    event.preventDefault();
    return;
  }
  draggedLayer = row.dataset.layer;
  event.dataTransfer.effectAllowed = 'move';
  event.dataTransfer.setData('text/plain', draggedLayer);
});
layerList.addEventListener('dragover', (event) => {
  const row = event.target.closest('[data-layer]');
  clearDropMarker();
  if (!draggedLayer || !row || row.dataset.layer === draggedLayer) return;
  event.preventDefault();
  const box = row.getBoundingClientRect();
  row.classList.add(event.clientY < box.top + box.height / 2 ? 'drop-before' : 'drop-after');
});
layerList.addEventListener('drop', (event) => {
  const row = event.target.closest('[data-layer]');
  if (!draggedLayer || !row || row.dataset.layer === draggedLayer || studio.busy || selection) return;
  event.preventDefault();
  const box = row.getBoundingClientRect();
  const order = studio.canvas.getObjects().map((object) => object.layerId).reverse()
    .filter((id) => id !== draggedLayer);
  const target = order.indexOf(row.dataset.layer);
  order.splice(target + (event.clientY >= box.top + box.height / 2 ? 1 : 0), 0, draggedLayer);
  setOrder(order.reverse());
  remember();
  clearDropMarker();
});
layerList.addEventListener('dragend', () => {
  draggedLayer = null;
  clearDropMarker();
});

function clearSelection() {
  const pointer = selection?.pointer;
  selection = null;
  marquee.classList.add('hidden');
  if (pointer != null && marquee.hasPointerCapture(pointer)) marquee.releasePointerCapture(pointer);
  if (studio.canvas) {
    studio.canvas.getActiveObject()?.set('hasControls', true);
    studio.canvas.requestRenderAll();
  }
}

function renderSelection() {
  const frame = el('studioMarqueeBox');
  frame.hidden = !selection?.box;
  if (!selection?.box) return;
  const { object, box, inverted } = selection;
  const image = readGeometry(object);
  const zoom = studio.canvas.getZoom();
  frame.style.left = ((image.left + box[0] * image.width) * zoom) + 'px';
  frame.style.top = ((image.top + box[1] * image.height) * zoom) + 'px';
  frame.style.width = ((box[2] - box[0]) * image.width * zoom) + 'px';
  frame.style.height = ((box[3] - box[1]) * image.height * zoom) + 'px';
  // The inverse highlight stays inside the selected product layer.
  if (inverted) {
    const left = box[0] * image.width * zoom;
    const top = box[1] * image.height * zoom;
    const right = (1 - box[2]) * image.width * zoom;
    const bottom = (1 - box[3]) * image.height * zoom;
    frame.style.clipPath = 'inset(' + [-top, -right, -bottom, -left].map((value) => value + 'px').join(' ') + ')';
  } else {
    frame.style.clipPath = '';
  }
  frame.classList.toggle('is-inverted', inverted);
}

function imagePoint(event) {
  const box = marquee.getBoundingClientRect();
  const image = readGeometry(selection.object);
  const zoom = studio.canvas.getZoom();
  return [(event.clientX - box.left) / zoom - image.left, (event.clientY - box.top) / zoom - image.top]
    .map((value, axis) => Math.max(0, Math.min(1, value / (axis === 0 ? image.width : image.height))));
}

marquee.onpointerdown = (event) => {
  if (!selection || studio.busy || selection.pointer !== null || event.button !== 0) return;
  event.preventDefault();
  selection.start = imagePoint(event);
  selection.box = null;
  selection.inverted = false;
  selection.pointer = event.pointerId;
  marquee.setPointerCapture(event.pointerId);
  renderSelection();
  syncControls();
};
function updateSelectionBox(event) {
  if (!selection || selection.pointer !== event.pointerId) return;
  const [x, y] = imagePoint(event);
  const [left, top] = selection.start;
  selection.box = [Math.min(x, left), Math.min(y, top), Math.max(x, left), Math.max(y, top)];
  renderSelection();
}
function endSelection(event) {
  if (!selection || selection.pointer !== event.pointerId) return;
  if (event.type === 'pointerup') updateSelectionBox(event);
  const { box } = selection;
  if (event.type !== 'pointerup' || !box || box[2] === box[0] || box[3] === box[1]) selection.box = null;
  selection.pointer = null;
  renderSelection();
  syncControls();
}
window.addEventListener('pointermove', updateSelectionBox);
window.addEventListener('pointerup', endSelection);
window.addEventListener('pointercancel', endSelection);
marquee.ondragstart = (event) => event.preventDefault();

async function editProduct(edit) {
  const object = studio.canvas?.getActiveObject();
  if (!object?.layerReplaceable || studio.busy) return;
  const change = readGeometry(object);
  if (change.edits.length >= 100) {
    status('本轮处理次数已达上限，请先保存成品。', true);
    return;
  }
  change.edits = [...change.edits, edit];
  studio.busy = true;
  studio.canvas.skipTargetFind = true;
  syncControls();
  status('正在处理商品图…');
  try {
    const image = await previewPixels(object.layerId, change, object.layerAddition);
    object.layerImages.set(JSON.stringify([change.asset, change.edits]), image.getElement());
    clearSelection();
    commit(object, change);
  } catch (error) {
    status(error.message, true);
  } finally {
    studio.busy = false;
    studio.canvas.skipTargetFind = false;
    syncControls();
  }
}

el('studioCutout').onclick = () => editProduct({ type: 'background' });
el('studioSelect').onclick = () => {
  if (selection) clearSelection();
  else {
    const object = studio.canvas.getActiveObject();
    selection = { object, pointer: null, box: null, inverted: false };
    object.set('hasControls', false);
    studio.canvas.requestRenderAll();
    marquee.classList.remove('hidden');
  }
  renderSelection();
  syncControls();
};
el('studioCancelSelection').onclick = () => { clearSelection(); syncControls(); };
el('studioInvert').onclick = () => {
  selection.inverted = !selection.inverted;
  renderSelection();
  syncControls();
};
el('studioClearPixels').onclick = () => editProduct({ type: selection.inverted ? 'keep' : 'clear', box: selection.box });
el('studioKeepPixels').onclick = () => editProduct({ type: selection.inverted ? 'clear' : 'keep', box: selection.box });
window.addEventListener('keydown', (event) => {
  if (event.key === 'Escape' && selection && !studio.busy) { clearSelection(); syncControls(); }
});

function syncControls() {
  const active = studio.canvas?.getActiveObject();
  if (selection && selection.object !== active) clearSelection();
  const stack = studio.canvas?.getObjects() || [];
  const index = stack.indexOf(active);
  el('studioRaise').disabled = studio.busy || !!selection || index < 0 || index === stack.length - 1;
  el('studioLower').disabled = studio.busy || !!selection || index <= 0;
  el('studioPixelTools').classList.toggle('hidden', !active?.layerReplaceable);
  el('studioCutout').disabled = studio.busy || !!selection;
  el('studioSelect').disabled = studio.busy;
  el('studioSelect').setAttribute('aria-pressed', String(Boolean(selection)));
  el('studioInvert').setAttribute('aria-pressed', String(Boolean(selection?.inverted)));
  el('studioSelectionActions').classList.toggle('hidden', !selection);
  for (const id of ['studioInvert', 'studioClearPixels', 'studioKeepPixels']) {
    el(id).disabled = studio.busy || !selection?.box || selection.pointer !== null;
  }
  el('studioCancelSelection').disabled = studio.busy;
  el('studioSelectionHint').textContent = selection
    ? (selection.inverted ? '已反选：当前选中矩形外的区域。' : '在商品图上拖出矩形，粉色区域为选区。')
    : '';
  fields.classList.toggle('hidden', !active || Boolean(selection));
  el('studioSelection').textContent = active ? active.layerName : '选择图层后可调整位置和尺寸。';
  for (const [id, button] of studio.buttons) {
    const object = studio.objects.get(id);
    const row = button.closest('.studio-layer-row');
    const visibility = row.querySelector('.studio-layer-visibility');
    visibility.checked = object.visible;
    visibility.disabled = studio.busy || !object.selectable;
    row.classList.toggle('is-hidden-layer', !object.visible);
    button.setAttribute('aria-pressed', String(active?.layerId === id));
    row.querySelectorAll('[data-layer-action]').forEach((action) => {
      action.disabled = studio.busy;
    });
  }
  const text = active?.layerTextChange || active?.layerText;
  el('studioTextTools').classList.toggle('hidden', !text || !!selection);
  el('studioTextTools').querySelectorAll('input, textarea, button').forEach((input) => { input.disabled = studio.busy; });
  const textKey = active?.layerId + ':' + JSON.stringify(text);
  if (text && el('studioTextTools').dataset.textKey !== textKey) {
    el('studioTextContent').value = text.content;
    el('studioTextSize').value = text.size;
    el('studioTextColor').value = text.color;
  }
  el('studioTextTools').dataset.textKey = textKey;
  el('studioAddText').disabled = studio.busy || !studio.canvas;
  const presets = new Map(stack.filter((object) => object.layerPreset).map((object) => [object.layerPreset, object]));
  document.querySelectorAll('[data-decoration]').forEach((input) => {
    input.disabled = studio.busy;
    input.checked = !!presets.get(input.dataset.decoration)?.visible;
  });
  if (active) {
    const values = readGeometry(active);
    for (const key of [...geometry, 'opacity']) fields.elements.namedItem(key).value = values[key];
  }
  el('studioHelp').textContent = active?.layerStretch
    ? '拖四角等比例缩放。按住 Shift 拖四角可自由缩放，拖边缘中点可单独拉宽或拉高。'
    : '拖图层可移动。拖四角等比例缩放，按住 Shift 拖四角可自由缩放。';
  const addAsset = el('studioAddAsset').checked || !active?.layerReplaceable;
  el('studioLibraryHint').textContent = !addAsset
    ? '点击素材替换选中的商品图。'
    : '点击素材添加到当前画布。';
  el('studioAssets').querySelectorAll('button').forEach((button) => {
    button.disabled = studio.busy;
    button.setAttribute('aria-pressed', String(Boolean(active?.layerReplaceable && (active.layerAsset || active.layerBaseAsset) === button.dataset.asset)));
  });
  el('studioUndo').disabled = studio.busy || studio.index <= 0;
  el('studioRedo').disabled = studio.busy || studio.index >= studio.history.length - 1;
  el('studioRestore').disabled = studio.busy || !studio.canvas || fromTemplate;
  const reconstructed = studio.data?.record.editor?.reconstructed;
  el('studioSave').disabled = studio.busy || !!selection || !studio.canvas || (!hasChanges() && !hasTextDraft() && !reconstructed);
}

function hasChanges() {
  return studio.index >= 0 && studio.history[studio.index] !== studio.saved;
}

function remember() {
  const next = snapshot();
  if (next !== studio.history[studio.index]) {
    studio.history = studio.history.slice(0, studio.index + 1);
    studio.history.push(next);
    if (studio.history.length > 40) studio.history.shift();
    studio.index = studio.history.length - 1;
    status(hasChanges() ? '有未保存的修改' : '当前布局已保存');
  }
  syncControls();
}

function step(delta) {
  const index = studio.index + delta;
  if (studio.busy || index < 0 || index >= studio.history.length) return;
  clearSelection();
  studio.index = index;
  const saved = JSON.parse(studio.history[index]);
  fromTemplate = saved.fromTemplate;
  for (const [id, values] of Object.entries(saved.layers)) setGeometry(studio.objects.get(id), values);
  setOrder(saved.order);
  studio.canvas.requestRenderAll();
  status(hasChanges() ? '有未保存的修改' : '当前布局已保存');
  syncControls();
}

function commit(object, values) {
  const project = studio.data.record.editor;
  const limit = Math.max(project.width, project.height);
  for (const key of geometry) {
    const minimum = key === 'width' || key === 'height' ? 1 : -2 * limit;
    values[key] = Math.min(3 * limit, Math.max(minimum, values[key]));
  }
  values.opacity = Math.min(100, Math.max(0, values.opacity));
  setGeometry(object, values);
  studio.canvas.requestRenderAll();
  remember();
}

function loadImageUrl(url) {
  return new Promise((resolve, reject) => {
    fabric.Image.fromURL(url, (image, error) => {
      if (error || !image?.width) {
        reject(new Error('无法读取图层图片'));
        return;
      }
      resolve(image);
    });
  });
}

function loadPicture(file) {
  return loadImageUrl(media(file));
}

async function previewPixels(id, change, addition) {
  const response = await fetch(endpoint, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ action: 'preview-layer', revision: studio.data.revision,
      layer: id.replace(/^template:/, ''), change, fromTemplate, addition }),
  });
  if (!response.ok) throw new Error((await response.json()).error || '无法生成图层预览');
  const url = URL.createObjectURL(await response.blob());
  try {
    return await loadImageUrl(url);
  } finally {
    URL.revokeObjectURL(url);
  }
}

function objectThumbnail(object) {
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = 48;
  const scale = Math.min(48 / object.width, 48 / object.height);
  canvas.getContext('2d').drawImage(object.getElement(), 0, 0, object.width * scale, object.height * scale);
  return canvas.toDataURL();
}

function toggleLayer(object, visible) {
  if (studio.busy) return;
  clearSelection();
  if (!visible && studio.canvas.getActiveObject() === object) studio.canvas.discardActiveObject();
  commit(object, { ...readGeometry(object), visible });
}

async function addLayer(kind, value) {
  if (studio.busy || !studio.canvas) return;
  if (studio.canvas.getObjects().filter((object) => object.layerAddition).length >= 30) {
    status('单次可新增 30 层，请先保存成品。', true);
    syncControls();
    return;
  }
  clearSelection();
  studio.busy = true;
  studio.canvas.skipTargetFind = true;
  syncControls();
  const project = fromTemplate ? templateProject : studio.data.record.editor;
  const preset = kind === 'decoration' ? value : undefined;
  const id = 'new-' + Array.from(crypto.getRandomValues(new Uint8Array(12)), (byte) => byte.toString(16).padStart(2, '0')).join('');
  const addition = { kind, preset };
  const labels = { badge: '简约角标', bar: '卖点色条', gradient: '渐变底板', callout: '细节标注' };
  const sizes = { badge: [.23, .075], bar: [.53, .09], gradient: [.9, .25], callout: [.28, .13] };
  const [wide, tall] = sizes[preset] || [.56, .15];
  const change = { left: Math.round(project.width * .06), top: Math.round(project.height * .08),
    width: Math.max(1, Math.round(project.width * wide)), height: Math.max(1, Math.round(project.height * tall)),
    opacity: 100, visible: true };
  try {
    if (kind === 'text') change.text = { content: '输入文案', size: Math.max(8, Math.min(96, Math.round(project.width * .05))),
      color: '#202020', bold: true, pixelWidth: change.width, pixelHeight: change.height };
    if (kind === 'image') {
      change.asset = value;
      const raw = await loadPicture(value);
      const scale = Math.min(project.width * .5 / raw.width, project.height * .5 / raw.height);
      change.width = Math.max(1, Math.round(raw.width * scale));
      change.height = Math.max(1, Math.round(raw.height * scale));
    }
    const image = await previewPixels(id, change, addition);
    const [object] = await loadProjectLayers([{ ...change, id, kind, preset, addition, image,
      name: labels[preset] || (kind === 'text' ? '新文字' : '素材图片'), replaceable: kind === 'image' }]);
    object.layerImages.set(change.text ? JSON.stringify(change.text) : change.asset || '', image.getElement());
    setGeometry(object, change);
    setOrder([...studio.canvas.getObjects().map((item) => item.layerId), id]);
    studio.canvas.setActiveObject(object);
    studio.canvas.requestRenderAll();
    remember();
  } catch (error) {
    status(error.message, true);
  } finally {
    studio.busy = false;
    studio.canvas.skipTargetFind = false;
    syncControls();
    if (kind === 'text' && studio.canvas.getActiveObject()?.layerId === id) {
      el('studioTextContent').focus();
      el('studioTextContent').select();
    }
  }
}

el('studioAddText').onclick = () => addLayer('text');
el('studioAddAsset').onchange = syncControls;
document.querySelectorAll('[data-decoration]').forEach((input) => {
  input.onchange = () => {
    const preset = input.dataset.decoration;
    const object = studio.canvas.getObjects().find((item) => item.layerPreset === preset);
    if (object) toggleLayer(object, input.checked);
    else if (input.checked) addLayer('decoration', preset);
  };
});

async function applyTextDraft() {
  const object = studio.canvas.getActiveObject();
  if (studio.busy || !object?.layerText) return false;
  if (!el('studioTextTools').reportValidity()) return false;
  studio.busy = true;
  studio.canvas.skipTargetFind = true;
  const change = readGeometry(object);
  const content = el('studioTextContent').value;
  const size = el('studioTextSize').valueAsNumber;
  const previous = object.layerTextChange || object.layerText;
  const project = fromTemplate ? templateProject : studio.data.record.editor;
  const longest = Math.max(...content.split('\n').map((line) => Array.from(line).length));
  change.width = Math.min(4096, Math.max(change.width, Math.min(project.width, size * longest + (previous.badge ? 28 : 0))));
  const rows = content.split('\n').reduce((total, line) =>
    total + Math.max(1, Math.ceil(Array.from(line).length * size / Math.max(1, change.width - (previous.badge ? 28 : 0)))), 0);
  change.height = Math.min(4096, Math.max(change.height, Math.ceil(size * 1.25) * rows));
  const limit = 3 * Math.max(project.width, project.height);
  change.width = Math.min(change.width, limit);
  change.height = Math.min(change.height, limit);
  change.text = { ...previous, content, size, color: el('studioTextColor').value,
    pixelWidth: change.width, pixelHeight: change.height };
  syncControls();
  try {
    const image = await previewPixels(object.layerId, change, object.layerAddition);
    object.layerImages.set(JSON.stringify(change.text), image.getElement());
    commit(object, change);
    return true;
  } catch (error) {
    status(error.message, true);
    return false;
  } finally {
    studio.busy = false;
    studio.canvas.skipTargetFind = false;
    syncControls();
  }
}

el('studioTextTools').onsubmit = (event) => {
  event.preventDefault();
  applyTextDraft();
};

function hasTextDraft() {
  const active = studio.canvas?.getActiveObject();
  const text = active?.layerTextChange || active?.layerText;
  return !!text && (el('studioTextContent').value !== text.content
    || el('studioTextSize').valueAsNumber !== text.size
    || el('studioTextColor').value.toLowerCase() !== text.color.toLowerCase());
}

el('studioTextTools').oninput = syncControls;

async function loadLayer(layer) {
  const image = layer.image || await loadPicture(layer.file);
  const stretch = layer.name === '模板装饰' || layer.kind === 'decoration';
  image.set({
    layerId: layer.id, layerName: layer.name, selectable: !layer.locked, evented: !layer.locked,
    layerReplaceable: layer.replaceable, layerBaseAsset: layer.asset || '',
    layerStretch: stretch, layerAsset: '', layerImageKey: '',
    layerText: layer.text,
    layerAddition: layer.addition,
    layerPreset: layer.preset,
    originX: 'left', originY: 'top', strokeWidth: 0, lockRotation: true,
    lockScalingFlip: true, lockSkewingX: true, lockSkewingY: true,
    transparentCorners: false, cornerColor: '#e8467c', borderColor: '#e8467c', cornerSize: 11,
  });
  image.layerImages = new Map([['', image.getElement()]]);
  image.setControlsVisibility({ mtr: false, mt: stretch, mb: stretch, ml: stretch, mr: stretch });
  setGeometry(image, { ...layer, asset: '', text: undefined });
  return image;
}

function renderLibrary() {
  const group = el('studioAssetKind');
  const files = studio.data.library[group.value] || [];
  const grid = el('studioAssets');
  grid.replaceChildren();
  if (!files.length) {
    const empty = document.createElement('p');
    empty.className = 'studio-help';
    empty.textContent = '该分类暂无图片。';
    grid.append(empty);
  }
  for (const file of files) {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'studio-asset';
    button.dataset.asset = file;
    button.title = file.split('/').pop();
    const image = new Image();
    image.src = media(file) + '?w=180';
    image.loading = 'lazy';
    image.alt = '';
    const name = document.createElement('span');
    name.textContent = button.title;
    button.append(image, name);
    button.onclick = () => el('studioAddAsset').checked || !studio.canvas.getActiveObject()?.layerReplaceable
      ? addLayer('image', file) : replaceProduct(file);
    grid.append(button);
  }
  syncControls();
}

async function replaceProduct(file) {
  const object = studio.canvas.getActiveObject();
  if (!object?.layerReplaceable || studio.busy || file === (object.layerAsset || object.layerBaseAsset)) return;
  studio.busy = true;
  clearSelection();
  studio.canvas.skipTargetFind = true;
  syncControls();
  try {
    let image = object.layerImages.get(file);
    if (!image) {
      image = (await loadPicture(file)).getElement();
      object.layerImages.set(file, image);
    }
    const values = readGeometry(object);
    const scale = Math.min(values.width / image.naturalWidth, values.height / image.naturalHeight);
    const width = Math.max(1, Math.round(image.naturalWidth * scale));
    const height = Math.max(1, Math.round(image.naturalHeight * scale));
    commit(object, {
      ...values, asset: file, edits: [], width, height,
      left: values.left + Math.round((values.width - width) / 2),
      top: values.top + Math.round((values.height - height) / 2),
    });
  } catch (error) {
    status(error.message, true);
  } finally {
    studio.busy = false;
    studio.canvas.skipTargetFind = false;
    syncControls();
  }
}

async function loadProjectLayers(layers) {
  const images = await Promise.all(layers.map(loadLayer));
  for (const object of images) studio.objects.set(object.layerId, object);
  for (const layer of layers) {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'studio-layer-button';
    button.disabled = layer.locked;
    button.draggable = !layer.locked;
    button.dataset.layer = layer.id;
    const thumbnail = new Image();
    thumbnail.draggable = false;
    thumbnail.src = layer.file ? media(layer.file) : objectThumbnail(studio.objects.get(layer.id));
    thumbnail.alt = '';
    const name = document.createElement('span');
    name.textContent = layer.name + (layer.locked ? ' · 已锁定' : '');
    button.title = name.textContent;
    button.append(thumbnail, name);
    const object = studio.objects.get(layer.id);
    button.onclick = () => editLayer(object);
    const row = document.createElement('div');
    row.className = 'studio-layer-row';
    const visibility = document.createElement('input');
    visibility.type = 'checkbox';
    visibility.className = 'studio-layer-visibility';
    visibility.setAttribute('aria-label', '显示' + layer.name);
    visibility.onchange = () => toggleLayer(object, visibility.checked);
    row.append(visibility, button);
    if (!layer.locked) {
      const actions = document.createElement('div');
      actions.className = 'studio-layer-actions';
      for (const [label, handler] of [['编辑', () => editLayer(object, true)], ['删除', () => deleteLayer(object)]]) {
        const action = document.createElement('button');
        action.type = 'button';
        action.className = 'btn btn-sm';
        action.dataset.layerAction = label;
        action.textContent = label;
        action.setAttribute('aria-label', label + layer.name);
        action.onclick = handler;
        actions.append(action);
      }
      row.append(actions);
    }
    studio.buttons.set(layer.id, button);
  }
  return images;
}

async function show(data) {
  updateFile(data);
  const project = data.record.editor;
  const legacy = el('studioLegacy');
  if (!project) {
    legacy.src = el('studioView').href;
    legacy.classList.remove('hidden');
    el('studioPrepareBox').classList.remove('hidden');
    status('当前成品 · 原有合并图');
    return;
  }
  const images = await loadProjectLayers(project.layers);
  legacy.classList.add('hidden');
  el('studioPrepareBox').classList.add('hidden');
  el('studioDrawing').classList.remove('hidden');
  el('studioStageTools').classList.remove('hidden');
  el('studioHelp').classList.remove('hidden');
  el('studioLibrary').classList.remove('hidden');
  el('studioDecorationLibrary').classList.remove('hidden');
  el('studioSize').textContent = project.width + ' × ' + project.height + ' px';
  const canvas = new fabric.Canvas('studioCanvas', {
    backgroundColor: 'rgb(' + project.background.join(',') + ')',
    preserveObjectStacking: true, selection: false, uniformScaling: true,
  });
  studio.canvas = canvas;
  setOrder(project.layers.map((layer) => layer.id));
  for (const event of ['selection:created', 'selection:updated', 'selection:cleared']) canvas.on(event, syncControls);
  canvas.on('object:modified', ({ target }) => commit(target, readGeometry(target)));
  canvas.on('mouse:dblclick', ({ target }) => {
    if (target?.layerText) editLayer(target, true);
  });
  studio.saved = snapshot();
  studio.history = [studio.saved];
  studio.index = 0;
  const first = images.find((object) => object.selectable);
  if (first) canvas.setActiveObject(first);
  const select = el('studioAssetKind');
  select.replaceChildren(...Object.entries(data.library).map(([kind, files]) =>
    new Option((assetLabels[kind] || kind) + '（' + files.length + '）', kind)));
  select.value = Object.keys(data.library).find((kind) => data.library[kind].length) || 'main';
  select.onchange = renderLibrary;
  renderLibrary();
  layoutCanvas();
  new ResizeObserver(layoutCanvas).observe(el('studioViewport'));
  window.addEventListener('resize', layoutCanvas);
  syncControls();
  status(project.reconstructed ? '已载入重建布局，保存后才会替换当前成品。' : '拖动商品图或文字标签开始编辑。');
}

fields.addEventListener('submit', (event) => event.preventDefault());
fields.addEventListener('change', (event) => {
  const object = studio.canvas?.getActiveObject();
  if (!object || studio.busy || !event.target.reportValidity()) return;
  commit(object, { ...readGeometry(object), [event.target.name]: Math.round(event.target.valueAsNumber) });
});

el('studioUndo').onclick = () => step(-1);
el('studioRedo').onclick = () => step(1);
el('studioRestore').onclick = async () => {
  if (studio.busy || fromTemplate) return;
  studio.busy = true;
  clearSelection();
  studio.canvas.skipTargetFind = true;
  syncControls();
  try {
    if (!templateProject) {
      const project = await requestDesign({ action: 'template-preview', revision: studio.data.revision });
      const layers = project.layers.map((layer) => ({ ...layer, id: 'template:' + layer.id }));
      await loadProjectLayers(layers);
      templateProject = { ...project, layers };
    }
    fromTemplate = true;
    for (const layer of templateProject.layers) setGeometry(studio.objects.get(layer.id), { ...layer, asset: '' });
    setOrder(templateProject.layers.map((layer) => layer.id));
    remember();
    status(templateProject.reconstructed
      ? '已预览旧成品的重建模板。可撤销，保存后更新成品。'
      : '已预览原模板布局。可撤销，保存后更新成品。');
  } catch (error) {
    status(error.message, true);
  } finally {
    studio.busy = false;
    studio.canvas.skipTargetFind = false;
    syncControls();
  }
};
el('studioRaise').onclick = () => moveSelectedLayer(1);
el('studioLower').onclick = () => moveSelectedLayer(-1);
el('studioPrepare').onclick = async () => {
  const button = el('studioPrepare');
  button.disabled = true;
  status('正在重建可编辑布局…');
  try {
    await show(await requestDesign({ action: 'prepare', revision: studio.data.revision }));
  } catch (error) {
    status(error.message, true);
    button.disabled = false;
  }
};
el('studioSave').onclick = async () => {
  if (studio.busy) return;
  if (hasTextDraft() && !await applyTextDraft()) return;
  const saved = snapshot();
  studio.busy = true;
  const active = studio.canvas.getActiveObject();
  studio.canvas.discardActiveObject();
  studio.canvas.skipTargetFind = true;
  studio.canvas.requestRenderAll();
  syncControls();
  status('正在保存成品…');
  try {
    const layout = JSON.parse(saved);
    if (layout.fromTemplate) {
      layout.order = layout.order.map((id) => id.replace(/^template:/, ''));
      layout.layers = Object.fromEntries(Object.entries(layout.layers).map(([id, values]) => [id.replace(/^template:/, ''), values]));
    }
    const kept = new Set(layout.order);
    const original = fromTemplate ? templateProject.layers.map((layer) => layer.id.replace(/^template:/, ''))
      : studio.data.record.editor.layers.map((layer) => layer.id);
    const removed = original.filter((id) => !kept.has(id));
    updateFile(await requestDesign({ revision: studio.data.revision, ...layout, removed }));
    if (layout.fromTemplate) {
      studio.saved = saved;
      location.reload();
      return;
    }
    for (const id of removed) {
      studio.objects.delete(id);
      studio.buttons.delete(id);
    }
    for (const layer of studio.data.record.editor.layers) {
      studio.buttons.get(layer.id).querySelector('img').src = media(layer.file);
      const object = studio.objects.get(layer.id);
      if (!object) continue;
      object.layerImages.set('', object.getElement());
      object.layerBaseAsset = layer.asset || '';
      object.layerText = layer.text;
      object.layerTextChange = null;
      object.layerAddition = null;
      object.layerAsset = '';
      object.layerEdits = [];
      object.layerImageKey = '';
    }
    studio.saved = snapshot();
    studio.history = [studio.saved];
    studio.index = 0;
    status('成品已保存。返回出图即可看到更新后的图片。');
  } catch (error) {
    status(error.message, true);
  } finally {
    studio.busy = false;
    studio.canvas.skipTargetFind = false;
    if (active) studio.canvas.setActiveObject(active);
    studio.canvas.requestRenderAll();
    syncControls();
  }
};
window.addEventListener('beforeunload', (event) => {
  if (hasChanges() || hasTextDraft()) {
    event.preventDefault();
    event.returnValue = true;
  }
});
requestDesign().then(show).catch((error) => status(error.message, true));
