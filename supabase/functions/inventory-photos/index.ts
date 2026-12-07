// Copies inventory product photos from Open*Facts into our own inventory-photos bucket,
// so tiles keep working if a remote image moves. The item's photo_credit is kept as is.
//
// Body: { "household_id": "...", "item_ids"?: ["..."], "source"?: "import" | "barcode" }
//   Without item_ids, copies every item in the household still pointing at Open*Facts
//   (up to 60 per call; call again while "remaining" > 0).
//   → { copied, failed: [{ id, reason }], remaining }
//
// The caller must be a member of the household, or use the service-role key (for running
// the one-time backfill from the dashboard's function tester). Writes use the service role
// and go through inv_upsert_items, so each copy is recorded in the item's history.

import { createClient } from "jsr:@supabase/supabase-js@2";
import { corsHeaders, env, json } from "../_shared/http.ts";
import { fetchImage, isOpenFactsImage, jwtRole, photoPath } from "../_shared/photos.ts";

const USER_AGENT = "FamilyHub/0.1 (personal family app)";
const BATCH = 60;
const PARALLEL = 4;

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });

  let body: { household_id?: string; item_ids?: string[]; source?: string };
  try {
    body = await req.json();
  } catch {
    return json({ error: "Expected a JSON body" }, 400);
  }
  const household = String(body.household_id ?? "");
  const source = body.source === "barcode" ? "barcode" : "import";
  if (!/^[0-9a-f-]{36}$/i.test(household)) return json({ error: "household_id is required" }, 400);

  // Membership is checked as the caller, with their own JWT. The platform has already
  // verified the JWT's signature (verify_jwt), so its role claim can be trusted.
  const auth = req.headers.get("Authorization") ?? "";
  if (jwtRole(auth) !== "service_role") {
    const asCaller = createClient(env("SUPABASE_URL")!, env("SUPABASE_ANON_KEY")!, {
      global: { headers: { Authorization: auth } },
    });
    const { data: member, error: memberError } = await asCaller.rpc("is_household_member", { hid: household });
    if (memberError || member !== true) return json({ error: "Not a member of this household" }, 403);
  }

  const admin = createClient(env("SUPABASE_URL")!, env("SUPABASE_SERVICE_ROLE_KEY")!);
  let query = admin.from("inv_items").select("id, off_code, upc, photo_url")
    .eq("household_id", household)
    .like("photo_url", "https://%");
  if (Array.isArray(body.item_ids) && body.item_ids.length) query = query.in("id", body.item_ids.slice(0, BATCH));
  const { data: rows, error } = await query;
  if (error) return json({ error: error.message }, 500);

  const todo = (rows ?? []).filter((r) => isOpenFactsImage(r.photo_url));
  const batch = todo.slice(0, BATCH);
  const failed: { id: string; reason: string }[] = [];
  const updates: { id: string; photo_url: string }[] = [];

  for (let i = 0; i < batch.length; i += PARALLEL) {
    await Promise.all(batch.slice(i, i + PARALLEL).map(async (item) => {
      const img = await fetchImage(item.photo_url!, USER_AGENT);
      if (!img.ok) return failed.push({ id: item.id, reason: img.reason });
      const path = photoPath(household, item);
      const up = await admin.storage.from("inventory-photos").upload(path, img.bytes, {
        contentType: img.type, upsert: true, cacheControl: "604800",
      });
      if (up.error) return failed.push({ id: item.id, reason: up.error.message });
      updates.push({ id: item.id, photo_url: admin.storage.from("inventory-photos").getPublicUrl(path).data.publicUrl });
    }));
  }

  if (updates.length) {
    const { error: upsertError } = await admin.rpc("inv_upsert_items", {
      p_household: household, p_items: updates, p_source: source,
    });
    if (upsertError) return json({ error: upsertError.message, copied: 0, failed }, 500);
  }

  return json({ copied: updates.length, failed, remaining: Math.max(todo.length - batch.length, 0) });
});
