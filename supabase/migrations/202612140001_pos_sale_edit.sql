-- Admin-only: edit a saved sale and keep a history of who changed what.
--   * tracking code, warranty code, customer,
--   * the sale lines (quantity, unit price, discount, removal),
--   * the payment lines (method / amount, incl. the "pays later" debt method on wholesale sales).
-- Everything that is derived follows automatically in the SAME transaction:
--   * stock: a correcting movement (+/- difference) is written, so stock stays derived from the ledger
--     and the shared site stock is updated by the existing trigger,
--   * totals of the sale, the wholesale customer's ledger (charge / payments) and the debt,
--   * one history row (who, when, what, total before / after).
-- A sale that already has returns can change header fields and payments, but not its lines.
-- The history has no foreign key to the sale, so it survives pos_delete_sale.
begin;

do $$ begin
  if to_regclass('public.pos_sales') is null or to_regclass('public.pos_stock_movements') is null then
    raise exception 'Missing prerequisite: apply the earlier POS migrations first';
  end if;
  if to_regprocedure('public.pos_inventory_documents_immutable()') is null then
    raise exception 'Missing prerequisite: apply 202610040001_pos_inventory.sql first';
  end if;
end $$;

create table if not exists public.pos_sale_history (
  id uuid primary key default gen_random_uuid(),
  sale_id uuid not null,
  sale_number bigint,
  actor_id uuid not null references public.pos_profiles(id) on delete restrict,
  actor_name text not null,
  changes jsonb not null,
  total_before numeric(14,2) not null,
  total_after numeric(14,2) not null,
  created_at timestamptz not null default now()
);
create index if not exists pos_sale_history_sale on public.pos_sale_history(sale_id, created_at desc);
create index if not exists pos_sale_history_actor on public.pos_sale_history(actor_id);

alter table public.pos_sale_history enable row level security;
alter table public.pos_sale_history force row level security;
revoke all on public.pos_sale_history from public, anon, authenticated, service_role;
grant select on public.pos_sale_history to authenticated;
drop policy if exists pos_sale_history_admin_read on public.pos_sale_history;
create policy pos_sale_history_admin_read on public.pos_sale_history
  for select to authenticated using (public.pos_role() = 'admin');

drop trigger if exists pos_sale_history_no_change on public.pos_sale_history;
create trigger pos_sale_history_no_change before update or delete on public.pos_sale_history
  for each row execute function public.pos_inventory_documents_immutable();
drop trigger if exists pos_sale_history_no_truncate on public.pos_sale_history;
create trigger pos_sale_history_no_truncate before truncate on public.pos_sale_history
  for each statement execute function public.pos_inventory_documents_immutable();

-- p_items:    the lines that stay, as [{"id": <sale item id>, "quantity": "..", "unit_price": "..", "discount_percent": ".."}];
--             a line that is not listed is removed (at least one line must stay).
-- p_payments: ALL payment lines of the sale after the edit, as [{"method": <code>, "amount": ".."}].
create or replace function public.pos_edit_sale(p_sale uuid, p_tracking text, p_warranty text, p_customer uuid,
  p_items jsonb, p_payments jsonb) returns void
language plpgsql security definer set search_path = '' as $$
declare
  actor uuid := public.pos_require_actor(true);
  sale public.pos_sales;
  it public.pos_sale_items;
  cust public.pos_business_customers;
  method public.pos_payment_methods;
  new_tracking text;
  new_warranty text;
  new_customer_id uuid;
  new_customer_name text;
  new_customer_tax text;
  customer_changed boolean := false;
  changes jsonb := '[]';
  plan jsonb := '[]';
  new_pay jsonb := '[]';
  row_data jsonb;
  pay jsonb;
  item_id uuid;
  seen uuid[] := '{}';
  v_qty numeric;
  v_price numeric;
  v_disc numeric;
  v_final numeric;
  v_line numeric;
  v_amount numeric;
  new_subtotal numeric := 0;
  new_total numeric := 0;
  new_paid numeric := 0;
  new_deferred numeric := 0;
  new_deferred_name text;
  later_credits numeric := 0;
  items_changed boolean := false;
  line_changed boolean;
  payments_changed boolean;
  old_pay_text text;
  new_pay_text text;
  rec_at timestamptz;
  label text;
  removed_item public.pos_sale_items;
  new_payment_id uuid;
