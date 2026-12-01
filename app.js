// 库存管理系统 v2 — 密码认证 / 分区管理 / 日期预警 / 系统内告警 / 对话查询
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
const WARN_DAYS = 30;        // 有效期预警：30 天内到期
const VERIFY_WARN_DAYS = 60; // 校验预警：距离校验日期 2 个月内（设备每年校准一次）
const IMG_MAX_BYTES = 5 * 1024 * 1024; // 单张图片上限 5MB

const state = {
  session: null, user: null, displayName: '',
  items: [], cats: [],
  view: 'inventory', activeCat: null,
  keyword: '', statusFilter: 'all', sortBy: 'updated',
  editingId: null, editingCatId: null,
  pendingImagePath: '', pendingImageUrl: '', imageRemoved: false,
  imageUrls: {}, zoomUrl: '',
  pendingOtp: null, countdownTimer: null,
  models: [], modelId: '',
  controller: null,
  authMode: 'login',
};

function num(v) { const n = Number(v); return Number.isFinite(n) ? n : 0; }
function esc(s) { return String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])); }
function msg(id, text, ok) { const el = $(id); if (el) { el.textContent = text || ''; el.className = 'msg' + (ok ? ' ok' : text ? ' err' : ''); } }
function daysUntil(dateStr) { if (!dateStr) return null; const d = new Date(dateStr); if (isNaN(d.getTime())) return null; const now = new Date(); now.setHours(0, 0, 0, 0); d.setHours(0, 0, 0, 0); return Math.round((d - now) / 86400000); }
function fmtDate(v) { if (!v) return '-'; const d = new Date(v); if (isNaN(d.getTime())) return String(v).slice(0, 10); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; }
function fmtTime(v) { if (!v) return '-'; const d = new Date(v); if (isNaN(d.getTime())) return '-'; return `${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`; }

function fromRow(row) {
  const expDays = daysUntil(row.expiry_date);
  const verDays = daysUntil(row.verify_date);
  return {
    id: row.id, name: row.name || '', category: row.category || '未分类',
    quantity: num(row.quantity), threshold: num(row.threshold), unit: row.unit || '',
    spec: row.spec || '', supplier: row.supplier || '', location: row.location || '', note: row.note || '',
    imagePath: row.image_path || '',
    verifyDate: row.verify_date ? fmtDate(row.verify_date) : '',
    expiryDate: row.expiry_date ? fmtDate(row.expiry_date) : '',
    expDays, verDays,
    isLow: num(row.quantity) <= num(row.threshold),
    isExpiring: expDays !== null && expDays <= WARN_DAYS,
    isExpired: expDays !== null && expDays < 0,
    isVerifyDue: verDays !== null && verDays <= VERIFY_WARN_DAYS,
    updatedBy: row.updated_by || '', updatedAt: row.updated_at || '',
  };
}
function catColor(name) {
  const colors = ['#2563eb', '#7c3aed', '#059669', '#d97706', '#dc2626', '#0891b2', '#db2777'];
  let h = 0; for (let i = 0; i < name.length; i++) h = (h * 31 + name.charCodeAt(i)) >>> 0;
  return colors[h % colors.length];
}

// ========== 认证 ==========
function setAuthMode(mode) {
  state.authMode = mode;
  $('tabLogin').classList.toggle('active', mode === 'login');
  $('tabSignup').classList.toggle('active', mode === 'signup');
  $('loginForm').classList.toggle('hidden', mode !== 'login');
  $('signupForm').classList.toggle('hidden', mode !== 'signup');
  $('resetForm').classList.add('hidden');
  msg('authMsg', '');
}
function showReset() { state.authMode = 'reset'; $('loginForm').classList.add('hidden'); $('signupForm').classList.add('hidden'); $('resetForm').classList.remove('hidden'); msg('authMsg', ''); }

async function restoreSession() {
  try {
    const { data: session, error } = await cloud.auth.getSession();
    // getSession 返回 CloudSession（含 accessToken/user），无 .session 包裹层
    if (error || !session || !session.accessToken) return false;
    state.session = session;
    return true;
  } catch (e) { return false; }
}

function startCountdown(btn) {
  clearInterval(state.countdownTimer);
  let n = 60;
  const tick = () => {
    btn.disabled = true; btn.textContent = n > 0 ? `${n}s 后重发` : '重新发送';
    if (n <= 0) { clearInterval(state.countdownTimer); btn.disabled = false; return; }
    n--;
  };
  tick(); state.countdownTimer = setInterval(tick, 1000);
}

async function doLogin() {
  const email = ($('loginEmail').value || '').trim();
  const password = $('loginPassword').value || '';
  msg('authMsg', '');
  if (!EMAIL_RE.test(email)) { msg('authMsg', '请输入正确的邮箱'); return; }
  if (!password) { msg('authMsg', '请输入密码'); return; }
  const btn = $('loginBtn'); btn.disabled = true; btn.textContent = '登录中...';
  try {
    const { data, error } = await cloud.auth.signInWithPassword({ email, password });
    if (error) { msg('authMsg', '邮箱或密码错误'); btn.disabled = false; btn.textContent = '登录'; return; }
    state.session = data; enterApp();
  } catch (e) { msg('authMsg', '登录失败，请重试'); btn.disabled = false; btn.textContent = '登录'; }
}

async function sendSignupCode() {
  const email = ($('signupEmail').value || '').trim();
  msg('authMsg', '');
  if (!EMAIL_RE.test(email)) { msg('authMsg', '请输入正确的邮箱'); return; }
  const btn = $('sendCodeBtn'); btn.disabled = true; btn.textContent = '发送中...';
  try {
    const sent = await cloud.auth.sendOtp({ email });
    if (sent.error) { msg('authMsg', sent.error.message || '验证码发送失败'); btn.disabled = false; btn.textContent = '获取验证码'; return; }
    state.pendingOtp = { email, verificationId: sent.data.verificationId, isExistingUser: sent.data.isExistingUser };
    msg('authMsg', '验证码已发送到邮箱，请查收（仅注册验证一次）', true);
    startCountdown(btn);
  } catch (e) { msg('authMsg', '验证码发送失败'); btn.disabled = false; btn.textContent = '获取验证码'; }
}

