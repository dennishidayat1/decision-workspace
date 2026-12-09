\set ON_ERROR_STOP on
BEGIN;
SET LOCAL plpgsql.check_asserts = on;

DO $$
BEGIN
    ASSERT (SELECT fixture_rows FROM p1_fixture_before) = (SELECT fixture_rows FROM p1_fixture_snapshot),
        'P1 changed existing data or EF history';
END;
$$;

SET LOCAL ROLE anon;
DO $$
BEGIN
    PERFORM public.workspace_create_decision('Denied', 'Denied');
    RAISE EXCEPTION 'Anonymous EXECUTE unexpectedly succeeded';
EXCEPTION WHEN insufficient_privilege THEN NULL;
END;
$$;

SET LOCAL ROLE authenticated;
DO $$
BEGIN
    PERFORM public.workspace_create_decision('Denied', 'Denied');
    RAISE EXCEPTION 'RPC unexpectedly accepted a missing subject';
EXCEPTION WHEN insufficient_privilege THEN NULL;
END;
$$;

SELECT set_config('request.jwt.claims', '{"sub":"11111111-1111-4111-8111-111111111111"}', true);
DO $$
DECLARE
    d public."Decisions";
    other public."Decisions";
    c public."Criteria";
    obsolete public."Criteria";
    foreign_criterion public."Criteria";
    o public."DecisionOptions";
    edited public."DecisionOptions";
    score public."OptionScores";
    created timestamptz;