begin
  select * into sale from public.pos_sales where id = p_sale for update;
  if not found then raise exception 'SALE_NOT_FOUND'; end if;

  if jsonb_typeof(p_items) is distinct from 'array' or jsonb_array_length(p_items) not between 1 and 500
     or jsonb_typeof(p_payments) is distinct from 'array' or jsonb_array_length(p_payments) > 20 then
    raise exception 'INVALID_SALE_ROWS';
  end if;

  -- ------------------------------------------------------------ header fields
  new_tracking := nullif(btrim(coalesce(p_tracking, '')), '');
  new_warranty := nullif(btrim(coalesce(p_warranty, '')), '');
  if new_tracking is not null and length(new_tracking) > 200 then raise exception 'INVALID_TRACKING'; end if;
  if new_warranty is not null and length(new_warranty) > 200 then raise exception 'INVALID_WARRANTY'; end if;

  new_customer_id := sale.customer_id;
  new_customer_name := sale.customer_name;
  new_customer_tax := sale.customer_tax_code;
  if sale.sale_type = 'wholesale' and p_customer is null then raise exception 'WHOLESALE_CUSTOMER_REQUIRED'; end if;
  if p_customer is distinct from sale.customer_id then
    customer_changed := true;
    if p_customer is null then
      new_customer_id := null; new_customer_name := null; new_customer_tax := null;
    else
      select * into cust from public.pos_business_customers where id = p_customer and active for share;
      if not found then raise exception 'CUSTOMER_UNAVAILABLE'; end if;
      new_customer_id := cust.id; new_customer_name := cust.name; new_customer_tax := cust.tax_code;
    end if;
  end if;

  if new_tracking is distinct from sale.tracking_code then
    changes := changes || jsonb_build_array(jsonb_build_object('field', 'tracking', 'old', sale.tracking_code, 'new', new_tracking));
  end if;
  if new_warranty is distinct from sale.warranty_code then
    changes := changes || jsonb_build_array(jsonb_build_object('field', 'warranty', 'old', sale.warranty_code, 'new', new_warranty));
  end if;
  if customer_changed then
    changes := changes || jsonb_build_array(jsonb_build_object('field', 'customer', 'old', sale.customer_name, 'new', new_customer_name));
  end if;

  -- -------------------------------------------------------------------- lines
  for row_data in select * from jsonb_array_elements(p_items) loop
    begin
      item_id := (row_data->>'id')::uuid;
    exception when others then
      raise exception 'INVALID_SALE_ROWS';
    end;
    if item_id = any(seen) then raise exception 'DUPLICATE_TARGET'; end if;
    seen := seen || item_id;

    select * into it from public.pos_sale_items where id = item_id and sale_id = p_sale;
    if not found then raise exception 'INVALID_SALE_ROWS'; end if;

    v_qty := public.pos_decimal(row_data->>'quantity', 3, true);
    v_price := public.pos_decimal(row_data->>'unit_price', 2);
    v_disc := public.pos_decimal(coalesce(row_data->>'discount_percent', '0'), 2);
    if v_disc > 100 then raise exception 'INVALID_DISCOUNT'; end if;
    v_final := round(v_price * (1 - v_disc / 100), 2);
    v_line := round(v_final * v_qty, 2);
    new_subtotal := new_subtotal + round(v_price * v_qty, 2);
    new_total := new_total + v_line;
    label := it.product_name || coalesce(' / ' || it.variant_name, '');
    line_changed := false;

    if v_qty <> it.quantity then
      line_changed := true;
      changes := changes || jsonb_build_array(jsonb_build_object(
        'line', it.line_number, 'sku', it.sku, 'name', label, 'field', 'quantity',
        'old', trim_scale(it.quantity), 'new', trim_scale(v_qty)));
    end if;
    if v_price <> it.adjusted_unit_price then
      line_changed := true;
      changes := changes || jsonb_build_array(jsonb_build_object(
        'line', it.line_number, 'sku', it.sku, 'name', label, 'field', 'unit_price',
        'old', trim_scale(it.adjusted_unit_price), 'new', trim_scale(v_price)));
    end if;
    if v_disc <> it.discount_percent then
      line_changed := true;
      changes := changes || jsonb_build_array(jsonb_build_object(
        'line', it.line_number, 'sku', it.sku, 'name', label, 'field', 'discount_percent',
        'old', trim_scale(it.discount_percent), 'new', trim_scale(v_disc)));
    end if;
    if line_changed then items_changed := true; end if;
    plan := plan || jsonb_build_array(jsonb_build_object('id', item_id, 'qty', v_qty, 'price', v_price,
      'disc', v_disc, 'final', v_final, 'line', v_line));
  end loop;

  for removed_item in select * from public.pos_sale_items where sale_id = p_sale and id <> all(seen) order by line_number loop
    items_changed := true;
    changes := changes || jsonb_build_array(jsonb_build_object(
      'line', removed_item.line_number, 'sku', removed_item.sku,
      'name', removed_item.product_name || coalesce(' / ' || removed_item.variant_name, ''), 'field', 'removed',
      'old', trim_scale(removed_item.quantity), 'new', null, 'price', trim_scale(removed_item.final_unit_price)));
  end loop;

  if items_changed and exists (select 1 from public.pos_returns r where r.sale_id = p_sale) then
    raise exception 'HAS_RETURNS';
  end if;
  if not items_changed then
    new_subtotal := sale.subtotal;
    new_total := sale.total;
  end if;

  -- ----------------------------------------------------------------- payments
  for pay in select * from jsonb_array_elements(p_payments) loop
    v_amount := public.pos_decimal(pay->>'amount', 2);
    if v_amount = 0 then continue; end if;
    select * into method from public.pos_payment_methods where code = pay->>'method';
    if not found then raise exception 'PAYMENT_METHOD_UNAVAILABLE'; end if;
    -- An inactive method is accepted only when this sale already used it.
    if not method.active
       and not exists (select 1 from public.pos_payments p2 where p2.sale_id = p_sale and p2.method_code = method.code and p2.kind = 'sale_payment')
       and not (method.is_debt and sale.deferred_method_name is not distinct from method.name) then
      raise exception 'PAYMENT_METHOD_UNAVAILABLE';
    end if;
    if method.is_debt then
      if sale.sale_type <> 'wholesale' then raise exception 'DEBT_METHOD_WHOLESALE_ONLY'; end if;
      new_deferred := new_deferred + v_amount;
      new_deferred_name := coalesce(new_deferred_name, method.name);
    else
      new_paid := new_paid + v_amount;
    end if;
    new_pay := new_pay || jsonb_build_array(jsonb_build_object(
      'code', method.code, 'name', method.name, 'amount', v_amount, 'is_debt', method.is_debt));
  end loop;

  if new_paid + new_deferred > new_total then raise exception 'OVERPAYMENT_NOT_SUPPORTED'; end if;
  if sale.sale_type = 'retail' and new_paid <> new_total then raise exception 'RETAIL_FULL_PAYMENT_REQUIRED'; end if;

  if sale.sale_type = 'wholesale' then
    -- repayments and return credits that already exist must still fit into the new total
    select coalesce(sum(-t.amount), 0) into later_credits from public.pos_customer_transactions t
      where t.sale_id = p_sale and t.kind in ('repayment', 'return_credit');
    if new_total - new_paid - later_credits < 0 then raise exception 'OVERPAYMENT_NOT_SUPPORTED'; end if;
  end if;

  select coalesce(string_agg(x.t, ' + ' order by x.t), '') into old_pay_text from (
    select p3.method_name || ' ' || to_char(p3.amount, 'FM999999990.00') as t
      from public.pos_payments p3 where p3.sale_id = p_sale and p3.kind = 'sale_payment'
    union all
    select coalesce(sale.deferred_method_name, '') || ' ' || to_char(sale.deferred_total, 'FM999999990.00')
     where sale.deferred_total > 0
  ) x;
  select coalesce(string_agg(q.t, ' + ' order by q.t), '') into new_pay_text from (
    select (e->>'name') || ' ' || to_char((e->>'amount')::numeric, 'FM999999990.00') as t
      from jsonb_array_elements(new_pay) e
  ) q;
  payments_changed := old_pay_text is distinct from new_pay_text;
  if payments_changed then
    changes := changes || jsonb_build_array(jsonb_build_object('field', 'payments', 'old', old_pay_text, 'new', new_pay_text));
  end if;

  if jsonb_array_length(changes) = 0 then raise exception 'NO_CHANGES'; end if;

  -- -------------------------------------------------------------------- apply
  for row_data in select * from jsonb_array_elements(plan) loop
    select * into it from public.pos_sale_items where id = (row_data->>'id')::uuid;
    v_qty := (row_data->>'qty')::numeric;
    if v_qty <> it.quantity then
      -- a sale takes stock away: more sold = negative movement
      insert into public.pos_stock_movements(kind, target_kind, product_id, variant_id, sku, product_name, variant_name,
        quantity_change, document_id)
      values ('sale', it.target_kind, it.product_id, it.variant_id, it.sku, it.product_name, it.variant_name,
        it.quantity - v_qty, it.id);
    end if;
    update public.pos_sale_items
       set adjusted_unit_price = (row_data->>'price')::numeric,
           quantity = v_qty,
           discount_percent = (row_data->>'disc')::numeric,
           final_unit_price = (row_data->>'final')::numeric,
           line_total = (row_data->>'line')::numeric
     where id = it.id;
  end loop;

  for removed_item in select * from public.pos_sale_items where sale_id = p_sale and id <> all(seen) loop
    insert into public.pos_stock_movements(kind, target_kind, product_id, variant_id, sku, product_name, variant_name,
      quantity_change, document_id)
    values ('sale', removed_item.target_kind, removed_item.product_id, removed_item.variant_id, removed_item.sku,
      removed_item.product_name, removed_item.variant_name, removed_item.quantity, removed_item.id);
    delete from public.pos_sale_items where id = removed_item.id;
  end loop;

  update public.pos_sales
     set tracking_code = new_tracking,
         warranty_code = new_warranty,
         customer_id = new_customer_id,
         customer_name = new_customer_name,
         customer_tax_code = new_customer_tax,
         subtotal = new_subtotal,
         discount_total = new_subtotal - new_total,
         total = new_total,
         paid_total = new_paid,
         debt_amount = new_total - new_paid,
         deferred_total = new_deferred,
         deferred_method_name = new_deferred_name
   where id = p_sale;

  if sale.sale_type = 'wholesale' then
    update public.pos_customer_transactions set amount = new_total where sale_id = p_sale and kind = 'sale_charge';
    if customer_changed then
      update public.pos_customer_transactions set customer_id = new_customer_id where sale_id = p_sale;
    end if;
  end if;

  if payments_changed then
    select coalesce(min(p4.recorded_at), sale.recorded_at) into rec_at from public.pos_payments p4
      where p4.sale_id = p_sale and p4.kind = 'sale_payment';
    delete from public.pos_customer_transactions where sale_id = p_sale and kind = 'sale_payment';
    delete from public.pos_payments where sale_id = p_sale and kind = 'sale_payment';
    for pay in select * from jsonb_array_elements(new_pay) loop
      if (pay->>'is_debt')::boolean then continue; end if;
      v_amount := (pay->>'amount')::numeric;
      insert into public.pos_payments(request_id, sale_id, session_id, received_by, method_code, method_name, kind,
        amount, created_at, recorded_at)
      values (gen_random_uuid(), p_sale, sale.session_id, sale.cashier_id, pay->>'code', pay->>'name', 'sale_payment',
        v_amount, sale.created_at, rec_at) returning id into new_payment_id;
      if sale.sale_type = 'wholesale' then
        insert into public.pos_customer_transactions(customer_id, sale_id, payment_id, kind, amount, created_at)
        values (new_customer_id, p_sale, new_payment_id, 'sale_payment', -v_amount, sale.created_at);
      end if;
    end loop;
  end if;

  insert into public.pos_sale_history(sale_id, sale_number, actor_id, actor_name, changes, total_before, total_after)
  values (p_sale, sale.sale_number, actor, (select full_name from public.pos_profiles where id = actor),
    changes, sale.total, new_total);
end $$;

revoke all on function public.pos_edit_sale(uuid, text, text, uuid, jsonb, jsonb) from public, anon, authenticated;
grant execute on function public.pos_edit_sale(uuid, text, text, uuid, jsonb, jsonb) to authenticated;

commit;
notify pgrst, 'reload schema';
