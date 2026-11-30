-- BASE残高(振込待ち): 売上は利益に入るが、バンド金には振込まで入らない。
-- base_hold   = BASEの残高に入った(バンド金から見ると 資金 -a / BASE残高 +a)
-- base_release= BASEから振り込まれた(資金 +a / BASE残高 -a)
alter table public.ledger_entries drop constraint if exists ledger_entries_kind_check;
alter table public.ledger_entries add constraint ledger_entries_kind_check check (kind = any (array['income','expense_fund','expense_advanced','loan','loan_repay','reimburse','offset','opening_fund','opening_receivable','opening_payable','base_hold','base_release']::text[]));

create or replace view public.ledger_effects as
select e.id, e.occurred_on, e.kind, e.category_id, e.live_id, e.memo, e.is_historical,
  coalesce(e.party_id, e.payer_id) as counterparty_id, s.sign,
  case when (e.posting = 'posted' and not e.is_historical) then (s.sign * case e.kind when 'income' then e.amount when 'expense_fund' then (- e.amount) when 'loan' then (- e.amount) when 'loan_repay' then e.amount when 'reimburse' then (- e.amount) when 'opening_fund' then e.amount when 'base_hold' then (- e.amount) when 'base_release' then e.amount else (0)::bigint end) else (0)::bigint end as fund_delta,
  case when (e.posting = 'posted' and coalesce(c.group_name, '') <> 'loan') then (s.sign * case e.kind when 'income' then e.amount when 'expense_fund' then (- e.amount) when 'expense_advanced' then (- e.amount) else (0)::bigint end) else (0)::bigint end as pnl_delta,
  case when (e.posting = 'posted' and not e.is_historical) then (s.sign * case e.kind when 'loan' then e.amount when 'opening_receivable' then e.amount when 'loan_repay' then (- e.amount) when 'offset' then (- e.amount) else (0)::bigint end) else (0)::bigint end as receivable_delta,
  case when (e.posting = 'posted' and not e.is_historical) then (s.sign * case e.kind when 'expense_advanced' then e.amount when 'opening_payable' then e.amount when 'reimburse' then (- e.amount) when 'offset' then (- e.amount) else (0)::bigint end) else (0)::bigint end as payable_delta,
  case when (e.posting = 'posted' and not e.is_historical) then (s.sign * case e.kind when 'base_hold' then e.amount when 'base_release' then (- e.amount) else (0)::bigint end) else (0)::bigint end as base_delta
from ledger_entries e
left join categories c on c.id = e.category_id
cross join lateral (select case when e.reverses_id is null then 1 else -1 end as sign) s;

create or replace view public.v_base_balance as
select coalesce(sum(base_delta), 0)::bigint as balance from public.ledger_effects;

-- BASEの売上: 売上・手数料(利益に入る)に加えて、受取額をBASE残高へ移す
create or replace function public.app_base_sale(p_date date, p_lines jsonb, p_received bigint, p_memo text, p_customer text, p_by uuid)
returns uuid language plpgsql as $$
declare v_order uuid;
begin
  v_order := public.app_merch_sale('base', p_date, p_lines, p_received, p_memo, p_customer, p_by);
  if p_received > 0 then
    insert into ledger_entries (occurred_on, kind, amount, category_id, memo, source, merch_order_id, created_by)
    values (p_date, 'base_hold', p_received, null, 'BASE残高へ(振込待ち)', 'base', v_order, p_by);
  end if;
  return v_order;
end $$;

-- BASEからの振込: 残高→バンド金。事務手数料・振込手数料は出費(手数料)に入れる
create or replace function public.app_base_payout(p_date date, p_amount bigint, p_fee bigint, p_memo text, p_by uuid)
returns uuid language plpgsql as $$
declare v_bal bigint; v_id uuid; v_cat uuid;
begin
  if p_amount is null or p_amount <= 0 then raise exception '振込の金額を入れてください'; end if;
  if p_fee is null or p_fee < 0 then raise exception '手数料が正しくありません'; end if;
  if p_fee > p_amount then raise exception '手数料が振込額より大きくなっています'; end if;
  select coalesce(sum(base_delta), 0) into v_bal from ledger_effects;
  if p_amount > v_bal then raise exception '振込額(%円)がBASE残高(%円)より大きくなっています。先に残高を合わせてください', p_amount, v_bal; end if;
  insert into ledger_entries (occurred_on, kind, amount, category_id, memo, source, created_by)
  values (p_date, 'base_release', p_amount, null, coalesce(nullif(p_memo, ''), 'BASEから振込'), 'base', p_by) returning id into v_id;
  if p_fee > 0 then
    select id into v_cat from categories where group_name = 'general' and flow = 'expense' and name = '手数料';
    insert into ledger_entries (occurred_on, kind, amount, category_id, memo, source, created_by)
    values (p_date, 'expense_fund', p_fee, v_cat, 'BASE振込手数料', 'base', p_by);
  end if;
  return v_id;
end $$;

-- BASE残高を実際の額に合わせる(最初の登録・ずれの修正)。増える分はバンド金から移し、減る分はバンド金へ戻す
create or replace function public.app_base_adjust(p_date date, p_target bigint, p_memo text, p_by uuid)
returns bigint language plpgsql as $$
declare v_bal bigint; v_diff bigint;
begin
  if p_target is null or p_target < 0 then raise exception 'BASEの残高を入れてください'; end if;
  select coalesce(sum(base_delta), 0) into v_bal from ledger_effects;
  v_diff := p_target - v_bal;
  if v_diff > 0 then
    insert into ledger_entries (occurred_on, kind, amount, category_id, memo, source, created_by)
    values (p_date, 'base_hold', v_diff, null, coalesce(nullif(p_memo, ''), 'BASE残高を合わせた'), 'base', p_by);
  elsif v_diff < 0 then
    insert into ledger_entries (occurred_on, kind, amount, category_id, memo, source, created_by)
    values (p_date, 'base_release', - v_diff, null, coalesce(nullif(p_memo, ''), 'BASE残高を合わせた'), 'base', p_by);
  end if;
  return v_diff;
end $$;

notify pgrst, 'reload schema';
