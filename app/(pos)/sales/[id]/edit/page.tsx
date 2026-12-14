import Link from "next/link";
import { notFound } from "next/navigation";
import { requireAdmin } from "@/lib/auth/server";
import { posClient } from "@/lib/pos/server";
import SaleEditForm, {
  type SaleEditCustomer,
  type SaleEditLine,
  type SaleEditMethod,
  type SaleEditPayment,
} from "@/app/components/sale-edit-form";

export const dynamic = "force-dynamic";

const uuidRe = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const messages: Record<string, string> = {
  invalid: "შეამოწმეთ შეყვანილი მონაცემები (რაოდენობა, ფასი, ფასდაკლება, თანხები).",
  nochange: "არაფერი შეცვლილა.",
  returns: "ამ გაყიდვას აქვს დაბრუნება, ამიტომ პროდუქტების შეცვლა შეუძლებელია.",
  retailpay: "საცალო გაყიდვაში გადახდების ჯამი უნდა უდრიდეს გაყიდვის ჯამს.",
  overpay: "გადახდილი თანხა აღემატება გაყიდვის ჯამს ან უკვე დაფარულ დავალიანებას.",
  customer: "კლიენტი ვერ მოიძებნა ან საბითუმო გაყიდვას კლიენტი სჭირდება.",
  method: "გადახდის მეთოდი მიუწვდომელია.",
  debtmethod: "„გადავადებული“ მეთოდი მხოლოდ საბითუმო გაყიდვაზე შეიძლება.",
  missing: "გაყიდვა ვერ მოიძებნა.",
  failed: "ცვლილება ვერ შენახულა. შეამოწმეთ მონაცემები, მიგრაცია 202612140001 Supabase-ში და წვდომა.",
};

const plain = (v: string | number) => String(Number(v));

export default async function EditSalePage({
  params,
  searchParams,
}: {
  params: Promise<{ id: string }>;
  searchParams: Promise<{ error?: string }>;
}) {
  await requireAdmin();
  const { id } = await params;
  const { error } = await searchParams;
  if (!uuidRe.test(id)) notFound();
  const client = await posClient();

  const [
    { data: sale },
    { data: items },
    { data: payments },
    { data: returns },
    { data: customerRows },
    { data: methodRows },
  ] = await Promise.all([
    client.from("pos_sales").select("*").eq("id", id).maybeSingle(),
    client
      .from("pos_sale_items")
      .select("id,line_number,sku,product_name,variant_name,quantity,adjusted_unit_price,discount_percent")
      .eq("sale_id", id)
      .order("line_number")
      .limit(1000),
    client
      .from("pos_payments")
      .select("id,method_code,amount,created_at")
      .eq("sale_id", id)
      .eq("kind", "sale_payment")
      .order("created_at"),
    client.from("pos_returns").select("id").eq("sale_id", id).limit(1),
    client.from("pos_business_customers").select("id,name,active").order("name"),
    client.from("pos_payment_methods").select("code,name,active,is_debt").order("name"),
  ]);
  if (!sale) notFound();

  const lines: SaleEditLine[] = (items ?? []).map((item) => ({
    id: item.id,
    sku: item.sku,
    name: item.product_name + (item.variant_name ? ` / ${item.variant_name}` : ""),
    quantity: plain(item.quantity),
    unit_price: plain(item.adjusted_unit_price),
    discount_percent: plain(item.discount_percent),
  }));

  // Active customers, plus the sale's current customer even if it was deactivated since.
  const customers: SaleEditCustomer[] = (customerRows ?? [])
    .filter((c) => c.active || c.id === sale.customer_id)
    .map((c) => ({ id: c.id, name: c.name }));

  const usedCodes = new Set((payments ?? []).map((p) => p.method_code));
  const allMethods = methodRows ?? [];
  const methods: SaleEditMethod[] = allMethods
    .filter(
      (m) =>
        m.active ||
        usedCodes.has(m.code) ||
        (m.is_debt && sale.deferred_method_name !== null && m.name === sale.deferred_method_name),
    )
    .map((m) => ({ code: m.code, name: m.name, is_debt: m.is_debt }));

  const initialPayments: SaleEditPayment[] = (payments ?? []).map((p) => ({ method: p.method_code, amount: plain(p.amount) }));
  if (Number(sale.deferred_total) > 0) {
    const debtMethod =
      methods.find((m) => m.is_debt && m.name === sale.deferred_method_name) ?? methods.find((m) => m.is_debt);
    if (debtMethod) initialPayments.push({ method: debtMethod.code, amount: plain(sale.deferred_total) });
  }

  return (
    <>
      <div className="analytics-head">
        <h1>გაყიდვის რედაქტირება №{sale.sale_number}</h1>
        <Link href={`/sales/${id}`} className="button secondary">← უკან</Link>
      </div>

      {error && <p className="notice error" role="alert">{messages[error] ?? messages.failed}</p>}

      <SaleEditForm
        saleId={id}
        saleType={sale.sale_type}
        tracking={sale.tracking_code ?? ""}
        warranty={sale.warranty_code ?? ""}
        customerId={sale.customer_id ?? ""}
        customers={customers}
        lines={lines}
        payments={initialPayments}
        methods={methods}
        hasReturns={(returns ?? []).length > 0}
      />
    </>
  );
}
