BEGIN;
SET LOCAL lock_timeout = '5s';

CREATE FUNCTION workspace_private.actor()
RETURNS uuid LANGUAGE plpgsql STABLE SET search_path = pg_catalog, pg_temp AS $$
DECLARE
    actor uuid := auth.uid();
BEGIN
    IF actor IS NULL OR actor = '00000000-0000-0000-0000-000000000000' THEN
        RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'An authenticated user is required.';
    END IF;
    RETURN actor;
END;
$$;

CREATE FUNCTION workspace_private.trim_text(value text)
RETURNS text LANGUAGE sql IMMUTABLE STRICT SET search_path = pg_catalog, pg_temp AS $$
    SELECT btrim(value, U&'\0009\000A\000B\000C\000D\0020\0085\00A0\1680\2000\2001\2002\2003\2004\2005\2006\2007\2008\2009\200A\2028\2029\202F\205F\3000');
$$;

CREATE FUNCTION workspace_private.lock_decision(decision_id uuid, actor uuid)
RETURNS void LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
    PERFORM 1 FROM public."Decisions" d WHERE d."Id" = decision_id AND d."UserId" = actor
    FOR NO KEY UPDATE;
    IF NOT FOUND THEN
        RAISE EXCEPTION USING ERRCODE = 'PT404', MESSAGE = 'Decision not found.';
    END IF;
END;
$$;

CREATE FUNCTION workspace_private.lock_option(decision_id uuid, option_id uuid, actor uuid)
RETURNS public."DecisionOptions" LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
DECLARE
    item public."DecisionOptions";
BEGIN
    SELECT o.* INTO item FROM public."DecisionOptions" o
    JOIN public."Decisions" d ON d."Id" = o."DecisionId"
    WHERE d."UserId" = actor AND d."Id" = decision_id AND o."Id" = option_id
    FOR NO KEY UPDATE OF o;
    IF NOT FOUND THEN
        RAISE EXCEPTION USING ERRCODE = 'PT404', MESSAGE = 'Option not found.';
    END IF;
    RETURN item;
END;
$$;

CREATE FUNCTION workspace_private.next_option_version(expected timestamptz, current_version timestamptz)
RETURNS timestamptz LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
    IF expected IS NULL THEN
        RAISE EXCEPTION USING ERRCODE = 'PT428', MESSAGE = 'Reload this option before saving changes.',
            DETAIL = 'option_version_required';
    END IF;
    IF expected <> current_version THEN
        RAISE EXCEPTION USING ERRCODE = 'PT409', MESSAGE = 'This option changed. Reload it before saving changes.',
            DETAIL = 'option_conflict';
    END IF;
    RETURN greatest(clock_timestamp(), current_version + interval '1 microsecond');
END;
$$;

CREATE FUNCTION workspace_private.checked_price(price numeric)
RETURNS numeric LANGUAGE plpgsql IMMUTABLE STRICT SET search_path = pg_catalog, pg_temp AS $$
DECLARE
    normalized numeric := trim_scale(price);
BEGIN
    -- Npgsql must be able to read values written by RPCs into the existing decimal field.
    IF normalized IN ('NaN'::numeric, 'Infinity'::numeric, '-Infinity'::numeric)
       OR scale(normalized) > 28 THEN
        RAISE EXCEPTION USING ERRCODE = 'PT400', MESSAGE = 'Price is outside the supported decimal range.';
    END IF;
    IF abs(normalized) * power(10::numeric, scale(normalized)) > 79228162514264337593543950335 THEN
        RAISE EXCEPTION USING ERRCODE = 'PT400', MESSAGE = 'Price is outside the supported decimal range.';
    END IF;
    RETURN normalized;
END;
$$;

