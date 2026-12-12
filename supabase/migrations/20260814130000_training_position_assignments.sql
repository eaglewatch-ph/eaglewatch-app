-- 20260814130000_training_position_assignments.sql
-- LMS: third targeting axis — a detachment-roster POSITION. A curriculum row
-- targets exactly ONE of detachment / client / position. An employee matches a
-- position target when they hold that position at ANY detachment (rows in
-- detachment_supervisors are per-detachment; consumers dedupe by employee_id).

alter table public.training_curriculum_assignments
  add column if not exists "position" text;

-- exactly one target per row (replaces the two-way check)
alter table public.training_curriculum_assignments
  drop constraint if exists training_curriculum_assignments_one_target;
alter table public.training_curriculum_assignments
  add constraint training_curriculum_assignments_one_target
  check (((detachment_id is not null)::int + (client_id is not null)::int + ("position" is not null)::int) = 1);

-- canonical vocab — mirrors the Position union in lib/allowance/types.ts.
-- detachment_supervisors.position itself is free text with exactly these live
-- values; constraining here keeps assignment targets from drifting.
alter table public.training_curriculum_assignments
  add constraint training_curriculum_assignments_position_vocab
  check ("position" is null or "position" in (
    'Detachment Commander', 'Assistant Detachment Commander', 'Supervisor',
    'Supervisor Reliever', 'Safety Marshal', 'CCTV', 'Security Assistant'));

-- no duplicate (curriculum, position)
create unique index if not exists training_curriculum_assignments_position_uq
  on public.training_curriculum_assignments(curriculum_id, "position")
  where "position" is not null;

comment on table public.training_curriculum_assignments is
  'LMS: maps a non-default training curriculum to target detachments, clients, and/or detachment-roster positions. A guard is assigned a curriculum when it targets their detachment, their detachment''s client, OR a position they hold at any detachment (detachment_supervisors.position).';
