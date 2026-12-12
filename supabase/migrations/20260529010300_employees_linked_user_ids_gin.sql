-- PR 3, Task 4: noop.
--
-- The GIN index on employees.linked_user_ids needed by the dar_entries RLS
-- coverage join (Task 5) is already present as `employees_linked_user_ids_gin_idx`
-- (created in a prior migration). This migration is a placeholder to preserve
-- ordering in the migration history; no DDL is required.

SELECT 1;
