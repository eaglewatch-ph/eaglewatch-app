CREATE OR REPLACE FUNCTION dmc_regenerate(
  p_detachment_id uuid,
  p_period_code   text,
  p_period_type   text,
  p_period_start  date,
  p_period_end    date,
  p_client_id     uuid,
  p_reason        text,
  p_actor         uuid
) RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE new_id uuid;
BEGIN
  UPDATE dmc_documents
     SET voided_at = now(), voided_reason = p_reason, updated_at = now()
   WHERE detachment_id = p_detachment_id
     AND period_code = p_period_code
     AND period_type = p_period_type
     AND voided_at IS NULL;

  INSERT INTO dmc_documents (detachment_id, client_id, period_code, period_type,
                             period_start, period_end, created_by)
  VALUES (p_detachment_id, p_client_id, p_period_code, p_period_type,
          p_period_start, p_period_end, p_actor)
  RETURNING id INTO new_id;

  RETURN new_id;
END;
$$;

REVOKE ALL ON FUNCTION dmc_regenerate(uuid,text,text,date,date,uuid,text,uuid) FROM public;
GRANT EXECUTE ON FUNCTION dmc_regenerate(uuid,text,text,date,date,uuid,text,uuid) TO authenticated, service_role;
