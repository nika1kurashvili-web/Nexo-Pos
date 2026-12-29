import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { before, after, test } from "node:test";
import { PGlite } from "@electric-sql/pglite";

// Disposable, in-memory PostgreSQL only. The production catalog uses uuid ids.
const db = new PGlite();
const admin = randomUUID(), cashier = randomUUID();
const towel = randomUUID(), bulb = randomUUID(), bulbH7 = randomUUID(), noCost = randomUUID();
let session;
const query = async (sql, values = []) => (await db.query(sql, values)).rows;
async function asUser(id, sql, values = []) {
  return db.transaction(async (tx) => {
    await tx.exec("set local role authenticated");
    await tx.query("select set_config('request.jwt.claim.sub',$1,true)", [id]);
    return (await tx.query(sql, values)).rows;
  });
}
const call = async (actor, fn, args) =>
  (await asUser(actor, `select public.${fn}(${args.map((_, i) => `$${i + 1}`).join(",")}) as result`, args))[0].result;
const give = (actor, items, note = null, request = randomUUID(), sid = session) =>
  call(actor, "pos_give_gift", [request, sid, note, JSON.stringify(items)]);
const stock = async (table, id) => Number((await query(`select stock from ${table} where id=$1`, [id]))[0].stock);

before(async () => {
  const load = (file) => readFile(new URL(`../supabase/${file}.sql`, import.meta.url), "utf8");
  await db.exec(`create role anon; create role authenticated; create role service_role bypassrls; create schema auth;
    create table auth.users(id uuid primary key, email text, raw_app_meta_data jsonb, raw_user_meta_data jsonb);
    create function auth.uid() returns uuid language sql stable as $$ select nullif(current_setting('request.jwt.claim.sub',true),'')::uuid $$;
    create function auth.role() returns text language sql stable as $$ select current_setting('request.jwt.claim.role',true) $$;
    grant usage on schema auth to authenticated, service_role;`);
  for (const file of ["staging/000_shared_pre_pos_bootstrap", "migrations/202609260001_create_pos_profiles",
    "prerequisites/202609280001_explicit_app_memberships", "migrations/202609260002_pos_phase1",
    "migrations/202609300001_pos_register_visibility", "migrations/202609300002_pos_register_last_close",
    "migrations/202610010001_pos_employee_management", "migrations/202610010002_pos_cash_withdrawals",
    "migrations/202610020001_pos_returns"]) await db.exec(await load(file));
  // Orders-app objects that the later POS migrations expect.
  await db.exec(`alter table public.products add column if not exists stock numeric not null default 0;
    create table if not exists public.product_purchase_prices(id uuid primary key default gen_random_uuid(),
      product_id uuid unique references public.products(id), variant_id uuid unique references public.product_variants(id),
      purchase_price numeric(12,2));`);
  for (const file of ["202610040001_pos_inventory", "202610040004_pos_variant_site_stock", "202612290001_pos_gifts"]) {
    await db.exec(await load(`migrations/${file}`));
  }
  for (const [id, name, role] of [[admin, "Admin", "admin"], [cashier, "Cashier", "cashier"]]) {
    await query("insert into auth.users(id,email,raw_app_meta_data,raw_user_meta_data) values($1,$2,$3,$4)",
      [id, `${id}@example.invalid`, JSON.stringify({ nexo_memberships: { version: 1, pos: role } }), JSON.stringify({ full_name: name })]);
  }
  await query("insert into products(id,name,sku,price,active) values($1,'ტილო','T1',20,true),($2,'LED','L',80,true),($3,'ახალი','N',10,true)", [towel, bulb, noCost]);
  await query("insert into product_variants(id,product_id,name,sku,price,active) values($1,$2,'H7','L-H7',80,true)", [bulbH7, bulb]);
  await query("insert into product_purchase_prices(product_id,purchase_price) values($1,6.6)", [towel]);
  await query("insert into product_purchase_prices(variant_id,purchase_price) values($1,21)", [bulbH7]);
  const register = (await asUser(admin, "insert into pos_registers(name) values('Main') returning id"))[0].id;
  session = await call(cashier, "pos_open_register", [register, "100.00"]);
  await call(admin, "pos_create_inventory", [randomUUID(), null, JSON.stringify([
    { kind: "product", target: towel, counted: "10", reason: "start" },
    { kind: "variant", target: bulbH7, counted: "5", reason: "start" },
  ])]);
});
after(async () => { await db.close(); });

