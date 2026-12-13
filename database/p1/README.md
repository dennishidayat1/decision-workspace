# P1 workspace database contracts

P0 and P1 production rollout is complete. The ASP.NET validation release is `cfdc8c5` and the P1 SQL is recorded in `0ff6cc5`. Authenticated ASP.NET smoke tests passed after both migrations, and the production Data API remains disabled.

Reads use owner-scoped RLS. Workspace mutations use PostgreSQL functions, and the ASP.NET Core API continues to use the existing tables and EF migrations. The SQL files are separate from EF migration history.

The Angular Supabase adapter and final local cutover validation are complete. The existing Angular production backend remains ASP.NET Core pending approval of the [production cutover checklist](../../edge-poc/README.md#production-cutover-checklist).

## Migrations

1. [001_workspace_contracts.sql](migrations/001_workspace_contracts.sql) adds UUID, timestamp, and draft defaults, removes the zero-UUID owner default, and enforces nonzero owners, finite timestamps, and the 1–5 importance and score ranges. Scores must link an option and a criterion from the same decision. Existing foreign keys still enforce existence and cascading deletes. Options and criteria cannot be moved between decisions.
2. [002_workspace_rpcs.sql](migrations/002_workspace_rpcs.sql) adds 12 authenticated mutation RPCs and a service-role-only image finalization RPC. Each file runs in a transaction with a five-second lock timeout.

The existing ASP.NET workspace creation path sends two explicit `-infinity` timestamps for newly created criteria. The insert trigger replaces precisely that pair with the parent decision's creation timestamp. Normal EF writes and RPC inserts retain their explicit or default timestamps. The migrations preserve existing rows and EF migration history and leave table shapes, P0 policies, and table grants in place. The ASP.NET bulk criteria request now validates the same 1–5 importance range as single-criterion writes, so malformed requests return HTTP 400 before reaching the database constraint.

## RPC contract

| RPC | Behavior |
| --- | --- |
| `workspace_create_decision` | Create a draft decision and optional initial criteria atomically. |
| `workspace_update_decision`, `workspace_delete_decision` | Edit or delete an owned decision. |
| `workspace_save_criterion`, `workspace_delete_criterion` | Add, edit, or delete a criterion on an owned decision. |
| `workspace_save_criteria` | Replace the criteria list atomically, preserving IDs and scores for retained criteria and cascading deletions for removed criteria. Foreign or unknown IDs are ignored. |
| `workspace_create_option` | Create an owned option with optional attributes and scores in one transaction. Reject duplicate, foreign, or out-of-range scores. |
| `workspace_update_option`, `workspace_delete_option` | Edit or delete an owned option. Editing requires the current `UpdatedAt` and preserves marketplace provenance and the stored image field. |
| `workspace_add_option_attribute`, `workspace_replace_option_attributes` | Add an attribute or replace the full list in one transaction. |
| `workspace_upsert_score` | Insert or update the option/criterion score while preserving its creation timestamp. |
| `workspace_set_option_image` | Set image and thumbnail together with the same option version check. A trusted server must authenticate the owner and complete the existing upload and thumbnail replacement checks before calling it. |

RPC parameters use the `p_` names in the SQL signatures. Nested criterion items use `name`, `importance`, `context`, and optional `id` for replacement. Attribute items use `name` and `value`. Score items use `criterionId`, `score`, and `comment`. Send an empty list to clear criteria or attributes intentionally. Returned records use the existing database column names, and list operations return sets. When a future client calls an option update, it should send the stored `UpdatedAt` string unchanged to retain PostgreSQL microsecond precision. A null expected version returns HTTP 428 via PostgREST, a stale version returns 409, and missing or inaccessible records return 404.

Client mutation functions derive ownership from the authenticated JWT subject and revoke anonymous and service-role execution. Direct authenticated table writes remain blocked by P0 grants. The image finalizer accepts the authenticated owner ID from a trusted server and grants execution to `service_role` only, apart from the database owner. Keep the private helper schema outside any future Data API exposed schema list.

## Local validation

From the repository root, with Docker running, .NET 10 and the matching `dotnet-ef` tool installed:

```powershell
& './database/p1/tests/run.ps1'
```

The runner creates and removes a loopback-only PostgreSQL 17 container. It sets up the existing EF schema and applies P0 as the fixture baseline. It checks that P1 preserves a populated fixture, tests RPCs under two subjects and the trusted role, and exercises the existing ASP.NET controllers with locally signed test JWTs. The HTTP fixture includes a concurrent ASP.NET and RPC edit using the same option version.

## Production rollout

The P1 preflight found zero constraint violations, and both reviewed migrations committed. The post-deployment checks verified the constraints, triggers, defaults, RPC grants and authenticated ASP.NET compatibility. Temporary smoke-test decisions were deleted. Data API activation and application cutover require separate approval.