async function doSignup() {
  const email = ($('signupEmail').value || '').trim();
  const displayName = ($('signupName').value || '').trim();
  const code = ($('signupCode').value || '').trim();
  const password = $('signupPassword').value || '';
  const password2 = $('signupPassword2').value || '';
  msg('authMsg', '');
  if (!EMAIL_RE.test(email)) { msg('authMsg', '请输入正确的邮箱'); return; }
  if (!displayName) { msg('authMsg', '请填写用户名（用于变更记录署名）'); return; }
  if (!code) { msg('authMsg', '请输入邮箱验证码'); return; }
  if (password.length < 6) { msg('authMsg', '密码至少 6 位'); return; }
  if (password !== password2) { msg('authMsg', '两次密码不一致'); return; }
  const pending = state.pendingOtp;
  if (!pending || pending.email !== email) { msg('authMsg', '请先获取当前邮箱的验证码'); return; }
  if (pending.isExistingUser) { msg('authMsg', '该邮箱已注册，请直接登录'); return; }
  const btn = $('signupBtn'); btn.disabled = true; btn.textContent = '注册中...';
  try {
    const completed = await cloud.auth.verifyOtp({
      email: pending.email, verificationId: pending.verificationId,
      isExistingUser: pending.isExistingUser, token: code, password,
    });
    if (completed.error) { msg('authMsg', completed.error.message || '注册失败'); btn.disabled = false; btn.textContent = '注册'; return; }
    state.pendingOtp = null; state.session = completed.data;
    await upsertProfile(displayName);
    enterApp();
  } catch (e) { msg('authMsg', '注册失败，请重试'); btn.disabled = false; btn.textContent = '注册'; }
}

async function sendResetCode() {
  const email = ($('resetEmail').value || '').trim();
  msg('authMsg', '');
  if (!EMAIL_RE.test(email)) { msg('authMsg', '请输入正确的邮箱'); return; }
  const btn = $('resetSendBtn'); btn.disabled = true; btn.textContent = '发送中...';
  try {
    const started = await cloud.auth.resetPasswordForEmail(email);
    if (started.error) { msg('authMsg', started.error.message || '验证码发送失败'); btn.disabled = false; btn.textContent = '获取验证码'; return; }
    state.resetPending = { email, updateUser: started.data.updateUser };
    msg('authMsg', '验证码已发送', true);
    startCountdown(btn);
  } catch (e) { msg('authMsg', '验证码发送失败'); btn.disabled = false; btn.textContent = '获取验证码'; }
}

async function doReset() {
  const code = ($('resetCode').value || '').trim();
  const password = ($('resetPassword').value || '').trim();
  msg('authMsg', '');
  if (!code) { msg('authMsg', '请输入验证码'); return; }
  if (password.length < 6) { msg('authMsg', '新密码至少 6 位'); return; }
  if (!state.resetPending) { msg('authMsg', '请先获取验证码'); return; }
  const btn = $('resetBtn'); btn.disabled = true; btn.textContent = '重置中...';
  try {
    const completed = await state.resetPending.updateUser({ nonce: code, password });
    if (completed.error) { msg('authMsg', completed.error.message || '重置失败'); btn.disabled = false; btn.textContent = '重置密码'; return; }
    state.resetPending = null;
    msg('authMsg', '密码已重置，请登录', true);
    setTimeout(() => setAuthMode('login'), 800);
  } catch (e) { msg('authMsg', '重置失败，请重试'); btn.disabled = false; btn.textContent = '重置密码'; }
}

async function logout() {
  try { await cloud.auth.signOut(); } catch (e) { /* ignore */ }
  state.session = null; state.user = null; state.displayName = ''; state.items = []; state.cats = [];
  $('mainView').classList.add('hidden'); $('authView').classList.remove('hidden');
  setAuthMode('login');
}

function enterApp() {
  const s = state.session && (state.session.session || state.session);
  const user = (s && (s.user || s)) || {};
  state.user = user;
  $('authView').classList.add('hidden'); $('mainView').classList.remove('hidden');
  refreshUserChip();
  loadProfile().then(() => { refreshUserChip(); });
  loadCats(); loadItems(); loadModels();
}
function refreshUserChip() {
  const name = state.displayName || (state.user && (state.user.email || state.user.name)) || '用户';
  $('userName').textContent = name;
  $('avatar').textContent = name.charAt(0).toUpperCase();
}
async function openNameEditor() {
  const cur = state.displayName || '';
  const name = window.prompt('设置用户名（用于变更记录署名，同事可见）', cur);
  if (name === null) return;
  const val = name.trim();
  if (!val) { window.alert('用户名不能为空'); return; }
  const ok = await upsertProfile(val);
  if (ok) { refreshUserChip(); window.alert('用户名已更新'); }
  else window.alert('保存失败，请重试');
}

// ========== 数据加载 ==========
async function loadItems() {
  try {
    const { data, error } = await cloud.database.from('inventory_items').select('*').order('updated_at', { ascending: false });
    if (error) { console.warn('loadItems', error.message); return; }
    state.items = (data || []).map(fromRow);
    await loadImageUrls(state.items);
    renderAll();
  } catch (e) { console.warn(e); }
}
async function loadCats() {
  try {
    const { data, error } = await cloud.database.from('categories').select('*').order('sort_order', { ascending: true });
    if (error) { console.warn('loadCats', error.message); return; }
    state.cats = data || [];
    renderCatNav(); renderCatTable(); fillCatSelect();
  } catch (e) { console.warn(e); }
}

