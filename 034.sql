-- BASEの売上に「送料(お客さんが払った分)」を追加。受け取る金額=商品代+送料-手数料。
drop function if exists public.app_base_sale(date, jsonb, bigint, text, text, uuid);
create or replace function public.app_base_sale(p_date date, p_lines jsonb, p_received bigint, p_memo text, p_customer text, p_by uuid, p_shipping bigint default 0)
returns uuid language plpgsql as $$
declare v_order uuid; v_prod bigint; v_cat uuid;
begin
  if p_shipping is null or p_shipping < 0 then raise exception '送料が正しくありません'; end if;
  v_prod := p_received - p_shipping;
  if v_prod < 0 then raise exception '送料(%円)が受け取る金額(%円)より大きくなっています', p_shipping, p_received; end if;
  v_order := public.app_merch_sale('base', p_date, p_lines, v_prod, p_memo, p_customer, p_by);
  if p_shipping > 0 then
    select id into v_cat from categories where group_name = 'general' and flow = 'income' and name = 'BASE';
    insert into ledger_entries (occurred_on, kind, amount, category_id, memo, source, merch_order_id, created_by)
    values (p_date, 'income', p_shipping, v_cat, '送料(お客さんが払った分)', 'base', v_order, p_by);
  end if;
  if p_received > 0 then
    insert into ledger_entries (occurred_on, kind, amount, category_id, memo, source, merch_order_id, created_by)
    values (p_date, 'base_hold', p_received, null, 'BASE残高へ(振込待ち)', 'base', v_order, p_by);
  end if;
  return v_order;
end $$;
notify pgrst, 'reload schema';
