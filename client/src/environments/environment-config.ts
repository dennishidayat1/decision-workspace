export interface EnvironmentConfig {
  production: boolean;
  apiUrl?: string;
  supabaseUrl: string;
  supabaseKey: string;
  workspaceBackend?: 'aspnet' | 'supabase';
}
