import { HttpInterceptorFn } from '@angular/common/http';
import { inject } from '@angular/core';
import { AuthService } from './auth.service';
import { environment } from '../../../environments/environment';

function belongsTo(url: string, base: string): boolean {
  const api = new URL(base);
  let target: URL;
  try { target = new URL(url, globalThis.location?.href ?? base); } catch { return false; }
  return target.origin === api.origin &&
    (target.pathname === api.pathname || target.pathname.startsWith(`${api.pathname}/`));
}

export function isSupabaseWorkspaceUrl(url: string): boolean {
  return environment.workspaceBackend === 'supabase' &&
    (belongsTo(url, `${environment.supabaseUrl}/rest/v1`) ||
      belongsTo(url, `${environment.supabaseUrl}/functions/v1/workspace-marketplace`));
}

export function isWorkspaceApiUrl(url: string): boolean {
  return environment.workspaceBackend === 'supabase' ? isSupabaseWorkspaceUrl(url) :
    !!environment.apiUrl && belongsTo(url, environment.apiUrl);
}

export const authInterceptor: HttpInterceptorFn = (req, next) => {
  if (!isWorkspaceApiUrl(req.url)) return next(req);
  const authService = inject(AuthService);
  const supabase = isSupabaseWorkspaceUrl(req.url);
  const token = authService.accessToken;

  if (!token && !supabase) {
    return next(req);
  }

  const authenticatedRequest = req.clone({
    setHeaders: {
      ...(supabase ? { apikey: environment.supabaseKey } : {}),
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    ...(supabase ? { redirect: 'error' as const } : {}),
  });

  return next(authenticatedRequest);
};
