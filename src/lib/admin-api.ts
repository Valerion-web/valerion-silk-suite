import { getAdminStoreSlug } from "@/lib/admin-context";
import { apiFetch, ensureCsrfToken } from "@/lib/api";

export async function adminApiFetch(input: RequestInfo | URL, init: RequestInit = {}) {
  const headers = new Headers(init.headers);
  headers.set("x-store-slug", getAdminStoreSlug());
  if (["POST", "PUT", "PATCH", "DELETE"].includes(String(init.method || "GET").toUpperCase())) {
    headers.set("X-CSRF-Token", await ensureCsrfToken());
  }
  return apiFetch(input, { ...init, headers });
}
