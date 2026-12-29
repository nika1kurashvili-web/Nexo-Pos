"use server";

import { redirect } from "next/navigation";
import { revalidatePath } from "next/cache";
import { requireAdmin } from "@/lib/auth/server";
import { rpcClient } from "@/lib/pos/server";
import { safeAuthError } from "@/lib/auth/diagnostics";

// შეცდომით გატარებული საჩუქრის გაუქმება: ნივთი მარაგში ბრუნდება, ჩანაწერი რჩება.
export async function cancelGift(form: FormData) {
  await requireAdmin();
  const id = String(form.get("id") ?? "").trim();
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)) redirect("/gifts?error=invalid");

  const client = await rpcClient();
  const { error } = await client.rpc("pos_cancel_gift", { p_gift: id });
  if (error) {
    console.error("[nexo-pos-gift-cancel]", safeAuthError(error));
    redirect("/gifts?error=failed");
  }
  revalidatePath("/", "layout");
  redirect("/gifts?saved=1");
}
