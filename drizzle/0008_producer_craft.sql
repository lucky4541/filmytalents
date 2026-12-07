-- Adds Producer, Director and Writer to the admin-managed crafts list (Admin → Catalogue). Skips any that already exist.
INSERT INTO "catalogue_items" ("id", "list", "name", "active", "order")
SELECT gen_random_uuid()::text, 'crafts', v.name, true, COALESCE((SELECT MAX("order") FROM "catalogue_items" WHERE "list" = 'crafts'), 0) + v.n
FROM (VALUES ('Producer', 1), ('Director', 2), ('Writer', 3)) AS v(name, n)
ON CONFLICT ("list", "name") DO NOTHING;
