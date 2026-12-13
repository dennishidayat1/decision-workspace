import { EnvironmentConfig } from './environment-config';
import { hostedSupabase } from './hosted-supabase';

export const environment: EnvironmentConfig = {
  production: true,
  workspaceBackend: 'supabase',
  ...hostedSupabase,
};