function renderCatNav() {
  const counts = {};
  state.items.forEach((i) => { counts[i.category] = (counts[i.category] || 0) + 1; });
  $('catNav').innerHTML = state.cats.map((c) => `
    <button class="cat-item ${state.activeCat === c.name ? 'active' : ''}" data-cat="${esc(c.name)}" type="button">
      <span class="cat-dot" style="background:${catColor(c.name)}"></span><span>${esc(c.name)}</span>
      <span class="nav-count">${counts[c.name] || 0}</span>
    </button>`).join('');
  $('catNav').querySelectorAll('.cat-item').forEach((el) => el.addEventListener('click', () => {
    state.activeCat = state.activeCat === el.dataset.cat ? null : el.dataset.cat;
    renderCatNav(); renderItems(); updatePageHead();
  }));
}
function fillCatSelect() {
  const sel = $('fCategory');
  const names = state.cats.map((c) => c.name);
  if (!names.includes('未分类')) names.push('未分类');
  sel.innerHTML = names.map((n) => `<option value="${esc(n)}">${esc(n)}</option>`).join('');
}
function updatePageHead() {
  const c = state.activeCat;
  $('pageTitle').textContent = c || '全部物料';
  $('pageDesc').textContent = c ? '当前分区的物料清单与状态' : '按区域分类管理库存、校验日期与有效期';
}

// ========== 物料渲染 ==========
function statusOf(item) {
  if (item.isExpired) return { key: 'exp', label: '已过期', cls: 'red' };
  if (item.isLow) return { key: 'low', label: '库存偏低', cls: 'red' };
  if (item.isExpiring) return { key: 'exp', label: '即将过期', cls: 'amber' };
  if (item.isVerifyDue) return { key: 'verify', label: '待校验', cls: 'purple' };
  return { key: 'normal', label: '正常', cls: 'green' };
}
function renderAll() { renderStats(); renderItems(); renderAlerts(); updateBell(); }
function renderStats() {
  $('statTotal').textContent = state.items.length;
  $('navAllCount').textContent = state.items.length;
  $('statLow').textContent = state.items.filter((i) => i.isLow).length;
  $('statExp').textContent = state.items.filter((i) => i.isExpiring).length;
  $('statVerify').textContent = state.items.filter((i) => i.isVerifyDue).length;
}
function filteredItems() {
  const kw = state.keyword.trim().toLowerCase();
  let list = state.items.filter((i) => {
    if (state.activeCat && i.category !== state.activeCat) return false;
    if (state.statusFilter !== 'all' && statusOf(i).key !== state.statusFilter) return false;
    if (!kw) return true;
    return [i.name, i.spec, i.location, i.note, i.supplier, i.category].join(' ').toLowerCase().includes(kw);
  });
  if (state.sortBy === 'name') list = list.slice().sort((a, b) => a.name.localeCompare(b.name, 'zh'));
  else if (state.sortBy === 'qty') list = list.slice().sort((a, b) => a.quantity - b.quantity);
  else if (state.sortBy === 'expiry') list = list.slice().sort((a, b) => (a.expDays == null ? 1e9 : a.expDays) - (b.expDays == null ? 1e9 : b.expDays));
  return list;
}
function renderItems() {
  const list = filteredItems();
  const area = $('itemArea');
  if (!list.length) { area.innerHTML = '<div class="empty"><div class="empty-icon">📦</div><div>没有匹配的物料</div></div>'; return; }
  if (state.activeCat) {
    area.innerHTML = `<div class="cat-section">${itemGrid(list)}</div>`;
    return;
  }
  const groups = {};
  list.forEach((i) => { (groups[i.category] = groups[i.category] || []).push(i); });
  const order = state.cats.map((c) => c.name);
  const names = Object.keys(groups).sort((a, b) => {
    const ia = order.indexOf(a), ib = order.indexOf(b);
    return (ia < 0 ? 999 : ia) - (ib < 0 ? 999 : ib);
  });
  area.innerHTML = names.map((name) => {
    const cat = state.cats.find((c) => c.name === name);
    return `<div class="cat-section">
      <div class="cat-head"><span class="cat-dot" style="background:${catColor(name)}"></span><h2>${esc(name)}</h2><span class="badge">${groups[name].length} 项</span>
      ${cat && cat.note ? `<span class="cat-note">${esc(cat.note)}</span>` : ''}</div>
      ${itemGrid(groups[name])}
    </div>`;
  }).join('');
}
function itemGrid(list) {
  return `<div class="grid">${list.map((i) => {
    const st = statusOf(i);
    const border = i.isLow ? 'alert-low' : (i.isExpired || i.isExpiring) ? 'alert-exp' : i.isVerifyDue ? 'alert-verify' : '';
    const tags = [`<span class="tag ${st.cls}">${st.label}</span>`, `<span class="tag blue">${esc(i.category)}</span>`];
    if (i.spec) tags.push(`<span class="tag">${esc(i.spec)}</span>`);
    const meta = [];
    if (i.threshold) meta.push(['告警阈值', `${i.threshold}${i.unit}`]);
    if (i.location) meta.push(['存放位置', i.location]);
    meta.push(['校验日期', i.verifyDate || '未设置', i.isVerifyDue ? 'warn' : '']);
    meta.push(['有效期至', i.expiryDate || '未设置', i.isExpired ? 'danger' : i.isExpiring ? 'warn' : '']);
    if (i.supplier) meta.push(['供应商', i.supplier]);
    meta.push(['最近更新', fmtTime(i.updatedAt)]);
    const thumb = i.imagePath && state.imageUrls[i.imagePath]
      ? `<div class="item-thumb" data-zoom="${esc(state.imageUrls[i.imagePath])}" data-zoom-name="${esc(i.name)}" title="点击放大查看"><img src="${esc(state.imageUrls[i.imagePath])}" alt="${esc(i.name)}"><span class="zoom-hint">🔍</span></div>` : '';
    return `<div class="item ${border}" data-id="${i.id}">
      <div class="item-head">${thumb}<span class="item-name">${esc(i.name)}</span><span class="item-qty ${i.isLow ? 'low' : ''}">${i.quantity}<small style="font-size:12px;font-weight:400"> ${esc(i.unit)}</small></span></div>
      <div class="tags">${tags.join('')}</div>
      <div class="item-meta">${meta.map(([k, v, c]) => `<span class="meta-k">${k}</span><span class="meta-v ${c || ''}">${esc(v)}</span>`).join('')}</div>
      ${i.note ? `<div class="item-note">${esc(i.note)}</div>` : ''}
    </div>`;
  }).join('')}</div>`;
}

