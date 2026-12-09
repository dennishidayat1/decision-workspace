# P1 workspace database contracts

P1 builds on the deployed P0 RLS and grants. Reads continue to use owner-scoped RLS. Workspace mutations use PostgreSQL functions, and the ASP.NET Core API continues to use the existing tables and EF migrations. The SQL files are separate from EF migration history.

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

## Production preflight

Before production approval, check the current data against the P1 constraints. In particular, the deployed ASP.NET API could have created new legacy criterion timestamps between the completed remediation and P1. If any incompatible rows exist, review them separately. These files perform no backfill and the contracts migration aborts when existing rows violate its checks. Confirm the migration runs as the workspace table owner and schedule the DDL for a suitable lock window. Release the ASP.NET bulk-criteria validation before or alongside P1 so invalid bulk requests receive HTTP 400 when the database starts enforcing the bound. Data API activation and application cutover require separate approval.