BEGIN
    d := public.workspace_create_decision('Workspace A', 'Question',
        p_criteria => '[{"name":"Quality","importance":3}]');
    ASSERT d."Status" = 'draft' AND d."UserId" = auth.uid() AND d."CreatedAt" = d."UpdatedAt";
    SELECT * INTO STRICT c FROM public."Criteria" WHERE "DecisionId" = d."Id";
    ASSERT c."CreatedAt" = d."CreatedAt" AND c."Name" = 'Quality';
    obsolete := public.workspace_save_criterion(d."Id", 'Remove later', 2);
    d := public.workspace_update_decision(d."Id", 'Decision edit', 'Question', 'Context', 'Category');
    ASSERT d."Title" = 'Decision edit' AND d."Status" = 'draft';

    BEGIN
        PERFORM public.workspace_create_decision('Rolled back', 'Question',
            p_criteria => '[{"name":"Invalid","importance":6}]');
        RAISE EXCEPTION 'Importance constraint did not reject workspace';
    EXCEPTION WHEN check_violation THEN NULL;
    END;
    ASSERT NOT EXISTS (SELECT 1 FROM public."Decisions" WHERE "Title" = 'Rolled back');

    PERFORM set_config('request.jwt.claims', '{"sub":"22222222-2222-4222-8222-222222222222"}', true);
    other := public.workspace_create_decision('Workspace B', 'Question');
    foreign_criterion := public.workspace_save_criterion(other."Id", 'Foreign', 1);
    BEGIN
        PERFORM public.workspace_save_criteria(d."Id", '[]');
        RAISE EXCEPTION 'Cross-account criteria update succeeded';
    EXCEPTION WHEN SQLSTATE 'PT404' THEN NULL;
    END;
    PERFORM set_config('request.jwt.claims', '{"sub":"11111111-1111-4111-8111-111111111111"}', true);

    o := public.workspace_create_option(d."Id", 'Option', p_price => -1.50, p_source_url => ' source ',
        p_source_name => E'\t ', p_image_url => ' image ', p_attributes => '[{"name":"Color","value":"Blue"}]',
        p_scores => jsonb_build_array(jsonb_build_object('criterionId', c."Id", 'score', 2),
                                    jsonb_build_object('criterionId', obsolete."Id", 'score', 3)));
    ASSERT o."SourceUrl" = 'source' AND o."SourceName" IS NULL AND o."Price" = -1.50;
    PERFORM set_config('p1.decision', d."Id"::text, true);
    PERFORM set_config('p1.other_decision', other."Id"::text, true);
    PERFORM set_config('p1.option', o."Id"::text, true);
    PERFORM set_config('p1.owner', d."UserId"::text, true);
    PERFORM set_config('p1.foreign_criterion', foreign_criterion."Id"::text, true);

    BEGIN
        PERFORM public.workspace_create_option(d."Id", 'Bad option',
            p_attributes => '[{"name":"Valid","value":"Blue"}]',
            p_scores => jsonb_build_array(jsonb_build_object('criterionId', c."Id", 'score', 6)));
        RAISE EXCEPTION 'Score constraint did not reject composite option write';
    EXCEPTION WHEN check_violation THEN NULL;
    END;
    ASSERT NOT EXISTS (SELECT 1 FROM public."DecisionOptions" WHERE "Title" = 'Bad option');
    BEGIN
        PERFORM public.workspace_create_option(d."Id", 'Cross-decision score',
            p_scores => jsonb_build_array(jsonb_build_object('criterionId', foreign_criterion."Id", 'score', 3)));
        RAISE EXCEPTION 'Cross-decision score accepted';
    EXCEPTION WHEN SQLSTATE 'PT400' THEN NULL;
    END;
    BEGIN
        PERFORM public.workspace_create_option(d."Id", 'Duplicate score',
            p_scores => jsonb_build_array(jsonb_build_object('criterionId', c."Id", 'score', 1),
                                        jsonb_build_object('criterionId', c."Id", 'score', 2)));
        RAISE EXCEPTION 'Duplicate score accepted';
    EXCEPTION WHEN SQLSTATE 'PT400' THEN NULL;
    END;
    BEGIN
        PERFORM public.workspace_create_option(d."Id", 'Unreadable .NET price', p_price => 'NaN');
        RAISE EXCEPTION 'Non-decimal price accepted';
    EXCEPTION WHEN SQLSTATE 'PT400' THEN NULL;
    END;
    BEGIN
        PERFORM public.workspace_save_criteria(d."Id", '[{"name":"Invalid replacement","importance":0}]');
        RAISE EXCEPTION 'Invalid criteria replacement succeeded';
    EXCEPTION WHEN check_violation THEN NULL;
    END;
    ASSERT (SELECT count(*) = 2 FROM public."OptionScores" WHERE "DecisionOptionId" = o."Id");
    PERFORM public.workspace_save_criteria(d."Id", jsonb_build_array(
        jsonb_build_object('id', c."Id", 'name', 'First', 'importance', 1),
        jsonb_build_object('id', c."Id", 'name', ' Final ', 'importance', 4, 'context', E' \t'),
        jsonb_build_object('id', foreign_criterion."Id", 'name', 'Ignore', 'importance', 5),
        jsonb_build_object('name', 'Added', 'importance', 2)));
    ASSERT (SELECT count(*) = 2 FROM public."Criteria" WHERE "DecisionId" = d."Id");
    ASSERT (SELECT "Name" = 'Final' AND "Context" IS NULL AND "CreatedAt" = c."CreatedAt"
        FROM public."Criteria" WHERE "Id" = c."Id");
    ASSERT (SELECT count(*) = 1 FROM public."OptionScores" WHERE "DecisionOptionId" = o."Id");
    SELECT "CreatedAt" INTO STRICT created FROM public."OptionScores"
        WHERE "DecisionOptionId" = o."Id" AND "CriterionId" = c."Id";
    score := public.workspace_upsert_score(o."Id", c."Id", 5, 'Changed');
    ASSERT score."CreatedAt" = created AND score."Score" = 5 AND score."Comment" = 'Changed';
    BEGIN
        PERFORM public.workspace_upsert_score(o."Id", foreign_criterion."Id", 1);
        RAISE EXCEPTION 'Cross-account score upsert succeeded';
    EXCEPTION WHEN SQLSTATE 'PT404' THEN NULL;
    END;

    PERFORM public.workspace_add_option_attribute(d."Id", o."Id", 'Size', 'L');
    BEGIN
        PERFORM public.workspace_replace_option_attributes(d."Id", o."Id", '[{"name":"Missing value"}]');
        RAISE EXCEPTION 'Invalid replacement succeeded';
    EXCEPTION WHEN not_null_violation THEN NULL;
    END;
    ASSERT (SELECT count(*) = 2 FROM public."DecisionOptionAttributes" WHERE "DecisionOptionId" = o."Id");
    PERFORM public.workspace_replace_option_attributes(d."Id", o."Id", '[{"name":"Material","value":"Wood"}]');
    ASSERT (SELECT count(*) = 1 AND min("Name") = 'Material'
        FROM public."DecisionOptionAttributes" WHERE "DecisionOptionId" = o."Id");
    edited := public.workspace_update_option(d."Id", o."Id", o."UpdatedAt", 'New title');
    ASSERT edited."UpdatedAt" > o."UpdatedAt" AND edited."SourceUrl" = o."SourceUrl"
        AND edited."ImageUrl" = o."ImageUrl" AND edited."CreatedAt" = o."CreatedAt";
    PERFORM set_config('p1.option_version', edited."UpdatedAt"::text, true);
    BEGIN
        PERFORM public.workspace_update_option(d."Id", o."Id", o."UpdatedAt", 'Stale');
        RAISE EXCEPTION 'Stale option edit succeeded';
    EXCEPTION WHEN SQLSTATE 'PT409' THEN NULL;
    END;
    BEGIN
        PERFORM public.workspace_update_option(d."Id", o."Id", NULL, 'Missing version');
        RAISE EXCEPTION 'Unversioned option edit succeeded';
    EXCEPTION WHEN SQLSTATE 'PT428' THEN NULL;
    END;
    BEGIN
        PERFORM public.workspace_set_option_image(d."UserId", d."Id", o."Id", edited."UpdatedAt", 'Forbidden');
        RAISE EXCEPTION 'Client could finalize a trusted image write';
    EXCEPTION WHEN insufficient_privilege THEN NULL;
    END;
    BEGIN
        UPDATE public."DecisionOptions" SET "Title" = 'Bypass' WHERE "Id" = o."Id";
        RAISE EXCEPTION 'Direct authenticated table write succeeded';
    EXCEPTION WHEN insufficient_privilege THEN NULL;
    END;
    PERFORM set_config('request.jwt.claims', '{"sub":"22222222-2222-4222-8222-222222222222"}', true);
    BEGIN
        PERFORM public.workspace_delete_option(d."Id", o."Id");
        RAISE EXCEPTION 'Cross-account option delete succeeded';
    EXCEPTION WHEN SQLSTATE 'PT404' THEN NULL;
    END;