// ========== 告警中心 ==========
function allAlerts() {
  const out = [];
  state.items.forEach((i) => {
    if (i.isLow) out.push({ type: 'low', item: i, text: `库存 ${i.quantity}${i.unit}，阈值 ${i.threshold}${i.unit}`, order: 0 });
    if (i.isExpired) out.push({ type: 'exp', item: i, text: `已过期 ${Math.abs(i.expDays)} 天`, order: 1 });
    else if (i.isExpiring) out.push({ type: 'exp', item: i, text: `${i.expDays === 0 ? '今天到期' : `${i.expDays} 天后到期`}（${i.expiryDate}）`, order: 2 });
    if (i.isVerifyDue && !i.isExpired) out.push({ type: 'ver', item: i, text: `校验日期 ${i.verifyDate}${i.verDays < 0 ? '（已超期）' : `（${i.verDays === 0 ? '今天' : i.verDays + ' 天后'}）`}`, order: 3 });
  });
  return out.sort((a, b) => a.order - b.order);
}
function renderAlerts() {
  const alerts = allAlerts();
  const low = alerts.filter((a) => a.type === 'low').length;
  const exp = alerts.filter((a) => a.type === 'exp').length;
  const ver = alerts.filter((a) => a.type === 'ver').length;
  $('alertLowN').textContent = low; $('alertExpN').textContent = exp; $('alertVerN').textContent = ver;
  const iconMap = { low: '📉', exp: '⏳', ver: '🔍' };
  const labelMap = { low: '库存偏低', exp: '有效期预警', ver: '校验提醒' };
  $('alertList').innerHTML = alerts.length ? alerts.map((a) => `
    <div class="alert-row">
      <div class="alert-icon ${a.type}">${iconMap[a.type]}</div>
      <div class="alert-main"><div class="alert-name">${esc(a.item.name)} <span class="tag">${esc(a.item.category)}</span></div><div class="alert-desc">${labelMap[a.type]} · ${esc(a.text)}</div></div>
      <div class="alert-time">${fmtTime(a.item.updatedAt)}</div>
    </div>`).join('') : '<div class="empty"><div class="empty-icon">✅</div><div>当前没有告警，一切正常</div></div>';
}
function updateBell() {
  const n = allAlerts().length;
  const dot = $('bellDot');
  dot.textContent = n > 99 ? '99+' : n;
  dot.classList.toggle('hidden', n === 0);
}

// ========== 分区管理 ==========
function renderCatTable() {
  $('catTable').innerHTML = state.cats.map((c) => `
    <div class="cat-row" data-id="${c.id}">
      <span class="cat-dot" style="background:${catColor(c.name)}"></span>
      <span class="cat-row-name">${esc(c.name)}</span>
      <span class="cat-row-note">${esc(c.note) || '—'}</span>
      <span class="cat-row-owner">${esc(c.owner) || '未指定'}</span>
      <button class="btn btn-ghost edit-cat" type="button">编辑</button>
    </div>`).join('') || '<div class="empty">暂无分区</div>';
  $('catTable').querySelectorAll('.edit-cat').forEach((btn) => btn.addEventListener('click', () => {
    const id = btn.closest('.cat-row').dataset.id;
    const c = state.cats.find((x) => String(x.id) === String(id));
    if (!c) return;
    state.editingCatId = c.id;
    $('catModalTitle').textContent = '编辑分区';
    $('cName').value = c.name; $('cOwner').value = c.owner || ''; $('cNote').value = c.note || '';
    $('deleteCatBtn').classList.remove('hidden'); msg('catFormMsg', '');
    $('catModal').classList.remove('hidden');
  }));
}
async function saveCat() {
  const name = ($('cName').value || '').trim();
  if (!name) { msg('catFormMsg', '请填写分区名称'); return; }
  const payload = { name, owner: ($('cOwner').value || '').trim(), note: ($('cNote').value || '').trim() };
  const btn = $('saveCatBtn'); btn.disabled = true;
  try {
    let result;
    if (state.editingCatId) result = await cloud.database.from('categories').update(payload).eq('id', state.editingCatId).select();
    else result = await cloud.database.from('categories').insert({ ...payload, sort_order: state.cats.length + 1 }).select();
    if (result.error) { msg('catFormMsg', result.error.message || '保存失败'); btn.disabled = false; return; }
    const savedCat = Array.isArray(result.data) ? result.data[0] : null;
    await logChange(null, name, 'category', `${state.editingCatId ? '编辑分区' : '新增分区'}：${savedCat ? (savedCat.note || '无备注') : ''}${savedCat && savedCat.owner ? '，负责人 ' + savedCat.owner : ''}`);
    $('catModal').classList.add('hidden'); state.editingCatId = null;
    await loadCats();
  } catch (e) { msg('catFormMsg', '保存失败'); btn.disabled = false; }
  btn.disabled = false;
}
async function deleteCat() {
  if (!state.editingCatId) return;
  if (!window.confirm('删除分区后，该分区下的物料会归为「未分类」，确定删除吗？')) return;
  try {
    const cat = state.cats.find((c) => c.id === state.editingCatId);
    await cloud.database.from('inventory_items').update({ category: '未分类' }).eq('category', cat.name);
    const r = await cloud.database.from('categories').delete().eq('id', state.editingCatId).select();
    if (r.error) { window.alert('删除失败：' + r.error.message); return; }
    $('catModal').classList.add('hidden'); state.editingCatId = null;
    await loadCats(); await loadItems();
  } catch (e) { window.alert('删除失败'); }
}

