import { EnvironmentConfig } from './environment-config';

declare const DW_LOCAL_SUPABASE_ANON_KEY: string | undefined;

// Public anon key from the standard Supabase CLI local development stack.
const localAnonKey = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZS1kZW1vIiwicm9sZSI6ImFub24iLCJleHAiOjE5ODM4MTI5OTZ9.CRXP1A7WOeoJeXxjNni43kdQwgnWNReilDMblYTn_I0';

export const environment: EnvironmentConfig = {
  production: false,
  workspaceBackend: 'supabase',
  supabaseUrl: 'http://127.0.0.1:55421',
  supabaseKey: typeof DW_LOCAL_SUPABASE_ANON_KEY === 'undefined' ? localAnonKey : DW_LOCAL_SUPABASE_ANON_KEY,
};
