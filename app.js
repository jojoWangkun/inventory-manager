// 库存管理系统 - 网页共享版
// 数据源：WorkBuddy 云数据库共享表；身份：邮箱验证码登录；问答：免密钥 LLM

// publicConfig 来自云服务激活结果，可安全放在前端（publishableKey 本身无权限，服务端校验 Origin）
const PUBLIC_CONFIG = {
  endpoint: 'https://mp-api.app.workbuddy.host',
  oauthRelayBaseUrl: 'https://www.workbuddy.cn/v2/as/genie-baas/oauth',
  publishableKey: 'wbpk_jgXaa35dOJrdP2Z3rMTBRI_oh2H4kq0YX36Jq3XeJ1de2aakFAc8jkC',
};

const cloud = WorkBuddyCloud.createWorkBuddyCloud({
  endpoint: PUBLIC_CONFIG.endpoint,
  oauthRelayBaseUrl: PUBLIC_CONFIG.oauthRelayBaseUrl,
  publishableKey: PUBLIC_CONFIG.publishableKey,
});

const $ = (id) => document.getElementById(id);
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const MAX_CONTEXT_ITEMS = 200;

const state = {
  session: null,
  items: [],
  filterLow: false,
  keyword: '',
  editingId: null,
  pendingOtp: null,
  countdown: 0,
  countdownTimer: null,
  models: [],
  modelId: 'auto',
  controller: null,
  messages: [],
};

