"use client";

import { useState } from "react";
import { editSale } from "@/app/(pos)/sales/[id]/actions";
import { isPrice, isQuantity, normalizeDecimal } from "@/lib/pos/inventory";

export type SaleEditLine = {
  id: string;
  sku: string | null;
  name: string;
  quantity: string;
  unit_price: string;
  discount_percent: string;
};
export type SaleEditMethod = { code: string; name: string; is_debt: boolean };
export type SaleEditCustomer = { id: string; name: string };
export type SaleEditPayment = { method: string; amount: string };

const cents = (value: number) => Math.round(value * 100 + 1e-7);
const gel = (value: number) =>
  `${value.toLocaleString("ka-GE", { minimumFractionDigits: 2, maximumFractionDigits: 2 })} ₾`;
const num = (value: string) => Number(normalizeDecimal(value));
const sameNumber = (a: string, b: string) =>
  isPrice(a) && isPrice(b) ? num(a) === num(b) : isQuantity(a) && isQuantity(b) ? num(a) === num(b) : a.trim() === b.trim();

const validDiscount = (value: string) => isPrice(value) && num(value) <= 100;
const lineTotal = (quantity: string, price: string, discount: string) => {
  const final = Math.round(num(price) * (1 - num(discount) / 100) * 100 + 1e-7) / 100;
  return Math.round(final * num(quantity) * 100 + 1e-7) / 100;
};

type Row = { id: string; quantity: string; price: string; discount: string; removed: boolean };
type Pay = { key: number; method: string; amount: string };