// ========== 物料编辑 ==========
function openItemModal(item) {
  state.editingId = item ? item.id : null;
  $('itemModalTitle').textContent = item ? '编辑物料' : '新增物料';
  $('fName').value = item ? item.name : '';
  $('fCategory').value = item ? item.category : (state.activeCat || (state.cats[0] && state.cats[0].name) || '未分类');
  $('fSpec').value = item ? item.spec : '';
  $('fQuantity').value = item ? String(item.quantity) : '';
  $('fThreshold').value = item ? String(item.threshold) : '';
  $('fUnit').value = item ? item.unit : 'pcs';
  $('fSupplier').value = item ? item.supplier : '';
  $('fLocation').value = item ? item.location : '';
  $('fVerify').value = item ? item.verifyDate : '';
  $('fExpiry').value = item ? item.expiryDate : '';
  $('fNote').value = item ? item.note : '';
  state.pendingImagePath = item ? item.imagePath : '';
  state.pendingImageUrl = item && item.imagePath ? (state.imageUrls[item.imagePath] || '') : '';
  state.imageRemoved = false;
  renderImagePreview();
  $('deleteItemBtn').classList.toggle('hidden', !item);
  msg('itemFormMsg', '');
  $('itemModal').classList.remove('hidden');
}
async function saveItem() {
  const name = ($('fName').value || '').trim();
  if (!name) { msg('itemFormMsg', '请填写物料名称'); return; }
  const row = {
    name, category: $('fCategory').value || '未分类', spec: ($('fSpec').value || '').trim(),
    quantity: num($('fQuantity').value), threshold: num($('fThreshold').value), unit: ($('fUnit').value || '').trim(),
    supplier: ($('fSupplier').value || '').trim(), location: ($('fLocation').value || '').trim(),
    verify_date: $('fVerify').value || null, expiry_date: $('fExpiry').value || null,
    note: ($('fNote').value || '').trim(), updated_by: state.user.name || state.user.email || '',
    image_path: state.imageRemoved ? '' : state.pendingImagePath,
  };
  const btn = $('saveItemBtn'); btn.disabled = true; btn.textContent = '保存中...';
  try {
    let oldRow = null;
    if (state.editingId) {
      const old = await cloud.database.from('inventory_items').select('*').eq('id', state.editingId).maybeSingle();
      oldRow = old && old.data;
    }
    let result;
    if (state.editingId) result = await cloud.database.from('inventory_items').update(row).eq('id', state.editingId).select();
    else result = await cloud.database.from('inventory_items').insert(row).select();
    if (result.error) { msg('itemFormMsg', result.error.message || '保存失败'); btn.disabled = false; btn.textContent = '保存'; return; }
    const saved = Array.isArray(result.data) ? result.data[0] : null;
    if (saved) {
      const action = state.editingId ? 'update' : 'create';
      await logChange(saved.id, saved.name, action, state.editingId ? diffSummary(oldRow, saved) : `新增物料，初始数量 ${saved.quantity}${saved.unit || ''}`);
    }
    $('itemModal').classList.add('hidden'); state.editingId = null;
    await loadItems();
    if (saved) await logAlert(saved);
  } catch (e) { msg('itemFormMsg', '保存失败'); }
  btn.disabled = false; btn.textContent = '保存';
}
async function deleteItem() {
  if (!state.editingId) return;
  if (!window.confirm('删除后无法恢复，确定删除这条物料吗？')) return;
  try {
    const item = state.items.find((i) => String(i.id) === String(state.editingId));
    const r = await cloud.database.from('inventory_items').delete().eq('id', state.editingId).select();
    if (r.error) { window.alert('删除失败：' + r.error.message); return; }
    await logChange(state.editingId, item ? item.name : '（未知物料）', 'delete', `删除物料，原数量 ${item ? item.quantity + item.unit : '—'}`);
    $('itemModal').classList.add('hidden'); state.editingId = null;
    await loadItems();
  } catch (e) { window.alert('删除失败'); }
}
async function logAlert(row) {
  const i = fromRow(row);
  const logs = [];
  if (i.isLow) logs.push({ item_id: i.id, item_name: i.name, quantity: i.quantity, threshold: i.threshold, alert_type: 'low_stock', channel: 'system' });
  if (i.isExpired || i.isExpiring) logs.push({ item_id: i.id, item_name: i.name, quantity: i.expDays, threshold: WARN_DAYS, alert_type: 'expiry', channel: 'system' });
  if (i.isVerifyDue && !i.isExpired) logs.push({ item_id: i.id, item_name: i.name, quantity: i.verDays, threshold: VERIFY_WARN_DAYS, alert_type: 'verify', channel: 'system' });
  for (const log of logs) {
    try { await cloud.database.from('alert_logs').insert(log); } catch (e) { /* ignore */ }
  }
}

// ========== 变更记录 ==========
const FIELD_LABELS = {
  name: '名称', category: '分区', spec: '规格', quantity: '数量', threshold: '阈值', unit: '单位',
  supplier: '供应商', location: '位置', verify_date: '校验日期', expiry_date: '有效期', note: '备注', image_path: '图片',
};
function actorName() { return state.displayName || (state.user && (state.user.email || state.user.name)) || '未命名用户'; }
async function upsertProfile(displayName) {
  const uid = currentUid();
  const email = (state.user && state.user.email) || '';
  const row = { user_id: uid, display_name: displayName, email, updated_at: new Date().toISOString() };
  try {
    const r = await cloud.database.from('user_profiles').upsert(row, { onConflict: 'user_id' });
    if (r.error) { console.warn('upsertProfile', r.error.message); return false; }
    state.displayName = displayName;
    return true;
  } catch (e) { console.warn('upsertProfile', e && e.message); return false; }
}
async function loadProfile() {
  const uid = currentUid();
  try {
    const { data, error } = await cloud.database.from('user_profiles').select('display_name').eq('user_id', uid).maybeSingle();
    if (error) return;
    state.displayName = (data && data.display_name) || '';
  } catch (e) { /* ignore */ }
}
function diffSummary(oldRow, newRow) {
  const parts = [];
  const keys = Object.keys(FIELD_LABELS);
  keys.forEach((k) => {
    const a = oldRow && oldRow[k] != null ? String(oldRow[k]) : '';
    const b = newRow && newRow[k] != null ? String(newRow[k]) : '';
    if (a !== b) parts.push(`${FIELD_LABELS[k]}：${a || '空'} → ${b || '空'}`);
  });
  return parts.join('；') || '信息更新';
}
async function logChange(itemId, itemName, action, summary) {
  const rec = { item_id: itemId, item_name: itemName, action, actor: actorName(), summary: String(summary || '').slice(0, 800) };
  try { await cloud.database.from('change_logs').insert(rec); } catch (e) { console.warn('logChange', e && e.message); }
}
async function loadChanges() {
  try {
    const { data, error } = await cloud.database.from('change_logs').select('*').order('created_at', { ascending: false }).limit(200);
    if (error) { console.warn('loadChanges', error.message); return; }
    state.changes = data || [];
    renderChanges();
  } catch (e) { console.warn(e); }
}
function renderChanges() {
  const box = $('changeList'); if (!box) return;
  const actionMeta = { create: ['新增', 'create'], update: ['修改', 'update'], delete: ['删除', 'delete'], category: ['分区', 'category'] };
  box.innerHTML = (state.changes || []).length ? state.changes.map((c) => {
    const [label, kind] = actionMeta[c.action] || [c.action, 'update'];
    return `<div class="change-row">
      <div class="change-badge ${kind}">${esc(label)}</div>
      <div class="change-main"><div class="change-name">${esc(c.item_name)}</div><div class="change-summary">${esc(c.summary) || '—'}</div></div>
      <div class="change-meta"><div>${esc(c.actor)}</div><div class="change-time">${fmtTime(c.created_at)}</div></div>
    </div>`;
  }).join('') : '<div class="empty"><div class="empty-icon">📝</div><div>暂无变更记录</div></div>';
}

