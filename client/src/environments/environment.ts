import { EnvironmentConfig } from './environment-config';
import { hostedSupabase } from './hosted-supabase';

export const environment: EnvironmentConfig = {
  production: true,
  apiUrl: 'https://decision-workspace-api.onrender.com/api',
  ...hostedSupabase,
};
