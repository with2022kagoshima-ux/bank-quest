// Wiθ MONEY — データ層。Supabase(REST)版とデモ版を切り替える。
// 外部ライブラリは使わない(fetchだけ)。長期運用で壊れにくくするため。
const C = window.WITH_CONFIG || {};
export const DEMO = new URLSearchParams(location.search).has('demo');
const LS = 'withi_session_v1';

export class ApiError extends Error {
  constructor(msg, code) { super(msg); this.code = code; }
}

// ---------- 日付 (端末のローカル日付 = 日本時間) ----------
export const pad = n => String(n).padStart(2, '0');
export const ymd = (d = new Date()) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
export const monthStart = (d = new Date()) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-01`;

// ---------- 台帳の効果 (DBの ledger_effects ビューと同じ規則) ----------
export const EFFECT = {
  income:             a => ({ fund: +a, pnl: +a }),
  expense_fund:       a => ({ fund: -a, pnl: -a }),
  expense_advanced:   a => ({ pnl: -a, payable: +a }),
  loan:               a => ({ fund: -a, recv: +a }),
  loan_repay:         a => ({ fund: +a, recv: -a }),
  reimburse:          a => ({ fund: -a, payable: -a }),
  offset:             a => ({ recv: -a, payable: -a }),
  opening_fund:       a => ({ fund: +a }),
  base_hold:          a => ({ fund: -a, base: +a }),
  base_release:       a => ({ fund: +a, base: -a }),
  opening_receivable: a => ({ recv: +a }),
  opening_payable:    a => ({ payable: +a }),
};


// ---------- 商品の共通処理 ----------
export const normName = s => String(s).normalize('NFKC').replace(/\s+/g, '').toLowerCase();
const SZ = ['S', 'M', 'L', 'XL', 'XXL', 'MENS', 'WOMENS'];
const szRank = s => { const i = SZ.indexOf(s); return i < 0 ? 99 : i; };
export function groupProducts(vs) {
  const m = new Map();
  for (const v of vs) {
    const p = v.product; if (!p) continue;
    if (!m.has(p.id)) m.set(p.id, { ...p, variants: [] });
    m.get(p.id).variants.push({ id: v.id, size: v.size, color: v.color, price: v.price, cost: v.cost, is_active: v.is_active, stock: v.stock });
  }
  const out = [...m.values()];
  for (const p of out) p.variants.sort((x, y) => String(x.color || '').localeCompare(String(y.color || ''), 'ja') || szRank(x.size) - szRank(y.size));
  return out.sort((x, y) => x.name.localeCompare(y.name, 'ja'));
}

// =====================================================================
//  Supabase 版
// =====================================================================
function sessionLoad() { try { return JSON.parse(localStorage.getItem(LS)); } catch { return null; } }
function sessionSave(s) { localStorage.setItem(LS, JSON.stringify(s)); }
function sessionClear() { localStorage.removeItem(LS); }

async function authPost(path, body) {
  let r;
  try {
    r = await fetch(`${C.url}/auth/v1/${path}`, {
      method: 'POST',
      headers: { apikey: C.key, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
  } catch { throw new ApiError('通信できません。電波のある場所でもう一度お試しください。', 'net'); }
  const j = await r.json().catch(() => ({}));
  if (!r.ok) {
    const m = j.error_description || j.msg || j.message || '';
    if (/invalid login/i.test(m)) throw new ApiError('メールまたはパスコードが違います', 'login');
    throw new ApiError(m || 'ログインに失敗しました', 'login');
  }
  return j;
}
const toSession = j => ({
  access: j.access_token, refresh: j.refresh_token,
  exp: Date.now() + (j.expires_in || 3600) * 1000, email: j.user && j.user.email,
});

let refreshing = null;
async function freshSession() {
  const s = sessionLoad();
  if (!s) throw new ApiError('ログインしてください', 'auth');
  if (Date.now() < s.exp - 60000) return s;
  if (!refreshing) {
    refreshing = authPost('token?grant_type=refresh_token', { refresh_token: s.refresh })
      .then(j => { const n = toSession(j); n.email = n.email || s.email; sessionSave(n); return n; })
      .catch(e => { if (e.code !== 'net') sessionClear(); throw e.code === 'net' ? e : new ApiError('ログインの有効期限が切れました', 'auth'); })
      .finally(() => { refreshing = null; });
  }
  return refreshing;
}

async function rest(path, { method = 'GET', body, prefer } = {}) {
  const s = await freshSession();
  const headers = { apikey: C.key, Authorization: `Bearer ${s.access}`, 'Content-Type': 'application/json' };
  if (prefer) headers.Prefer = prefer;
  let r;
  try {
    r = await fetch(`${C.url}/rest/v1/${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  } catch { throw new ApiError('通信できません。電波のある場所でもう一度お試しください。', 'net'); }
  if (r.status === 401) { sessionClear(); throw new ApiError('ログインの有効期限が切れました', 'auth'); }
  const text = await r.text();
  let j = null;
  try { j = text ? JSON.parse(text) : null; } catch { /* 空 */ }
  if (!r.ok) {
    const m = (j && j.message) || '';
    if (/row-level security|permission denied/i.test(m)) throw new ApiError('このアカウントには権限がありません', 'perm');
    throw new ApiError(m || 'エラーが発生しました', 'api');
  }
  return j;
}

// ---------- 電波がないときの保存待ち(収入・支出の記録だけ) ----------
const QK = 'withi_queue_v1';
const qLoad = () => { try { return JSON.parse(localStorage.getItem(QK)) || []; } catch { return []; } };
const qSave = q => { try { localStorage.setItem(QK, JSON.stringify(q)); } catch { /* 保存できないときは諦める */ } };
export const queued = () => qLoad();
export async function flushQueue() {
  if (DEMO) return { sent: 0, left: 0, failed: 0 };
  let q = qLoad(); let sent = 0;
  for (const it of [...q]) {
    try { await rest('ledger_entries', { method: 'POST', prefer: 'return=minimal', body: it.body }); sent++; q = q.filter(x => x.body.id !== it.body.id); }
    catch (e) {
      if (e.code === 'net' || e.code === 'auth') break;
      if (/duplicate key/i.test(e.message)) { q = q.filter(x => x.body.id !== it.body.id); sent++; continue; }
      it.error = e.message; q = q.map(x => (x.body.id === it.body.id ? it : x));
    }
  }
  qSave(q);
  return { sent, left: q.length, failed: q.filter(x => x.error).length };
}