// ========== 图片 ==========
function currentUid() { const s = state.session && (state.session.session || state.session); const u = s && (s.user || s); return (u && u.id) || 'unknown'; }
// 用原生 fetch 上传，绕开 SDK 强制带的 x-upsert 头（平台 CORS 白名单未放行该头，会导致 Failed to fetch）
async function uploadImageRaw(path, file) {
  state.uploadError = '';
  try {
    const token = await cloud.auth.getAccessToken();
    if (!token) { state.uploadError = '登录已过期，请重新登录'; return false; }
    const form = new FormData();
    form.append('cacheControl', '3600');
    form.append('', file, file.name);
    const url = PUBLIC_CONFIG.endpoint + '/.cloud/storage/object/runtime/' + String(path).replace(/^\/+/, '');
    const res = await fetch(url, {
      method: 'POST',
      headers: {
        'Authorization': 'Bearer ' + token,
        'x-wb-webapp-access-key': PUBLIC_CONFIG.publishableKey,
      },
      body: form,
    });
    if (!res.ok) {
      let detail = '';
      try { const j = await res.json(); detail = (j && (j.message || j.msg || j.error_description)) || ''; } catch (e) { /* ignore */ }
      state.uploadError = 'HTTP ' + res.status + (detail ? ' · ' + detail : '');
      return false;
    }
    return true;
  } catch (e) {
    state.uploadError = (e && e.message) || '网络错误';
    return false;
  }
}
function pickImage() { const el = $('fImageFile'); if (el) { el.value = ''; el.click(); } }
// 前端压缩：最长边 1600px、JPEG 0.82，大幅缩小体积加快上传；预览够用即可
async function compressImage(file) {
  return new Promise((resolve) => {
    try {
      const img = new Image();
      const objectUrl = URL.createObjectURL(file);
      img.onload = () => {
        try {
          const MAX_EDGE = 1600;
          let w = img.naturalWidth || img.width, h = img.naturalHeight || img.height;
          const scale = Math.min(1, MAX_EDGE / Math.max(w, h));
          const nw = Math.max(1, Math.round(w * scale)), nh = Math.max(1, Math.round(h * scale));
          const canvas = document.createElement('canvas');
          canvas.width = nw; canvas.height = nh;
          const ctx = canvas.getContext('2d');
          ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, nw, nh); // 白底，避免透明 PNG 转 JPEG 变黑
          ctx.drawImage(img, 0, 0, nw, nh);
          canvas.toBlob((blob) => {
            URL.revokeObjectURL(objectUrl);
            if (!blob) { resolve({ file, note: '' }); return; }
            const out = new File([blob], 'image.jpg', { type: 'image/jpeg' });
            if (out.size >= file.size) { resolve({ file, note: '' }); return; } // 压缩后反而更大就用原图
            const saved = Math.round((1 - out.size / file.size) * 100);
            resolve({ file: out, note: `已压缩 ${saved}%（${Math.round(file.size / 1024)}KB → ${Math.round(out.size / 1024)}KB）` });
          }, 'image/jpeg', 0.82);
        } catch (e) { URL.revokeObjectURL(objectUrl); resolve({ file, note: '' }); }
      };
      img.onerror = () => { URL.revokeObjectURL(objectUrl); resolve({ file, note: '' }); };
      img.src = objectUrl;
    } catch (e) { resolve({ file, note: '' }); }
  });
}
async function onImagePicked(e) {
  const file = e.target.files && e.target.files[0];
  if (!file) return;
  if (!file.type || !file.type.startsWith('image/')) { msg('itemFormMsg', '请选择图片文件'); return; }
  if (file.size > IMG_MAX_BYTES * 12) { msg('itemFormMsg', '原图过大，请选择 60MB 以内的图片'); return; }
  msg('itemFormMsg', '正在压缩图片...');
  const packed = await compressImage(file);
  const uploadFile = packed.file;
  msg('itemFormMsg', `上传中... ${packed.note}`);
  try {
    const path = cloud.storage.sharedPath(currentUid(), `inventory-images/${Date.now()}-${Math.random().toString(36).slice(2, 8)}.jpg`);
    const ok = await uploadImageRaw(path, uploadFile);
    if (!ok) { msg('itemFormMsg', '图片上传失败：' + (state.uploadError || '网络错误')); return; }
    state.pendingImagePath = path; state.imageRemoved = false;
    const signed = await cloud.storage.createSignedUrl(path, 3600);
    state.pendingImageUrl = signed && signed.data && signed.data.signedUrl ? signed.data.signedUrl : URL.createObjectURL(uploadFile);
    renderImagePreview();
    msg('itemFormMsg', '图片已上传，保存物料后生效' + (packed.note ? ' · ' + packed.note : ''), true);
  } catch (err) { msg('itemFormMsg', '图片上传失败：' + (err && err.message || '未知错误')); }
}
function removePickedImage() { state.pendingImagePath = ''; state.pendingImageUrl = ''; state.imageRemoved = true; renderImagePreview(); }
function renderImagePreview() {
  const box = $('imagePreview'); if (!box) return;
  const url = state.pendingImageUrl;
  box.innerHTML = url
    ? `<div class="img-preview"><img src="${esc(url)}" alt="预览" data-zoom-self="1"><button type="button" id="removeImageBtn" class="btn btn-ghost img-remove">移除</button></div>`
    : '<div class="img-empty">未上传图片</div>';
  const rm = $('removeImageBtn'); if (rm) rm.addEventListener('click', removePickedImage);
  const pimg = box.querySelector('img[data-zoom-self]'); if (pimg) pimg.addEventListener('click', () => openZoom(url, '预览图'));
}
// ========== 大图预览 ==========
function openZoom(url, name) {
  if (!url) return;
  state.zoomUrl = url;
  $('zoomImg').src = url;
  $('zoomName').textContent = name || '';
  $('zoomBox').classList.remove('hidden');
}
function closeZoom() { $('zoomBox').classList.add('hidden'); $('zoomImg').src = ''; state.zoomUrl = ''; }
async function loadImageUrls(items) {
  const paths = items.filter((i) => i.imagePath).map((i) => i.imagePath);
  if (!paths.length) { state.imageUrls = {}; return; }
  try {
    const r = await cloud.storage.createSignedUrls(paths, 600);
    if (r.error || !Array.isArray(r.data)) {
      // 批量失败时逐个回退，避免一张失败导致全部不显示
      const map = {};
      for (const p of paths) {
        try { const s = await cloud.storage.createSignedUrl(p, 3600); if (s && s.data && s.data.signedUrl) map[p] = s.data.signedUrl; } catch (e) { /* ignore */ }
      }
      state.imageUrls = map;
      return;
    }
    const map = {};
    r.data.forEach((x, idx) => {
      const url = x && (x.signedUrl || x.signedURL);
      if (!url) return;
      const key = paths[idx]; // 按入参顺序一一对应，最可靠
      if (key) map[key] = url;
      if (x && x.path) map[x.path] = url; // 兼容返回路径作为别名
    });
    state.imageUrls = map;
  } catch (e) { state.imageUrls = {}; }
}