END;
$$;

SET LOCAL ROLE service_role;
DO $$
DECLARE
    owner_id uuid := current_setting('p1.owner')::uuid;
    decision_id uuid := current_setting('p1.decision')::uuid;
    option_id uuid := current_setting('p1.option')::uuid;
    version timestamptz := current_setting('p1.option_version')::timestamptz;
    item public."DecisionOptions";
BEGIN
    BEGIN
        PERFORM public.workspace_set_option_image('22222222-2222-4222-8222-222222222222',
            decision_id, option_id, version, 'Foreign image');
        RAISE EXCEPTION 'Trusted image write ignored owner mismatch';
    EXCEPTION WHEN SQLSTATE 'PT404' THEN NULL;
    END;
    item := public.workspace_set_option_image(owner_id, decision_id, option_id, version, 'New image');
    ASSERT item."ImageUrl" = 'New image' AND item."ThumbnailUrl" = 'New image' AND item."UpdatedAt" > version
        AND item."Title" = 'New title' AND item."SourceUrl" = 'source';
    BEGIN
        PERFORM public.workspace_set_option_image(owner_id, decision_id, option_id, version, 'Stale');
        RAISE EXCEPTION 'Stale image write succeeded';
    EXCEPTION WHEN SQLSTATE 'PT409' THEN NULL;
    END;
END;
$$;

RESET ROLE;
DO $$
DECLARE
    option_id uuid := current_setting('p1.option')::uuid;
BEGIN
    BEGIN
        INSERT INTO public."OptionScores" ("DecisionOptionId", "CriterionId", "Score")
        VALUES (option_id, current_setting('p1.foreign_criterion')::uuid, 4);
        RAISE EXCEPTION 'Direct cross-decision score write succeeded';
    EXCEPTION WHEN check_violation THEN NULL;
    END;
    BEGIN
        UPDATE public."DecisionOptions" SET "DecisionId" = current_setting('p1.other_decision')::uuid WHERE "Id" = option_id;
        RAISE EXCEPTION 'Reparenting succeeded';
    EXCEPTION WHEN check_violation THEN NULL;
    END;
    BEGIN
        UPDATE public."DecisionOptions" SET "UpdatedAt" = 'infinity' WHERE "Id" = option_id;
        RAISE EXCEPTION 'Nonfinite timestamp accepted';
    EXCEPTION WHEN check_violation THEN NULL;
    END;
    BEGIN
        INSERT INTO public."Decisions" ("UserId", "Title", "Question") VALUES
            ('00000000-0000-0000-0000-000000000000', 'No owner', 'No owner');
        RAISE EXCEPTION 'Zero owner accepted';
    EXCEPTION WHEN check_violation THEN NULL;
    END;
    ASSERT (SELECT count(*) = 12 FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
        WHERE n.nspname = 'public' AND p.proname LIKE 'workspace\_%'
          AND p.prosecdef AND has_function_privilege('authenticated', p.oid, 'EXECUTE')
          AND NOT has_function_privilege('anon', p.oid, 'EXECUTE')
          AND NOT has_function_privilege('service_role', p.oid, 'EXECUTE'));
    ASSERT NOT has_schema_privilege('authenticated', 'workspace_private', 'USAGE');
END;
$$;

SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claims', '{"sub":"11111111-1111-4111-8111-111111111111"}', true);
DO $$
DECLARE
    decision_id uuid := current_setting('p1.decision')::uuid;
    option_id uuid := current_setting('p1.option')::uuid;
    criterion public."Criteria";
BEGIN
    criterion := public.workspace_save_criterion(decision_id, 'Extra', 1);
    criterion := public.workspace_save_criterion(decision_id, 'Updated extra', 5, p_criterion_id => criterion."Id");
    ASSERT criterion."Name" = 'Updated extra';
    PERFORM public.workspace_delete_criterion(decision_id, criterion."Id");
    PERFORM public.workspace_delete_option(decision_id, option_id);
    ASSERT NOT EXISTS (SELECT 1 FROM public."OptionScores" WHERE "DecisionOptionId" = option_id);
    ASSERT NOT EXISTS (SELECT 1 FROM public."DecisionOptionAttributes" WHERE "DecisionOptionId" = option_id);
    PERFORM public.workspace_delete_decision(decision_id);
    ASSERT NOT EXISTS (SELECT 1 FROM public."Criteria" WHERE "DecisionId" = decision_id);
END;
$$;
ROLLBACK;
\echo P1 SQL contracts passed
