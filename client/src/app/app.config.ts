import { ApplicationConfig, inject, isDevMode, provideAppInitializer, provideBrowserGlobalErrorListeners } from '@angular/core';
import { provideServiceWorker } from '@angular/service-worker';
import { Capacitor } from '@capacitor/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { AuthService } from './core/auth/auth.service';
import { DecisionState } from './features/decisions/state/decision-state';
import { provideRouter } from '@angular/router';
import { routes } from './app.routes';
import { provideHttpClient, withInterceptors } from '@angular/common/http';
import { AlertController, NavController, provideIonicAngular } from '@ionic/angular';
import { authInterceptor } from './core/auth/auth.interceptor';
import { WorkspaceConnection, workspaceConnectionInterceptor } from './core/workspace-connection';
import { environment } from '../environments/environment';
import { DecisionApi } from './features/decisions/services/decision-api';
import { SupabaseDecisionApi } from './features/decisions/services/supabase-decision-api';

export const appConfig: ApplicationConfig = {
  providers: [
    provideBrowserGlobalErrorListeners(),
    provideServiceWorker('ngsw-worker.js', {
      enabled: !isDevMode() && !Capacitor.isNativePlatform(),
      registrationStrategy: 'registerWhenStable:30000',
      updateViaCache: 'none',
    }),
    provideAppInitializer(() => {
      const auth = inject(AuthService);
      const state = inject(DecisionState);
      const nav = inject(NavController);
      const connection = inject(WorkspaceConnection);
      let previousUserId: string | null = null;
      auth.identityChanges.pipe(takeUntilDestroyed()).subscribe(userId => {
        const departingAccount = previousUserId !== null;
        previousUserId = userId;
        state.resetWorkspace();
        connection.resetAccount();
        // Preserve initial deep links; discard retained pages of a departing user.
        if (departingAccount && !auth.isRecoverySession() && !auth.isCleaningUpRecovery()) {
          const accountVersion = state.accountVersion();
          // Navigating directly to /decisions can reuse the old Ionic page on an account switch.
          const navigation = userId === null ? { animated: false } : { animated: false, skipLocationChange: true };
          void nav.navigateRoot('/auth', navigation)
            .then(() => {
              if (userId !== null && accountVersion === state.accountVersion()) {
                return nav.navigateRoot('/decisions', { animated: false });
              }
              return false;
            })
            .catch(() => console.error('Unable to navigate after account change.'));
        }
      });
      return auth.recoveryCallbackReady;
    }),
    provideRouter(routes),
    ...(environment.workspaceBackend === 'supabase' ? [{ provide: DecisionApi, useClass: SupabaseDecisionApi }] : []),
    provideHttpClient(
      withInterceptors([authInterceptor, workspaceConnectionInterceptor])
    ),
    provideIonicAngular(),
    AlertController,
  ]
};