// ========== 对话 ==========
async function loadModels() {
  try {
    const models = await cloud.llm.models.list();
    const usable = (models || []).filter((m) => m.disabled !== true && m.enabled !== false);
    state.models = usable;
    const preferred = usable.find((m) => m.id === 'auto') || usable[0];
    state.modelId = preferred ? preferred.id : '';
    $('modelSel').innerHTML = usable.map((m) => `<option value="${esc(m.id)}" ${m.id === state.modelId ? 'selected' : ''}>${esc(m.name || m.id)}</option>`).join('');
  } catch (e) { $('modelSel').innerHTML = '<option>无可用模型</option>'; }
}
function inventoryContext(items) {
  if (!items.length) return '当前库存系统里没有任何物料记录。';
  const lines = items.slice(0, MAX_CONTEXT_ITEMS).map((i, n) => {
    const p = [`${n + 1}. ${i.name}`, `分区=${i.category}`, `数量=${i.quantity}${i.unit}`, `阈值=${i.threshold}${i.unit}`];
    if (i.spec) p.push(`规格=${i.spec}`);
    if (i.location) p.push(`位置=${i.location}`);
    if (i.supplier) p.push(`供应商=${i.supplier}`);
    if (i.verifyDate) p.push(`校验日期=${i.verifyDate}${i.isVerifyDue ? '(需关注)' : ''}`);
    if (i.expiryDate) p.push(`有效期=${i.expiryDate}${i.isExpired ? '(已过期)' : i.isExpiring ? '(即将过期)' : ''}`);
    if (i.note) p.push(`备注=${i.note}`);
    p.push(`状态=${statusOf(i).label}`);
    return p.join('，');
  });
  let t = `当前库存共 ${items.length} 条：\n${lines.join('\n')}`;
  if (items.length > MAX_CONTEXT_ITEMS) t += `\n（仅显示前 ${MAX_CONTEXT_ITEMS} 条）`;
  return t;
}
const SYSTEM_PROMPT = '你是库存管理助手，只根据提供的库存数据回答，不要编造。规则：1) 问某物料时回答数量、阈值、分区、位置、校验日期、有效期并判断状态；2) 问偏低/临期/待校验时列出对应物料；3) 问汇总时给出总数、各分区数量、偏低和临期数量；4) 回答简洁，用中文，不整表重复输出；5) 数据里没有的物料明确说"库存记录中没有这个物料"。';
function appendMsg(role, content) {
  const box = $('chatBox');
  const hint = box.querySelector('.chat-hint'); if (hint) hint.remove();
  const el = document.createElement('div');
  el.className = `msg ${role}`;
  if (role === 'assistant') el.innerHTML = `<div class="msg-avatar">AI</div><div class="msg-bubble"></div>`;
  else el.innerHTML = `<div class="msg-bubble"></div>`;
  el.querySelector('.msg-bubble').textContent = content;
  box.appendChild(el); box.scrollTop = box.scrollHeight;
  return el.querySelector('.msg-bubble');
}
function llmErr(e) {
  const code = e && e.error && e.error.code;
  if (code === 'quota_rate_limited') return '请求太频繁，请稍后再试';
  if (typeof code === 'string' && code.startsWith('quota_')) return '模型额度已用完';
  if (typeof code === 'string' && (code.startsWith('auth_') || code.startsWith('request_'))) return '模型配置有误，请稍后再试';
  return (e && e.error && e.error.message) || '请求失败，请重试';
}
async function sendChat() {
  if (state.controller) return;
  const q = ($('chatInput').value || '').trim();
  if (!q) return;
  if (!state.modelId) { msg('chatMsg', '没有可用模型'); return; }
  $('chatInput').value = ''; msg('chatMsg', '');
  appendMsg('user', q); const bubble = appendMsg('assistant', '');
  state.controller = new AbortController();
  $('chatSend').classList.add('hidden'); $('chatStop').classList.remove('hidden');
  let ctx = '';
  try {
    const { data, error } = await cloud.database.from('inventory_items').select('*').order('updated_at', { ascending: false });
    ctx = error ? '（库存数据读取失败）' : inventoryContext((data || []).map(fromRow));
  } catch (e) { ctx = '（库存数据读取失败）'; }
  let answer = '';
  try {
    for await (const chunk of cloud.llm.chat.completions.create({
      model: state.modelId,
      messages: [{ role: 'system', content: SYSTEM_PROMPT + '\n\n以下是当前库存数据：\n' + ctx }, { role: 'user', content: q }],
      stream: true, signal: state.controller.signal,
    })) {
      const d = chunk.choices && chunk.choices[0] && chunk.choices[0].delta;
      if (d && d.content) { answer += d.content; bubble.textContent = answer; $('chatBox').scrollTop = $('chatBox').scrollHeight; }
    }
  } catch (e) { if (!(e && e.name === 'AbortError')) msg('chatMsg', llmErr(e)); }
  finally { state.controller = null; $('chatSend').classList.remove('hidden'); $('chatStop').classList.add('hidden'); }
}

