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
const MAX_CONTEXT_CHANGES = 200; // 问答最多带上的变更记录条数
const WARN_DAYS = 30;        // 有效期预警：30 天内到期
const VERIFY_WARN_DAYS = 60; // 校验预警：有效期前 2 个月提醒（设备每年校准一次，校验日期为上次校准日）
const IMG_MAX_BYTES = 5 * 1024 * 1024; // 单张图片上限 5MB
// 只有设备类分区参与校验/未校验判断；耗材、原料、工具等分区不产生校验提醒
function isVerifyCategory(cat) { return /设备/.test(String(cat || '')); }
// 电脑区（纯人工判定分区）：不填数量/单位/阈值/校验/有效期，异常完全靠人工状态判断
function isManualOnlyCategory(cat) { return /电脑/.test(String(cat || '')); }
const MANUAL_STATUS = {
  '': { label: '自动判断', cls: '', key: '' },
  normal: { label: '正常', cls: 'green', key: 'normal' },
  abnormal: { label: '异常', cls: 'red', key: 'abnormal' },
  repair: { label: '维修中', cls: 'amber', key: 'repair' },
  disabled: { label: '停用', cls: 'gray', key: 'disabled' },
};
const MANUAL_ALERT_KEYS = ['abnormal', 'repair', 'disabled'];

const state = {
  session: null, user: null, displayName: '', role: 'user', editPermission: false,
  items: [], cats: [], requests: [], members: [], myRequest: null,
  view: 'inventory', activeCat: null,
  keyword: '', statusFilter: 'all', sortBy: 'updated',
  editingId: null, editingCatId: null,
  pendingImagePath: '', pendingImageUrl: '', imageRemoved: false,
  imageUrls: {}, zoomUrl: '',
  pendingOtp: null, countdownTimer: null,
  models: [], modelId: '',
  importPlan: null,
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
  const verifyable = isVerifyCategory(row.category);
  const manualOnly = isManualOnlyCategory(row.category); // 电脑区不参与任何自动异常判断
  return {
    id: row.id, name: row.name || '', category: row.category || '未分类',
    quantity: num(row.quantity), threshold: num(row.threshold), unit: row.unit || '',
    spec: row.spec || '', supplier: row.supplier || '', location: row.location || '', note: row.note || '',
    custodian: row.custodian || '', assetTag: row.asset_tag || '',
    imagePath: row.image_path || '',
    manualStatus: row.manual_status || '',
    manualOnly,
    verifyDate: row.verify_date ? fmtDate(row.verify_date) : '',
    expiryDate: row.expiry_date ? fmtDate(row.expiry_date) : '',
    expDays, verDays,
    isLow: !manualOnly && num(row.quantity) <= num(row.threshold),
    isExpiring: !manualOnly && expDays !== null && expDays >= 0 && expDays <= WARN_DAYS,
    isExpired: !manualOnly && expDays !== null && expDays < 0,
    // 待校验仅设备类分区生效，覆盖整个 60 天窗口含超期（超期后一直「未校验」直到重新校验）
    isVerifyDue: !manualOnly && verifyable && expDays !== null && expDays <= VERIFY_WARN_DAYS,
    isVerifyOverdue: !manualOnly && verifyable && expDays !== null && expDays < 0 && !!row.verify_date,
    updatedBy: row.updated_by || '', updatedAt: row.updated_at || '',
  };
}
function catColor(name) {
  const colors = ['#2563eb', '#7c3aed', '#059669', '#d97706', '#dc2626', '#0891b2', '#db2777'];
  let h = 0; for (let i = 0; i < name.length; i++) h = (h * 31 + name.charCodeAt(i)) >>> 0;
  return colors[h % colors.length];
}

// ========== 认证 ==========
function resetAuthSubmitButtons() {
  // 退出登录 / 切换 tab 时恢复提交按钮，避免停留在「登录中...」等禁用态
  const resets = [['loginBtn', '登录'], ['signupBtn', '注册'], ['resetBtn', '重置密码']];
  for (const [id, label] of resets) {
    const b = $(id);
    if (b) { b.disabled = false; b.textContent = label; }
  }
}
function setAuthMode(mode) {
  resetAuthSubmitButtons();
  state.authMode = mode;
  $('tabLogin').classList.toggle('active', mode === 'login');
  $('tabSignup').classList.toggle('active', mode === 'signup');
  $('loginForm').classList.toggle('hidden', mode !== 'login');
  $('signupForm').classList.toggle('hidden', mode !== 'signup');
  $('resetForm').classList.add('hidden');
  msg('authMsg', '');
}
function showReset() { resetAuthSubmitButtons(); state.authMode = 'reset'; $('loginForm').classList.add('hidden'); $('signupForm').classList.add('hidden'); $('resetForm').classList.remove('hidden'); msg('authMsg', ''); }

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
  state.session = null; state.user = null; state.displayName = ''; state.role = 'user'; state.editPermission = false;
  state.items = []; state.cats = []; state.requests = []; state.members = []; state.myRequest = null;
  applyPermissionUI();
  $('mainView').classList.add('hidden'); $('authView').classList.remove('hidden');
  setAuthMode('login');
}