test("a gift takes stock, stores the cost and leaves sales and the drawer untouched", async () => {
  assert.equal(await stock("products", towel), 10);
  const request = randomUUID();
  const items = [{ kind: "product", target: towel, quantity: "2" }, { kind: "variant", target: bulbH7, quantity: "1.000" }];
  const id = await give(cashier, items, " მუდმივ კლიენტს ", request);
  assert.equal(await give(cashier, items, "მუდმივ კლიენტს", request), id, "a retry must not create a second gift");
  await assert.rejects(give(cashier, items.slice(1), null, request), /REQUEST_CONFLICT/);

  assert.equal(await stock("products", towel), 8);
  assert.equal(await stock("product_variants", bulbH7), 4);
  const [gift] = await asUser(admin, "select * from pos_gifts");
  assert.deepEqual([gift.note, Number(gift.quantity_total), Number(gift.cost_total), gift.cost_unknown, gift.actor_name],
    ["მუდმივ კლიენტს", 3, 34.2, false, "Cashier"]);
  for (const table of ["pos_sales", "pos_sale_items", "pos_payments"]) {
    assert.equal((await query(`select count(*)::int n from ${table}`))[0].n, 0, table);
  }
  const state = await call(cashier, "pos_register_state", []);
  assert.equal(Number([state].flat()[0].expected_cash), 100);
});

test("cashiers see no costs and cannot cancel; nobody writes the tables directly", async () => {
  assert.equal((await asUser(cashier, "select * from pos_gifts")).length, 0);
  assert.equal((await asUser(cashier, "select * from pos_gift_items")).length, 0);
  const [gift] = await asUser(admin, "select id from pos_gifts");
  await assert.rejects(call(cashier, "pos_cancel_gift", [gift.id]), /POS_ACCESS_DENIED/);
  await assert.rejects(asUser(admin, "update pos_gifts set cost_total=0"), /permission denied/);
});

test("cancelling returns the stock exactly once and keeps the record", async () => {
  const [gift] = await asUser(admin, "select id from pos_gifts");
  await call(admin, "pos_cancel_gift", [gift.id]);
  await call(admin, "pos_cancel_gift", [gift.id]);
  assert.equal(await stock("products", towel), 10);
  assert.equal(await stock("product_variants", bulbH7), 5);
  const [row] = await asUser(admin, "select cancelled_by_name from pos_gifts");
  assert.equal(row.cancelled_by_name, "Admin");
});

test("unknown cost is flagged; invalid input and foreign sessions are refused", async () => {
  const id = await give(cashier, [{ kind: "product", target: noCost, quantity: "1" }]);
  const [gift] = await asUser(admin, "select cost_total,cost_unknown from pos_gifts where id=$1", [id]);
  assert.deepEqual([Number(gift.cost_total), gift.cost_unknown], [0, true]);
  await assert.rejects(give(cashier, []), /INVALID_GIFT_ROWS/);
  await assert.rejects(give(cashier, [{ kind: "product", target: towel, quantity: "0" }]));
  await assert.rejects(give(cashier, [{ kind: "product", target: bulb, quantity: "1" }]), /CATALOG_ITEM_UNAVAILABLE/);
  await assert.rejects(give(admin, [{ kind: "product", target: towel, quantity: "1" }]), /OPEN_SESSION_REQUIRED/);
});
