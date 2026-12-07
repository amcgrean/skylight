// Offline tests for the photo copier. Run with: deno test supabase/functions/_shared/photos_test.ts
import { assertEquals } from "jsr:@std/assert@1";
import { isOpenFactsImage, jwtRole, photoPath } from "./photos.ts";

Deno.test("isOpenFactsImage only accepts Open*Facts image hosts over https", () => {
  assertEquals(isOpenFactsImage("https://images.openfoodfacts.org/images/products/049/900/532/4462/front_en.3.400.jpg"), true);
  assertEquals(isOpenFactsImage("http://images.openfoodfacts.org/x.jpg"), false);
  assertEquals(isOpenFactsImage("https://abc.supabase.co/storage/v1/object/public/inventory-photos/x.jpg"), false);
  assertEquals(isOpenFactsImage("https://images.openfoodfacts.org.evil.com/x.jpg"), false);
  assertEquals(isOpenFactsImage(null), false);
  assertEquals(isOpenFactsImage("not a url"), false);
});

Deno.test("photoPath files photos by product code under the household", () => {
  const hh = "11111111-1111-1111-1111-111111111111";
  assertEquals(photoPath(hh, { id: "a", off_code: "0499005324462" }), `${hh}/off/0499005324462.jpg`);
  assertEquals(photoPath(hh, { id: "a", upc: "049900532446" }), `${hh}/off/049900532446.jpg`);
  assertEquals(photoPath(hh, { id: "item-1" }), `${hh}/off/item-1.jpg`);
});

Deno.test("jwtRole reads the role claim", () => {
  const enc = (o: unknown) => btoa(JSON.stringify(o)).replace(/=+$/, "").replace(/\+/g, "-").replace(/\//g, "_");
  const token = `${enc({ alg: "HS256" })}.${enc({ role: "service_role", iss: "supabase" })}.sig`;
  assertEquals(jwtRole(`Bearer ${token}`), "service_role");
  assertEquals(jwtRole(`Bearer ${enc({ alg: "HS256" })}.${enc({ role: "authenticated" })}.sig`), "authenticated");
  assertEquals(jwtRole("Bearer sb_secret_abc"), null);
  assertEquals(jwtRole(""), null);
});
