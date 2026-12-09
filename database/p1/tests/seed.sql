-- Valid pre-P1 data and EF history must survive the DDL.
INSERT INTO public."Decisions" ("Id", "UserId", "Title", "Question", "Status", "CreatedAt", "UpdatedAt")
VALUES ('31000000-0000-4000-8000-000000000000', '30000000-0000-4000-8000-000000000000',
        'Existing decision', 'Existing question', 'draft', '2026-11-25 12:00Z', '2026-11-26 12:00Z');
INSERT INTO public."Criteria" ("Id", "DecisionId", "Name", "Importance", "CreatedAt", "UpdatedAt")
VALUES ('32000000-0000-4000-8000-000000000000', '31000000-0000-4000-8000-000000000000',
        'Existing criterion', 4, '2026-11-25 12:00Z', '2026-11-26 12:00Z');
INSERT INTO public."DecisionOptions" ("Id", "DecisionId", "Title", "Price", "CreatedAt", "UpdatedAt")
VALUES ('33000000-0000-4000-8000-000000000000', '31000000-0000-4000-8000-000000000000',
        'Existing option', -10.15, '2026-11-25 12:00Z', '2026-11-26 12:00Z');
INSERT INTO public."DecisionOptionAttributes" ("Id", "DecisionOptionId", "Name", "Value", "CreatedAt", "UpdatedAt")
VALUES ('34000000-0000-4000-8000-000000000000', '33000000-0000-4000-8000-000000000000',
        'Existing attribute', 'Value', '2026-11-25 12:00Z', '2026-11-26 12:00Z');
INSERT INTO public."OptionScores" ("DecisionOptionId", "CriterionId", "Score", "Comment", "CreatedAt", "UpdatedAt")
VALUES ('33000000-0000-4000-8000-000000000000', '32000000-0000-4000-8000-000000000000',
        5, 'Existing score', '2026-11-25 12:00Z', '2026-11-26 12:00Z');

CREATE VIEW p1_fixture_snapshot AS
    SELECT jsonb_build_array(
        (SELECT jsonb_agg(to_jsonb(d) ORDER BY d."Id") FROM public."Decisions" d),
        (SELECT jsonb_agg(to_jsonb(c) ORDER BY c."Id") FROM public."Criteria" c),
        (SELECT jsonb_agg(to_jsonb(o) ORDER BY o."Id") FROM public."DecisionOptions" o),
        (SELECT jsonb_agg(to_jsonb(a) ORDER BY a."Id") FROM public."DecisionOptionAttributes" a),
        (SELECT jsonb_agg(to_jsonb(s) ORDER BY s."DecisionOptionId", s."CriterionId") FROM public."OptionScores" s),
        (SELECT jsonb_agg(to_jsonb(h) ORDER BY h."MigrationId") FROM public."__EFMigrationsHistory" h)
    ) AS fixture_rows;
CREATE TABLE p1_fixture_before AS SELECT * FROM p1_fixture_snapshot;