-- Empty criteria also covers standalone decision creation.
CREATE FUNCTION public.workspace_create_decision(
    p_title text, p_question text, p_context text DEFAULT NULL, p_category text DEFAULT NULL,
    p_criteria jsonb DEFAULT '[]'
)
RETURNS public."Decisions" LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
    actor uuid := workspace_private.actor();
    decision public."Decisions";
BEGIN
    INSERT INTO public."Decisions" ("UserId", "Title", "Question", "Context", "Category")
    VALUES (actor, p_title, p_question, p_context, p_category) RETURNING * INTO decision;

    INSERT INTO public."Criteria" ("DecisionId", "Name", "Importance", "Context")
    SELECT decision."Id", c.name, c.importance, c.context
    FROM jsonb_to_recordset(p_criteria) AS c(name text, importance integer, context text)
    WHERE workspace_private.trim_text(c.name) <> '';
    RETURN decision;
END;
$$;

CREATE FUNCTION public.workspace_update_decision(
    p_decision_id uuid, p_title text, p_question text, p_context text DEFAULT NULL, p_category text DEFAULT NULL
)
RETURNS public."Decisions" LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
    decision public."Decisions";
BEGIN
    PERFORM workspace_private.lock_decision(p_decision_id, workspace_private.actor());
    UPDATE public."Decisions" SET "Title" = p_title, "Question" = p_question, "Context" = p_context,
        "Category" = p_category, "UpdatedAt" = clock_timestamp()
    WHERE "Id" = p_decision_id RETURNING * INTO decision;
    RETURN decision;
END;
$$;

CREATE FUNCTION public.workspace_delete_decision(p_decision_id uuid)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
    PERFORM workspace_private.lock_decision(p_decision_id, workspace_private.actor());
    DELETE FROM public."Decisions" WHERE "Id" = p_decision_id;
END;
$$;

CREATE FUNCTION public.workspace_save_criterion(
    p_decision_id uuid, p_name text, p_importance integer, p_context text DEFAULT NULL, p_criterion_id uuid DEFAULT NULL
)
RETURNS public."Criteria" LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
    criterion public."Criteria";
BEGIN
    PERFORM workspace_private.lock_decision(p_decision_id, workspace_private.actor());
    IF coalesce(workspace_private.trim_text(p_name), '') = '' THEN
        RAISE EXCEPTION USING ERRCODE = 'PT400', MESSAGE = 'Criterion name is required.';
    END IF;
    IF p_criterion_id IS NULL THEN
        INSERT INTO public."Criteria" ("DecisionId", "Name", "Importance", "Context")
        VALUES (p_decision_id, p_name, p_importance, p_context) RETURNING * INTO criterion;
    ELSE
        UPDATE public."Criteria" SET "Name" = p_name, "Importance" = p_importance,
            "Context" = p_context, "UpdatedAt" = clock_timestamp()
        WHERE "DecisionId" = p_decision_id AND "Id" = p_criterion_id RETURNING * INTO criterion;
        IF NOT FOUND THEN
            RAISE EXCEPTION USING ERRCODE = 'PT404', MESSAGE = 'Criterion not found.';
        END IF;
    END IF;
    RETURN criterion;
END;
$$;

CREATE FUNCTION public.workspace_delete_criterion(p_decision_id uuid, p_criterion_id uuid)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
    PERFORM workspace_private.lock_decision(p_decision_id, workspace_private.actor());
    DELETE FROM public."Criteria" WHERE "DecisionId" = p_decision_id AND "Id" = p_criterion_id;
    IF NOT FOUND THEN
        RAISE EXCEPTION USING ERRCODE = 'PT404', MESSAGE = 'Criterion not found.';
    END IF;
END;
$$;

CREATE FUNCTION public.workspace_save_criteria(p_decision_id uuid, p_criteria jsonb)
RETURNS SETOF public."Criteria" LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
    item record;
    saved_at timestamptz;
