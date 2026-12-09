BEGIN;
SET LOCAL lock_timeout = '5s';

CREATE SCHEMA workspace_private;
REVOKE ALL ON SCHEMA workspace_private FROM PUBLIC, anon, authenticated, service_role;

ALTER TABLE public."Decisions"
    ALTER COLUMN "Id" SET DEFAULT gen_random_uuid(),
    ALTER COLUMN "UserId" DROP DEFAULT,
    ALTER COLUMN "Status" SET DEFAULT 'draft',
    ALTER COLUMN "CreatedAt" SET DEFAULT statement_timestamp(),
    ALTER COLUMN "UpdatedAt" SET DEFAULT statement_timestamp(),
    ADD CONSTRAINT decisions_owner_present CHECK ("UserId" <> '00000000-0000-0000-0000-000000000000'),
    ADD CONSTRAINT decisions_finite_timestamps CHECK (isfinite("CreatedAt") AND isfinite("UpdatedAt"));

ALTER TABLE public."Criteria"
    ALTER COLUMN "Id" SET DEFAULT gen_random_uuid(),
    ALTER COLUMN "CreatedAt" SET DEFAULT statement_timestamp(),
    ALTER COLUMN "UpdatedAt" SET DEFAULT statement_timestamp(),
    ADD CONSTRAINT criteria_importance_range CHECK ("Importance" BETWEEN 1 AND 5),
    ADD CONSTRAINT criteria_finite_timestamps CHECK (isfinite("CreatedAt") AND isfinite("UpdatedAt"));

ALTER TABLE public."DecisionOptions"
    ALTER COLUMN "Id" SET DEFAULT gen_random_uuid(),
    ALTER COLUMN "CreatedAt" SET DEFAULT statement_timestamp(),
    ALTER COLUMN "UpdatedAt" SET DEFAULT statement_timestamp(),
    ADD CONSTRAINT decision_options_finite_timestamps CHECK (isfinite("CreatedAt") AND isfinite("UpdatedAt"));

ALTER TABLE public."DecisionOptionAttributes"
    ALTER COLUMN "Id" SET DEFAULT gen_random_uuid(),
    ALTER COLUMN "CreatedAt" SET DEFAULT statement_timestamp(),
    ALTER COLUMN "UpdatedAt" SET DEFAULT statement_timestamp(),
    ADD CONSTRAINT option_attributes_finite_timestamps CHECK (isfinite("CreatedAt") AND isfinite("UpdatedAt"));

ALTER TABLE public."OptionScores"
    ALTER COLUMN "CreatedAt" SET DEFAULT statement_timestamp(),
    ALTER COLUMN "UpdatedAt" SET DEFAULT statement_timestamp(),
    ADD CONSTRAINT option_scores_range CHECK ("Score" BETWEEN 1 AND 5),
    ADD CONSTRAINT option_scores_finite_timestamps CHECK (isfinite("CreatedAt") AND isfinite("UpdatedAt"));

-- Existing ASP.NET workspace creation sends DateTimeOffset.MinValue for both
-- initial criterion timestamps. Npgsql encodes that explicit value as -infinity.
CREATE FUNCTION workspace_private.set_legacy_criterion_timestamps()
RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
    IF NEW."CreatedAt" = '-infinity'::timestamptz AND NEW."UpdatedAt" = '-infinity'::timestamptz THEN
        SELECT d."CreatedAt", d."CreatedAt" INTO NEW."CreatedAt", NEW."UpdatedAt"
        FROM public."Decisions" d WHERE d."Id" = NEW."DecisionId";
    END IF;
    RETURN NEW;
END;
$$;

CREATE TRIGGER criteria_legacy_insert_timestamps BEFORE INSERT ON public."Criteria"
FOR EACH ROW EXECUTE FUNCTION workspace_private.set_legacy_criterion_timestamps();

-- Existing RPC/API behavior never reparents options or criteria. Keeping these
-- links immutable makes the score check safe across concurrent writes.
CREATE FUNCTION workspace_private.reject_decision_change()
RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
    RAISE EXCEPTION USING ERRCODE = '23514', MESSAGE = 'The parent decision cannot be changed.';
END;
$$;

CREATE TRIGGER criteria_fixed_decision BEFORE UPDATE OF "DecisionId" ON public."Criteria"
FOR EACH ROW WHEN (OLD."DecisionId" IS DISTINCT FROM NEW."DecisionId")
EXECUTE FUNCTION workspace_private.reject_decision_change();

CREATE TRIGGER options_fixed_decision BEFORE UPDATE OF "DecisionId" ON public."DecisionOptions"
FOR EACH ROW WHEN (OLD."DecisionId" IS DISTINCT FROM NEW."DecisionId")
EXECUTE FUNCTION workspace_private.reject_decision_change();

-- The validated EF foreign keys still enforce parent existence and cascades.
DO $$
BEGIN
    IF EXISTS (
        SELECT 1 FROM public."OptionScores" s
        JOIN public."DecisionOptions" o ON o."Id" = s."DecisionOptionId"
        JOIN public."Criteria" c ON c."Id" = s."CriterionId"
        WHERE o."DecisionId" <> c."DecisionId"
    ) THEN
        RAISE EXCEPTION 'Existing option scores link different decisions.';
    END IF;
END;
$$;

CREATE FUNCTION workspace_private.check_score_decision()
RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
    -- Stabilize the matching parents until the score write and its FK checks finish.
    PERFORM 1 FROM public."DecisionOptions" o
    JOIN public."Criteria" c ON c."DecisionId" = o."DecisionId"
    WHERE o."Id" = NEW."DecisionOptionId" AND c."Id" = NEW."CriterionId"
    FOR KEY SHARE OF o, c;
    IF NOT FOUND THEN
        RAISE EXCEPTION USING ERRCODE = '23514', MESSAGE = 'The option and criterion must belong to the same decision.';
    END IF;
    RETURN NEW;
END;
$$;

CREATE TRIGGER scores_same_decision BEFORE INSERT OR UPDATE OF "DecisionOptionId", "CriterionId" ON public."OptionScores"
FOR EACH ROW EXECUTE FUNCTION workspace_private.check_score_decision();

REVOKE EXECUTE ON ALL FUNCTIONS IN SCHEMA workspace_private FROM PUBLIC, anon, authenticated, service_role;
COMMIT;
