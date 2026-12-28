-- Site log: also record taps on hotel links.
--
-- Hotel links are how the site earns, and until now nothing on our side said
-- which pages and which visits led to one. A tap becomes one more kind of row:
-- the page it was on, the visit it belongs to, and the link's own campaign
-- label in "message" (placement and city, e.g. tripvibz_next_trip_savannah).
--
-- Nothing else changes: same table, same 30 days, only the server writes, only
-- admins read. Existing rows already satisfy the wider list.

alter table public.site_log drop constraint if exists site_log_kind_check;
alter table public.site_log add constraint site_log_kind_check
  check (kind in ('visit', 'page', 'leave', 'error', 'request_failed', 'function_error', 'slow', 'not_found', 'hotel'));