BEGIN
    PERFORM workspace_private.lock_decision(p_decision_id, workspace_private.actor());
    IF jsonb_typeof(p_criteria) IS DISTINCT FROM 'array' THEN
        RAISE EXCEPTION USING ERRCODE = 'PT400', MESSAGE = 'Criteria must be an array.';
    END IF;
    saved_at := clock_timestamp();
    DELETE FROM public."Criteria" c WHERE c."DecisionId" = p_decision_id
        AND NOT EXISTS (SELECT 1 FROM jsonb_to_recordset(p_criteria) AS incoming(id uuid)
                        WHERE incoming.id = c."Id");
    -- The existing API ignores foreign/unknown IDs and uses the last edit for a repeated owned ID.
    FOR item IN
        SELECT DISTINCT ON (c.id, CASE WHEN c.id IS NULL THEN e.position END) c.*
        FROM jsonb_array_elements(p_criteria) WITH ORDINALITY AS e(value, position)
        CROSS JOIN LATERAL jsonb_to_record(e.value) AS c(id uuid, name text, importance integer, context text)
        ORDER BY c.id, CASE WHEN c.id IS NULL THEN e.position END, e.position DESC
    LOOP
        IF item.id IS NULL THEN
            INSERT INTO public."Criteria" ("DecisionId", "Name", "Importance", "Context", "CreatedAt", "UpdatedAt")
            VALUES (p_decision_id, workspace_private.trim_text(item.name), item.importance,
                nullif(workspace_private.trim_text(item.context), ''), saved_at, saved_at);
        ELSE
            UPDATE public."Criteria" SET "Name" = workspace_private.trim_text(item.name),
                "Importance" = item.importance, "Context" = nullif(workspace_private.trim_text(item.context), ''),
                "UpdatedAt" = saved_at
            WHERE "DecisionId" = p_decision_id AND "Id" = item.id;
        END IF;
    END LOOP;
    RETURN QUERY SELECT c.* FROM public."Criteria" c WHERE c."DecisionId" = p_decision_id;
END;
$$;

CREATE FUNCTION public.workspace_create_option(
    p_decision_id uuid, p_title text, p_url text DEFAULT NULL, p_thumbnail_url text DEFAULT NULL,
    p_description text DEFAULT NULL, p_price numeric DEFAULT NULL, p_currency text DEFAULT NULL,
    p_source_url text DEFAULT NULL, p_source_name text DEFAULT NULL, p_image_url text DEFAULT NULL,
    p_attributes jsonb DEFAULT '[]', p_scores jsonb DEFAULT '[]'
)
RETURNS public."DecisionOptions" LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
    item public."DecisionOptions";
BEGIN
    PERFORM workspace_private.lock_decision(p_decision_id, workspace_private.actor());
    IF EXISTS (
        SELECT 1 FROM jsonb_to_recordset(p_scores) AS s("criterionId" uuid)
        WHERE NOT EXISTS (SELECT 1 FROM public."Criteria" c
                          WHERE c."Id" = s."criterionId" AND c."DecisionId" = p_decision_id)
    ) THEN
        RAISE EXCEPTION USING ERRCODE = 'PT400', MESSAGE = 'One or more criteria do not belong to this decision.';
    END IF;
    IF EXISTS (SELECT 1 FROM jsonb_to_recordset(p_scores) AS s("criterionId" uuid)
               GROUP BY s."criterionId" HAVING count(*) > 1) THEN
        RAISE EXCEPTION USING ERRCODE = 'PT400', MESSAGE = 'Each criterion can only be scored once per option.';
    END IF;

    INSERT INTO public."DecisionOptions" ("DecisionId", "Title", "Url", "ThumbnailUrl", "Description", "Price",
        "Currency", "SourceUrl", "SourceName", "ImageUrl")
    VALUES (p_decision_id, p_title, p_url, p_thumbnail_url, p_description, workspace_private.checked_price(p_price), p_currency,
        nullif(workspace_private.trim_text(p_source_url), ''), nullif(workspace_private.trim_text(p_source_name), ''),
        nullif(workspace_private.trim_text(p_image_url), '')) RETURNING * INTO item;

    INSERT INTO public."DecisionOptionAttributes" ("DecisionOptionId", "Name", "Value")
    SELECT item."Id", a.name, a.value FROM jsonb_to_recordset(p_attributes) AS a(name text, value text);
    INSERT INTO public."OptionScores" ("DecisionOptionId", "CriterionId", "Score", "Comment")
    SELECT item."Id", s."criterionId", s.score, s.comment
    FROM jsonb_to_recordset(p_scores) AS s("criterionId" uuid, score integer, comment text);
    RETURN item;
