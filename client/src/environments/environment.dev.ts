import { developmentApiUrl } from './development-api-url';
import { EnvironmentConfig } from './environment-config';
import { hostedSupabase } from './hosted-supabase';

export const environment: EnvironmentConfig = {
  production: false,
  apiUrl: developmentApiUrl(globalThis.location?.hostname),
  ...hostedSupabase,
};
