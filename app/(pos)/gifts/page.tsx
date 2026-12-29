import Link from "next/link";
import { requireAdmin } from "@/lib/auth/server";
import { money, posClient } from "@/lib/pos/server";
import { fetchAll } from "@/lib/pos/paginate";
import { addDays, parseFilters, tbilisiToday } from "@/lib/pos/analytics";
import { Notice } from "@/app/components/pos-forms";
import type { PosGift, PosGiftItem } from "@/lib/pos/types";
import { cancelGift } from "./actions";

export const dynamic = "force-dynamic";

const time = (value: string) => new Date(value).toLocaleString("ka-GE", { timeZone: "Asia/Tbilisi" });
const qty = (value: string | number) => Number(value).toLocaleString("en-US", { maximumFractionDigits: 3 });

/** საჩუქრები: რა გაიცა უფასოდ, ვინ გასცა და რა დაჯდა. გაყიდვებსა და სალაროში არ ითვლება. */
export default async function GiftsPage({ searchParams }: {
  searchParams: Promise<{ from?: string; to?: string; error?: string; saved?: string }>;
}) {
  await requireAdmin();
  const client = await posClient();
  const params = await searchParams;

  const today = tbilisiToday();
  const requested = parseFilters({ from: params.from || addDays(today, -29), to: params.to || today });
  const filters = requested.invalid ? parseFilters({ from: addDays(today, -29), to: today }) : requested;

  const { data: gifts, error } = await fetchAll<PosGift>((start, end) => client
    .from("pos_gifts")
    .select("*")
    .gte("created_at", `${filters.from}T00:00:00+04:00`)
    .lt("created_at", `${addDays(filters.to, 1)}T00:00:00+04:00`)
    .order("gift_number", { ascending: false })
    .range(start, end));

  const items = new Map<string, PosGiftItem[]>();
  let itemsError = false;
  for (let i = 0; i < gifts.length; i += 100) {
    const { data, error: failed } = await client
      .from("pos_gift_items")
      .select("*")
      .in("gift_id", gifts.slice(i, i + 100).map((gift) => gift.id))
      .order("line_number");
    if (failed) itemsError = true;
    for (const row of (data ?? []) as PosGiftItem[]) items.set(row.gift_id, [...(items.get(row.gift_id) ?? []), row]);
  }

  const live = gifts.filter((gift) => !gift.cancelled_at);
  const cost = live.reduce((sum, gift) => sum + Math.round(Number(gift.cost_total) * 100), 0) / 100;
  const units = live.reduce((sum, gift) => sum + Number(gift.quantity_total), 0);

  return (
    <>
      <h1>საჩუქრები</h1>
      <Notice error={params.error} saved={params.saved} loadError={Boolean(error) || itemsError} />
      {requested.invalid && <p className="notice error" role="alert">თარიღი არასწორია, ნაჩვენებია ბოლო 30 დღე.</p>}

      <section className="panel">
        <form method="get" className="data-form report-filters" key={`${filters.from}_${filters.to}`}>
          <label>თარიღიდან<input type="date" name="from" defaultValue={filters.from} /></label>
          <label>თარიღამდე<input type="date" name="to" defaultValue={filters.to} /></label>
          <div className="filter-actions">
            <button type="submit" className="button primary">ძებნა</button>
            <Link href="/gifts" className="button secondary">გასუფთავება</Link>
          </div>
        </form>
      </section>

      <section className="panel">
        <div className="stat-grid stat-grid-2">
          <div className="stat"><span>გაჩუქებული ერთეული</span><strong>{qty(units)}</strong></div>
          <div className="stat stat-highlight"><span>თვითღირებულება სულ</span><strong>{money(cost)}</strong></div>
        </div>
        <p className="muted">
          საჩუქარი მარაგიდან ჩამოიწერება, მაგრამ გაყიდვებსა და სალაროს თანხაში არ ითვლება. გასაცემად
          გახსენით <Link href="/sales/new">ახალი გაყიდვა</Link> და აირჩიეთ „საჩუქარი“.
        </p>
        <div className="table-scroll">
          <table>
            <thead>
              <tr>
                {["№", "დრო", "პროდუქტი", "თვითღირებულება", "ვინ გასცა", "შენიშვნა", ""].map((label) => (
                  <th key={label} scope="col">{label}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {gifts.map((gift) => (
                <tr key={gift.id}>
                  <td>{gift.gift_number}</td>
                  <td>{time(gift.created_at)}</td>
                  <td className="wrap">
                    {(items.get(gift.id) ?? []).map((row) => (
                      <div key={row.id}>
                        {row.product_name}{row.variant_name ? ` / ${row.variant_name}` : ""} × {qty(row.quantity)}
                      </div>
                    ))}
                  </td>
                  <td>{money(gift.cost_total)}{gift.cost_unknown && <small> (ფასი აკლია)</small>}</td>
                  <td>{gift.actor_name}</td>
                  <td className="wrap">{gift.note ?? "—"}</td>
                  <td>
                    {gift.cancelled_at ? (
                      <span className="muted">გაუქმებულია ({gift.cancelled_by_name})</span>
                    ) : (
                      <details>
                        <summary>გაუქმება</summary>
                        <form action={cancelGift}>
                          <input type="hidden" name="id" value={gift.id} />
                          <button type="submit" className="button secondary">დიახ, მარაგში დაბრუნდეს</button>
                        </form>
                      </details>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        {!error && gifts.length === 0 && <p>ამ პერიოდში საჩუქარი არ გაცემულა.</p>}
      </section>
    </>
  );
}