const real = {
  isLoggedIn: () => !!sessionLoad(),
  email: () => (sessionLoad() || {}).email || '',
  async login(email, pass) {
    const j = await authPost('token?grant_type=password', { email, password: pass });
    sessionSave(toSession(j));
  },
  logout() { sessionClear(); },
  people: () => rest('people?select=*&is_active=eq.true&order=sort_order,name'),
  categories: () => rest('categories?select=*&is_active=eq.true&order=sort_order'),
  async basePayout(o) { return rest('rpc/app_base_payout', { method: 'POST', body: { p_date: o.date, p_amount: o.amount, p_fee: o.fee || 0, p_memo: o.memo || null, p_by: o.by } }); },
  async baseAdjust(o) { return rest('rpc/app_base_adjust', { method: 'POST', body: { p_date: o.date, p_target: o.target, p_memo: o.memo || null, p_by: o.by } }); },
  async home() {
    const [fund, month, bal, base] = await Promise.all([
      rest('v_fund_balance?select=fund'),
      rest(`v_monthly_summary?select=*&month=eq.${monthStart()}`),
      rest('v_person_balances?select=*&order=name'),
      rest('v_base_balance?select=balance').catch(() => []),
    ]);
    const m = month[0] || { income: 0, expense: 0, profit: 0 };
    return {
      fund: Number(fund[0] ? fund[0].fund : 0),
      base: Number(base[0] ? base[0].balance : 0),
      month: { income: Number(m.income), expense: Number(m.expense), profit: Number(m.profit) },
      balances: bal.map(b => ({ person_id: b.person_id, name: b.name, owes_withi: Number(b.owes_withi), withi_owes: Number(b.withi_owes) })),
    };
  },
  async ledger(limit = 80) {
    const sel = 'select=*,category:categories(name),payer:people!ledger_entries_payer_id_fkey(name),party:people!ledger_entries_party_id_fkey(name)';
    const [rows, rev, adv] = await Promise.all([
      rest(`ledger_entries?${sel}&order=occurred_on.desc,created_at.desc&limit=${limit}`),
      rest('ledger_entries?select=reverses_id&reverses_id=not.is.null'),
      rest('v_advance_status?select=advanced_entry_id,status,remaining'),
    ]);
    const reversed = new Set(rev.map(x => x.reverses_id));
    const advMap = new Map(adv.map(a => [a.advanced_entry_id, a]));
    return rows.map(r => ({
      ...r, amount: Number(r.amount),
      category_name: r.category && r.category.name, payer_name: r.payer && r.payer.name, party_name: r.party && r.party.name,
      reversed: reversed.has(r.id), adv: advMap.get(r.id) || null,
    }));
  },
  async claims() {
    const sel = 'select=*,category:categories(name),payer:people!ledger_entries_payer_id_fkey(name),live:lives(event_name,live_date)';
    const rows = await rest(`ledger_entries?${sel}&posting=eq.draft&order=occurred_on.asc,created_at.asc`);
    return rows.map(r => ({ ...r, amount: Number(r.amount), category_name: r.category && r.category.name, payer_name: r.payer && r.payer.name, live_name: r.live && r.live.event_name }));
  },
  async approveClaim(id, o = {}) {
    const [row] = await rest(`ledger_entries?select=*&id=eq.${id}&posting=eq.draft`);
    if (!row) throw new ApiError('この請求は、すでに処理されています');
    const total = Number(row.amount); const amt = o.amount == null ? total : Number(o.amount);
    if (!(amt > 0 && amt <= total)) throw new ApiError(`承認する額は1円〜${total}円で入れてください`);
    const left = total - amt;
    if (left > 0 && o.keep) await rest('ledger_entries', { method: 'POST', prefer: 'return=minimal', body: { id: crypto.randomUUID(), occurred_on: row.occurred_on, kind: row.kind, amount: left, category_id: row.category_id, memo: row.memo, payer_id: row.payer_id, party_id: row.party_id, source: row.source, live_id: row.live_id, posting: 'draft', created_by: row.created_by } });
    const body = { posting: 'posted' };
    if (left > 0) { body.amount = amt; body.memo = ((row.memo || '') + ` (請求${total.toLocaleString('ja-JP')}円のうち${amt.toLocaleString('ja-JP')}円を承認)`).trim(); }
    await rest(`ledger_entries?id=eq.${id}&posting=eq.draft`, { method: 'PATCH', prefer: 'return=minimal', body });
  },
  async rejectClaim(id) {
    const rs = await rest(`receipts?select=id,path&entry_id=eq.${id}`);
    for (const r of rs) await this.removeReceipt(r);
    await rest(`ledger_entries?id=eq.${id}&posting=eq.draft`, { method: 'DELETE', prefer: 'return=minimal' });
  },
  async addEntry(e) {
    const body = {
      id: crypto.randomUUID(),
      occurred_on: e.date, kind: e.kind, amount: e.amount, category_id: e.category_id || null,
      memo: e.memo || null, payer_id: e.payer_id || null, party_id: e.party_id || null,
      source: e.live_id ? 'live' : 'manual', live_id: e.live_id || null, posting: e.posting || 'posted', created_by: e.by,
    };
    try { await rest('ledger_entries', { method: 'POST', prefer: 'return=minimal', body }); return { queued: false, id: body.id }; }
    catch (err) {
      if (err.code !== 'net') throw err;
      const q = qLoad(); q.push({ body, at: new Date().toISOString() }); qSave(q);
      return { queued: true, id: body.id };
    }
  },
  reimburse: e => rest('rpc/app_reimburse', { method: 'POST', body: { p_party: e.party_id, p_amount: e.amount, p_date: e.date, p_memo: e.memo || null, p_by: e.by } }),
  offset: e => rest('rpc/app_offset', { method: 'POST', body: { p_party: e.party_id, p_amount: e.amount, p_date: e.date, p_memo: e.memo || null, p_by: e.by } }),
  reverse: (id, by) => rest('rpc/app_reverse', { method: 'POST', body: { p_id: id, p_by: by } }),
  // 物販の売上(BASE・個別販売)を、注文・在庫・台帳へ一度に記録する
  merchSale: o => o.channel === 'base'
    ? rest('rpc/app_base_sale', { method: 'POST', body: { p_date: o.date, p_lines: o.lines, p_received: o.received, p_memo: o.memo || null, p_customer: o.customer || null, p_by: o.by, p_shipping: o.shipping || 0, p_ship_cost: o.shipCost || 0 } })
    : rest('rpc/app_merch_sale', { method: 'POST', body: { p_channel: o.channel, p_date: o.date, p_lines: o.lines, p_received: o.received, p_memo: o.memo || null, p_customer: o.customer || null, p_by: o.by } }),
  // ---- Airレジ ----
  async airMap() { const r = await rest('air_item_map?select=menu_norm,type1_norm,type2_norm,variant_id'); return r; },
  airBaskets: () => rest('air_baskets?select=id,sale_date,txn_no,txn_stamp,total,item_count,live_id,date_mismatch,staff_name,pay_method,received&order=sale_date.desc,txn_no.desc&limit=2000'),
  airImports: () => rest('air_imports?select=file_name,target_month,baskets_new,imported_at&order=imported_at.desc&limit=12'),
  airImport: o => rest('rpc/app_air_import', { method: 'POST', body: { p_file_name: o.file_name, p_hash: o.hash, p_month: o.month, p_baskets: o.baskets, p_map: o.map, p_by: o.by } }),
  airLinkOvernight: (live, by) => rest('rpc/app_air_link_overnight', { method: 'POST', body: { p_live: live, p_by: by } }),
  liveMerchSale: o => rest('rpc/app_live_merch_sale', { method: 'POST', body: { p_live: o.live, p_date: o.date, p_lines: o.lines, p_received: o.received, p_memo: o.memo || null, p_by: o.by } }),
  airLink: (date, live, by) => rest('rpc/app_air_link', { method: 'POST', body: { p_date: date, p_live: live || null, p_by: by } }),
  // 商品の写真（1商品1枚）。公開バケット product-images に置き、products.image_url にURLを入れる
  async productPhoto(pid, file) {
    const s = await freshSession();
    const path = `${pid}/${crypto.randomUUID()}.jpg`;
    let r;
    try { r = await fetch(`${C.url}/storage/v1/object/product-images/${path}`, { method: 'POST', headers: { apikey: C.key, Authorization: `Bearer ${s.access}`, 'Content-Type': file.type || 'image/jpeg', 'x-upsert': 'false' }, body: file }); }
    catch { throw new ApiError('通信できません。電波のある場所でもう一度お試しください。', 'net'); }
    if (!r.ok) { const j = await r.json().catch(() => ({})); throw new ApiError(j.message || '写真を保存できませんでした', 'api'); }
    const url = `${C.url}/storage/v1/object/public/product-images/${path}`;
    await rest(`products?id=eq.${pid}`, { method: 'PATCH', prefer: 'return=minimal', body: { image_url: url } });
    return url;
  },
  clearProductPhoto: pid => rest(`products?id=eq.${pid}`, { method: 'PATCH', prefer: 'return=minimal', body: { image_url: null } }),
  // レジの会計に、支払い方法・預かった額を残し、ライブにひも付ける
  basketMeta: o => rest('rpc/app_basket_meta', { method: 'POST', body: { p_date: o.date, p_txn: o.txn, p_pay: o.pay, p_received: o.received == null ? null : o.received, p_live: o.live || null, p_by: o.by } }),
  // 売れ筋（商品名ごとの販売数）。レジのタイルをおすすめ順に並べるのに使う
  async salesRank() {
    const r = await rest('air_lines?select=menu_name,qty&limit=20000');
    const m = new Map(); for (const x of r || []) { const k = normName(x.menu_name || ''); m.set(k, (m.get(k) || 0) + (Number(x.qty) || 0)); }
    return m;
  },
  // 会計1件だけをライブにひも付ける（手入力の会計用。同じ日の他の会計は動かさない）
  airBasketLink: (date, txn, live, by) => rest('air_baskets?sale_date=eq.' + encodeURIComponent(date) + '&txn_no=eq.' + encodeURIComponent(txn), { method: 'PATCH', prefer: 'return=minimal', body: { live_id: live || null, linked_at: live ? new Date().toISOString() : null, linked_by: live ? by : null } }),
  async airBasketLines(ids) {
    if (!ids || !ids.length) return [];
    const r = await rest('air_lines?select=basket_id,line_no,category_name,menu_name,type1,type2,price,qty,variant_id&basket_id=in.(' + ids.join(',') + ')&order=basket_id,line_no&limit=3000');
    return (r || []).map(x => ({ basket_id: x.basket_id, category: x.category_name || '', menu: x.menu_name || '', type1: x.type1 || '', type2: x.type2 || '', price: x.price, qty: x.qty, variant_id: x.variant_id || '' }));
  },
  // 会計の中身を差し替える（lines が空なら会計ごと削除）。在庫も元に戻して取り直す
  airBasketEdit: o => rest('rpc/app_air_basket_edit', { method: 'POST', body: { p_basket: o.basket, p_lines: o.lines, p_by: o.by } }),
  // ---- 定期費用・テンプレート・バックアップ ----
  recurring: () => rest('recurring_rules?select=*,category:categories(name),payer:people(name)&order=next_due'),
  saveRule: (id, f) => rest(id ? `recurring_rules?id=eq.${id}` : 'recurring_rules', { method: id ? 'PATCH' : 'POST', prefer: 'return=minimal',
    body: { name: f.name, every_n: f.every_n, unit: f.unit, next_due: f.next_due, amount: f.amount, category_id: f.category_id || null, payer_id: f.payer_id || null, is_active: f.is_active !== false, notice_days: f.notice_days == null ? 14 : f.notice_days } }),
  postRecurring: o => rest('rpc/app_recurring_post', { method: 'POST', body: { p_rule: o.rule, p_date: o.date, p_skip: !!o.skip, p_by: o.by } }),
  templates: () => rest('quick_templates?select=*&is_active=eq.true&order=use_count.desc,label'),
  saveTemplate: (id, f) => rest(id ? `quick_templates?id=eq.${id}` : 'quick_templates', { method: id ? 'PATCH' : 'POST', prefer: 'return=minimal',
    body: { label: f.label, kind: f.kind, category_id: f.category_id || null, amount: f.amount || null, memo: f.memo || null, payer_id: f.payer_id || null } }),
  removeTemplate: id => rest(`quick_templates?id=eq.${id}`, { method: 'PATCH', prefer: 'return=minimal', body: { is_active: false } }),
  useTemplate: (id, n) => rest(`quick_templates?id=eq.${id}`, { method: 'PATCH', prefer: 'return=minimal', body: { use_count: n + 1 } }).catch(() => {}),
  async exportAll(progress) {
    const T = ['people', 'categories', 'venues', 'settings', 'lives', 'ledger_entries', 'settlement_allocations', 'products', 'product_variants', 'stock_movements',
      'air_imports', 'air_baskets', 'air_lines', 'air_item_map', 'merch_orders', 'merch_order_lines', 'base_payouts', 'recurring_rules', 'quick_templates', 'receipts', 'audit_log'];
    const out = { app: 'withi-money', exported_at: new Date().toISOString(), tables: {} };
    for (const t of T) {
      if (progress) progress(t);
      const rows = []; let off = 0;
      for (;;) { const page = await rest(`${t}?select=*&order=id&limit=1000&offset=${off}`); rows.push(...page); if (page.length < 1000) break; off += 1000; }
      out.tables[t] = rows;
    }
    return out;
  },
  // ---- 分析 ----
  async analysis() {
    const all = async q => { const out = []; let off = 0; for (;;) { const page = await rest(`${q}&limit=1000&offset=${off}`); out.push(...page); if (page.length < 1000) break; off += 1000; } return out; };
    const [rows, moves, airl, products] = await Promise.all([
      all('ledger_effects?select=id,occurred_on,kind,category_id,live_id,pnl_delta&pnl_delta=neq.0&order=id'),
      all('stock_movements?select=id,variant_id,qty,reason,occurred_on&reason=in.(sale_base,sale_direct,sale_manual,reversal)&order=id'),
      all('air_lines?select=id,variant_id,qty,basket:air_baskets(sale_date)&variant_id=not.is.null&order=id'),
      this.products(),
    ]);
    return { rows: rows.map(r => ({ date: r.occurred_on, kind: r.kind, category_id: r.category_id, live_id: r.live_id, pnl: Number(r.pnl_delta) })),
      // Airレジの売上は在庫の基準日に関係なく、取り込んだ分すべてを数える(在庫の引き算とは別)
      moves: [...moves.map(m => ({ variant_id: m.variant_id, qty: Number(m.qty), date: m.occurred_on })),
        ...airl.filter(l => l.basket).map(l => ({ variant_id: l.variant_id, qty: -Number(l.qty), date: l.basket.sale_date }))], products };
  },
  // ---- ライブ ----
  async editEntry(id, o) {
    const nid = await rest('rpc/app_entry_edit', { method: 'POST', body: { p_id: id, p_date: o.date, p_amount: o.amount, p_category: o.category_id || null, p_memo: o.memo || null, p_payer: o.payer_id || null, p_by: o.by } });
    // 領収書は新しい行へ引き継ぐ(失敗しても修正そのものは完了している)
    try {
      const rs = await rest(`receipts?select=path,mime,created_by&entry_id=eq.${id}`);
      if (rs.length && nid) await rest('receipts', { method: 'POST', prefer: 'return=minimal', body: rs.map(r => ({ entry_id: nid, path: r.path, mime: r.mime, created_by: r.created_by })) });
    } catch { /* 引き継げなかった場合は、取消済みの行に残る */ }
    return nid;
  },
  // ---- 領収書(写真・PDF) ----
  receipts: () => rest('receipts?select=id,entry_id&limit=5000'),
  receiptsOf: id => rest(`receipts?select=id,path,mime&entry_id=eq.${id}&order=created_at`),
  async addReceipt(entryId, file, by) {
    const s = await freshSession();
    const ext = file.type === 'application/pdf' ? 'pdf' : file.type === 'image/png' ? 'png' : file.type === 'image/webp' ? 'webp' : 'jpg';
    const path = `${entryId}/${crypto.randomUUID()}.${ext}`;
    let r;
    try { r = await fetch(`${C.url}/storage/v1/object/receipts/${path}`, { method: 'POST', headers: { apikey: C.key, Authorization: `Bearer ${s.access}`, 'Content-Type': file.type, 'x-upsert': 'false' }, body: file }); }
    catch { throw new ApiError('通信できません。電波のある場所でもう一度お試しください。', 'net'); }
    if (!r.ok) { const j = await r.json().catch(() => ({})); throw new ApiError(/size|too large|exceed/i.test(j.message || '') ? 'ファイルが大きすぎます(5MBまで)' : (j.message || '領収書を保存できませんでした'), 'api'); }
    await rest('receipts', { method: 'POST', prefer: 'return=minimal', body: { entry_id: entryId, path, mime: file.type, created_by: by } });
  },
  async receiptUrl(path) {
    const s = await freshSession();
    const r = await fetch(`${C.url}/storage/v1/object/sign/receipts/${path}`, { method: 'POST', headers: { apikey: C.key, Authorization: `Bearer ${s.access}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ expiresIn: 3600 }) });
    const j = await r.json().catch(() => ({}));
    if (!r.ok || !j.signedURL) throw new ApiError('領収書を読み込めませんでした', 'api');
    return `${C.url}/storage/v1${j.signedURL}`;
  },
  async removeReceipt(rc) {
    await rest(`receipts?id=eq.${rc.id}`, { method: 'DELETE', prefer: 'return=minimal' });
    const left = await rest(`receipts?select=id&path=eq.${encodeURIComponent(rc.path)}&limit=1`);
    if (!left.length) {
      const s = await freshSession();
      await fetch(`${C.url}/storage/v1/object/receipts/${rc.path}`, { method: 'DELETE', headers: { apikey: C.key, Authorization: `Bearer ${s.access}` } }).catch(() => {});
    }
  },
  liveAirStatus: id => rest('rpc/live_air_status', { method: 'POST', body: { p_live: id } }),
  liveAirPost: (id, by) => rest('rpc/app_live_air_post', { method: 'POST', body: { p_live: id, p_by: by } }),
  async songs() { return rest('songs?select=id,title,kind,artist,aliases,notes,duration_sec,is_active&is_active=eq.true&order=title'); },
  async addSong(o, by) { const r = await rest('songs', { method: 'POST', prefer: 'return=representation', body: { title: o.title, kind: o.kind || 'original', artist: o.artist || null, aliases: o.aliases || null, notes: o.notes || null, duration_sec: o.duration_sec || null, created_by: by || null } }); return Array.isArray(r) ? r[0] : r; },
  async saveSong(id, patch) { await rest(`songs?id=eq.${id}`, { method: 'PATCH', prefer: 'return=minimal', body: patch }); },
  async setlist(liveId) { return rest(`setlist_items?select=id,position,type,song_id,label,note&live_id=eq.${liveId}&order=position`); },
  async saveSetlist(liveId, items, by) {
    const old = await rest(`setlist_items?select=id&live_id=eq.${liveId}`);
    if (items.length) await rest('setlist_items', { method: 'POST', prefer: 'return=minimal', body: items.map((it, i) => ({ live_id: liveId, position: i + 1, type: it.type, song_id: it.type === 'song' ? it.song_id : null, label: it.label || null, note: it.note || null, created_by: by || null })) });
    if (old.length) await rest(`setlist_items?id=in.(${old.map(o => o.id).join(',')})`, { method: 'DELETE', prefer: 'return=minimal' });
  },
  async liveSetlists() { return rest('setlist_items?select=live_id,position,type,song_id,lives(live_date,event_name)&order=live_id,position&limit=5000'); },
  async liveFiles(id) { return rest(`live_files?select=id,kind,path,name,mime&live_id=eq.${id}&order=created_at`); },
  async addLiveFile(liveId, kind, file, by) {
    const s = await freshSession();
    const ext = file.type === 'application/pdf' ? 'pdf' : file.type === 'image/png' ? 'png' : file.type === 'image/webp' ? 'webp' : 'jpg';
    const path = `${liveId}/${kind}/${crypto.randomUUID()}.${ext}`;
    let r;
    try { r = await fetch(`${C.url}/storage/v1/object/live-files/${path}`, { method: 'POST', headers: { apikey: C.key, Authorization: `Bearer ${s.access}`, 'Content-Type': file.type, 'x-upsert': 'false' }, body: file }); }
    catch { throw new ApiError('通信できません。電波のある場所でもう一度お試しください。', 'net'); }
    if (!r.ok) { const j = await r.json().catch(() => ({})); throw new ApiError(/size|too large|exceed/i.test(j.message || '') ? 'ファイルが大きすぎます(10MBまで)' : (j.message || 'ファイルを保存できませんでした'), 'api'); }
    await rest('live_files', { method: 'POST', prefer: 'return=minimal', body: { live_id: liveId, kind, path, name: file.name || null, mime: file.type, created_by: by } });
    if (kind === 'flyer') real.gcalSync(liveId);
  },
  async liveFileUrl(path, expires = 3600) {
    const s = await freshSession();
    const r = await fetch(`${C.url}/storage/v1/object/sign/live-files/${path}`, { method: 'POST', headers: { apikey: C.key, Authorization: `Bearer ${s.access}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ expiresIn: expires }) });
    const j = await r.json().catch(() => ({}));
    if (!r.ok || !j.signedURL) throw new ApiError('ファイルを読み込めませんでした', 'api');
    return `${C.url}/storage/v1${j.signedURL}`;
  },
  async removeLiveFile(f) {
    await rest(`live_files?id=eq.${f.id}`, { method: 'DELETE', prefer: 'return=minimal' });
    const s = await freshSession();
    await fetch(`${C.url}/storage/v1/object/live-files/${f.path}`, { method: 'DELETE', headers: { apikey: C.key, Authorization: `Bearer ${s.access}` } }).catch(() => {});
  },
  async saveVenueEmail(venueId, email) { await rest(`venues?id=eq.${venueId}`, { method: 'PATCH', prefer: 'return=minimal', body: { email } }); },
  async liveInfo(id) {
    const r = await rest(`lives?select=official_title,open_time,start_time,end_time,set_time,setlist_head,performers,ticket_price,reserve_url,timetable,reflection,video_url,ann&id=eq.${id}`);
    return r[0] || {};
  },
  async livePosts(liveId) { return rest(`live_posts?select=dest,status,body,hashtags,edited,history&live_id=eq.${liveId}`); },
  async saveLivePost(liveId, dest, patch, by) { await rest('live_posts?on_conflict=live_id,dest', { method: 'POST', prefer: 'resolution=merge-duplicates,return=minimal', body: { live_id: liveId, dest, ...patch, updated_by: by || null, updated_at: new Date().toISOString() } }); },
  snsPosts: async () => (await rest('sns_posts?select=*&order=created_at.desc&limit=100')) || [],
  async snsPostAdd(row) { await rest('sns_posts', { method: 'POST', prefer: 'return=minimal', body: row }); },
  async snsPostDel(id) { await rest('sns_posts?id=eq.' + encodeURIComponent(id), { method: 'DELETE', prefer: 'return=minimal' }); },
  async saveLiveInfo(id, patch) { await rest(`lives?id=eq.${id}`, { method: 'PATCH', prefer: 'return=minimal', body: patch }); if ('official_title' in patch || 'open_time' in patch || 'start_time' in patch || 'end_time' in patch || 'performers' in patch || 'ticket_price' in patch || 'reserve_url' in patch) real.gcalSync(id); },
  async lives() {
    const [rows, vs, ls] = await Promise.all([
      rest('v_live_profit?select=*&order=live_date.desc'),
      rest('venues?select=id,name,prefecture,email&order=name'),
      rest('lives?select=id,memo,score'),
    ]);
    const vm = new Map(vs.map(v => [v.id, v])); const lm = new Map(ls.map(l => [l.id, l]));
    return rows.map(r => ({ ...r, id: r.live_id, income: Number(r.income), expense: Number(r.expense), profit: Number(r.profit),
      venue_name: r.venue_id && vm.get(r.venue_id) ? vm.get(r.venue_id).name : '', venue_email: r.venue_id && vm.get(r.venue_id) ? vm.get(r.venue_id).email || '' : '', memo: (lm.get(r.live_id) || {}).memo || '', score: (lm.get(r.live_id) || {}).score || null }));
  },
  async accountBook() {
    try { const r = await rest('settings?select=value&key=eq.sns_accounts'); const v = r[0] && r[0].value; if (v) return typeof v === 'string' ? JSON.parse(v) : v; } catch { /* 端末内の控えを使う */ }
    try { return JSON.parse(localStorage.getItem('bq_sns_accounts') || '{}'); } catch { return {}; }
  },
  async saveAccountBook(b) {
    try { localStorage.setItem('bq_sns_accounts', JSON.stringify(b)); } catch { /* 保存できなくても続ける */ }
    try { await rest('settings?on_conflict=key', { method: 'POST', prefer: 'resolution=merge-duplicates,return=minimal', body: { key: 'sns_accounts', value: b } }); } catch { /* 共有の保存ができない時は端末内だけ */ }
  },
  igSchedList: async (liveId) => (await rest('ig_scheduled?select=*&live_id=eq.' + encodeURIComponent(liveId) + '&order=run_at.asc')) || [],
  async igSchedAdd(row) { await rest('ig_scheduled', { method: 'POST', prefer: 'return=minimal', body: row }); },
  async igSchedDel(id) { await rest('ig_scheduled?id=eq.' + encodeURIComponent(id), { method: 'DELETE', prefer: 'return=minimal' }); },
  gfSchedList: async (liveId) => (await rest('gf_scheduled?select=*&live_id=eq.' + encodeURIComponent(liveId) + '&order=run_at.asc')) || [],
  async gfSchedAdd(row) { await rest('gf_scheduled', { method: 'POST', prefer: 'return=minimal', body: row }); },
  async gfSchedDel(id) { await rest('gf_scheduled?id=eq.' + encodeURIComponent(id), { method: 'DELETE', prefer: 'return=minimal' }); },
  liveRating: async () => { const r = await rest('settings?select=value&key=eq.live_rating'); return r[0] ? r[0].value : null; },
  venues: () => rest('venues?select=id,name,prefecture&order=name'),
  // 会場名 → いちばん新しいライブに入れた住所（住所の自動入力用）
  async venueAddresses() {
    const [vs, ls] = await Promise.all([rest('venues?select=id,name'), rest('lives?select=venue_id,ann,live_date&ann=not.is.null&order=live_date.desc')]);
    const nm = new Map(vs.map(v => [v.id, v.name])); const out = {};
    for (const l of ls) { const ad = l.ann && typeof l.ann === 'object' ? String(l.ann.venueAddress || '').trim() : ''; const n = nm.get(l.venue_id); if (ad && n && !(n in out)) out[n] = ad; }
    return out;
  },
  async _venueId(name, pref) {
    name = (name || '').trim(); if (!name) return null;
    const ex = await rest(`venues?select=id&name=eq.${encodeURIComponent(name)}`);
    if (ex.length) return ex[0].id;
    const r = await rest('venues', { method: 'POST', prefer: 'return=representation', body: { name, prefecture: pref || null } });
    return r[0].id;
  },
  async addLive(f) {
    const venue_id = await real._venueId(f.venue, f.prefecture);
    const r = await rest('lives', { method: 'POST', prefer: 'return=representation', body: { live_date: f.date, event_name: f.name, kind: f.kind, prefecture: f.prefecture || null, venue_id, memo: f.memo || null, created_by: f.by } });
    real.gcalSync(r[0].id);
    return r[0].id;
  },
  async saveLive(id, f) {
    const venue_id = await real._venueId(f.venue, f.prefecture);
    await rest(`lives?id=eq.${id}`, { method: 'PATCH', prefer: 'return=minimal', body: { live_date: f.date, event_name: f.name, kind: f.kind, prefecture: f.prefecture || null, venue_id, memo: f.memo || null } });
    real.gcalSync(id);
  },
  setLiveStatus: (id, st) => rest(`lives?id=eq.${id}`, { method: 'PATCH', prefer: 'return=minimal',
    body: st.confirm ? { status: 'confirmed', confirmed_at: new Date().toISOString(), confirmed_by: st.by, score: st.score } : { status: 'draft', confirmed_at: null, confirmed_by: null, score: null } }),
  async liveEntries(id) {
    const sel = 'select=*,category:categories(name),payer:people!ledger_entries_payer_id_fkey(name)';
    const [rows, rev] = await Promise.all([
      rest(`ledger_entries?${sel}&live_id=eq.${id}&order=occurred_on.asc,created_at.asc`),
      rest('ledger_entries?select=reverses_id&reverses_id=not.is.null'),
    ]);
    const reversed = new Set(rev.map(x => x.reverses_id));
    return rows.map(r => ({ ...r, amount: Number(r.amount), category_name: r.category && r.category.name, payer_name: r.payer && r.payer.name, reversed: reversed.has(r.id) }));
  },
  // ---- 商品・在庫 ----
  async products() {
    const [vs, st] = await Promise.all([
      rest('product_variants?select=id,size,color,price,cost,is_active,product:products(id,name,category,is_active,image_url,co_share,air_type1_role,air_type2_role)'),
      rest('v_stock_levels?select=variant_id,stock'),
    ]);
    const stock = new Map(st.map(s => [s.variant_id, Number(s.stock)]));
    return groupProducts(vs.map(v => ({ ...v, stock: stock.get(v.id) || 0 })));
  },
  saveVariant: (id, f) => rest(`product_variants?id=eq.${id}`, { method: 'PATCH', prefer: 'return=minimal', body: { price: f.price, cost: f.cost, is_active: f.is_active } }),
  saveProduct: (id, f) => rest(`products?id=eq.${id}`, { method: 'PATCH', prefer: 'return=minimal', body: { name: f.name, name_norm: normName(f.name), category: f.category || null, is_active: f.is_active } }),
  addVariant: (pid, f) => rest('product_variants', { method: 'POST', prefer: 'return=minimal', body: { product_id: pid, size: f.size || null, color: f.color || null, price: f.price, cost: f.cost } }),
  async addProduct(f) {
    const r = await rest('products', { method: 'POST', prefer: 'return=representation', body: { name: f.name, name_norm: normName(f.name), category: f.category || null, has_size: !!f.size, has_color: !!f.color } });
    await rest('product_variants', { method: 'POST', prefer: 'return=minimal', body: { product_id: r[0].id, size: f.size || null, color: f.color || null, price: f.price, cost: f.cost } });
  },
  stockMove: m => rest('stock_movements', { method: 'POST', prefer: 'return=minimal', body: { variant_id: m.variant_id, qty: m.qty, reason: m.reason, occurred_on: m.date, memo: m.memo || null, created_by: m.by } }),
  stockHistory: vid => rest(`stock_movements?select=qty,reason,occurred_on,memo&variant_id=eq.${vid}&order=occurred_on.desc,created_at.desc&limit=30`),
  // ---- BASE在庫連携 (Edge Function base-sync を通す。BASEのトークンは画面に来ない) ----
  async baseSync(action, body = {}) {
    const s = await freshSession();
    let r;
    try {
      r = await fetch(`${C.url}/functions/v1/base-sync`, { method: 'POST', headers: { apikey: C.key, Authorization: `Bearer ${s.access}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ action, ...body }) });
    } catch { throw new ApiError('通信できません。電波のある場所でもう一度お試しください。', 'net'); }
    const j = await r.json().catch(() => ({}));
    if (r.status === 404) throw new ApiError('BASE連携の中継(Edge Function)がまだ設置されていません', 'api');
    if (!r.ok) throw new ApiError(j.error || 'BASE連携でエラーが発生しました', 'api');
    return j;
  },
  async wpPublish(body) {
    const s = await freshSession();
    let r;
    try { r = await fetch(`${C.url}/functions/v1/wp-publish`, { method: 'POST', headers: { apikey: C.key, Authorization: `Bearer ${s.access}`, 'Content-Type': 'application/json' }, body: JSON.stringify(body) }); }
    catch { throw new ApiError('通信できません。電波のある場所でもう一度お試しください。', 'net'); }
    const j = await r.json().catch(() => ({}));
    if (r.status === 404) throw new ApiError('公式サイト連携の中継(Edge Function)がまだ設置されていません', 'api');
    if (!j.ok) throw new ApiError(j.message || '公式サイトへの送信でエラーが発生しました', 'api');
    return j;
  },
  async gforms(body) {
    const s = await freshSession();
    let r;
    try { r = await fetch(`${C.url}/functions/v1/gforms`, { method: 'POST', headers: { apikey: C.key, Authorization: `Bearer ${s.access}`, 'Content-Type': 'application/json' }, body: JSON.stringify(body) }); }
    catch { throw new ApiError('通信できません。電波のある場所でもう一度お試しください。', 'net'); }
    const j = await r.json().catch(() => ({}));
    if (r.status === 404) throw new ApiError('Googleフォーム連携の中継(Edge Function)がまだ設置されていません', 'api');
    if (!j.ok) throw new ApiError(j.message || 'Googleフォームでエラーが発生しました', 'api');
    return j;
  },
  async gcal(body) {
    const s = await freshSession();
    let r;
    try { r = await fetch(`${C.url}/functions/v1/gcal`, { method: 'POST', headers: { apikey: C.key, Authorization: `Bearer ${s.access}`, 'Content-Type': 'application/json' }, body: JSON.stringify(body) }); }
    catch { throw new ApiError('通信できません。電波のある場所でもう一度お試しください。', 'net'); }
    const j = await r.json().catch(() => ({}));
    if (r.status === 404) throw new ApiError('Googleカレンダー連携の中継(Edge Function)がまだ設置されていません', 'api');
    if (!j.ok) throw new ApiError(j.message || 'Googleカレンダーでエラーが発生しました', 'api');
    return j;
  },
  // ライブ1件分をGoogleカレンダー用の形にする
  _gcalPayload(r, flyer) {
    const t = x => String(x || '').slice(0, 5);
    const ann = r.ann && typeof r.ann === 'object' ? r.ann : {};
    const lines = [];
    if (r.open_time || r.start_time) lines.push('開場 ' + (t(r.open_time) || '-') + ' / 開演 ' + (t(r.start_time) || '-'));
    if (r.ticket_price) lines.push('チケット ' + r.ticket_price);
    if (r.performers) lines.push('出演 ' + String(r.performers).replace(/\s*\n\s*/g, ' / '));
    if (r.reserve_url) lines.push('予約 ' + r.reserve_url);
    if (ann.venueAddress) lines.push('住所 ' + ann.venueAddress);
    if (flyer) lines.push('フライヤー ' + flyer);
    if (r.memo) lines.push(String(r.memo));
    lines.push('(バンクエから自動で反映)');
    const v = r.venue && r.venue.name ? r.venue.name : '';
    return { id: r.id, date: String(r.live_date).slice(0, 10), title: (() => { const pf = String(r.prefecture || (r.venue && r.venue.prefecture) || '').trim().replace(/^(東京)都$|^(京都|大阪)府$/, (m, a, b) => a || b).replace(/県$/, ''); const nm = String(r.event_name || r.official_title || '').trim(); return [pf, v, nm ? '"' + nm + '"' : ''].filter(Boolean).join(' ') || 'ライブ'; })(), location: [v, ann.venueAddress].filter(Boolean).join(' '), open: t(r.open_time), start: t(r.start_time), end: t(r.end_time), description: lines.join('\n') };
  },
  async _flyerLinks(ids) {
    const out = {};
    try {
      const fs = await rest(`live_files?select=live_id,kind,path,mime&kind=eq.flyer&live_id=in.(${ids.join(',')})&order=created_at`);
      for (const f of fs) { if (out[f.live_id] || !/^image\//.test(f.mime || '')) continue; try { out[f.live_id] = await real.liveFileUrl(f.path, 31536000); } catch { /* 画像リンクが作れなくても予定は入れる */ } }
    } catch { /* ignore */ }
    return out;
  },
  async _gcalRow(id) {
    const q = 'lives?select=id,event_name,prefecture,live_date,memo,official_title,open_time,start_time,end_time,performers,ticket_price,reserve_url,ann,venue:venues(name,prefecture)';
    return (await rest(`${q}&id=eq.${id}`))[0];
  },
  // 失敗しても本体の保存は止めない。「まだ連携していません」は静かに無視する
  async gcalSync(id) {
    try {
      const r = await real._gcalRow(id); if (!r || !r.live_date) return;
      if (String(r.live_date).slice(0, 10) < new Date(Date.now() - 86400000 * 2).toISOString().slice(0, 10)) return;
      const fl = await real._flyerLinks([r.id]); await real.gcal({ action: 'upsert', live: real._gcalPayload(r, fl[r.id]) });
      real.gcalErr = '';
    } catch (e) { const m = String((e && e.message) || e); real.gcalErr = /まだ連携していません|設置されていません/.test(m) ? '' : m; }
  },
  async gcalSyncAll() {
    const today = new Date(Date.now() + 9 * 3600000).toISOString().slice(0, 10);
    const q = 'lives?select=id,event_name,prefecture,live_date,memo,official_title,open_time,start_time,end_time,performers,ticket_price,reserve_url,ann,venue:venues(name,prefecture)';
    const rows = await rest(`${q}&live_date=gte.${today}&order=live_date.asc&limit=200`);
    if (!rows.length) return { ok: true, message: '今日以降のライブがありません', count: 0 };
    const fl = await real._flyerLinks(rows.map(r => r.id)); return real.gcal({ action: 'upsertMany', lives: rows.map(r => real._gcalPayload(r, fl[r.id])) });
  },
  async ytpost(body) {
    const s = await freshSession();
    let r;
    try { r = await fetch(`${C.url}/functions/v1/yt-post`, { method: 'POST', headers: { apikey: C.key, Authorization: `Bearer ${s.access}`, 'Content-Type': 'application/json' }, body: JSON.stringify(body) }); }
    catch { throw new ApiError('通信できません。電波のある場所でもう一度お試しください。', 'net'); }
    const j = await r.json().catch(() => ({}));
    if (r.status === 404) throw new ApiError('YouTube連携の中継(Edge Function)がまだ設置されていません', 'api');
    if (!j.ok) throw new ApiError(j.message || 'YouTubeでエラーが発生しました', 'api');
    return j;
  },
  async ttpost(body) {
    const s = await freshSession();
    let r;
    try { r = await fetch(`${C.url}/functions/v1/tt-post`, { method: 'POST', headers: { apikey: C.key, Authorization: `Bearer ${s.access}`, 'Content-Type': 'application/json' }, body: JSON.stringify(body) }); }
    catch { throw new ApiError('通信できません。電波のある場所でもう一度お試しください。', 'net'); }
    const j = await r.json().catch(() => ({}));
    if (r.status === 404) throw new ApiError('TikTok連携の中継(Edge Function)がまだ設置されていません', 'api');
    if (!j.ok) throw new ApiError(j.message || 'TikTokでエラーが発生しました', 'api');
    return j;
  },
  async igpost(body) {
    const s = await freshSession();
    let r;
    try { r = await fetch(`${C.url}/functions/v1/ig-post`, { method: 'POST', headers: { apikey: C.key, Authorization: `Bearer ${s.access}`, 'Content-Type': 'application/json' }, body: JSON.stringify(body) }); }
    catch { throw new ApiError('通信できません。電波のある場所でもう一度お試しください。', 'net'); }
    const j = await r.json().catch(() => ({}));
    if (r.status === 404) throw new ApiError('Instagram連携の中継(Edge Function)がまだ設置されていません', 'api');
    if (!j.ok) throw new ApiError(j.message || 'Instagramでエラーが発生しました', 'api');
    return j;
  },
  async snsTmpUpload(file) {
    const s = await freshSession();
    const ext = /quicktime/.test(file.type) ? 'mov' : /jpeg|jpg/.test(file.type) ? 'jpg' : /png/.test(file.type) ? 'png' : 'mp4';
    const path = `ig/${crypto.randomUUID()}.${ext}`;
    let r;
    try { r = await fetch(`${C.url}/storage/v1/object/sns-tmp/${path}`, { method: 'POST', headers: { apikey: C.key, Authorization: `Bearer ${s.access}`, 'Content-Type': file.type || 'video/mp4', 'x-upsert': 'false' }, body: file }); }
    catch { throw new ApiError('通信できません。電波のある場所でもう一度お試しください。', 'net'); }
    if (!r.ok) { const j = await r.json().catch(() => ({})); throw new ApiError(/size|too large|exceed/i.test(j.message || '') ? '動画が大きすぎます(50MBまで)' : (j.message || '動画を一時保存できませんでした'), 'api'); }
    const g = await fetch(`${C.url}/storage/v1/object/sign/sns-tmp/${path}`, { method: 'POST', headers: { apikey: C.key, Authorization: `Bearer ${s.access}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ expiresIn: 3600 }) });
    const j2 = await g.json().catch(() => ({}));
    if (!g.ok || !j2.signedURL) throw new ApiError('動画のURLを作れませんでした', 'api');
    return { path, url: `${C.url}/storage/v1${j2.signedURL}` };
  },
  async snsTmpDel(path) {
    const s = await freshSession();
    await fetch(`${C.url}/storage/v1/object/sns-tmp/${path}`, { method: 'DELETE', headers: { apikey: C.key, Authorization: `Bearer ${s.access}` } });
  },
  snsSchedList: async () => (await rest('sns_scheduled?select=*&status=in.(pending,processing,running,failed)&order=run_at.asc&limit=50')) || [],
  async snsSchedAdd(row) { await rest('sns_scheduled', { method: 'POST', prefer: 'return=minimal', body: row }); },
  async snsSchedDel(row) {
    await rest('sns_scheduled?id=eq.' + encodeURIComponent(row.id), { method: 'DELETE', prefer: 'return=minimal' });
    for (const [col, p] of [['video_path', row.video_path], ['thumb_path', row.thumb_path]]) {
      if (!p) continue;
      const o = (await rest('sns_scheduled?select=id&' + col + '=eq.' + encodeURIComponent(p) + '&limit=1')) || [];
      if (!o.length) await this.snsTmpDel(p).catch(() => {});
    }
  },
  async xpost(body) {
    const s = await freshSession();
    let r;
    try { r = await fetch(`${C.url}/functions/v1/x-post`, { method: 'POST', headers: { apikey: C.key, Authorization: `Bearer ${s.access}`, 'Content-Type': 'application/json' }, body: JSON.stringify(body) }); }
    catch { throw new ApiError('通信できません。電波のある場所でもう一度お試しください。', 'net'); }
    const j = await r.json().catch(() => ({}));
    if (r.status === 404) throw new ApiError('X連携の中継(Edge Function)がまだ設置されていません', 'api');
    if (!j.ok) throw new ApiError(j.message || 'Xでエラーが発生しました', 'api');
    return j;
  },
  baseMaps: () => rest('base_item_map?select=variant_id,base_item_id,base_variation_id,base_label,baseline,synced_at'),
  baseLog: () => rest('base_sync_log?select=run_at,run_by,ok,failed,lines&order=run_at.desc&limit=10'),
};