// ---------- 工具 ----------
function num(value) {
  const n = Number(value);
  return Number.isFinite(n) ? n : 0;
}
function esc(str) {
  return String(str == null ? '' : str).replace(/[&<>"']/g, (c) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  }[c]));
}
function showError(id, message) {
  const el = $(id);
  if (el) el.textContent = message || '';
}
function fromRow(row) {
  return {
    id: row.id,
    name: row.name || '',
    quantity: num(row.quantity),
    threshold: num(row.threshold),
    unit: row.unit || '',
    location: row.location || '',
    note: row.note || '',
    updatedBy: row.updated_by || '',
    updatedAt: row.updated_at || '',
    isLow: num(row.quantity) <= num(row.threshold),
  };
}

// ---------- 登录 ----------
async function restoreSession() {
  try {
    const { data: session, error } = await cloud.auth.getSession();
    if (error || !session || !session.session) return false;
    state.session = session;
    return true;
  } catch (e) {
    return false;
  }
}

function startCountdown() {
  clearCountdown();
  state.countdown = 60;
  const btn = $('sendCodeBtn');
  const tick = () => {
    btn.disabled = true;
    btn.textContent = state.countdown > 0 ? `${state.countdown}s 后重发` : '获取验证码';
    if (state.countdown <= 0) {
      clearCountdown();
      btn.disabled = false;
      return;
    }
    state.countdown -= 1;
  };
  tick();
  state.countdownTimer = setInterval(tick, 1000);
}
function clearCountdown() {
  if (state.countdownTimer) clearInterval(state.countdownTimer);
  state.countdownTimer = null;
}

async function sendCode() {
  const email = ($('loginEmail').value || '').trim();
  showError('loginError', '');
  showError('loginTip', '');
  if (!EMAIL_RE.test(email)) {
    showError('loginError', '请输入正确的邮箱地址');
    return;
  }
  const btn = $('sendCodeBtn');
  btn.disabled = true;
  btn.textContent = '发送中...';
  try {
    const sent = await cloud.auth.sendOtp({ email });
    if (sent.error) {
      showError('loginError', sent.error.message || '验证码发送失败，请重试');
      btn.disabled = false;
      btn.textContent = '获取验证码';
      return;
    }
    state.pendingOtp = {
      email,
      verificationId: sent.data.verificationId,
      isExistingUser: sent.data.isExistingUser,
    };
    showError('loginTip', '验证码已发送，请查收邮件');
    startCountdown();
  } catch (e) {
    showError('loginError', '验证码发送失败，请重试');
    btn.disabled = false;
    btn.textContent = '获取验证码';
  }
}

async function login() {
  const email = ($('loginEmail').value || '').trim();
  const code = ($('loginCode').value || '').trim();
  showError('loginError', '');
  if (!EMAIL_RE.test(email)) {
    showError('loginError', '请输入正确的邮箱地址');
    return;
  }
  if (!code) {
    showError('loginError', '请输入邮箱收到的验证码');
    return;
  }
  const pending = state.pendingOtp;
  if (!pending || pending.email !== email) {
    showError('loginError', '请先获取当前邮箱的验证码');
    return;
  }
  const btn = $('loginBtn');
  btn.disabled = true;
  btn.textContent = '登录中...';
  try {
    const completed = await cloud.auth.verifyOtp({
      email: pending.email,
      verificationId: pending.verificationId,
      isExistingUser: pending.isExistingUser,
      token: code,
    });
    if (completed.error) {
      showError('loginError', completed.error.message || '登录失败，请重试');
      btn.disabled = false;
      btn.textContent = '登录 / 注册';
      return;
    }
    state.pendingOtp = null;
    state.session = completed.data;
    $('loginCode').value = '';
    enterApp();
  } catch (e) {
    showError('loginError', '登录失败，请重试');
    btn.disabled = false;
    btn.textContent = '登录 / 注册';
  }
}

async function logout() {
  try { await cloud.auth.signOut(); } catch (e) { /* ignore */ }
  state.session = null;
  state.items = [];
  state.messages = [];
  $('mainView').classList.add('hidden');
  $('loginView').classList.remove('hidden');
  switchTab('inventory');
}

function enterApp() {
  $('loginView').classList.add('hidden');
  $('mainView').classList.remove('hidden');
  const session = state.session && (state.session.session || state.session);
  const user = (session && (session.user || session)) || {};
  $('userName').textContent = user.name || user.email || '';
  loadItems();
  loadModels();
}

// ---------- 库存 CRUD ----------
async function loadItems() {
  showError('inventoryError', '');
  try {
    const { data, error } = await cloud.database
      .from('inventory_items')
      .select('*')
      .order('updated_at', { ascending: false });
    if (error) {
      showError('inventoryError', error.message || '加载失败，请重试');
      return;
    }
    state.items = (data || []).map(fromRow);
    renderItems();
  } catch (e) {
    showError('inventoryError', '加载失败，请重试');
  }
}

function renderItems() {
  const keyword = state.keyword.trim().toLowerCase();
  const filtered = state.items.filter((item) => {
    if (state.filterLow && !item.isLow) return false;
    if (!keyword) return true;
    return (item.name + ' ' + item.location + ' ' + item.note).toLowerCase().includes(keyword);
  });
  $('statTotal').textContent = state.items.length;
  $('statLow').textContent = state.items.filter((i) => i.isLow).length;
  $('inventoryEmpty').classList.toggle('hidden', filtered.length > 0);
  $('inventoryList').innerHTML = filtered.map((item) => {
    const meta = [];
    if (item.threshold) meta.push(`阈值 ${item.threshold}${item.unit}`);
    if (item.location) meta.push(`位置 ${esc(item.location)}`);
    if (item.note) meta.push(`备注 ${esc(item.note)}`);
    meta.push(`更新 ${formatTime(item.updatedAt)}`);
    return `<div class="item-card ${item.isLow ? 'is-low' : ''}" data-id="${item.id}">
      <div class="item-top">
        <span class="item-name">${esc(item.name)}</span>
        <span class="item-qty ${item.isLow ? 'low' : ''}">${item.quantity}${esc(item.unit)}</span>
      </div>
      <div class="item-meta">
        <span class="item-badge ${item.isLow ? '' : 'ok'}">${item.isLow ? '库存偏低' : '正常'}</span>
        ${meta.map((m) => `<span>${m}</span>`).join('')}
      </div>
    </div>`;
  }).join('');
}

function formatTime(value) {
  if (!value) return '-';
  const d = new Date(value);
  if (isNaN(d.getTime())) return '-';
  const pad = (n) => String(n).padStart(2, '0');
  return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function openEditor(item) {
  state.editingId = item ? item.id : null;
  $('editorTitle').textContent = item ? '编辑库存' : '新增库存';
  $('fName').value = item ? item.name : '';
  $('fQuantity').value = item ? String(item.quantity) : '';
  $('fThreshold').value = item ? String(item.threshold) : '';
  $('fUnit').value = item ? item.unit : '';
  $('fLocation').value = item ? item.location : '';
  $('fNote').value = item ? item.note : '';
  $('deleteBtn').classList.toggle('hidden', !item);
  showError('formError', '');
  $('editorModal').classList.remove('hidden');
}
function closeEditor() {
  $('editorModal').classList.add('hidden');
  state.editingId = null;
}

function readForm() {
  return {
    name: ($('fName').value || '').trim(),
    quantity: num($('fQuantity').value),
    threshold: num($('fThreshold').value),
    unit: ($('fUnit').value || '').trim(),
    location: ($('fLocation').value || '').trim(),
    note: ($('fNote').value || '').trim(),
  };
}

async function saveItem() {
  const form = readForm();
  if (!form.name) {
    showError('formError', '请填写物料名称');
    return;
  }
  const session = state.session && (state.session.session || state.session);
  const user = (session && (session.user || session)) || {};
  const row = {
    name: form.name,
    quantity: form.quantity,
    threshold: form.threshold,
    unit: form.unit,
    location: form.location,
    note: form.note,
    updated_by: user.name || user.email || '',
  };
  const btn = $('saveBtn');
  btn.disabled = true;
  btn.textContent = '保存中...';
  try {
    let result;
    if (state.editingId) {
      result = await cloud.database.from('inventory_items').update(row).eq('id', state.editingId).select();
    } else {
      result = await cloud.database.from('inventory_items').insert(row).select();
    }
    if (result.error) {
      showError('formError', result.error.message || '保存失败，请重试');
      btn.disabled = false;
      btn.textContent = '保存';
      return;
    }
    const saved = Array.isArray(result.data) ? result.data[0] : null;
    closeEditor();
    await loadItems();
    if (saved && num(saved.quantity) <= num(saved.threshold)) {
      await logAlert({
        itemId: saved.id,
        itemName: saved.name,
        quantity: num(saved.quantity),
        threshold: num(saved.threshold),
        channel: 'manual',
      });
    }
  } catch (e) {
    showError('formError', '保存失败，请重试');
    btn.disabled = false;
    btn.textContent = '保存';
  }
  btn.disabled = false;
  btn.textContent = '保存';
}

async function deleteItem() {
  if (!state.editingId) return;
  if (!window.confirm('删除后无法恢复，确定删除这条库存记录吗？')) return;
  try {
    const result = await cloud.database.from('inventory_items').delete().eq('id', state.editingId).select();
    if (result.error) {
      window.alert('删除失败：' + (result.error.message || '请重试'));
      return;
    }
    closeEditor();
    await loadItems();
  } catch (e) {
    window.alert('删除失败，请重试');
  }
}

async function logAlert(payload) {
  try {
    await cloud.database.from('alert_logs').insert({
      item_id: payload.itemId,
      item_name: payload.itemName,
      quantity: payload.quantity,
      threshold: payload.threshold,
      channel: payload.channel || 'manual',
    });
  } catch (e) { /* 告警记录失败不影响主流程 */ }
}

// ---------- 告警记录 ----------
async function loadAlerts() {
  $('alertEmpty').classList.add('hidden');
  try {
    const { data, error } = await cloud.database
      .from('alert_logs')
      .select('*')
      .order('created_at', { ascending: false })
      .limit(100);
    if (error) {
      $('alertList').innerHTML = `<p class="error-text">加载失败：${esc(error.message)}</p>`;
      return;
    }
    const rows = data || [];
    $('alertEmpty').classList.toggle('hidden', rows.length > 0);
    $('alertList').innerHTML = rows.map((row) => `
      <div class="alert-card">
        <div class="alert-name">${esc(row.item_name || '未知物料')}</div>
        <div class="alert-detail">数量 ${num(row.quantity)} / 阈值 ${num(row.threshold)} · ${formatTime(row.created_at)} · ${esc(row.channel || '')}</div>
      </div>`).join('');
  } catch (e) {
    $('alertList').innerHTML = '<p class="error-text">加载失败，请重试</p>';
  }
}

// ---------- 对话问答 ----------
async function loadModels() {
  try {
    const models = await cloud.llm.models.list();
    const usable = (models || []).filter((m) => m.disabled !== true && m.enabled !== false);
    state.models = usable;
    const preferred = usable.find((m) => m.id === 'auto') || usable[0];
    state.modelId = preferred ? preferred.id : '';
    $('modelBtn').textContent = `模型：${preferred ? (preferred.name || preferred.id) : '未选择'} ▾`;
  } catch (e) {
    state.models = [];
    state.modelId = '';
    $('modelBtn').textContent = '模型：未选择 ▾';
  }
}

function renderModels() {
  $('modelPicker').innerHTML = state.models.map((m) =>
    `<button class="model-option" data-id="${esc(m.id)}" data-name="${esc(m.name || m.id)}" type="button">${esc(m.name || m.id)}</button>`
  ).join('') || '<div class="empty-text">没有可用模型</div>';
}

function formatInventoryContext(items) {
  if (!items.length) return '当前库存系统里没有任何物料记录。';
  const lines = items.slice(0, MAX_CONTEXT_ITEMS).map((item, index) => {
    const status = item.isLow ? '低于阈值' : '正常';
    const parts = [
      `${index + 1}. ${item.name}`,
      `数量=${item.quantity}${item.unit}`,
      `阈值=${item.threshold}${item.unit}`,
    ];
    if (item.location) parts.push(`位置=${item.location}`);
    if (item.note) parts.push(`备注=${item.note}`);
    parts.push(`状态=${status}`);
    return parts.join('，');
  });
  let text = `当前库存记录共 ${items.length} 条：\n${lines.join('\n')}`;
  if (items.length > MAX_CONTEXT_ITEMS) text += `\n（仅显示前 ${MAX_CONTEXT_ITEMS} 条，其余未纳入）`;
  return text;
}

const SYSTEM_PROMPT = '你是库存管理助手，只根据下面提供的库存数据回答问题。规则：1) 只使用数据中出现的物料和数量，不要编造；2) 用户问某个物料时，回答它的数量、阈值、位置，并判断是否低于阈值；3) 用户问"哪些偏低"时，列出所有数量小于等于阈值的物料；4) 用户问汇总时，给出总数、低库存数量，并简要列出偏低的物料；5) 回答简洁，用中文，不要把原始数据整表重复输出；6) 如果数据里没有用户问的物料，明确说"库存记录中没有这个物料"，不要猜测。';

function appendMessage(role, content) {
  state.messages.push({ role, content });
  const box = $('chatMessages');
  const el = document.createElement('div');
  el.className = `msg ${role}`;
  el.innerHTML = `<div class="msg-bubble">${esc(content)}</div>`;
  box.appendChild(el);
  box.scrollTop = box.scrollHeight;
  return el;
}

function llmErrorText(error) {
  const code = error && error.error && error.error.code;
  if (code === 'quota_rate_limited') return '请求太频繁，请稍后再试';
  if (typeof code === 'string' && code.indexOf('quota_') === 0) return '模型额度已用完，请稍后再试';
  if (typeof code === 'string' && (code.indexOf('auth_') === 0 || code.indexOf('request_') === 0)) return '模型请求配置有误，请稍后再试';
  if (typeof code === 'string' && (code.indexOf('gateway_') === 0 || code.indexOf('model_') === 0)) return '模型服务暂时不可用，请重试';
  return (error && error.error && error.error.message) || '请求失败，请重试';
}

async function sendChat() {
  if (state.controller) return;
  const question = ($('chatInput').value || '').trim();
  if (!question) return;
  if (!state.modelId) {
    showError('chatError', '没有可用模型，请稍后再试');
    return;
  }
  $('chatInput').value = '';
  const hint = $('chatMessages').querySelector('.chat-hint');
  if (hint) hint.remove();
  showError('chatError', '');
  appendMessage('user', question);
  const answerEl = appendMessage('assistant', '');

  state.controller = new AbortController();
  $('chatSendBtn').classList.add('hidden');
  $('chatStopBtn').classList.remove('hidden');

  // 每次提问都重新拉一次实时库存，保证 AI 看到最新数据
  let inventoryText = '';
  try {
    const { data, error } = await cloud.database.from('inventory_items').select('*').order('updated_at', { ascending: false });
    inventoryText = error ? '（库存数据读取失败，无法提供库存信息）' : formatInventoryContext((data || []).map(fromRow));
  } catch (e) {
    inventoryText = '（库存数据读取失败，无法提供库存信息）';
  }
  const systemContent = SYSTEM_PROMPT + '\n\n以下是当前库存数据：\n' + inventoryText;

  let answer = '';
  try {
    for await (const chunk of cloud.llm.chat.completions.create({
      model: state.modelId,
      messages: [
        { role: 'system', content: systemContent },
        { role: 'user', content: question },
      ],
      stream: true,
      signal: state.controller.signal,
    })) {
      const delta = chunk.choices && chunk.choices[0] && chunk.choices[0].delta;
      if (delta && delta.content) {
        answer += delta.content;
        answerEl.querySelector('.msg-bubble').textContent = answer;
        const box = $('chatMessages');
        box.scrollTop = box.scrollHeight;
      }
    }
  } catch (e) {
    if (e && e.name === 'AbortError') {
      // 用户主动停止，保留已生成文本
    } else {
      showError('chatError', llmErrorText(e));
    }
  } finally {
    state.controller = null;
    $('chatSendBtn').classList.remove('hidden');
    $('chatStopBtn').classList.add('hidden');
  }
}

function stopChat() {
  if (state.controller) state.controller.abort();
}

// ---------- 页面切换 ----------
function switchTab(tab) {
  document.querySelectorAll('.tab').forEach((btn) => btn.classList.toggle('active', btn.dataset.tab === tab));
  $('tabInventory').classList.toggle('hidden', tab !== 'inventory');
  $('tabChat').classList.toggle('hidden', tab !== 'chat');
  $('tabAlerts').classList.toggle('hidden', tab !== 'alerts');
  if (tab === 'alerts') loadAlerts();
}

// ---------- 事件绑定 ----------
function bindEvents() {
  $('sendCodeBtn').addEventListener('click', sendCode);
  $('loginBtn').addEventListener('click', login);
  $('loginCode').addEventListener('keydown', (e) => { if (e.key === 'Enter') login(); });
  $('logoutBtn').addEventListener('click', logout);

  document.querySelectorAll('.tab').forEach((btn) => {
    btn.addEventListener('click', () => switchTab(btn.dataset.tab));
  });

  $('searchInput').addEventListener('input', (e) => {
    state.keyword = e.target.value || '';
    renderItems();
  });
  $('filterLowBtn').addEventListener('click', () => {
    state.filterLow = !state.filterLow;
    $('filterLowBtn').classList.toggle('active', state.filterLow);
    renderItems();
  });
  $('addBtn').addEventListener('click', () => openEditor(null));
  $('inventoryList').addEventListener('click', (e) => {
    const card = e.target.closest('.item-card');
    if (!card) return;
    const item = state.items.find((i) => String(i.id) === String(card.dataset.id));
    if (item) openEditor(item);
  });

  $('saveBtn').addEventListener('click', saveItem);
  $('deleteBtn').addEventListener('click', deleteItem);
  $('cancelBtn').addEventListener('click', closeEditor);
  document.querySelectorAll('[data-close]').forEach((el) => el.addEventListener('click', closeEditor));

  $('modelBtn').addEventListener('click', () => {
    renderModels();
    $('modelPicker').classList.toggle('hidden');
  });
  $('modelPicker').addEventListener('click', (e) => {
    const opt = e.target.closest('.model-option');
    if (!opt) return;
    state.modelId = opt.dataset.id;
    $('modelBtn').textContent = `模型：${opt.dataset.name} ▾`;
    $('modelPicker').classList.add('hidden');
  });
  document.querySelectorAll('.hint-chip').forEach((chip) => {
    chip.addEventListener('click', () => {
      $('chatInput').value = chip.dataset.q;
      sendChat();
    });
  });
  $('chatSendBtn').addEventListener('click', sendChat);
  $('chatStopBtn').addEventListener('click', stopChat);
  $('chatInput').addEventListener('keydown', (e) => { if (e.key === 'Enter') sendChat(); });
}

// ---------- 启动 ----------
async function start() {
  bindEvents();
  const ok = await restoreSession();
  if (ok) enterApp();
  else {
    $('loginView').classList.remove('hidden');
  }
}
start();
