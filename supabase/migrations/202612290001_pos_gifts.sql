-- Gifts: an item handed to a customer for free.
--   * stock goes down (movement kind 'gift'), exactly like a sale,
--   * it is NOT a sale: nothing is written to pos_sales, pos_sale_items or pos_payments,
--     so revenue, units sold and the cash drawer do not change,
--   * the purchase cost of the moment is stored on every line, so the expense stays visible.
-- Cashiers and admins can give a gift (cashiers could already ring one up at 0.01).
-- Costs are secret for cashiers: both tables are readable by administrators only.
-- A mistake is cancelled by an administrator; the stock comes back, the row stays.
begin;
set local lock_timeout = '10s';

do $$ begin
  if to_regclass('public.pos_stock_movements') is null or to_regclass('public.product_purchase_prices') is null then
    raise exception 'Missing prerequisite: apply 202610040001_pos_inventory.sql first';
  end if;
end $$;

alter table public.pos_stock_movements drop constraint pos_stock_movements_kind_check;
alter table public.pos_stock_movements add constraint pos_stock_movements_kind_check
  check (kind in ('sale', 'return', 'purchase', 'inventory', 'gift'));

create table public.pos_gifts (
  id uuid primary key default gen_random_uuid(),
  gift_number bigint generated always as identity unique,
  request_id uuid not null unique,
  request_fingerprint text not null check (request_fingerprint ~ '^[0-9a-f]{64}$'),
  session_id uuid not null references public.pos_register_sessions(id) on delete restrict,
  actor_id uuid not null references public.pos_profiles(id) on delete restrict,
  actor_name text not null,
  note text check (note is null or length(note) between 1 and 500),
  quantity_total numeric(14,3) not null check (quantity_total > 0),
  -- sum of the lines whose purchase price is known
  cost_total numeric(14,2) not null check (cost_total >= 0),
  cost_unknown boolean not null,
  created_at timestamptz not null default now(),
  cancelled_at timestamptz,
  cancelled_by uuid references public.pos_profiles(id) on delete restrict,
  cancelled_by_name text,
  check ((cancelled_at is null) = (cancelled_by is null))
);

create table public.pos_gift_items (
  id uuid primary key default gen_random_uuid(),
  gift_id uuid not null references public.pos_gifts(id) on delete restrict,
  line_number integer not null check (line_number > 0),
  target_kind text not null check (target_kind in ('product', 'variant')),
  product_id uuid references public.products(id) on delete set null,
  variant_id uuid references public.product_variants(id) on delete set null,
  sku text,
  product_name text not null,
  variant_name text,
  quantity numeric(14,3) not null check (quantity > 0 and quantity < 'Infinity'::numeric),
  unit_cost numeric(14,2) check (unit_cost is null or unit_cost >= 0),
  line_cost numeric(14,2),
  unique (gift_id, line_number)
);

create index pos_gifts_created on public.pos_gifts(created_at desc);
create index pos_gifts_session on public.pos_gifts(session_id);
create index pos_gifts_actor on public.pos_gifts(actor_id);
create index pos_gifts_cancelled_by on public.pos_gifts(cancelled_by) where cancelled_by is not null;
create index pos_gift_items_product on public.pos_gift_items(product_id) where product_id is not null;
create index pos_gift_items_variant on public.pos_gift_items(variant_id) where variant_id is not null;

do $$ declare t text; seq text; begin
  seq := pg_catalog.pg_get_serial_sequence('public.pos_gifts', 'gift_number');
  if seq is null then raise exception 'identity sequence missing for pos_gifts.gift_number'; end if;
  execute format('revoke all privileges on sequence %s from public, anon, authenticated', seq);
  foreach t in array array['pos_gifts', 'pos_gift_items'] loop
    execute format('alter table public.%I enable row level security', t);
    execute format('alter table public.%I force row level security', t);
    execute format('revoke all on public.%I from public, anon, authenticated, service_role', t);
    execute format('grant select on public.%I to authenticated', t);
    execute format('create policy %I on public.%I for select to authenticated using (public.pos_role() = %L)',
      t || '_admin_read', t, 'admin');
  end loop;
end $$;

-- p_items: [{"kind": "product"|"variant", "target": <id>, "quantity": "1"}]
create function public.pos_give_gift(p_request uuid, p_session uuid, p_note text, p_items jsonb) returns uuid
language plpgsql security definer set search_path = '' as $$
declare
  actor uuid := public.pos_require_actor(false);
  s public.pos_register_sessions;
  existing public.pos_gifts;
  note text := nullif(pg_catalog.btrim(coalesce(p_note, '')), '');
  normalized jsonb := '[]';
  prepared jsonb := '[]';
  fingerprint text;
  item jsonb;
  q jsonb;
  qty numeric;
  cost numeric;
  qty_total numeric := 0;
  cost_sum numeric := 0;
  unknown boolean := false;
  line_no integer := 0;
  gift_id uuid := gen_random_uuid();
  item_id uuid;
