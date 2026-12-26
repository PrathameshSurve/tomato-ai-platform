const API_BASE = (import.meta.env.VITE_API_BASE as string | undefined) ?? '';

export interface AuthUser {
  id: string;
  email: string;
  name: string;
  role: 'admin' | 'viewer';
}

export function getStoredToken(): string | null {
  return localStorage.getItem('tomato_token');
}

export function setStoredToken(token: string | null): void {
  if (token) localStorage.setItem('tomato_token', token);
  else localStorage.removeItem('tomato_token');
}

export async function apiFetch<T = any>(path: string, options: RequestInit = {}): Promise<T> {
  const token = getStoredToken();
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    ...((options.headers as Record<string, string>) ?? {}),
  };
  if (token) headers.Authorization = `Bearer ${token}`;

  const res = await fetch(`${API_BASE}${path}`, {
    ...options,
    headers,
  });

  if (res.status === 401 && path !== '/api/auth/login') {
    setStoredToken(null);
    window.dispatchEvent(new Event('tomato:logout'));
  }

  const text = await res.text();
  let json: any = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = { raw: text };
  }

  if (!res.ok) {
    throw new Error(json?.error?.message || json?.error || `HTTP ${res.status}`);
  }
  return json as T;
}

export function formatInr(val: number | string | null | undefined, digits = 4): string {
  const n = Number(val ?? 0);
  if (!Number.isFinite(n)) return '₹0';
  if (n >= 100) return `₹${n.toFixed(2)}`;
  if (n >= 1) return `₹${n.toFixed(3)}`;
  return `₹${n.toFixed(digits)}`;
}

export function formatNum(val: number | string | null | undefined): string {
  const n = Number(val ?? 0);
  return Number.isFinite(n) ? n.toLocaleString('en-IN') : '0';
}
