-- Hush Store: retire the rainbow badge (v15.27)
--
-- The badge-rainbow collectible is removed from sale and display. The
-- server seed catalog (src/store-catalog.js) no longer carries it and
-- normalizeStoreCatalogItem drops the id from every catalog source, so
-- this migration only has to deactivate the already-seeded Supabase row
-- (#fetchCatalog loads active rows only). Claims and sold-badge records
-- are intentionally kept: an owner may still sell the badge back exactly
-- once at 50% of the price actually paid, and the permanent
-- hush_store_sold_badges record keeps blocking any later re-purchase.
-- Safe to run more than once; a no-op when the row is already inactive
-- or was never seeded.

begin;

update public.hush_store_items
set active = false
where id = 'badge-rainbow';

commit;
