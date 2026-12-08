




const envUrl = (import.meta as any).env?.VITE_API_URL;
const isProd = Boolean((import.meta as any).env?.PROD);

const API_ORIGIN = envUrl !== undefined && envUrl !== ''
  ? String(envUrl).replace(/\/+$/, '')
  : (isProd ? '' : 'http://localhost:3000');

export const API = `${API_ORIGIN}/api`;

const TOKEN_KEY = 'crm_token';

export const getToken = (): string => localStorage.getItem(TOKEN_KEY) || '';
export const setToken = (t: string): void => localStorage.setItem(TOKEN_KEY, t);
export const clearToken = (): void => localStorage.removeItem(TOKEN_KEY);

const originalFetch = window.fetch.bind(window);

window.fetch = (async (input: any, init: RequestInit = {}): Promise<Response> => {
  const url = typeof input === 'string'
    ? input
    : input instanceof URL ? input.href : (input?.url || '');

  const isApi = (API_ORIGIN !== '' && url.startsWith(API_ORIGIN))
    || url.startsWith('/api')
    || url.startsWith(`${window.location.origin}/api`);

  if (!isApi) return originalFetch(input, init);

  const headers = new Headers(init.headers || (input instanceof Request ? input.headers : undefined));
  const token = getToken();
  if (token && !headers.has('Authorization')) {
    headers.set('Authorization', `Bearer ${token}`);
  }

  const res = await originalFetch(input, { ...init, headers });

  if (url.includes('/api/auth/login')) {
    if (res.ok) {
      try {
        const data = await res.clone().json();
        if (data?.token) setToken(data.token);
      } catch {}
    }
    return res;
  }

  if (res.status === 401 && token) {
    clearToken();
    window.dispatchEvent(new CustomEvent('crm:unauthorized'));
  }
  return res;
}) as typeof window.fetch;