function enterApp() {
  const s = state.session && (state.session.session || state.session);
  const user = (s && (s.user || s)) || {};
  state.user = user;
  $('authView').classList.add('hidden'); $('mainView').classList.remove('hidden');
  applyPermissionUI();
  loadProfile();
  loadCats(); loadItems(); loadModels();
}
function refreshUserChip() {
  const name = state.displayName || (state.user && (state.user.email || state.user.name)) || '用户';
  $('userName').textContent = name;
  $('avatar').textContent = name.charAt(0).toUpperCase();
  const badge = $('permBadge');
  if (badge) {
    badge.textContent = isAdmin() ? '管理员' : (state.editPermission ? '可编辑' : '只读');
    badge.className = 'perm-badge ' + (isAdmin() ? 'admin' : state.editPermission ? 'editor' : 'viewer');
  }
}
function applyPermissionUI() {
  document.body.classList.toggle('readonly', !canEdit());
  document.body.classList.toggle('is-admin', isAdmin());
  const a = $('addBtn'); if (a) a.classList.toggle('hidden', !canEdit());
  const ac = $('addCatBtn'); if (ac) ac.classList.toggle('hidden', !canEdit());
  const nav = $('navAdmin'); if (nav) nav.classList.toggle('hidden', !isAdmin());
  refreshUserChip();
}
async function openUserModal() {
  const input = $('uName'); if (input) input.value = state.displayName || '';
  await loadMyRequest();
  renderPermStatus();
  msg('userFormMsg', '');
  $('userModal').classList.remove('hidden');
}
function renderPermStatus() {
  const el = $('permStatusText'); if (!el) return;
  let t = isAdmin() ? '你是管理员，拥有全部编辑与权限管理权限。'
    : (state.editPermission ? '你已获得编辑权限，可以新增和修改物料。' : '当前为只读账号：可浏览库存、查看告警和问答；需要编辑请先申请权限。');
  const r = state.myRequest;
  if (r && !isAdmin() && !state.editPermission) {
    const label = r.status === 'pending' ? '审核中' : r.status === 'approved' ? '已批准' : '已驳回';
    t += ` 最近申请：${label}${r.reason ? '（' + r.reason + '）' : ''}。`;
  }
  el.textContent = t;
  const box = $('permApplyBox');
  if (box) box.classList.toggle('hidden', canEdit() || (r && r.status === 'pending'));
}
async function saveUserName() {
  const val = ($('uName').value || '').trim();
  if (!val) { msg('userFormMsg', '用户名不能为空'); return; }
  const ok = await upsertProfile(val);
  msg('userFormMsg', ok ? '用户名已更新' : '保存失败，请重试', ok);
  if (ok) { refreshUserChip(); loadChanges(); }
}
async function applyPermission() {
  const reason = ($('permReason').value || '').trim();
  if (!reason) { msg('userFormMsg', '请填写申请理由'); return; }
  const row = { user_id: currentUid(), display_name: state.displayName || actorName(), email: (state.user && state.user.email) || '', reason, status: 'pending' };
  const btn = $('applyPermBtn'); btn.disabled = true; btn.textContent = '提交中...';
  try {
    const r = await cloud.database.from('permission_requests').insert(row).select();
    if (r.error) { msg('userFormMsg', r.error.message || '申请失败'); btn.disabled = false; btn.textContent = '提交申请'; return; }
    state.myRequest = Array.isArray(r.data) ? r.data[0] : row;
    msg('userFormMsg', '申请已提交，请等待管理员审核', true);
    renderPermStatus();
  } catch (e) { msg('userFormMsg', '申请失败，请重试'); }
  btn.disabled = false; btn.textContent = '提交申请';
}
async function loadMyRequest() {
  try {
    const r = await cloud.database.from('permission_requests').select('*').eq('user_id', currentUid()).order('created_at', { ascending: false }).limit(1);
    state.myRequest = (r.data && r.data[0]) || null;
  } catch (e) { state.myRequest = null; }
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
    // 切换分区时重置状态筛选和搜索，显示该分区的全部物料，避免残留条件
    state.statusFilter = 'all';
    state.keyword = '';
    const sel = $('statusFilter'); if (sel) sel.value = 'all';
    const si = $('searchInput'); if (si) si.value = '';
    switchView('inventory'); // 从分区管理页点分区时，自动回到库存列表
    renderCatNav(); renderStats(); renderItems(); updatePageHead();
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
  const ms = item.manualStatus && MANUAL_STATUS[item.manualStatus];
  if (ms && ms.key) return { key: ms.key, label: ms.label, cls: ms.cls };
  // 电脑区没有人工标记时不做任何自动判定
  if (item.manualOnly) return { key: 'normal', label: '待人工判定', cls: '' };
  if (item.isVerifyOverdue) return { key: 'verify', label: '未校验', cls: 'red' };
  if (item.isExpired) return { key: 'exp', label: '已过期', cls: 'red' };
  if (item.isLow) return { key: 'low', label: '库存偏低', cls: 'red' };
  if (item.isExpiring) return { key: 'exp', label: '即将过期', cls: 'amber' };
  if (item.isVerifyDue) return { key: 'verify', label: '待校验', cls: 'purple' };
  return { key: 'normal', label: '正常', cls: 'green' };
}
function matchesStatus(i, key) {
  if (key === 'all') return true;
  if (key === 'low') return i.isLow && !i.manualStatus;
  if (key === 'exp') return (i.isExpired || i.isExpiring) && !i.manualStatus;
  if (key === 'verify') return i.isVerifyDue && !i.manualStatus;
  if (key === 'manual') return MANUAL_ALERT_KEYS.includes(i.manualStatus);
  if (i.manualStatus) return i.manualStatus === key;
  return statusOf(i).key === key;
}
function renderAll() { renderStats(); renderItems(); renderAlerts(); updateBell(); }
function renderStats() {
  // 统计卡片跟随当前分区：切到某个分区时只统计该分区的物料
  const scoped = state.activeCat ? state.items.filter((i) => i.category === state.activeCat) : state.items;
  const auto = scoped.filter((i) => !i.manualStatus);
  // 物料总数按「数量」求和（如 2pcs + 1pcs + 1pcs = 4），条目数放在副标题里
  const totalQty = scoped.reduce((sum, i) => sum + (Number(i.quantity) || 0), 0);
  $('statTotal').textContent = totalQty;
  const totalHint = $('statTotalHint');
  if (totalHint) totalHint.textContent = `共 ${scoped.length} 项 · 数量合计 · 点击查看`;
  $('navAllCount').textContent = state.items.length; // 侧边栏「全部物料」始终是全局条目数
  $('statLow').textContent = auto.filter((i) => i.isLow).length;
  $('statExp').textContent = auto.filter((i) => i.isExpired || i.isExpiring).length;
  $('statVerify').textContent = auto.filter((i) => i.isVerifyDue).length;
  const sm = $('statManual'); if (sm) sm.textContent = scoped.filter((i) => MANUAL_ALERT_KEYS.includes(i.manualStatus)).length;
  // 电脑区（纯人工判定）隐藏全部自动告警卡片：库存偏低 / 有效期预警 / 待校验
  const manualCat = !!state.activeCat && isManualOnlyCategory(state.activeCat);
  const verifyCard = document.querySelector('.stat[data-filter="verify"]');
  if (verifyCard) verifyCard.classList.toggle('hidden', manualCat || (!!state.activeCat && !isVerifyCategory(state.activeCat)));
  const lowCard = document.querySelector('.stat[data-filter="low"]');
  if (lowCard) lowCard.classList.toggle('hidden', manualCat);
  const expCard = document.querySelector('.stat[data-filter="exp"]');
  if (expCard) expCard.classList.toggle('hidden', manualCat);
}
function filteredItems() {
  const kw = state.keyword.trim().toLowerCase();
  let list = state.items.filter((i) => {
    if (state.activeCat && i.category !== state.activeCat) return false;
    if (!matchesStatus(i, state.statusFilter)) return false;
    if (!kw) return true;
    return [i.name, i.spec, i.location, i.note, i.supplier, i.category, i.custodian, i.assetTag].join(' ').toLowerCase().includes(kw);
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
    const border = st.cls === 'red' ? 'alert-low' : st.cls === 'amber' ? 'alert-exp' : st.cls === 'purple' ? 'alert-verify' : '';
    const tags = [`<span class="tag ${st.cls}">${st.label}</span>`, `<span class="tag blue">${esc(i.category)}</span>`];
    if (i.isVerifyDue && st.key !== 'verify' && !i.manualStatus) tags.push(`<span class="tag purple">${i.isExpired ? '未校验' : '待校验'}</span>`);
    if (i.manualOnly) tags.push('<span class="tag gray">人工判定</span>');
    if (i.spec) tags.push(`<span class="tag">${esc(i.spec)}</span>`);
    const meta = [];
    if (i.assetTag) meta.push(['资产编号', i.assetTag]);
    if (i.custodian) meta.push(['保管人', i.custodian]);
    // 电脑区不展示数量/阈值/有效期/校验，异常只看人工状态
    if (!i.manualOnly) {
      if (i.threshold) meta.push(['告警阈值', `${i.threshold}${i.unit}`]);
      if (isVerifyCategory(i.category)) meta.push(['上次校验', i.verifyDate || '未设置', '']);
      meta.push(['有效期至', i.expiryDate || '未设置', i.isExpired ? 'danger' : (i.isExpiring || i.isVerifyDue) ? 'warn' : '']);
    }
    if (i.location) meta.push(['存放位置', i.location]);
    if (i.supplier) meta.push(['供应商', i.supplier]);
    if (i.manualStatus) meta.push(['人工状态', (MANUAL_STATUS[i.manualStatus] || {}).label || i.manualStatus]);
    meta.push(['最近更新', fmtTime(i.updatedAt)]);
    const thumb = i.imagePath && state.imageUrls[i.imagePath]
      ? `<div class="item-thumb" data-zoom="${esc(state.imageUrls[i.imagePath])}" data-zoom-name="${esc(i.name)}" title="点击放大查看"><img src="${esc(state.imageUrls[i.imagePath])}" alt="${esc(i.name)}"><span class="zoom-hint">🔍</span></div>` : '';
    return `<div class="item ${border}" data-id="${i.id}">
      <div class="item-head">${thumb}<span class="item-name">${esc(i.name)}</span>${i.manualOnly ? '' : `<span class="item-qty ${i.isLow ? 'low' : ''}">${i.quantity}<small style="font-size:12px;font-weight:400"> ${esc(i.unit)}</small></span>`}</div>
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
    if (i.manualStatus) {
      if (MANUAL_ALERT_KEYS.includes(i.manualStatus)) out.push({ type: 'manual', item: i, text: `人工标记：${MANUAL_STATUS[i.manualStatus].label}`, order: 4 });
      return; // 人工状态优先：标记后不再按日期/数量产生自动告警
    }
    if (i.isLow) out.push({ type: 'low', item: i, text: `库存 ${i.quantity}${i.unit}，阈值 ${i.threshold}${i.unit}`, order: 0 });
    if (i.isExpired) {
      if (i.isVerifyOverdue) out.push({ type: 'ver', item: i, text: `有效期已过 ${Math.abs(i.expDays)} 天，仍未校验（${i.expiryDate}）`, order: 3 });
      else out.push({ type: 'exp', item: i, text: `已过期 ${Math.abs(i.expDays)} 天`, order: 1 });
    } else if (i.isExpiring) out.push({ type: 'exp', item: i, text: `${i.expDays === 0 ? '今天到期' : `${i.expDays} 天后到期`}（${i.expiryDate}）`, order: 2 });
    if (i.isVerifyDue && i.expDays >= 0) out.push({ type: 'ver', item: i, text: `有效期至 ${i.expiryDate}（还有 ${i.expDays} 天，该安排校验了）`, order: 3 });
  });
  return out.sort((a, b) => a.order - b.order);
}
function renderAlerts() {
  const alerts = allAlerts();
  const low = alerts.filter((a) => a.type === 'low').length;
  const exp = alerts.filter((a) => a.type === 'exp').length;
  const ver = alerts.filter((a) => a.type === 'ver').length;
  const manual = alerts.filter((a) => a.type === 'manual').length;
  $('alertLowN').textContent = low; $('alertExpN').textContent = exp; $('alertVerN').textContent = ver;
  const am = $('alertManualN'); if (am) am.textContent = manual;
  const iconMap = { low: '📉', exp: '⏳', ver: '🔍', manual: '🚫' };
  const labelMap = { low: '库存偏低', exp: '有效期预警', ver: '校验提醒', manual: '人工状态' };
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
  if (dot) {
    dot.textContent = n > 99 ? '99+' : n;
    dot.classList.toggle('hidden', n === 0);
  }
  // 侧边栏「告警中心」徽标：四类告警（库存偏低/即将过期/待校验/人工标记）全部汇总
  const nav = $('navAlertCount');
  if (nav) nav.textContent = n;
}

// ========== 分区管理 ==========
function renderCatTable() {
  $('catTable').innerHTML = state.cats.map((c) => `
    <div class="cat-row" data-id="${c.id}">
      <span class="cat-dot" style="background:${catColor(c.name)}"></span>
      <span class="cat-row-name">${esc(c.name)}</span>
      <span class="cat-row-note">${esc(c.note) || '—'}</span>
      <span class="cat-row-owner">${esc(c.owner) || '未指定'}</span>
      <button class="btn btn-ghost edit-cat editor-only" type="button">编辑</button>
    </div>`).join('') || '<div class="empty">暂无分区</div>';
  $('catTable').querySelectorAll('.edit-cat').forEach((btn) => btn.addEventListener('click', () => {
    if (!requireEdit()) return;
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
  if (!requireEdit()) return;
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
  if (!requireEdit()) return;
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
// 电脑区：隐藏数量/单位/阈值/校验/有效期，只留保管人+资产编号+人工状态
function applyCategoryFields() {
  const cat = ($('fCategory') && $('fCategory').value) || '';
  const manualOnly = isManualOnlyCategory(cat);
  const autoFields = ['fQuantity', 'fThreshold', 'fUnit', 'fVerify', 'fExpiry'];
  autoFields.forEach((id) => {
    const el = $(id); if (!el) return;
    const field = el.closest('.field') || el.parentElement;
    if (field) field.classList.toggle('hidden', manualOnly);
    el.disabled = manualOnly || !canEdit();
  });
  const hint = $('itemAutoHint');
  if (hint) hint.classList.toggle('hidden', !manualOnly);
  const mh = $('manualFieldHint');
  if (mh) mh.textContent = manualOnly ? '电脑区异常完全由人工状态判定，请在此选择' : '手动优先，留空按日期/数量自动判断';
}
function openItemModal(item) {
  if (!item && !requireEdit()) return;
  state.editingId = item ? item.id : null;
  const ro = !canEdit();
  $('itemModalTitle').textContent = ro ? '查看物料（只读）' : (item ? '编辑物料' : '新增物料');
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
  $('fCustodian').value = item ? (item.custodian || '') : '';
  $('fAssetTag').value = item ? (item.assetTag || '') : '';
  $('fNote').value = item ? item.note : '';
  const fm = $('fManual'); if (fm) fm.value = item ? (item.manualStatus || '') : '';
  applyCategoryFields();
  state.pendingImagePath = item ? item.imagePath : '';
  state.pendingImageUrl = item && item.imagePath ? (state.imageUrls[item.imagePath] || '') : '';
  state.imageRemoved = false;
  renderImagePreview();
  $('deleteItemBtn').classList.toggle('hidden', !item || ro);
  $('saveItemBtn').classList.toggle('hidden', ro);
  $('pickImageBtn').classList.toggle('hidden', ro);
  const removeBtn = $('removeImageBtn'); if (removeBtn) removeBtn.classList.toggle('hidden', ro);
  const modal = $('itemModal');
  modal.querySelectorAll('input, select, textarea').forEach((el) => { el.disabled = ro; });
  msg('itemFormMsg', ro ? '只读账号：需要编辑权限请联系管理员' : '');
  modal.classList.remove('hidden');
}
async function saveItem() {
  if (!requireEdit()) return;
  const name = ($('fName').value || '').trim();
  if (!name) { msg('itemFormMsg', '请填写物料名称'); return; }
  const category = $('fCategory').value || '未分类';
  const manualOnly = isManualOnlyCategory(category);
  const row = {
    name, category, spec: ($('fSpec').value || '').trim(),
    quantity: manualOnly ? 0 : num($('fQuantity').value),
    threshold: manualOnly ? 0 : num($('fThreshold').value),
    unit: manualOnly ? '' : ($('fUnit').value || '').trim(),
    supplier: ($('fSupplier').value || '').trim(), location: ($('fLocation').value || '').trim(),
    verify_date: manualOnly ? null : ($('fVerify').value || null),
    expiry_date: manualOnly ? null : ($('fExpiry').value || null),
    custodian: ($('fCustodian').value || '').trim(),
    asset_tag: ($('fAssetTag').value || '').trim(),
    note: ($('fNote').value || '').trim(), updated_by: state.user.name || state.user.email || '',
    image_path: state.imageRemoved ? '' : state.pendingImagePath,
    manual_status: ($('fManual').value || ''),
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
      const createSummary = isManualOnlyCategory(saved.category)
        ? `新增电脑区物料${saved.asset_tag ? '，资产编号 ' + saved.asset_tag : ''}`
        : `新增物料，初始数量 ${saved.quantity}${saved.unit || ''}`;
      await logChange(saved.id, saved.name, action, state.editingId ? diffSummary(oldRow, saved) : createSummary);
    }
    $('itemModal').classList.add('hidden'); state.editingId = null;
    await loadItems();
    if (saved) await logAlert(saved);
  } catch (e) { msg('itemFormMsg', '保存失败'); }
  btn.disabled = false; btn.textContent = '保存';
}
async function deleteItem() {
  if (!requireEdit()) return;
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
  if (i.manualStatus) {
    if (MANUAL_ALERT_KEYS.includes(i.manualStatus)) logs.push({ item_id: i.id, item_name: i.name, quantity: 0, threshold: 0, alert_type: 'manual_' + i.manualStatus, channel: 'manual' });
    for (const log of logs) { try { await cloud.database.from('alert_logs').insert(log); } catch (e) { /* ignore */ } }
    return;
  }
  if (i.isLow) logs.push({ item_id: i.id, item_name: i.name, quantity: i.quantity, threshold: i.threshold, alert_type: 'low_stock', channel: 'system' });
  if ((i.isExpired && !i.isVerifyOverdue) || i.isExpiring) logs.push({ item_id: i.id, item_name: i.name, quantity: i.expDays, threshold: WARN_DAYS, alert_type: 'expiry', channel: 'system' });
  if (i.isVerifyDue) logs.push({ item_id: i.id, item_name: i.name, quantity: i.expDays, threshold: VERIFY_WARN_DAYS, alert_type: 'verify', channel: 'system' });
  for (const log of logs) {
    try { await cloud.database.from('alert_logs').insert(log); } catch (e) { /* ignore */ }
  }
}

// ========== Excel 导入导出 ==========
const XLSX_HEADERS = ['物料名称*', '分区', '规格型号', '保管人', '设备资产编号', '数量', '告警阈值', '单位', '供应商', '存放位置', '上次校验日期', '有效期至', '人工状态', '备注'];
const XLSX_KEY_MAP = {
  '物料名称*': 'name', '物料名称': 'name', '名称': 'name',
  '分区': 'category', '规格型号': 'spec', '规格': 'spec', '数量': 'quantity', '告警阈值': 'threshold', '阈值': 'threshold',
  '单位': 'unit', '供应商': 'supplier', '供应商/品牌': 'supplier', '存放位置': 'location', '位置': 'location',
  '上次校验日期': 'verify_date', '校验日期': 'verify_date', '有效期至': 'expiry_date', '有效期': 'expiry_date',
  '保管人': 'custodian', '设备资产编号': 'asset_tag', '资产编号': 'asset_tag',
  '人工状态': 'manual_status', '备注': 'note',
};
const MANUAL_LABEL_TO_VALUE = { '自动判断': '', '正常': 'normal', '异常': 'abnormal', '维修中': 'repair', '停用': 'disabled' };
function cellDate(v) {
  if (v == null || v === '') return null;
  if (v instanceof Date && !isNaN(v.getTime())) return fmtDate(v);
  if (typeof v === 'number') { // Excel 序列号
    const d = XLSX.SSF.parse_date_code(v);
    if (d) return `${d.y}-${String(d.m).padStart(2, '0')}-${String(d.d).padStart(2, '0')}`;
  }
  const s = String(v).trim();
  if (!s) return null;
  // 兼容 yyyy/mm/dd、yyyy年m月d日 等
  const m = s.match(/^(\d{4})[\/\-年.](\d{1,2})[\/\-月.](\d{1,2})/);
  if (m) return `${m[1]}-${m[2].padStart(2, '0')}-${m[3].padStart(2, '0')}`;
  return s;
}
function exportExcel() {
  try {
    if (typeof XLSX === 'undefined') { window.alert('表格组件未加载，请刷新页面重试'); return; }
    const rows = state.items.map((i) => ({
      '物料名称*': i.name, '分区': i.category, '规格型号': i.spec,
      '保管人': i.custodian || '', '设备资产编号': i.assetTag || '',
      '数量': i.manualOnly ? '' : i.quantity, '告警阈值': i.manualOnly ? '' : i.threshold,
      '单位': i.manualOnly ? '' : i.unit, '供应商': i.supplier, '存放位置': i.location,
      '上次校验日期': i.manualOnly ? '' : (i.verifyDate || ''), '有效期至': i.manualOnly ? '' : (i.expiryDate || ''),
      '人工状态': (MANUAL_STATUS[i.manualStatus] || {}).label || '自动判断', '备注': i.note,
    }));
    const ws = XLSX.utils.json_to_sheet(rows.length ? rows : [Object.fromEntries(XLSX_HEADERS.map((h) => [h, '']))]);
    ws['!cols'] = [{ wch: 26 }, { wch: 12 }, { wch: 16 }, { wch: 14 }, { wch: 18 }, { wch: 8 }, { wch: 10 }, { wch: 8 }, { wch: 16 }, { wch: 16 }, { wch: 14 }, { wch: 14 }, { wch: 12 }, { wch: 34 }];
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, ws, '库存清单');
    XLSX.writeFile(wb, '库存管理系统_' + fmtDate(new Date().toISOString()) + '.xlsx');
  } catch (e) { window.alert('导出失败：' + (e && e.message)); }
}
function parseImportRows(rows) {
  const out = [];
  for (const r of rows) {
    const row = {};
    Object.keys(r).forEach((h) => {
      const key = XLSX_KEY_MAP[String(h).trim()];
      if (key) row[key] = r[h];
    });
    const name = row.name != null ? String(row.name).trim() : '';
    if (!name) continue;
    if (name.startsWith('#') || name.startsWith('例如')) continue; // 跳过示例行/说明行
    const note = row.note != null ? String(row.note).trim() : '';
    let manual = String(row.manual_status == null ? '' : row.manual_status).trim();
    manual = MANUAL_LABEL_TO_VALUE[manual] != null ? MANUAL_LABEL_TO_VALUE[manual] : (MANUAL_STATUS[manual] ? manual : '');
    const category = String(row.category == null ? '' : row.category).trim() || '未分类';
    const manualOnly = isManualOnlyCategory(category);
    out.push({
      name, note, category,
      spec: String(row.spec == null ? '' : row.spec).trim(),
      custodian: String(row.custodian == null ? '' : row.custodian).trim(),
      asset_tag: String(row.asset_tag == null ? '' : row.asset_tag).trim(),
      quantity: manualOnly ? 0 : num(row.quantity), threshold: manualOnly ? 0 : num(row.threshold),
      unit: manualOnly ? '' : (String(row.unit == null ? '' : row.unit).trim() || 'pcs'),
      supplier: String(row.supplier == null ? '' : row.supplier).trim(),
      location: String(row.location == null ? '' : row.location).trim(),
      verify_date: manualOnly ? null : cellDate(row.verify_date),
      expiry_date: manualOnly ? null : cellDate(row.expiry_date),
      manual_status: manual,
    });
  }
  return out;
}
function planImport(rows) {
  // 匹配规则：名称 + 备注 都一样才算更新已有，否则新增
  const existing = new Map();
  state.items.forEach((i) => existing.set(i.name + '\u0000' + (i.note || ''), i));
  const seen = new Set();
  return rows.map((r) => {
    const k = r.name + '\u0000' + r.note;
    let action = 'new', targetId = null;
    if (existing.has(k)) { action = 'update'; targetId = existing.get(k).id; }
    else if (seen.has(k)) { action = 'skip'; }
    seen.add(k);
    return { row: r, action, targetId };
  });
}
function renderImportPreview(plan) {
  const summary = $('importSummary');
  const u = plan.filter((p) => p.action === 'update').length;
  const n = plan.filter((p) => p.action === 'new').length;
  const s = plan.filter((p) => p.action === 'skip').length;
  summary.className = 'msg';
  summary.textContent = `共 ${plan.length} 行：更新 ${u} 条、新增 ${n} 条、重复跳过 ${s} 条。匹配规则：名称+备注完全相同才更新已有，否则新增。`;
  const cols = ['物料名称', '分区', '保管人', '设备资产编号', '数量', '有效期至', '备注', '操作'];
  $('importTable').innerHTML = '<thead><tr>' + cols.map((c) => `<th>${c}</th>`).join('') + '</tr></thead><tbody>' +
    plan.map((p) => {
      const r = p.row;
      const cls = p.action === 'update' ? 'imp-update' : p.action === 'new' ? 'imp-new' : 'imp-skip';
      const label = p.action === 'update' ? '更新已有' : p.action === 'new' ? '新增' : '重复跳过';
      return `<tr><td>${esc(r.name)}</td><td>${esc(r.category)}</td><td>${esc(r.custodian || '')}</td><td>${esc(r.asset_tag || '')}</td><td>${isManualOnlyCategory(r.category) ? '—' : r.quantity + esc(r.unit)}</td><td>${esc(r.expiry_date || '')}</td><td>${esc(r.note)}</td><td class="${cls}">${label}</td></tr>`;
    }).join('') + '</tbody>';
}
async function onImportPicked(e) {
  const file = e.target.files && e.target.files[0];
  e.target.value = '';
  if (!file) return;
  if (!requireEdit()) return;
  if (typeof XLSX === 'undefined') { window.alert('表格组件未加载，请刷新页面重试'); return; }
  try {
    const buf = await file.arrayBuffer();
    const wb = XLSX.read(buf, { type: 'array', cellDates: true });
    const ws = wb.Sheets[wb.SheetNames[0]];
    const rows = XLSX.utils.sheet_to_json(ws, { defval: '' });
    const parsed = parseImportRows(rows);
    if (!parsed.length) { window.alert('没有读到有效数据。请确认第一行是表头，且「物料名称」列有内容。'); return; }
    state.importPlan = planImport(parsed);
    renderImportPreview(state.importPlan);
    $('importModal').classList.remove('hidden');
  } catch (err) { window.alert('解析 Excel 失败：' + (err && err.message)); }
}
async function confirmImport() {
  if (!requireEdit()) return;
  const plan = state.importPlan || [];
  if (!plan.length) return;
  const actionable = plan.filter((p) => p.action !== 'skip');
  if (!actionable.length) { msg('importMsg', '没有可导入的数据'); return; }
  const btn = $('confirmImportBtn');
  btn.disabled = true; btn.textContent = '导入中...';
  let ok = 0, fail = 0;
  const actor = state.user.name || state.user.email || '';
  for (const p of actionable) {
    const r = p.row;
    const row = {
      name: r.name, category: r.category, spec: r.spec, quantity: r.quantity, threshold: r.threshold, unit: r.unit,
      supplier: r.supplier, location: r.location,
      custodian: r.custodian || '', asset_tag: r.asset_tag || '',
      verify_date: r.verify_date || null, expiry_date: r.expiry_date || null,
      note: r.note, manual_status: r.manual_status, updated_by: actor,
    };
    try {
      const res = p.action === 'update'
        ? await cloud.database.from('inventory_items').update(row).eq('id', p.targetId).select()
        : await cloud.database.from('inventory_items').insert(row).select();
      if (res.error) { fail++; console.warn('导入失败', r.name, res.error.message); continue; }
      const saved = Array.isArray(res.data) ? res.data[0] : null;
      const desc = isManualOnlyCategory(r.category)
        ? (r.asset_tag ? `资产编号 ${r.asset_tag}` : '电脑区物料')
        : `数量 ${r.quantity}${r.unit}`;
      const summary = p.action === 'update' ? `Excel 导入更新：${desc}` : `Excel 导入新增：${desc}`;
      await logChange(saved ? saved.id : p.targetId, r.name, p.action === 'update' ? 'update' : 'create', summary);
      if (saved) { try { await logAlert(saved); } catch (e) { /* ignore */ } }
      ok++;
    } catch (e) { fail++; console.warn('导入异常', r.name, e && e.message); }
  }
  btn.disabled = false; btn.textContent = '确认导入';
  state.importPlan = null;
  $('importModal').classList.add('hidden');
  await loadItems();
  window.alert(`导入完成：成功 ${ok} 条，失败 ${fail} 条。`);
}

// ========== 变更记录 ==========
const FIELD_LABELS = {
  name: '名称', category: '分区', spec: '规格', quantity: '数量', threshold: '阈值', unit: '单位',
  supplier: '供应商', location: '位置', verify_date: '校验日期', expiry_date: '有效期', note: '备注', image_path: '图片', manual_status: '人工状态',
  custodian: '保管人', asset_tag: '设备资产编号',
};
function actorName() { return state.displayName || (state.user && (state.user.email || state.user.name)) || '未命名用户'; }
function isAdmin() { return state.role === 'admin'; }
function canEdit() { return isAdmin() || state.editPermission === true; }
function requireEdit() {
  if (canEdit()) return true;
  window.alert('当前是只读账号。请点击右上角用户名，申请编辑权限后再操作。');
  return false;
}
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
    const { data, error } = await cloud.database.from('user_profiles').select('display_name, role, edit_permission').eq('user_id', uid).maybeSingle();
    if (error) return;
    state.displayName = (data && data.display_name) || '';
    state.role = (data && data.role) || 'user';
    state.editPermission = !!(data && data.edit_permission);
    applyPermissionUI();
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
  const actionMeta = { create: ['新增', 'create'], update: ['修改', 'update'], delete: ['删除', 'delete'], category: ['分区', 'category'], permission: ['权限', 'permission'] };
  box.innerHTML = (state.changes || []).length ? state.changes.map((c) => {
    const [label, kind] = actionMeta[c.action] || [c.action, 'update'];
    return `<div class="change-row">
      <div class="change-badge ${kind}">${esc(label)}</div>
      <div class="change-main"><div class="change-name">${esc(c.item_name)}</div><div class="change-summary">${esc(c.summary) || '—'}</div></div>
      <div class="change-meta"><div>${esc(c.actor)}</div><div class="change-time">${fmtTime(c.created_at)}</div></div>
    </div>`;
  }).join('') : '<div class="empty"><div class="empty-icon">📝</div><div>暂无变更记录</div></div>';
}

// ========== 权限管理 ==========
async function loadAdmin() {
  if (!isAdmin()) return;
  try {
    const [reqRes, memRes] = await Promise.all([
      cloud.database.from('permission_requests').select('*').order('created_at', { ascending: false }).limit(200),
      cloud.database.from('user_profiles').select('*').order('created_at', { ascending: true }),
    ]);
    state.requests = reqRes.data || [];
    state.members = memRes.data || [];
  } catch (e) { state.requests = []; state.members = []; }
  renderRequests(); renderMembers();
}
function renderRequests() {
  const box = $('requestList'); if (!box) return;
  const meta = { pending: ['待审核', 'purple'], approved: ['已批准', 'green'], rejected: ['已驳回', 'red'] };
  box.innerHTML = state.requests.length ? state.requests.map((r) => {
    const [label, cls] = meta[r.status] || [r.status, ''];
    return `<div class="req-row">
      <div class="req-main"><div class="req-name">${esc(r.display_name || '未命名用户')} <span class="tag ${cls}">${esc(label)}</span></div>
      <div class="req-reason">${esc(r.reason) || '（无理由）'}</div><div class="req-time">${esc(r.email || '')} · ${fmtTime(r.created_at)}</div></div>
      ${r.status === 'pending' ? `<div class="req-actions"><button class="btn btn-primary approve-req" data-id="${r.id}" type="button">批准</button><button class="btn btn-ghost reject-req" data-id="${r.id}" type="button">驳回</button></div>` : ''}
    </div>`;
  }).join('') : '<div class="empty"><div class="empty-icon">✅</div><div>暂无权限申请</div></div>';
  box.querySelectorAll('.approve-req').forEach((b) => b.addEventListener('click', () => reviewRequest(b.dataset.id, 'approved')));
  box.querySelectorAll('.reject-req').forEach((b) => b.addEventListener('click', () => reviewRequest(b.dataset.id, 'rejected')));
}
async function reviewRequest(id, status) {
  if (!isAdmin()) return;
  const req = state.requests.find((r) => String(r.id) === String(id));
  if (!req) return;
  const r1 = await cloud.database.from('permission_requests').update({ status, reviewed_by: actorName(), reviewed_at: new Date().toISOString() }).eq('id', id).select();
  if (r1.error) { window.alert('处理失败：' + r1.error.message); return; }
  if (status === 'approved') {
    await cloud.database.from('user_profiles').update({ edit_permission: true, role: req.role === 'admin' ? 'admin' : 'user', updated_at: new Date().toISOString() }).eq('user_id', req.user_id);
  }
  await logChange(null, req.display_name || '权限申请', 'permission', `${status === 'approved' ? '批准' : '驳回'}编辑权限申请：${req.reason || ''}`);
  await loadAdmin();
}
function renderMembers() {
  const box = $('memberList'); if (!box) return;
  const uid = currentUid();
  box.innerHTML = state.members.length ? state.members.map((m) => {
    const role = m.role === 'admin' ? 'admin' : (m.edit_permission ? 'editor' : 'viewer');
    const self = String(m.user_id) === String(uid);
    return `<div class="member-row">
      <div class="member-main"><div class="member-name">${esc(m.display_name || '未命名用户')}${self ? ' <span class="tag">我</span>' : ''}</div><div class="member-time">${esc(m.email || '')}</div></div>
      <select class="select member-role" data-uid="${esc(m.user_id)}" ${self ? 'disabled' : ''}>
        <option value="viewer" ${role === 'viewer' ? 'selected' : ''}>只读</option>
        <option value="editor" ${role === 'editor' ? 'selected' : ''}>可编辑</option>
        <option value="admin" ${role === 'admin' ? 'selected' : ''}>管理员</option>
      </select>
    </div>`;
  }).join('') : '<div class="empty">暂无成员</div>';
  box.querySelectorAll('.member-role').forEach((sel) => sel.addEventListener('change', () => setMemberRole(sel.dataset.uid, sel.value)));
}
async function setMemberRole(uid, role) {
  if (!isAdmin()) return;
  const payload = { role: role === 'admin' ? 'admin' : 'user', edit_permission: role !== 'viewer', updated_at: new Date().toISOString() };
  const r = await cloud.database.from('user_profiles').update(payload).eq('user_id', uid).select();
  if (r.error) { window.alert('调整失败：' + r.error.message); await loadAdmin(); return; }
  const m = state.members.find((x) => String(x.user_id) === String(uid));
  await logChange(null, m ? m.display_name : uid, 'permission', `权限调整为${role === 'admin' ? '管理员' : role === 'editor' ? '可编辑' : '只读'}`);
  await loadAdmin();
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
// 用原生 fetch 签名：SDK 的 createSignedUrl 会带 x-client-info 头，平台 CORS 未放行，导致签名失败
async function signImageUrlRaw(path, ttl) {
  try {
    const token = await cloud.auth.getAccessToken();
    if (!token || !path) return '';
    const url = PUBLIC_CONFIG.endpoint + '/.cloud/storage/object/sign/runtime/' + String(path).replace(/^\/+/, '');
    const res = await fetch(url, {
      method: 'POST',
      headers: {
        'Authorization': 'Bearer ' + token,
        'x-wb-webapp-access-key': PUBLIC_CONFIG.publishableKey,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ expiresIn: ttl || 3600 }),
    });
    if (!res.ok) { console.warn('图片签名 HTTP', res.status); return ''; }
    const j = await res.json();
    const tail = j && (j.signedURL || j.signedUrl);
    if (!tail) return '';
    const full = /^https?:\/\//i.test(tail) ? tail : (PUBLIC_CONFIG.endpoint + '/.cloud/storage' + tail);
    return encodeURI(full);
  } catch (e) { console.warn('图片签名失败', e && e.message); return ''; }
}
function pickImage() { if (!canEdit()) return; const el = $('fImageFile'); if (el) { el.value = ''; el.click(); } }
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
  if (!canEdit()) return;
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
    state.pendingImageUrl = await signImageUrlRaw(path, 3600) || URL.createObjectURL(uploadFile);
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
  // 原生 fetch 逐个签名：路径需带 runtime/ 前缀（与上传一致），且不能带 x-client-info 头。
  const paths = items.filter((i) => i.imagePath).map((i) => i.imagePath);
  const map = {};
  state.imageUrls = map;
  if (!paths.length) return;
  for (const p of paths) {
    const url = await signImageUrlRaw(p, 3600);
    if (url) map[p] = url;
    else console.warn('图片签名返回空 URL', p);
  }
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
    const p = [`${n + 1}. ${i.name}`, `分区=${i.category}`];
    if (i.manualOnly) {
      p.push('判定方式=纯人工（无数量/效期/校验自动告警）');
    } else {
      p.push(`数量=${i.quantity}${i.unit}`, `阈值=${i.threshold}${i.unit}`);
    }
    if (i.assetTag) p.push(`资产编号=${i.assetTag}`);
    if (i.custodian) p.push(`保管人=${i.custodian}`);
    if (i.spec) p.push(`规格=${i.spec}`);
    if (i.location) p.push(`位置=${i.location}`);
    if (i.supplier) p.push(`供应商=${i.supplier}`);
    if (i.verifyDate && isVerifyCategory(i.category)) p.push(`上次校验=${i.verifyDate}`);
    if (i.expiryDate && !i.manualOnly) p.push(`有效期=${i.expiryDate}${i.isVerifyOverdue ? '(已过期未校验)' : i.isExpired ? '(已过期)' : i.isExpiring ? '(即将过期)' : i.isVerifyDue ? '(需安排校验)' : ''}`);
    if (i.note) p.push(`备注=${i.note}`);
    if (i.manualStatus) p.push(`人工状态=${(MANUAL_STATUS[i.manualStatus] || {}).label || i.manualStatus}`);
    p.push(`状态=${statusOf(i).label}`);
    return p.join('，');
  });
  let t = `当前库存共 ${items.length} 条：\n${lines.join('\n')}`;
  if (items.length > MAX_CONTEXT_ITEMS) t += `\n（仅显示前 ${MAX_CONTEXT_ITEMS} 条）`;
  return t;
}
function changeLogContext(logs) {
  if (!logs.length) return '变更记录：暂无变更记录。';
  const actionLabel = { create: '新增', update: '修改', delete: '删除', category: '分区调整', permission: '权限调整' };
  const statusLabel = { normal: '正常', abnormal: '异常', repair: '维修中', disabled: '停用' };
  const lines = logs.slice(0, MAX_CONTEXT_CHANGES).map((c, n) => {
    const act = actionLabel[c.action] || c.action || '变更';
    // 把人工状态的内部值翻译成中文，便于 AI 汇总「不良/异常」类改动
    const summary = String(c.summary || '').replace(/人工状态：([^；]*)/g, (m, v) => {
      let out = v;
      Object.keys(statusLabel).forEach((k) => { out = out.split(k).join(statusLabel[k]); });
      return `人工状态：${out}`;
    });
    return `${n + 1}. ${fmtTime(c.created_at)} ${c.actor || '未知用户'} ${act} ${c.item_name || ''}：${summary.slice(0, 200)}`;
  });
  let t = `变更记录共 ${logs.length} 条（时间 操作人 动作 物料：改动内容，按时间从新到旧）：\n${lines.join('\n')}`;
  if (logs.length > MAX_CONTEXT_CHANGES) t += `\n（仅显示最近 ${MAX_CONTEXT_CHANGES} 条）`;
  return t;
}
const SYSTEM_PROMPT = '你是库存管理助手，只根据提供的库存数据和变更记录回答，不要编造。规则：1) 问某物料时回答数量、阈值、分区、位置、校验日期、有效期并判断状态；2) 问偏低/临期/待校验时列出对应物料；3) 问汇总时给出总数、各分区数量、偏低和临期数量；4) 回答简洁，用中文，不整表重复输出；5) 数据里没有的物料明确说"库存记录中没有这个物料"；6) 有人工状态时以人工状态为准，不再按日期/数量推算告警；7) 问变更记录/谁改了什么/历史改动/人工状态修改时，依据提供的变更记录回答，可按时段、操作人或物料汇总（例如不良/异常相关的改动，重点列出人工状态改为异常、维修中、停用的记录），并注明时间、操作人和改动内容；8) 变更记录里没有相关内容时明确说"变更记录中没有相关记录"，不要说"没有变更记录数据"，因为系统已提供变更记录。';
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
  try {
    const { data, error } = await cloud.database.from('change_logs').select('*').order('created_at', { ascending: false }).limit(200);
    ctx += '\n\n' + (error ? '（变更记录读取失败）' : changeLogContext(data || []));
  } catch (e) { ctx += '\n\n（变更记录读取失败）'; }
  let answer = '';
  try {
    for await (const chunk of cloud.llm.chat.completions.create({
      model: state.modelId,
      messages: [{ role: 'system', content: SYSTEM_PROMPT + '\n\n以下是当前系统数据（库存 + 变更记录）：\n' + ctx }, { role: 'user', content: q }],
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
  ['inventory', 'alerts', 'chat', 'categories', 'changes', 'admin'].forEach((v) => { const el = $('view' + v.charAt(0).toUpperCase() + v.slice(1)); if (el) el.classList.toggle('hidden', v !== view); });
  if (view === 'alerts') renderAlerts();
  if (view === 'changes') loadChanges();
  if (view === 'admin' && isAdmin()) loadAdmin();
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
  const chip = $('userChip'); if (chip) { chip.style.cursor = 'pointer'; chip.title = '修改用户名 / 申请编辑权限'; chip.addEventListener('click', openUserModal); }

  document.querySelectorAll('.nav-item').forEach((b) => b.addEventListener('click', () => {
    const v = b.dataset.view;
    if (v === 'admin' && !isAdmin()) return;
    if (v === 'inventory') {
      // 点「全部物料」= 清除分区、状态筛选和搜索，恢复完整列表
      state.activeCat = null;
      state.statusFilter = 'all';
      state.keyword = '';
      const sel = $('statusFilter'); if (sel) sel.value = 'all';
      const si = $('searchInput'); if (si) si.value = '';
      renderCatNav(); updatePageHead(); renderStats();
    }
    switchView(v);
    if (v === 'inventory') renderItems();
  }));
  $('bellBtn').addEventListener('click', () => switchView('alerts'));
  document.querySelectorAll('.stat[data-filter]').forEach((card) => {
    card.style.cursor = 'pointer';
    card.title = '点击查看对应物料';
    card.addEventListener('click', () => {
      const f = card.dataset.filter;
      state.statusFilter = f;
      // 保留当前分区：在设备区点卡片就只看设备区里符合该状态的物料
      state.keyword = '';
      const sel = $('statusFilter');
      if (sel && [...sel.options].some((o) => o.value === f)) sel.value = f;
      const si = $('searchInput'); if (si) si.value = '';
      switchView('inventory');
      renderCatNav(); updatePageHead(); renderStats(); renderItems();
    });
  });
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
  const fc = $('fCategory'); if (fc) fc.addEventListener('change', applyCategoryFields);
  const fImg = $('fImageFile'); if (fImg) fImg.addEventListener('change', onImagePicked);
  const pickBtn = $('pickImageBtn'); if (pickBtn) pickBtn.addEventListener('click', pickImage);
  document.querySelectorAll('[data-close="item"]').forEach((el) => el.addEventListener('click', () => { $('itemModal').classList.add('hidden'); state.editingId = null; }));

  $('addCatBtn').addEventListener('click', () => {
    if (!requireEdit()) return;
    state.editingCatId = null; $('catModalTitle').textContent = '新增分区';
    $('cName').value = ''; $('cOwner').value = ''; $('cNote').value = '';
    $('deleteCatBtn').classList.add('hidden'); msg('catFormMsg', '');
    $('catModal').classList.remove('hidden');
  });
  $('saveCatBtn').addEventListener('click', saveCat);
  $('deleteCatBtn').addEventListener('click', deleteCat);
  document.querySelectorAll('[data-close="import"]').forEach((el) => el.addEventListener('click', () => { $('importModal').classList.add('hidden'); state.importPlan = null; }));
  $('exportBtn').addEventListener('click', exportExcel);
  $('importBtn').addEventListener('click', () => { if (requireEdit()) $('importFile').click(); });
  $('importFile').addEventListener('change', onImportPicked);
  $('confirmImportBtn').addEventListener('click', confirmImport);
  document.querySelectorAll('[data-close="cat"]').forEach((el) => el.addEventListener('click', () => { $('catModal').classList.add('hidden'); state.editingCatId = null; }));

  const saveNameBtn = $('saveNameBtn'); if (saveNameBtn) saveNameBtn.addEventListener('click', saveUserName);
  const applyBtn = $('applyPermBtn'); if (applyBtn) applyBtn.addEventListener('click', applyPermission);
  document.querySelectorAll('[data-close="user"]').forEach((el) => el.addEventListener('click', () => $('userModal').classList.add('hidden')));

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