// =====================================================================
//  デモ版 (?demo=1) — 画面の確認用。架空のデータで、保存もされない
// =====================================================================
function makeDemo() {
  const P = [
    { id: 'p1', name: '夏樹', kind: 'member', can_input: true, can_pay: true },
    { id: 'p2', name: '一道', kind: 'member', can_input: true, can_pay: true },
    { id: 'p3', name: 'かぶ', kind: 'member', can_input: true, can_pay: true },
    { id: 'p4', name: 'スタッフ', kind: 'staff', can_input: true, can_pay: true },
    { id: 'p5', name: 'STS', kind: 'external', can_input: false, can_pay: true },
  ];
  const mk = (g, f, names) => names.map((n, i) => ({ id: `${g}-${f}-${i}`, group_name: g, flow: f, name: n, sort_order: i }));
  const CATS = [
    ...mk('general', 'income', ['BASE', '物販(個別販売)', 'サブスク収入', 'SNS収入', 'その他']),
    ...mk('general', 'expense', ['REC・音源制作', '宣伝・デザイン', '駐車場代', 'スタジオ代', '活動機材費', 'サブスク系', 'グッズ・物販制作費', '手数料', '発送・送料', 'STS取り分', 'その他']),
  ];
  CATS.push(...mk('attend', 'income', ['ギャラ(チャージバック含む)', '物販売上', 'その他']), ...mk('attend', 'expense', ['交通費', 'ノルマ', '打ち上げ代', 'その他']), ...mk('host', 'income', ['チケット売上', '物販売上', 'その他']), ...mk('host', 'expense', ['箱代', 'ドリンク代', 'その他']));
  let n = 0; const id = () => `e${++n}`;
  const E = []; const A = []; // entries, allocations
  const now = () => new Date().toISOString();
  const add = (o) => { const r = { id: id(), posting: 'posted', is_historical: false, reverses_id: null, memo: null, category_id: null, payer_id: null, party_id: null, created_at: now(), ...o }; E.push(r); return r; };
  const t = ymd();
  add({ occurred_on: t, kind: 'opening_fund', amount: 29483, memo: '初期残高' });
  add({ occurred_on: t, kind: 'opening_receivable', amount: 20290, party_id: 'p1' });
  add({ occurred_on: t, kind: 'opening_receivable', amount: 65072, party_id: 'p2' });
  add({ occurred_on: t, kind: 'opening_receivable', amount: 18207, party_id: 'p3' });
  const sign = e => (e.reverses_id ? -1 : 1);
  const eff = e => (e.posting === 'posted' ? EFFECT[e.kind](e.amount) : {});
  const sum = (f, pred = () => true) => E.filter(pred).reduce((s, e) => s + sign(e) * ((eff(e)[f]) || 0) * (f !== 'pnl' && e.is_historical ? 0 : 1), 0);
  const cp = e => e.party_id || e.payer_id;
  const bal = pid => ({ recv: sum('recv', e => cp(e) === pid), payable: sum('payable', e => cp(e) === pid) });
  const adv = () => E.filter(e => e.kind === 'expense_advanced' && !e.reverses_id && !E.some(x => x.reverses_id === e.id))
    .map(e => { const s = A.filter(a => a.adv === e.id).reduce((q, a) => q + a.amount, 0); return { advanced_entry_id: e.id, payer_id: e.payer_id, occurred_on: e.occurred_on, remaining: e.amount - s, status: s === 0 ? '未精算' : s >= e.amount ? '精算済み' : '一部精算' }; });
  const alloc = (rid, party, amount) => { let left = amount; for (const a of adv().filter(x => x.payer_id === party && x.remaining > 0).sort((a, b) => a.occurred_on.localeCompare(b.occurred_on))) { if (left <= 0) break; const take = Math.min(left, a.remaining); A.push({ rid, adv: a.advanced_entry_id, amount: take }); left -= take; } };
  const wait = async () => { await new Promise(r => setTimeout(r, 120)); };
  // 商品・在庫(デモ)
  let vn = 0;
  const PR = [];
  const mkp = (name, category, vars, extra = {}) => { const p = { id: 'pr' + (PR.length + 1), name, category, is_active: true, image_url: null, ...extra }; PR.push({ p, vars: vars.map(([size, color, price, cost, stock]) => ({ id: 'v' + (++vn), size, color, price, cost, is_active: true, stock })) }); };
  mkp('ロゴ 缶バッジ', '缶バッジ', [[null, null, 200, 60, 7]]);
  mkp('KEEP IT!! T', 'Tシャツ', [['S', '白', 2500, 1000, 0], ['M', '白', 2500, 1000, 1], ['L', '黒', 2500, 1000, 3]], { air_type1_role: 'color', air_type2_role: 'size' });
  mkp('STS TOUR TEE', 'Tシャツ', [['L', null, 3000, 1200, 0], ['XL', null, 3000, 1200, 3]], { co_share: 0.5, air_type1_role: 'size', air_type2_role: null });
  const RC = []; const MV = []; const ORD = new Map(); const RR = []; const TP = []; const LV = []; const AB = []; const AM = []; const AI = []; const LF = []; const LP = []; const IS = []; const GS = []; const SP = []; const SS = [];
const SG = [{ id: 's1', title: 'ウィズ', kind: 'original', artist: null, aliases: 'with', notes: null, duration_sec: 215, is_active: true }, { id: 's2', title: 'ゼロ', kind: 'original', artist: null, aliases: null, notes: null, duration_sec: 190, is_active: true }, { id: 's3', title: '残響', kind: 'original', artist: null, aliases: 'zankyo', notes: null, duration_sec: 240, is_active: true }]; const SI = [];
  const allV = () => PR.flatMap(x => x.vars.map(v => ({ ...v, product: x.p })));

  return {
    isLoggedIn: () => true, email: () => 'demo@example.com', login: async () => {}, logout() {},
    async people() { await wait(); return P; }, async categories() { await wait(); return CATS; },
    async home() {
      await wait();
      const m = monthStart();
      const inM = e => e.occurred_on >= m;
      const pnls = E.filter(inM).map(e => sign(e) * ((eff(e).pnl) || 0));
      return {
        fund: sum('fund'),
        base: sum('base'),
        month: { income: pnls.filter(x => x > 0).reduce((a, b) => a + b, 0), expense: -pnls.filter(x => x < 0).reduce((a, b) => a + b, 0), profit: pnls.reduce((a, b) => a + b, 0) },
        balances: P.map(p => ({ person_id: p.id, name: p.name, owes_withi: bal(p.id).recv, withi_owes: bal(p.id).payable })),
      };
    },
    async ledger() {
      await wait();
      const nm = pid => (P.find(p => p.id === pid) || {}).name;
      const av = new Map(adv().map(a => [a.advanced_entry_id, a]));
      return [...E].reverse().sort((a, b) => b.occurred_on.localeCompare(a.occurred_on)).map(e => ({
        ...e, category_name: (CATS.find(c => c.id === e.category_id) || {}).name, payer_name: nm(e.payer_id), party_name: nm(e.party_id),
        reversed: E.some(x => x.reverses_id === e.id), adv: av.get(e.id) || null,
      }));
    },
    async claims() { await wait(); const nm = pid => (P.find(p => p.id === pid) || {}).name; return E.filter(e => e.posting === 'draft').map(e => ({ ...e, category_name: (CATS.find(c => c.id === e.category_id) || {}).name, payer_name: nm(e.payer_id), live_name: e.live_id ? ((LV.find(l => l.id === e.live_id) || {}).event_name || '') : '' })); },
    async approveClaim(id, o = {}) { await wait(); const e = E.find(x => x.id === id && x.posting === 'draft'); if (!e) throw new ApiError('この請求は、すでに処理されています'); const amt = o.amount == null ? e.amount : o.amount; if (!(amt > 0 && amt <= e.amount)) throw new ApiError('承認する額が正しくありません'); const left = e.amount - amt; if (left > 0 && o.keep) add({ ...e, id: undefined, amount: left, posting: 'draft' }); e.amount = amt; e.posting = 'posted'; },
    async rejectClaim(id) { await wait(); const i = E.findIndex(x => x.id === id && x.posting === 'draft'); if (i >= 0) E.splice(i, 1); },
    async addEntry(e) { await wait(); const r0 = add({ occurred_on: e.date, kind: e.kind, amount: e.amount, category_id: e.category_id, memo: e.memo, payer_id: e.payer_id, party_id: e.party_id, live_id: e.live_id || null, source: e.live_id ? 'live' : 'manual', posting: e.posting || 'posted' }); return { queued: false, id: r0.id }; },
    async reimburse(e) { await wait(); const b = bal(e.party_id); if (e.amount > b.payable) throw new ApiError(`返す額がWiθの未払い残(${b.payable}円)を超えています`); const r = add({ occurred_on: e.date, kind: 'reimburse', amount: e.amount, party_id: e.party_id, memo: e.memo }); alloc(r.id, e.party_id, e.amount); },
    async offset(e) { await wait(); const b = bal(e.party_id); if (e.amount > b.payable || e.amount > b.recv) throw new ApiError(`相殺できるのは、未払い残(${b.payable}円)と借入残(${b.recv}円)の小さい方までです`); const r = add({ occurred_on: e.date, kind: 'offset', amount: e.amount, party_id: e.party_id, memo: e.memo }); alloc(r.id, e.party_id, e.amount); },

    async songs() { await wait(); return SG.filter(x => x.is_active).sort((a, b) => a.title.localeCompare(b.title)); },
    async addSong(o) { await wait(); const x = { id: 's' + (++n), title: o.title, kind: o.kind || 'original', artist: o.artist || null, aliases: o.aliases || null, notes: o.notes || null, duration_sec: o.duration_sec || null, is_active: true }; SG.push(x); return x; },
    async saveSong(id, patch) { await wait(); Object.assign(SG.find(x => x.id === id) || {}, patch); },
    async setlist(liveId) { await wait(); return SI.filter(x => x.live_id === liveId).sort((a, b) => a.position - b.position).map(x => ({ ...x })); },
    async saveSetlist(liveId, items) { await wait(); for (let i = SI.length - 1; i >= 0; i--) if (SI[i].live_id === liveId) SI.splice(i, 1); items.forEach((it, i) => SI.push({ id: 'i' + (++n), live_id: liveId, position: i + 1, type: it.type, song_id: it.type === 'song' ? it.song_id : null, label: it.label || null, note: it.note || null })); },
    async liveSetlists() { await wait(); return SI.map(x => { const l = LV.find(v => v.id === x.live_id) || {}; return { live_id: x.live_id, position: x.position, type: x.type, song_id: x.song_id, lives: { live_date: l.live_date, event_name: l.event_name } }; }); },
    async liveFiles(id) { await wait(); return LF.filter(f => f.live_id === id); },
    async addLiveFile(liveId, kind, file) { await wait(); LF.push({ id: 'f' + (++n), live_id: liveId, kind, path: URL.createObjectURL(file), name: file.name, mime: file.type }); },
    async liveFileUrl(path) { return path; },
    async removeLiveFile(f) { await wait(); const i = LF.findIndex(x => x.id === f.id); if (i >= 0) LF.splice(i, 1); },
    async saveVenueEmail() { await wait(); },
    async liveInfo(id) { await wait(); const l = LV.find(x => x.id === id) || {}; return { official_title: l.official_title || 'ハロウィン後夜祭「音で化けろ」', open_time: l.open_time || '14:30', start_time: l.start_time || '15:00', end_time: l.end_time || '', set_time: l.set_time || '40min (19:30〜20:10)', ticket_price: l.ticket_price || 'ADV ¥3,000 / DOOR ¥3,500 +1D', performers: l.performers || 'DOZEONE\nHOW\nWiθ（鹿児島）', reserve_url: l.reserve_url || '', timetable: l.timetable || '', reflection: l.reflection || '', video_url: l.video_url || '', ann: l.ann || null }; },
    async livePosts(liveId) { await wait(); return LP.filter(x => x.live_id === liveId).map(x => ({ ...x })); },
    async saveLivePost(liveId, dest, patch) { await wait(); const o = LP.find(x => x.live_id === liveId && x.dest === dest); if (o) Object.assign(o, patch); else LP.push({ live_id: liveId, dest, status: 'notStarted', edited: false, history: [], ...patch }); },
    async snsPosts() { await wait(); return SP.slice().reverse(); },
    async snsPostAdd(r) { await wait(); SP.push({ id: 'p' + SP.length, created_at: new Date().toISOString(), ...r }); },
    async snsPostDel(id) { await wait(); const i = SP.findIndex(x => x.id === id); if (i >= 0) SP.splice(i, 1); },
    async saveLiveInfo(id, patch) { await wait(); Object.assign(LV.find(x => x.id === id) || {}, patch); },
    async lives() {
      await wait();
      return LV.map(l => { const es = E.filter(e => e.live_id === l.id); const pn = es.map(e => sign(e) * ((eff(e).pnl) || 0));
        return { ...l, live_id: l.id, venue_name: l.venue, income: es.filter(e => e.kind === 'income').reduce((s, e) => s + sign(e) * e.amount, 0), expense: es.filter(e => e.kind !== 'income').reduce((s, e) => s + sign(e) * e.amount, 0), profit: pn.reduce((s, x) => s + x, 0) }; })
        .sort((x, y) => y.live_date.localeCompare(x.live_date));
    },
    async analysis() {
      await wait();
      return { rows: E.filter(e => e.posting === 'posted' && (eff(e).pnl || 0) !== 0).map(e => ({ date: e.occurred_on, kind: e.kind, category_id: e.category_id, live_id: e.live_id || null, pnl: sign(e) * eff(e).pnl })),
        moves: MV.filter(m => ['sale_air', 'sale_base', 'sale_direct', 'sale_manual', 'reversal'].includes(m.reason)).map(m => ({ variant_id: m.variant_id, qty: m.qty, date: m.occurred_on })),
        products: groupProducts(allV().map(v => ({ ...v, stock: v.stock }))) };
    },
    async airMap() { await wait(); return AM; },
    async airBaskets() { await wait(); return AB.map(b => ({ ...b })); },
    async airImports() { await wait(); return AI; },
    async airImport(o) {
      await wait(); if (AI.some(x => x.hash === o.hash)) throw new ApiError('このファイルは取り込み済みです');
      let nw = 0, skipped = 0, stock = 0, linked = 0;
      for (const m of o.map || []) { const i = AM.findIndex(x => x.menu_norm === m.menu_norm && x.type1_norm === m.type1_norm && x.type2_norm === m.type2_norm); if (i >= 0) AM[i] = m; else AM.push(m); }
      for (const b of o.baskets) {
        if (AB.some(x => x.sale_date === b.sale_date && x.txn_no === b.txn_no)) { skipped++; continue; }
        const total = Number(b.total) || b.lines.reduce((s, l) => s + l.price * l.qty, 0);
        const same = LV.filter(l => l.live_date === b.sale_date);
        AB.push({ lines: b.lines, id: 'b' + (++n), sale_date: b.sale_date, txn_no: b.txn_no, total, item_count: Number(b.item_count) || null, live_id: same.length === 1 ? same[0].id : null, txn_stamp: (m => m ? `${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}:${m[6]}` : null)(/^\d{4}(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})/.exec(String(b.txn_no || ''))), date_mismatch: false, staff_name: b.staff });
        nw++; if (same.length === 1) linked++;
        for (const l of b.lines) if (l.variant_id && b.sale_date > '2026-10-07') { const v = PR.flatMap(y => y.vars).find(x => x.id === l.variant_id); if (v) { v.stock -= l.qty; stock++; } }
      }
      AI.unshift({ file_name: o.file_name, target_month: o.month, baskets_new: nw, hash: o.hash, imported_at: new Date().toISOString() });
      return { new: nw, skipped, lines: 0, stock_lines: stock, linked };
    },
    async productPhoto(pid, file) { await wait(); const url = URL.createObjectURL(file); const p = PR.find(x => x.p.id === pid); if (p) p.p.image_url = url; return url; },
    async clearProductPhoto(pid) { await wait(); const p = PR.find(x => x.p.id === pid); if (p) p.p.image_url = null; },
    async basketMeta(o) { await wait(); for (const b of AB) if (b.sale_date === o.date && b.txn_no === o.txn) { b.pay_method = o.pay; b.received = o.received; if (o.live) b.live_id = o.live; } },
    async salesRank() { await wait(); return new Map([[normName('KEEP IT!! T'), 12]]); },
    async airBasketLink(date, txn, live) { await wait(); for (const b of AB) if (b.sale_date === date && b.txn_no === txn) b.live_id = live || null; },
    async airBasketLines(ids) { await wait(); return AB.filter(b => (ids || []).includes(b.id)).flatMap(b => (b.lines || []).map(l => ({ basket_id: b.id, category: l.category || '', menu: l.menu, type1: l.type1 || '', type2: l.type2 || '', price: l.price, qty: l.qty, variant_id: l.variant_id || '' }))); },
    async airBasketEdit(o) {
      await wait(); const i = AB.findIndex(b => b.id === o.basket); if (i < 0) throw new ApiError('会計が見つかりません');
      const b = AB[i]; const mv = (l, sg) => { if (l.variant_id && b.sale_date > '2026-10-07') { const v = PR.flatMap(y => y.vars).find(x => x.id === l.variant_id); if (v) v.stock += sg * l.qty; } };
      for (const l of b.lines || []) mv(l, 1);
      if (!o.lines || !o.lines.length) { AB.splice(i, 1); return { deleted: true }; }
      b.lines = o.lines.map(l => ({ ...l })); b.total = b.lines.reduce((s, l) => s + l.price * l.qty, 0); b.item_count = b.lines.reduce((s, l) => s + l.qty, 0);
      for (const l of b.lines) mv(l, -1);
      return { deleted: false, total: b.total };
    },
    async airLinkOvernight(live) { await wait(); const lv = LV.find(l => l.id === live); const nd = new Date(lv.live_date + 'T00:00:00Z'); nd.setUTCDate(nd.getUTCDate() + 1); const nds = nd.toISOString().slice(0, 10); let c = 0; for (const b of AB) { const st = b.txn_stamp; if (b.sale_date === nds && !b.live_id && st && st >= lv.live_date + 'T00:00:00' && st < nds + 'T06:00:00') { b.live_id = live; c++; } } return c; },
    async liveMerchSale(o) {
      await wait(); const lv = LV.find(l => l.id === o.live); if (lv.status === 'confirmed') throw new ApiError('このライブは確定済みです');
      const vs = allV(); let sales = 0; if (!o.lines || !o.lines.length) throw new ApiError('商品を1つ以上選んでください');
      for (const l of o.lines) sales += l.qty * l.unit_price;
      if (o.received > sales) throw new ApiError('受け取った金額が定価の合計より大きくなっています');
      const oid = 'o' + (++n); const cat = (g, f, nm) => (CATS.find(c => c.group_name === g && c.flow === f && c.name === nm) || {}).id;
      const label = o.lines.map(l => { const v = vs.find(x => x.id === l.variant_id); return `${v.product.name} ×${l.qty}`; }).join(' / ');
      if (o.received > 0) add({ occurred_on: o.date, kind: 'income', amount: o.received, category_id: cat(lv.kind, 'income', '物販売上'), memo: o.memo || label, live_id: o.live, merch_order_id: oid, source: 'live' });
      if (o.channel === 'base' && o.shipCost > 0) { add({ occurred_on: o.date, kind: 'expense_fund', amount: o.shipCost, category_id: cat('発送・送料'), memo: 'BASE送料(BASE残高から引かれる)', merch_order_id: oid, source: 'base' }); add({ occurred_on: o.date, kind: 'base_release', amount: o.shipCost, memo: 'BASE送料(BASE残高から引かれる)', merch_order_id: oid, source: 'base' }); }
      let sts = 0;
      for (const l of o.lines) { const x = PR.flatMap(y => y.vars.map(v => ({ v, p: y.p }))).find(q => q.v.id === l.variant_id); x.v.stock -= l.qty; MV.unshift({ variant_id: l.variant_id, qty: -l.qty, reason: 'sale_direct', occurred_on: o.date, memo: o.memo, order_id: oid }); if (x.p.co_share) sts += l.qty * l.unit_price * x.p.co_share; }
      if (sts > 0) add({ occurred_on: o.date, kind: 'expense_advanced', amount: Math.round(sts * (sales > 0 ? o.received / sales : 1)), category_id: cat('general', 'expense', 'STS取り分'), memo: '共同物販の取り分 50%', payer_id: 'p5', live_id: o.live, merch_order_id: oid, source: 'live' });
      ORD.set(oid, o.lines); return oid;
    },
    async airLink(date, live) { await wait(); let c = 0; for (const b of AB) if (b.sale_date === date) { b.live_id = live || null; c++; } return c; },
    async recurring() { await wait(); return RR.map(r => ({ ...r, category: { name: (CATS.find(c => c.id === r.category_id) || {}).name }, payer: r.payer_id ? { name: (P.find(p => p.id === r.payer_id) || {}).name } : null })); },
    async saveRule(id, f) { await wait(); const o = { name: f.name, every_n: f.every_n, unit: f.unit, next_due: f.next_due, amount: f.amount, category_id: f.category_id || null, payer_id: f.payer_id || null, is_active: f.is_active !== false, notice_days: f.notice_days == null ? 14 : f.notice_days }; if (id) Object.assign(RR.find(r => r.id === id), o); else RR.push({ id: 'r' + (++n), ...o }); },
    async postRecurring(o) {
      await wait(); const r = RR.find(x => x.id === o.rule); if (!o.skip) add({ occurred_on: o.date, kind: r.payer_id ? 'expense_advanced' : 'expense_fund', amount: r.amount, category_id: r.category_id, memo: r.name, payer_id: r.payer_id, source: 'recurring' });
      const d = new Date(r.next_due + 'T00:00:00'); if (r.unit === 'year') d.setFullYear(d.getFullYear() + r.every_n); else d.setMonth(d.getMonth() + r.every_n); r.next_due = ymd(d); return r.next_due;
    },
    async templates() { await wait(); return TP.filter(t => t.is_active).sort((a, b) => b.use_count - a.use_count); },
    async saveTemplate(id, f) { await wait(); const o = { label: f.label, kind: f.kind, category_id: f.category_id || null, amount: f.amount || null, memo: f.memo || null, payer_id: f.payer_id || null }; if (id) Object.assign(TP.find(t => t.id === id), o); else TP.push({ id: 't' + (++n), use_count: 0, is_active: true, ...o }); },
    async removeTemplate(id) { await wait(); TP.find(t => t.id === id).is_active = false; },
    async useTemplate(id) { const t = TP.find(x => x.id === id); if (t) t.use_count++; },
    async exportAll() { await wait(); return { app: 'withi-money', demo: true, exported_at: new Date().toISOString(), tables: { ledger_entries: E } }; },
    async receipts() { await wait(); return RC.map(r => ({ id: r.id, entry_id: r.entry_id })); },
    async receiptsOf(id) { await wait(); return RC.filter(r => r.entry_id === id).map(r => ({ id: r.id, path: r.path, mime: r.mime })); },
    async addReceipt(entryId, file) { await wait(); RC.push({ id: 'rc' + (++n), entry_id: entryId, path: URL.createObjectURL(file), mime: file.type }); },
    async receiptUrl(path) { return path; },
    async removeReceipt(rc) { await wait(); const i = RC.findIndex(r => r.id === rc.id); if (i >= 0) RC.splice(i, 1); },
    async editEntry(id, o) {
      await this.reverse(id); const e = E.find(x => x.id === id);
      const ne = add({ occurred_on: o.date, kind: e.kind === 'income' ? 'income' : (o.payer_id ? 'expense_advanced' : 'expense_fund'), amount: o.amount, category_id: o.category_id, memo: o.memo, payer_id: e.kind === 'income' ? null : o.payer_id, live_id: e.live_id, source: e.source });
      for (const r of RC.filter(r => r.entry_id === id)) RC.push({ ...r, id: 'rc' + (++n), entry_id: ne.id });
    },
    async liveAirStatus(id) {
      await wait(); const bs = AB.filter(b => b.live_id === id); const sales = bs.reduce((s, b) => s + b.total, 0);
      const inc = e => (e.live_id === id && !e.reverses_id && !E.some(x => x.reverses_id === e.id));
      const typed = E.filter(e => inc(e) && e.kind === 'income' && (CATS.find(c => c.id === e.category_id) || {}).name === '物販売上').reduce((s, e) => s + e.amount, 0);
      const stsRec = E.filter(e => inc(e) && e.kind === 'expense_advanced' && (CATS.find(c => c.id === e.category_id) || {}).name === 'STS取り分').reduce((s, e) => s + e.amount, 0);
      let sts = 0, un = 0;
      for (const b of bs) for (const l of b.lines || []) { const v = l.variant_id ? PR.flatMap(y => y.vars.map(x => ({ x, p: y.p }))).find(q => q.x.id === l.variant_id) : null; if (!v) un++; else if (v.p.co_share) sts += l.price * l.qty * v.p.co_share; }
      return { sales, typed, sts_total: Math.round(sts), sts_recorded: stsRec, unmapped: un };
    },
    async liveAirPost(id) {
      const st = await this.liveAirStatus(id); const lv = LV.find(l => l.id === id); const cat = (g, f, nm) => (CATS.find(c => c.group_name === g && c.flow === f && c.name === nm) || {}).id;
      const inc = st.sales - st.typed; const sts = st.sts_total - st.sts_recorded;
      if (inc > 0) add({ occurred_on: lv.live_date, kind: 'income', amount: inc, category_id: cat(lv.kind, 'income', '物販売上'), memo: 'Airレジ物販', live_id: id, source: 'live' });
      if (sts > 0) add({ occurred_on: lv.live_date, kind: 'expense_advanced', amount: sts, category_id: cat('general', 'expense', 'STS取り分'), memo: '共同物販の取り分 50%', payer_id: 'p5', live_id: id, source: 'live' });
      return { income: Math.max(inc, 0), sts: Math.max(sts, 0) };
    },
    async liveRating() { return null; },
    async venueAddresses() { await wait(); return {}; },
    async venues() { await wait(); return [...new Set(LV.map(l => l.venue).filter(Boolean))].map(n => ({ id: n, name: n, prefecture: '鹿児島' })); },
    async addLive(f) { await wait(); const id = 'L' + (++n); LV.push({ id, live_date: f.date, event_name: f.name, kind: f.kind, prefecture: f.prefecture || null, venue: f.venue || '', memo: f.memo || '', status: 'draft', score: null }); return id; },
    async saveLive(id, f) { await wait(); Object.assign(LV.find(l => l.id === id), { live_date: f.date, event_name: f.name, kind: f.kind, prefecture: f.prefecture || null, venue: f.venue || '', memo: f.memo || '' }); },
    async setLiveStatus(id, st) { await wait(); Object.assign(LV.find(l => l.id === id), st.confirm ? { status: 'confirmed', score: st.score } : { status: 'draft', score: null }); },
    async liveEntries(id) {
      await wait(); const nm = pid => (P.find(p => p.id === pid) || {}).name;
      return E.filter(e => e.live_id === id).map(e => ({ ...e, category_name: (CATS.find(c => c.id === e.category_id) || {}).name, payer_name: nm(e.payer_id), reversed: E.some(x => x.reverses_id === e.id) }));
    },
    async products() { await wait(); return groupProducts(allV().map(v => ({ ...v, stock: v.stock }))); },
    async saveVariant(id, f) { await wait(); const v = allV().find(x => x.id === id); const o = PR.flatMap(x => x.vars).find(x => x.id === id); Object.assign(o, { price: f.price, cost: f.cost, is_active: f.is_active }); return v; },
    async saveProduct(id, f) { await wait(); const x = PR.find(y => y.p.id === id); Object.assign(x.p, { name: f.name, category: f.category, is_active: f.is_active }); },
    async addVariant(pid, f) { await wait(); PR.find(y => y.p.id === pid).vars.push({ id: 'v' + (++vn), size: f.size || null, color: f.color || null, price: f.price, cost: f.cost, is_active: true, stock: 0 }); },
    async addProduct(f) { await wait(); mkp(f.name, f.category || null, [[f.size || null, f.color || null, f.price, f.cost, 0]]); },
    async stockMove(m) { await wait(); const o = PR.flatMap(x => x.vars).find(x => x.id === m.variant_id); o.stock += m.qty; MV.unshift({ variant_id: m.variant_id, qty: m.qty, reason: m.reason, occurred_on: m.date, memo: m.memo }); },
    async stockHistory(vid) { await wait(); return MV.filter(x => x.variant_id === vid); },
    async accountBook() { return JSON.parse(localStorage.getItem('bq_sns_accounts') || '{}'); },
    async saveAccountBook(b) { localStorage.setItem('bq_sns_accounts', JSON.stringify(b)); },
    async igSchedList(id) { await wait(); return IS.filter(x => x.live_id === id); },
    async igSchedAdd(r) { await wait(); IS.push({ id: 's' + IS.length, status: 'pending', ...r }); },
    async igSchedDel(id) { await wait(); const i = IS.findIndex(x => x.id === id); if (i >= 0) IS.splice(i, 1); },
    async gfSchedList(id) { await wait(); return GS.filter(x => x.live_id === id); },
    async gfSchedAdd(r) { await wait(); GS.push({ id: 'g' + GS.length, status: 'pending', ...r }); },
    async gfSchedDel(id) { await wait(); const i = GS.findIndex(x => x.id === id); if (i >= 0) GS.splice(i, 1); },
    async snsSchedList() { await wait(); return SS.filter(x => x.status !== 'done').slice(); },
    async snsSchedAdd(r) { await wait(); SS.push({ id: 's' + SS.length, status: 'pending', created_at: new Date().toISOString(), ...r }); },
    async snsSchedDel(r) { await wait(); const i = SS.findIndex(x => x.id === r.id); if (i >= 0) SS.splice(i, 1); },
    async snsTmpUpload(f) { await wait(); return { path: 'ig/demo.mp4', url: 'https://example.com/demo.mp4' }; },
    async snsTmpDel() { await wait(); },
    async igpost(b) { await wait(); if (b.action === 'status') return { ok: true, connected: true, account: '@demo' }; if (b.action === 'reelStart') return { ok: true, id: 'r1' }; if (b.action === 'reelFinish') return { ok: true, done: true, id: 'm1', url: 'https://www.instagram.com/', message: 'Instagramにリールを公開しました(デモ)' }; return { ok: true, id: '1', url: 'https://www.instagram.com/', message: b.action === 'check' ? 'Instagram「@demo」に接続できました' : 'Instagramに公開しました(デモ)' }; },
    async xpost(b) { await wait(); if (b.action === 'connect') return { ok: true, url: '#/home' }; return { ok: true, id: '1', url: 'https://x.com/', message: b.action === 'check' ? 'X「@demo」として接続できました' : 'Xに投稿しました(デモ)' }; },
    async ytpost(b) { await wait(); if (b.action === 'connect') return { ok: true, url: '#/home' }; return { ok: true, message: 'YouTubeと連携できています(デモ)', uploadUrl: '' }; },
    async ttpost(b) { await wait(); if (b.action === 'connect') return { ok: true, url: '#/home' }; return { ok: true, message: 'TikTokと連携できています(デモ)', uploadUrl: '' }; },
    async gcal(b) { await wait(); if (b.action === 'connect') return { ok: true, url: '#/home' }; if (b.action === 'status') return { ok: true, connected: false }; return { ok: true, message: 'デモでは反映しません' }; },
    async gcalSync() {},
    async gcalSyncAll() { await wait(); return { ok: true, message: 'デモでは反映しません', count: 0 }; },
    async gforms(b) { await wait(); if (b.action === 'connect') return { ok: true, url: '#/home' }; return { ok: true, message: b.action === 'check' ? 'フォーム「デモ」を読み取れました(質問 3 件)' : 'フォームに追加しました(デモ)', url: 'https://docs.google.com/forms/', id: 'x' }; },
    async wpPublish(b) { await wait(); if (b.mediaOnly) return { ok: true, id: '1', url: 'https://example.com/flyer.jpg' }; if (b.probe) return { ok: true, exists: false }; return b.check ? { ok: true, message: 'WordPress「デモ」として接続できました' } : { ok: true, id: '1', status: b.publish ? 'publish' : 'draft', url: 'https://example.com/?p=1', message: b.publish ? '公式サイトに公開しました(デモ)' : '公式サイトに下書きを作成しました(デモ)' }; },
    async baseSync(action) {
      await wait();
      if (action === 'status') return { configured: true, connected: true, shop_name: 'デモショップ', mapped: 0 };
      if (action === 'items') return { items: [] };
      if (action === 'suggest') return { suggestions: [] };
      if (action === 'preview') return { lines: [], mapped: 0 };
      if (action === 'apply') return { results: [], ok: 0, failed: 0 };
      return { ok: true };
    },
    async baseMaps() { await wait(); return []; },
    async baseLog() { await wait(); return []; },
    async basePayout(o) {
      await wait();
      if (!(o.amount > 0)) throw new ApiError('振込の金額を入れてください');
      if ((o.fee || 0) > o.amount) throw new ApiError('手数料が振込額より大きくなっています');
      if (o.amount > sum('base')) throw new ApiError(`振込額(${o.amount}円)がBASE残高(${sum('base')}円)より大きくなっています。先に残高を合わせてください`);
      add({ occurred_on: o.date, kind: 'base_release', amount: o.amount, memo: o.memo || 'BASEから振込', source: 'base' });
      if (o.fee > 0) add({ occurred_on: o.date, kind: 'expense_fund', amount: o.fee, category_id: (CATS.find(c => c.name === '手数料') || {}).id, memo: 'BASE振込手数料', source: 'base' });
    },
    async baseAdjust(o) {
      await wait();
      const d = o.target - sum('base');
      if (d > 0) add({ occurred_on: o.date, kind: 'base_hold', amount: d, memo: o.memo || 'BASE残高を合わせた', source: 'base' });
      else if (d < 0) add({ occurred_on: o.date, kind: 'base_release', amount: -d, memo: o.memo || 'BASE残高を合わせた', source: 'base' });
      return d;
    },
    async merchSale(o) {
      await wait();
      const vs = allV(); let sales = 0;
      if (!o.lines || !o.lines.length) throw new ApiError('商品を1つ以上選んでください');
      for (const l of o.lines) sales += l.qty * l.unit_price;
      if (!(o.received >= 0)) throw new ApiError('受け取った金額を入れてください');
      if (o.channel === 'direct' && o.received > sales) throw new ApiError('受け取った金額が定価の合計より大きくなっています');
      if (o.channel === 'base' && o.received - (o.shipping || 0) > sales) throw new ApiError(`入金額(${o.received}円)が売上(${sales}円)より大きくなっています。確認してください`);
      if (o.channel === 'base' && (o.shipping || 0) > o.received) throw new ApiError('送料が受け取る金額より大きくなっています');
      const oid = 'o' + (++n); const cat = nm => (CATS.find(c => c.name === nm) || {}).id;
      const label = o.lines.map(l => { const v = vs.find(x => x.id === l.variant_id); return `${v.product.name} ×${l.qty}`; }).join(' / ');
      const rcv = o.channel === 'base' ? o.received - (o.shipping || 0) : o.received;
      if (o.channel === 'base' || o.received > 0) add({ occurred_on: o.date, kind: 'income', amount: o.channel === 'base' ? sales : o.received, category_id: cat(o.channel === 'base' ? 'BASE' : '物販(個別販売)'), memo: o.memo || label, merch_order_id: oid, source: o.channel });
      if (o.channel === 'base' && sales > rcv) add({ occurred_on: o.date, kind: 'expense_fund', amount: sales - rcv, category_id: cat('手数料'), memo: 'BASE手数料', merch_order_id: oid, source: 'base' });
      if (o.channel === 'base' && o.shipping > 0) add({ occurred_on: o.date, kind: 'income', amount: o.shipping, category_id: (CATS.find(c => c.name === 'BASE') || {}).id, memo: '送料(お客さんが払った分)', merch_order_id: oid, source: 'base' });
      if (o.channel === 'base' && o.received > 0) add({ occurred_on: o.date, kind: 'base_hold', amount: o.received, memo: 'BASE残高へ(振込待ち)', merch_order_id: oid, source: 'base' });
      let sts = 0;
      for (const l of o.lines) { const x = PR.flatMap(y => y.vars.map(v => ({ v, p: y.p }))).find(q => q.v.id === l.variant_id); x.v.stock -= l.qty; MV.unshift({ variant_id: l.variant_id, qty: -l.qty, reason: o.channel === 'base' ? 'sale_base' : 'sale_direct', occurred_on: o.date, memo: o.memo, order_id: oid }); if (x.p.co_share) sts += l.qty * l.unit_price * x.p.co_share * (o.channel === 'direct' && sales > 0 ? o.received / sales : 1); }
      if (sts > 0) add({ occurred_on: o.date, kind: 'expense_advanced', amount: Math.round(sts), category_id: cat('STS取り分'), memo: '共同物販の取り分 50%', payer_id: 'p5', merch_order_id: oid, source: o.channel });
      ORD.set(oid, o.lines);
      return oid;
    },
    async reverse(rid) {
      await wait(); const e = E.find(x => x.id === rid);
      if (e.merch_order_id) {
        const oid = e.merch_order_id;
        if (E.some(x => x.merch_order_id === oid && x.reverses_id)) throw new ApiError('すでに取り消されています');
        for (const x of E.filter(q => q.merch_order_id === oid && !q.reverses_id)) {
          if (x.kind === 'expense_advanced' && A.some(a => a.adv === x.id)) throw new ApiError('この立替には返済が充当されています。先に返済を取り消してください');
        }
        for (const x of E.filter(q => q.merch_order_id === oid && !q.reverses_id)) { const { id: _i, created_at: _c, ...rr } = x; add({ ...rr, memo: `取消: ${x.memo || ''}`, reverses_id: x.id }); }
        for (const l of ORD.get(oid) || []) { PR.flatMap(y => y.vars).find(v => v.id === l.variant_id).stock += l.qty; MV.unshift({ variant_id: l.variant_id, qty: l.qty, reason: 'reversal', occurred_on: ymd(), memo: '売上の取消' }); }
        return;
      }
      if (E.some(x => x.reverses_id === rid)) throw new ApiError('すでに取り消されています');
      if (e.kind === 'expense_advanced' && A.some(a => a.adv === rid)) throw new ApiError('この立替には返済が充当されています。先に返済を取り消してください');
      const { id: _i, created_at: _c, ...rest } = e; add({ ...rest, memo: `取消: ${e.memo || ''}`, reverses_id: rid }); for (let i = A.length - 1; i >= 0; i--) if (A[i].rid === rid) A.splice(i, 1);
    },
  };
}

export const api = DEMO ? makeDemo() : real;
