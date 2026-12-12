-- Investigation findings — captured between the Facts of the Case (5W + H)
-- narrative and the Actions Taken response. Optional column, nullable, so
-- existing rows continue to render with a dash.
ALTER TABLE public.sa_critical_incidents
  ADD COLUMN IF NOT EXISTS investigation_result text;

COMMENT ON COLUMN public.sa_critical_incidents.investigation_result IS
  'Findings from the incident investigation — fact-finding result that precedes the actions taken.';
