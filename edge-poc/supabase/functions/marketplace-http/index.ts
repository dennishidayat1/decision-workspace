import { createHandler } from "./handler.ts";

const handle = createHandler(Deno.env.get("MARKETPLACE_EDGE_API_KEY"));
const workerId = crypto.randomUUID();
let requests = 0;

Deno.serve(async (request) => {
  const firstRequest = ++requests === 1;
  const response = await handle(request);
  response.headers.set("X-POC-Worker", workerId);
  response.headers.set("X-POC-First-Request", String(firstRequest));
  return response;
});