// ========== 视图切换 ==========
function switchView(view) {
  state.view = view;
  document.querySelectorAll('.nav-item').forEach((b) => b.classList.toggle('active', b.dataset.view === view));
  ['inventory', 'alerts', 'chat', 'categories', 'changes'].forEach((v) => { const el = $('view' + v.charAt(0).toUpperCase() + v.slice(1)); if (el) el.classList.toggle('hidden', v !== view); });
  if (view === 'alerts') renderAlerts();
  if (view === 'changes') loadChanges();
}

// ========== 事件 ==========
function bindEvents() {
  $('tabLogin').addEventListener('click', () => setAuthMode('login'));
  $('tabSignup').addEventListener('click', () => setAuthMode('signup'));
  $('forgotBtn').addEventListener('click', showReset);
  $('resetBackBtn').addEventListener('click', () => setAuthMode('login'));
  $('loginBtn').addEventListener('click', doLogin);
  $('signupBtn').addEventListener('click', doSignup);
  $('sendCodeBtn').addEventListener('click', sendSignupCode);
  $('resetSendBtn').addEventListener('click', sendResetCode);
  $('resetBtn').addEventListener('click', doReset);
  ['loginPassword', 'signupPassword2'].forEach((id) => $(id).addEventListener('keydown', (e) => { if (e.key === 'Enter') { id === 'loginPassword' ? doLogin() : doSignup(); } }));
  $('logoutBtn').addEventListener('click', logout);
  const chip = $('userName'); if (chip) { chip.style.cursor = 'pointer'; chip.title = '点击修改用户名'; chip.addEventListener('click', openNameEditor); }

  document.querySelectorAll('.nav-item').forEach((b) => b.addEventListener('click', () => switchView(b.dataset.view)));
  $('bellBtn').addEventListener('click', () => switchView('alerts'));
  $('searchInput').addEventListener('input', (e) => { state.keyword = e.target.value; renderItems(); });
  $('statusFilter').addEventListener('change', (e) => { state.statusFilter = e.target.value; renderItems(); });
  $('sortBy').addEventListener('change', (e) => { state.sortBy = e.target.value; renderItems(); });

  $('addBtn').addEventListener('click', () => openItemModal(null));
  $('itemArea').addEventListener('click', (e) => {
    const z = e.target.closest('.item-thumb[data-zoom]');
    if (z) { e.stopPropagation(); openZoom(z.dataset.zoom, z.dataset.zoomName); return; }
    const card = e.target.closest('.item'); if (!card) return;
    const item = state.items.find((i) => String(i.id) === String(card.dataset.id));
    if (item) openItemModal(item);
  });
  const zb = $('zoomBox');
  if (zb) {
    zb.addEventListener('click', (e) => { if (e.target === zb || e.target.closest('[data-close="zoom"]')) closeZoom(); });
    document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && !$('zoomBox').classList.contains('hidden')) closeZoom(); });
  }
  $('saveItemBtn').addEventListener('click', saveItem);
  $('deleteItemBtn').addEventListener('click', deleteItem);
  const fImg = $('fImageFile'); if (fImg) fImg.addEventListener('change', onImagePicked);
  const pickBtn = $('pickImageBtn'); if (pickBtn) pickBtn.addEventListener('click', pickImage);
  document.querySelectorAll('[data-close="item"]').forEach((el) => el.addEventListener('click', () => { $('itemModal').classList.add('hidden'); state.editingId = null; }));

  $('addCatBtn').addEventListener('click', () => {
    state.editingCatId = null; $('catModalTitle').textContent = '新增分区';
    $('cName').value = ''; $('cOwner').value = ''; $('cNote').value = '';
    $('deleteCatBtn').classList.add('hidden'); msg('catFormMsg', '');
    $('catModal').classList.remove('hidden');
  });
  $('saveCatBtn').addEventListener('click', saveCat);
  $('deleteCatBtn').addEventListener('click', deleteCat);
  document.querySelectorAll('[data-close="cat"]').forEach((el) => el.addEventListener('click', () => { $('catModal').classList.add('hidden'); state.editingCatId = null; }));

  $('modelSel').addEventListener('change', (e) => { state.modelId = e.target.value; });
  document.querySelectorAll('.hint').forEach((b) => b.addEventListener('click', () => { $('chatInput').value = b.dataset.q; sendChat(); }));
  $('chatSend').addEventListener('click', sendChat);
  $('chatStop').addEventListener('click', () => { if (state.controller) state.controller.abort(); });
  $('chatInput').addEventListener('keydown', (e) => { if (e.key === 'Enter') sendChat(); });
}

async function start() {
  bindEvents();
  const ok = await restoreSession();
  if (ok) enterApp(); else { $('authView').classList.remove('hidden'); setAuthMode('login'); }
}
start();
