import { getServerBaseUrl } from "./env";

export async function apiFetch(path: string, init: RequestInit = {}): Promise<Response> {
  return fetch(`${getServerBaseUrl()}${path}`, {
    credentials: "include",
    ...init,
    headers: {
      "Content-Type": "application/json",
      ...(init.headers ?? {}),
    },
  });
}

export async function apiJson<T>(path: string, init: RequestInit = {}): Promise<T> {
  const res = await apiFetch(path, init);
  const data = (await res.json().catch(() => null)) as T | null;
  if (!res.ok || data === null) {
    const message =
      data && typeof data === "object" && "error" in (data as any)
        ? String((data as any).error?.message ?? "Request failed")
        : `Request failed (${res.status})`;
    throw new Error(message);
  }
  return data;
}