export default function SaleEditForm({
  saleId,
  saleType,
  tracking: initialTracking,
  warranty: initialWarranty,
  customerId: initialCustomer,
  customers,
  lines: initialLines,
  payments: initialPayments,
  methods,
  hasReturns,
}: {
  saleId: string;
  saleType: "retail" | "wholesale";
  tracking: string;
  warranty: string;
  customerId: string;
  customers: SaleEditCustomer[];
  lines: SaleEditLine[];
  payments: SaleEditPayment[];
  methods: SaleEditMethod[];
  hasReturns: boolean;
}) {
  const wholesale = saleType === "wholesale";
  const usableMethods = wholesale ? methods : methods.filter((m) => !m.is_debt);
  const isDebtMethod = (code: string) => methods.find((m) => m.code === code)?.is_debt === true;

  const [tracking, setTracking] = useState(initialTracking);
  const [warranty, setWarranty] = useState(initialWarranty);
  const [customer, setCustomer] = useState(initialCustomer);
  const [rows, setRows] = useState<Row[]>(
    initialLines.map((l) => ({ id: l.id, quantity: l.quantity, price: l.unit_price, discount: l.discount_percent, removed: false })),
  );
  const [pays, setPays] = useState<Pay[]>(initialPayments.map((p, i) => ({ key: i, method: p.method, amount: p.amount })));
  const [nextKey, setNextKey] = useState(initialPayments.length);
  // Retail sale with a single payment line: the payment follows the new total until the person edits it by hand.
  const [auto, setAuto] = useState(!wholesale && initialPayments.length === 1);

  const updateRow = (id: string, patch: Partial<Row>) =>
    setRows((current) => current.map((r) => (r.id === id ? { ...r, ...patch } : r)));

  const kept = rows.filter((r) => !r.removed);
  const linesValid =
    kept.length > 0 && kept.every((r) => isQuantity(r.quantity) && isPrice(r.price) && validDiscount(r.discount));
  const total = kept.reduce(
    (sum, r) =>
      isQuantity(r.quantity) && isPrice(r.price) && validDiscount(r.discount)
        ? sum + lineTotal(r.quantity, r.price, r.discount)
        : sum,
    0,
  );

  const effective: Pay[] = pays.map((p) => (auto && pays.length === 1 ? { ...p, amount: total.toFixed(2) } : p));
  const filled = effective.filter((p) => p.amount.trim() !== "");
  const paymentsValid = filled.every((p) => isPrice(p.amount) && p.method !== "");
  const paid = filled.reduce((s, p) => (paymentsValid && !isDebtMethod(p.method) ? s + num(p.amount) : s), 0);
  const deferred = filled.reduce((s, p) => (paymentsValid && isDebtMethod(p.method) ? s + num(p.amount) : s), 0);
  const paymentsFit = wholesale ? cents(paid + deferred) <= cents(total) : cents(paid) === cents(total);
  const customerOk = !wholesale || customer !== "";

  const canon = (list: { method: string; amount: string }[]) =>
    list
      .filter((p) => p.amount.trim() !== "")
      .map((p) => `${p.method}:${isPrice(p.amount) ? num(p.amount).toFixed(2) : p.amount}`)
      .sort()
      .join("|");

  const changed =
    tracking.trim() !== initialTracking.trim() ||
    warranty.trim() !== initialWarranty.trim() ||
    customer !== initialCustomer ||
    rows.some(
      (r, i) =>
        r.removed ||
        !sameNumber(r.quantity, initialLines[i].quantity) ||
        !sameNumber(r.price, initialLines[i].unit_price) ||
        !sameNumber(r.discount, initialLines[i].discount_percent),
    ) ||
    canon(filled) !== canon(initialPayments);

  const canSave = changed && linesValid && paymentsValid && paymentsFit && customerOk;

  const itemsPayload = JSON.stringify(
    kept.map((r) => ({ id: r.id, quantity: r.quantity, unit_price: r.price, discount_percent: r.discount || "0" })),
  );
  const paymentsPayload = JSON.stringify(filled.map((p) => ({ method: p.method, amount: p.amount })));

  const updatePay = (key: number, patch: Partial<Pay>) => {
    // freeze the automatic amount before the person starts typing
    setPays(effective.map((p) => (p.key === key ? { ...p, ...patch } : p)));
    setAuto(false);
  };
  const addPay = () => {
    setPays([...effective, { key: nextKey, method: usableMethods[0]?.code ?? "", amount: "" }]);
    setNextKey(nextKey + 1);
    setAuto(false);
  };
  const removePay = (key: number) => {
    setPays(effective.filter((p) => p.key !== key));
    setAuto(false);
  };

  return (
    <form action={editSale} className="data-form">
      <input type="hidden" name="sale_id" value={saleId} />
      <input type="hidden" name="items" value={itemsPayload} />
      <input type="hidden" name="payments" value={paymentsPayload} />

      <section className="panel">
        <h2>ძირითადი ინფორმაცია</h2>
        <label>
          ტრეკინგი
          <input name="tracking" value={tracking} onChange={(e) => setTracking(e.target.value)} maxLength={200} autoComplete="off" />
        </label>
        <label>
          საგარანტიო კოდი
          <input name="warranty" value={warranty} onChange={(e) => setWarranty(e.target.value)} maxLength={200} autoComplete="off" />
        </label>
        <label>
          კლიენტი
          <select name="customer" value={customer} onChange={(e) => setCustomer(e.target.value)}>
            {!wholesale && <option value="">საცალო კლიენტი</option>}
            {wholesale && customer === "" && <option value="">აირჩიეთ კლიენტი</option>}
            {customers.map((c) => (
              <option key={c.id} value={c.id}>
                {c.name}
              </option>
            ))}
          </select>
        </label>
        {wholesale && (
          <p className="muted">კლიენტის შეცვლისას გაყიდვის დავალიანების ჩანაწერებიც ახალ კლიენტზე გადადის.</p>
        )}
      </section>

      <section className="panel">
        <h2>პროდუქტები</h2>
        {hasReturns && (
          <p className="notice error" role="alert">
            ამ გაყიდვას აქვს დაბრუნება, ამიტომ პროდუქტების შეცვლა შეუძლებელია. ტრეკინგის, კლიენტისა და გადახდის შეცვლა შეიძლება.
          </p>
        )}
        <div className="table-scroll">
          <table>
            <thead>
              <tr>
                <th>ბარკოდი</th>
                <th>პროდუქტი</th>
                <th>რაოდენობა</th>
                <th>ერთეულის ფასი (₾)</th>
                <th>ფასდაკლება (%)</th>
                <th>ჯამი</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {rows.map((r, i) => {
                const l = initialLines[i];
                const okQ = isQuantity(r.quantity);
                const okP = isPrice(r.price);
                const okD = validDiscount(r.discount);
                const line = okQ && okP && okD ? lineTotal(r.quantity, r.price, r.discount) : null;
                return (
                  <tr key={r.id} style={r.removed ? { opacity: 0.5, textDecoration: "line-through" } : undefined}>
                    <td>{l.sku ?? ""}</td>
                    <td>{l.name}</td>
                    <td>
                      <input
                        type="text"
                        inputMode="decimal"
                        value={r.quantity}
                        onChange={(e) => updateRow(r.id, { quantity: e.target.value })}
                        disabled={r.removed || hasReturns}
                        aria-invalid={!okQ}
                        aria-label="რაოდენობა"
                      />
                      {!sameNumber(r.quantity, l.quantity) && <span className="muted"> იყო: {l.quantity}</span>}
                    </td>
                    <td>
                      <input
                        type="text"
                        inputMode="decimal"
                        value={r.price}
                        onChange={(e) => updateRow(r.id, { price: e.target.value })}
                        disabled={r.removed || hasReturns}
                        aria-invalid={!okP}
                        aria-label="ერთეულის ფასი"
                      />
                      {!sameNumber(r.price, l.unit_price) && <span className="muted"> იყო: {l.unit_price}</span>}
                    </td>
                    <td>
                      <input
                        type="text"
                        inputMode="decimal"
                        value={r.discount}
                        onChange={(e) => updateRow(r.id, { discount: e.target.value })}
                        disabled={r.removed || hasReturns}
                        aria-invalid={!okD}
                        aria-label="ფასდაკლება"
                      />
                      {!sameNumber(r.discount, l.discount_percent) && <span className="muted"> იყო: {l.discount_percent}</span>}
                    </td>
                    <td>{line === null || r.removed ? "—" : gel(line)}</td>
                    <td>
                      <button
                        type="button"
                        className="button secondary"
                        onClick={() => updateRow(r.id, { removed: !r.removed })}
                        disabled={hasReturns}
                        aria-label={r.removed ? "დაბრუნება" : "პოზიციის ამოღება"}
                        style={{ textDecoration: "none" }}
                      >
                        {r.removed ? "დაბრუნება" : "✕"}
                      </button>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
        <p>
          <strong>გაყიდვის ჯამი: {gel(total)}</strong>
        </p>
        {kept.length === 0 && (
          <p className="notice error" role="alert">
            ყველა პოზიცია ამოღებულია. მთელი გაყიდვის წასაშლელად გამოიყენეთ „გაყიდვის წაშლა“ გაყიდვის გვერდზე.
          </p>
        )}
        <p className="muted">
          რაოდენობის შეცვლისას მარაგი შეიცვლება სხვაობით, ამოღებული პოზიციის მარაგი დაბრუნდება.
        </p>
      </section>

      <section className="panel">
        <h2>გადახდები</h2>
        <div className="table-scroll">
          <table>
            <thead>
              <tr>
                <th>მეთოდი</th>
                <th>თანხა (₾)</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {effective.map((p) => (
                <tr key={p.key}>
                  <td>
                    <select value={p.method} onChange={(e) => updatePay(p.key, { method: e.target.value })} aria-label="გადახდის მეთოდი">
                      {!usableMethods.some((m) => m.code === p.method) && <option value={p.method}>{p.method}</option>}
                      {usableMethods.map((m) => (
                        <option key={m.code} value={m.code}>
                          {m.name}
                        </option>
                      ))}
                    </select>
                  </td>
                  <td>
                    <input
                      type="text"
                      inputMode="decimal"
                      value={p.amount}
                      onChange={(e) => updatePay(p.key, { amount: e.target.value })}
                      aria-invalid={p.amount.trim() !== "" && !isPrice(p.amount)}
                      aria-label="თანხა"
                    />
                  </td>
                  <td>
                    <button
                      type="button"
                      className="button secondary"
                      onClick={() => removePay(p.key)}
                      aria-label="გადახდის ხაზის ამოღება"
                      style={{ textDecoration: "none" }}
                    >
                      ✕
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <div className="filter-actions">
          <button type="button" className="button secondary" onClick={addPay} disabled={usableMethods.length === 0}>
            + გადახდის დამატება
          </button>
        </div>
        <p>
          გადახდილი: <strong>{gel(paid)}</strong>
          {wholesale && deferred > 0 && (
            <>
              {" "}· გადავადებული: <strong>{gel(deferred)}</strong>
            </>
          )}
          {wholesale && (
            <>
              {" "}· დავალიანება: <strong>{gel(Math.max(0, total - paid))}</strong>
            </>
          )}
        </p>
        {!paymentsFit && (
          <p className="notice error" role="alert">
            {wholesale
              ? "გადახდილი და გადავადებული თანხა გაყიდვის ჯამს აღემატება."
              : `საცალო გაყიდვაში გადახდების ჯამი უნდა უდრიდეს გაყიდვის ჯამს (${gel(total)}). სხვაობა: ${gel(total - paid)}.`}
          </p>
        )}
        {!paymentsValid && (
          <p className="notice error" role="alert">
            შეამოწმეთ გადახდის თანხები.
          </p>
        )}
        {wholesale && <p className="muted">შემდგომი დავალიანების დაფარვები და დაბრუნებები უცვლელი რჩება და ახალ ჯამს ერგება.</p>}
      </section>

      <section className="panel">
        <div className="filter-actions">
          <button type="submit" className="button primary" disabled={!canSave}>
            ცვლილებების შენახვა
          </button>
        </div>
        {!customerOk && (
          <p className="notice error" role="alert">
            საბითუმო გაყიდვას კლიენტი აუცილებლად უნდა ჰყავდეს.
          </p>
        )}
        <p className="muted">ყოველი ცვლილება ჩაიწერება ისტორიაში: ვინ, როდის და რა შეცვალა.</p>
      </section>
    </form>
  );
}
