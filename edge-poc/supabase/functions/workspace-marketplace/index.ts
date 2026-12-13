import { createWorkspaceMarketplace } from "./handler.ts";

Deno.serve(createWorkspaceMarketplace({
  supabaseUrl: Deno.env.get("SUPABASE_URL") ?? "",
  publicSupabaseUrl: Deno.env.get("WORKSPACE_PUBLIC_SUPABASE_URL"),
  anonKey: Deno.env.get("SUPABASE_ANON_KEY") ?? "",
  serviceRoleKey: Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "",
  tiktokKey: Deno.env.get("MARKETPLACE_EDGE_API_KEY"),
  scraperUrl: Deno.env.get("MARKETPLACE_SCRAPER_URL") ??
    "https://decision-workspace-scraper.onrender.com/scrape",
  scraperKey: Deno.env.get("SCRAPER_API_KEY"),
  allowedOrigins: (Deno.env.get("WORKSPACE_MARKETPLACE_ORIGINS") ?? "").split(
    ",",
  ).map((origin) => origin.trim()).filter(Boolean),
}));