begin
  if p_request is null then raise exception 'REQUEST_ID_REQUIRED'; end if;
  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(p_request::text, 0));
  if length(note) > 500 then raise exception 'INVALID_NOTE'; end if;
  if jsonb_typeof(p_items) is distinct from 'array' or jsonb_array_length(p_items) not between 1 and 500 then
    raise exception 'INVALID_GIFT_ROWS';
  end if;
  for item in select * from jsonb_array_elements(p_items) loop
    qty := public.pos_decimal(item->>'quantity', 3, true);
    normalized := normalized || jsonb_build_array(jsonb_build_object(
      'kind', item->>'kind', 'target', item->>'target', 'quantity', trim_scale(qty)));
  end loop;
  fingerprint := encode(sha256(convert_to(jsonb_build_object('version', 1, 'operation', 'gift', 'actor', actor,
    'session', p_session, 'note', note, 'items', normalized)::text, 'UTF8')), 'hex');

  select * into existing from public.pos_gifts where request_id = p_request;
  if found then
    if existing.actor_id <> actor or existing.request_fingerprint is distinct from fingerprint then
      raise exception 'REQUEST_CONFLICT';
    end if;
    return existing.id;
  end if;

  select * into s from public.pos_register_sessions where id = p_session for share;
  if s.id is null or s.status <> 'open' or s.cashier_id <> actor then raise exception 'OPEN_SESSION_REQUIRED'; end if;

  for item in select * from jsonb_array_elements(normalized) loop
    q := public.pos_quote(item->>'kind', item->>'target', 'retail', null);
    -- A product that has variants is stocked per variant, never as a whole.
    if item->>'kind' = 'product' and exists (
      select 1 from public.product_variants x where x.product_id = (q->>'product_id')::uuid and x.active) then
      raise exception 'CATALOG_ITEM_UNAVAILABLE';
    end if;
    qty := (item->>'quantity')::numeric;
    cost := null;
    if item->>'kind' = 'variant' then
      select pp.purchase_price into cost from public.product_purchase_prices pp where pp.variant_id = (q->>'variant_id')::uuid;
    else
      select pp.purchase_price into cost from public.product_purchase_prices pp where pp.product_id = (q->>'product_id')::uuid;
    end if;
    line_no := line_no + 1;
    qty_total := qty_total + qty;
    cost_sum := cost_sum + coalesce(round(cost * qty, 2), 0);
    unknown := unknown or cost is null;
    prepared := prepared || jsonb_build_array(q || jsonb_build_object(
      'line_number', line_no, 'target_kind', item->>'kind', 'quantity', qty,
      'unit_cost', cost, 'line_cost', round(cost * qty, 2)));
  end loop;

  insert into public.pos_gifts(id, request_id, request_fingerprint, session_id, actor_id, actor_name, note,
    quantity_total, cost_total, cost_unknown)
  values (gift_id, p_request, fingerprint, s.id, actor, (select full_name from public.pos_profiles where id = actor),
    note, qty_total, cost_sum, unknown);

  for item in select * from jsonb_array_elements(prepared) loop
    item_id := gen_random_uuid();
    insert into public.pos_gift_items(id, gift_id, line_number, target_kind, product_id, variant_id, sku,
      product_name, variant_name, quantity, unit_cost, line_cost)
    values (item_id, gift_id, (item->>'line_number')::integer, item->>'target_kind', (item->>'product_id')::uuid,
      (item->>'variant_id')::uuid, item->>'sku', item->>'product_name', item->>'variant_name',
      (item->>'quantity')::numeric, (item->>'unit_cost')::numeric, (item->>'line_cost')::numeric);
    insert into public.pos_stock_movements(kind, target_kind, product_id, variant_id, sku, product_name, variant_name,
      quantity_change, document_id)
    values ('gift', item->>'target_kind', (item->>'product_id')::uuid, (item->>'variant_id')::uuid, item->>'sku',
      item->>'product_name', item->>'variant_name', -(item->>'quantity')::numeric, item_id);
  end loop;
  return gift_id;
end $$;

-- Administrator only: the gift was entered by mistake. Stock comes back, the record stays.
create function public.pos_cancel_gift(p_gift uuid) returns void
language plpgsql security definer set search_path = '' as $$
declare
  actor uuid := public.pos_require_actor(true);
  gift public.pos_gifts;
begin
  select * into gift from public.pos_gifts where id = p_gift for update;
  if not found then raise exception 'GIFT_NOT_FOUND'; end if;
  if gift.cancelled_at is not null then return; end if;
  update public.pos_gifts set cancelled_at = now(), cancelled_by = actor,
    cancelled_by_name = (select full_name from public.pos_profiles where id = actor) where id = p_gift;
  insert into public.pos_stock_movements(kind, target_kind, product_id, variant_id, sku, product_name, variant_name,
    quantity_change, document_id)
  select 'gift', i.target_kind, i.product_id, i.variant_id, i.sku, i.product_name, i.variant_name, i.quantity, i.id
    from public.pos_gift_items i where i.gift_id = p_gift order by i.line_number;
end $$;

revoke all on function public.pos_give_gift(uuid, uuid, text, jsonb), public.pos_cancel_gift(uuid) from public, anon, authenticated;
grant execute on function public.pos_give_gift(uuid, uuid, text, jsonb), public.pos_cancel_gift(uuid) to authenticated;

commit;
notify pgrst, 'reload schema';
