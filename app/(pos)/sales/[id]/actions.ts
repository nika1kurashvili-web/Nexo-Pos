"use server";

import { redirect } from "next/navigation";
import { revalidatePath } from "next/cache";
import { requireAdmin } from "@/lib/auth/server";
import { rpcClient } from "@/lib/pos/server";
import { safeAuthError } from "@/lib/auth/diagnostics";

const uuidRe = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// ადმინი სრულად შლის გაყიდვას (გადახდებს, მარაგის მოძრაობას, დაბრუნებებს, დავალიანების ჩანაწერებს).
// დასადასტურებლად უნდა ჩაიწეროს გაყიდვის ნომერი.
export async function deleteSale(form: FormData) {
  await requireAdmin();
  const id = String(form.get("id") ?? "").trim();
  if (!uuidRe.test(id)) redirect("/sales?error=invalid");

  const client = await rpcClient();
  const { data: sale } = await client.from("pos_sales").select("sale_number").eq("id", id).maybeSingle();
  if (!sale) redirect("/sales?error=failed");

  const typed = String(form.get("confirm") ?? "").trim().replace(/^#/, "");
  if (typed !== String(sale.sale_number)) redirect(`/sales/${id}?error=confirm`);

  const { error } = await client.rpc("pos_delete_sale", { p_sale: id });
  if (error) {
    console.error("[nexo-pos-sale-delete]", safeAuthError(error));
    redirect(`/sales/${id}?error=delete`);
  }

  revalidatePath("/", "layout");
  revalidatePath("/sales");
  redirect("/sales?saved=1");
}

const editErrorCodes: Record<string, string> = {
  NO_CHANGES: "nochange",
  HAS_RETURNS: "returns",
  RETAIL_FULL_PAYMENT_REQUIRED: "retailpay",
  OVERPAYMENT_NOT_SUPPORTED: "overpay",
  WHOLESALE_CUSTOMER_REQUIRED: "customer",
  CUSTOMER_UNAVAILABLE: "customer",
  PAYMENT_METHOD_UNAVAILABLE: "method",
  DEBT_METHOD_WHOLESALE_ONLY: "debtmethod",
  INVALID_DISCOUNT: "invalid",
  INVALID_DECIMAL: "invalid",
  INVALID_SALE_ROWS: "invalid",
  DUPLICATE_TARGET: "invalid",
  INVALID_TRACKING: "invalid",
  INVALID_WARRANTY: "invalid",
  SALE_NOT_FOUND: "missing",
};

const methodRe = /^[a-z][a-z0-9_]{0,31}$/;
const quantityRe = /^\d{1,11}([.,]\d{1,3})?$/;
const priceRe = /^\d{1,12}([.,]\d{1,2})?$/;
const dot = (value: string) => value.trim().replace(",", ".");

type RawLine = { id?: unknown; quantity?: unknown; unit_price?: unknown; discount_percent?: unknown };
type RawPayment = { method?: unknown; amount?: unknown };

// ადმინი ასწორებს შენახულ გაყიდვას (ტრეკინგი, საგარანტიო, კლიენტი, პროდუქტები, გადახდები).
// მარაგი, ჯამი და დავალიანება ბაზაში ერთ ტრანზაქციაში ახლდება, ცვლილება ისტორიაში იწერება.
export async function editSale(form: FormData) {
  await requireAdmin();
  const saleId = String(form.get("sale_id") ?? "").trim();
  if (!uuidRe.test(saleId)) redirect("/sales");
  const back = `/sales/${saleId}/edit`;

  const tracking = String(form.get("tracking") ?? "").trim();
  const warranty = String(form.get("warranty") ?? "").trim();
  const customer = String(form.get("customer") ?? "").trim();
  if (tracking.length > 200 || warranty.length > 200) redirect(`${back}?error=invalid`);
  if (customer && !uuidRe.test(customer)) redirect(`${back}?error=customer`);

  let rawItems: unknown;
  let rawPayments: unknown;
  try {
    rawItems = JSON.parse(String(form.get("items") ?? ""));
    rawPayments = JSON.parse(String(form.get("payments") ?? ""));
  } catch {
    redirect(`${back}?error=invalid`);
  }
  if (!Array.isArray(rawItems) || rawItems.length === 0 || rawItems.length > 500 || !Array.isArray(rawPayments) || rawPayments.length > 20) {
    redirect(`${back}?error=invalid`);
  }

  const items: { id: string; quantity: string; unit_price: string; discount_percent: string }[] = [];
  for (const row of rawItems as RawLine[]) {
    const quantity = String(row.quantity ?? "");
    const price = String(row.unit_price ?? "");
    const discount = String(row.discount_percent ?? "0") || "0";
    if (
      typeof row.id !== "string" || !uuidRe.test(row.id) ||
      !quantityRe.test(quantity.trim()) || Number(dot(quantity)) <= 0 ||
      !priceRe.test(price.trim()) ||
      !priceRe.test(discount.trim()) || Number(dot(discount)) > 100
    ) {
      redirect(`${back}?error=invalid`);
    }
    items.push({ id: row.id as string, quantity: dot(quantity), unit_price: dot(price), discount_percent: dot(discount) });
  }

  const payments: { method: string; amount: string }[] = [];
  for (const row of rawPayments as RawPayment[]) {
    const amount = String(row.amount ?? "");
    if (typeof row.method !== "string" || !methodRe.test(row.method) || !priceRe.test(amount.trim())) {
      redirect(`${back}?error=invalid`);
    }
    payments.push({ method: row.method as string, amount: dot(amount) });
  }

  const client = await rpcClient();
  const { error } = await client.rpc("pos_edit_sale", {
    p_sale: saleId,
    p_tracking: tracking || null,
    p_warranty: warranty || null,
    p_customer: customer || null,
    p_items: items,
    p_payments: payments,
  });

  if (error) {
    console.error("[nexo-pos-sale-edit]", safeAuthError(error));
    const known = editErrorCodes[error.message?.trim() ?? ""];
    redirect(`${back}?error=${known ?? "failed"}`);
  }

  revalidatePath("/", "layout");
  revalidatePath("/sales");
  revalidatePath(`/sales/${saleId}`);
  redirect(`/sales/${saleId}?edited=1`);
}
