import { DOCUMENT } from '@angular/common';
import { HttpContextToken, HttpErrorResponse, HttpInterceptorFn, HttpResponse } from '@angular/common/http';
import { Injectable, inject, signal } from '@angular/core';
import { finalize, Subject, takeUntil, tap, throwError } from 'rxjs';
import { isWorkspaceApiUrl } from './auth/auth.interceptor';

@Injectable({ providedIn: 'root' })
export class WorkspaceConnection {
  private readonly identityChanged = new Subject<void>();
  readonly accountChanges = this.identityChanged.asObservable();
  readonly readUnavailable = signal(false);
  readonly writeNotice = signal<string | null>(null);
  readonly pendingWrites = signal(0);

  resetAccount(): void {
    this.identityChanged.next();
    this.readUnavailable.set(false);
    this.writeNotice.set(null);
  }
}

export const marketplacePreview = new HttpContextToken(() => false);

export const workspaceConnectionInterceptor: HttpInterceptorFn = (request, next) => {
  if (!isWorkspaceApiUrl(request.url)) return next(request);

  const connection = inject(WorkspaceConnection);
  const browser = inject(DOCUMENT).defaultView;
  // A preview has its own error state and does not mutate the workspace.
  if (request.context.get(marketplacePreview)) {
    if (browser?.navigator.onLine === false) {
      return throwError(() => new HttpErrorResponse({ status: 0, statusText: 'Offline', url: request.url }));
    }
    return next(request.clone({ cache: 'no-store' })).pipe(takeUntil(connection.accountChanges));
  }
  const writes = !['GET', 'HEAD', 'OPTIONS'].includes(request.method);
  if (writes && browser?.navigator.onLine === false) {
    connection.writeNotice.set('Your last change was not sent. Reconnect and submit it again.');
    return throwError(() => new HttpErrorResponse({ status: 0, statusText: 'Offline', url: request.url }));
  }

  if (writes) connection.pendingWrites.update(count => count + 1);
  return next(request.clone({ cache: 'no-store' })).pipe(
    takeUntil(connection.accountChanges),
    tap({
      next: event => {
        if (event instanceof HttpResponse) connection.readUnavailable.set(false);
      },
      error: (error: HttpErrorResponse) => {
        if (error.status !== 0 && error.status < 500) return;
        if (writes) {
          connection.writeNotice.set(
            'Your last change could not be confirmed. Check the workspace before trying again.',
          );
        } else {
          connection.readUnavailable.set(true);
        }
      },
    }),
    finalize(() => {
      if (writes) connection.pendingWrites.update(count => count - 1);
    }),
  );
};