END;
$$;

CREATE FUNCTION public.workspace_update_option(
    p_decision_id uuid, p_option_id uuid, p_expected_updated_at timestamptz, p_title text,
    p_url text DEFAULT NULL, p_thumbnail_url text DEFAULT NULL, p_description text DEFAULT NULL,
    p_price numeric DEFAULT NULL, p_currency text DEFAULT NULL
)
RETURNS public."DecisionOptions" LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
    item public."DecisionOptions";
    version timestamptz;
BEGIN
    item := workspace_private.lock_option(p_decision_id, p_option_id, workspace_private.actor());
    version := workspace_private.next_option_version(p_expected_updated_at, item."UpdatedAt");
    UPDATE public."DecisionOptions" SET "Title" = p_title, "Url" = p_url, "ThumbnailUrl" = p_thumbnail_url,
        "Description" = p_description, "Price" = workspace_private.checked_price(p_price),
        "Currency" = p_currency, "UpdatedAt" = version
    WHERE "Id" = p_option_id RETURNING * INTO item;
    RETURN item;
END;
$$;

CREATE FUNCTION public.workspace_delete_option(p_decision_id uuid, p_option_id uuid)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
    PERFORM workspace_private.lock_option(p_decision_id, p_option_id, workspace_private.actor());
    DELETE FROM public."DecisionOptions" WHERE "Id" = p_option_id;
END;
$$;

CREATE FUNCTION public.workspace_add_option_attribute(p_decision_id uuid, p_option_id uuid, p_name text, p_value text)
RETURNS public."DecisionOptionAttributes" LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
    item public."DecisionOptionAttributes";
BEGIN
    PERFORM workspace_private.lock_option(p_decision_id, p_option_id, workspace_private.actor());
    INSERT INTO public."DecisionOptionAttributes" ("DecisionOptionId", "Name", "Value")
    VALUES (p_option_id, p_name, p_value) RETURNING * INTO item;
    RETURN item;
END;
$$;

CREATE FUNCTION public.workspace_replace_option_attributes(p_decision_id uuid, p_option_id uuid, p_attributes jsonb)
RETURNS SETOF public."DecisionOptionAttributes" LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
    PERFORM workspace_private.lock_option(p_decision_id, p_option_id, workspace_private.actor());
    IF jsonb_typeof(p_attributes) IS DISTINCT FROM 'array' THEN
        RAISE EXCEPTION USING ERRCODE = 'PT400', MESSAGE = 'Attributes must be an array.';
    END IF;
    DELETE FROM public."DecisionOptionAttributes" WHERE "DecisionOptionId" = p_option_id;
    RETURN QUERY
        INSERT INTO public."DecisionOptionAttributes" ("DecisionOptionId", "Name", "Value")
        SELECT p_option_id, a.name, a.value FROM jsonb_to_recordset(p_attributes) AS a(name text, value text)
        RETURNING *;
END;
$$;

CREATE FUNCTION public.workspace_upsert_score(p_option_id uuid, p_criterion_id uuid, p_score integer, p_comment text DEFAULT NULL)
RETURNS public."OptionScores" LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
    actor uuid := workspace_private.actor();
    item public."OptionScores";
