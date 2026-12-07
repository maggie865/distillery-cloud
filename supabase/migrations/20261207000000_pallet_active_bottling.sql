-- Marks the single pallet the bottling line is currently stacking onto,
-- mirroring is_active_dispatch_pallet (same "one active at a time" idea,
-- enforced in application code, this column just stores the flag). This
-- replaces purely device-local localStorage state for "the current
-- pallet" on the Bottling Floor page, which let one device's bottling
-- output land on a stale or missing pallet whenever a different device
-- (or a cleared/private browser) was used to finish the run — stock was
-- correctly counted but silently never attached to any pallet at all.
alter table public.pallet
  add column is_active_bottling_pallet boolean not null default false;