BEGIN
    -- Match the existing API route, which takes only option and criterion IDs.
    PERFORM 1 FROM public."DecisionOptions" o
    JOIN public."Decisions" d ON d."Id" = o."DecisionId"
    JOIN public."Criteria" c ON c."DecisionId" = d."Id"
    WHERE o."Id" = p_option_id AND c."Id" = p_criterion_id AND d."UserId" = actor
    FOR KEY SHARE OF o, c;
    IF NOT FOUND THEN
        RAISE EXCEPTION USING ERRCODE = 'PT404', MESSAGE = 'Option or criterion not found.';
    END IF;
    INSERT INTO public."OptionScores" ("DecisionOptionId", "CriterionId", "Score", "Comment")
    VALUES (p_option_id, p_criterion_id, p_score, p_comment)
    ON CONFLICT ("DecisionOptionId", "CriterionId") DO UPDATE
    SET "Score" = excluded."Score", "Comment" = excluded."Comment", "UpdatedAt" = clock_timestamp()
    RETURNING * INTO item;
    RETURN item;
END;
$$;

-- Only a trusted server that has authenticated the owner and completed the
-- external upload/thumbnail checks may finalize an image replacement.
CREATE FUNCTION public.workspace_set_option_image(
    p_owner_id uuid, p_decision_id uuid, p_option_id uuid, p_expected_updated_at timestamptz, p_image_url text
)
RETURNS public."DecisionOptions" LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
    item public."DecisionOptions";
    version timestamptz;
BEGIN
    item := workspace_private.lock_option(p_decision_id, p_option_id, p_owner_id);
    version := workspace_private.next_option_version(p_expected_updated_at, item."UpdatedAt");
    IF coalesce(workspace_private.trim_text(p_image_url), '') = '' THEN
        RAISE EXCEPTION USING ERRCODE = 'PT400', MESSAGE = 'Image URL is required.';
    END IF;
    UPDATE public."DecisionOptions" SET "ImageUrl" = p_image_url, "ThumbnailUrl" = p_image_url, "UpdatedAt" = version
    WHERE "Id" = p_option_id RETURNING * INTO item;
    RETURN item;
END;
$$;

REVOKE EXECUTE ON ALL FUNCTIONS IN SCHEMA workspace_private FROM PUBLIC, anon, authenticated, service_role;

-- Scope ACL changes to the RPCs created here. Supabase can grant execution to
-- specific roles by default, so revoking PUBLIC alone is insufficient.
DO $$
DECLARE
    rpc regprocedure;
BEGIN
    FOR rpc IN SELECT unnest(ARRAY[
        'public.workspace_create_decision(text,text,text,text,jsonb)',
        'public.workspace_update_decision(uuid,text,text,text,text)',
        'public.workspace_delete_decision(uuid)',
        'public.workspace_save_criterion(uuid,text,integer,text,uuid)',
        'public.workspace_delete_criterion(uuid,uuid)',
        'public.workspace_save_criteria(uuid,jsonb)',
        'public.workspace_create_option(uuid,text,text,text,text,numeric,text,text,text,text,jsonb,jsonb)',
        'public.workspace_update_option(uuid,uuid,timestamptz,text,text,text,text,numeric,text)',
        'public.workspace_delete_option(uuid,uuid)',
        'public.workspace_add_option_attribute(uuid,uuid,text,text)',
        'public.workspace_replace_option_attributes(uuid,uuid,jsonb)',
        'public.workspace_upsert_score(uuid,uuid,integer,text)'
    ]::regprocedure[])
    LOOP
        EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC, anon, authenticated, service_role', rpc);
        EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO authenticated', rpc);
    END LOOP;
END;
$$;

REVOKE ALL ON FUNCTION public.workspace_set_option_image(uuid, uuid, uuid, timestamptz, text)
    FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.workspace_set_option_image(uuid, uuid, uuid, timestamptz, text) TO service_role;
COMMIT;
