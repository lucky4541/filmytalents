-- FilmyTalents IDs: casting codes CH-2042 -> FT-2042 and invoice prefix CH-INV- -> FT-INV- for new invoices.
-- Invoices already issued keep their numbers (GST records must not change).
UPDATE "castings" SET "code" = 'FT-' || substring("code" from 4) WHERE "code" ~ '^CH-[0-9]+$';--> statement-breakpoint
UPDATE "notifications" SET "link" = regexp_replace("link", 'CH-([0-9]+)', 'FT-\1', 'g') WHERE "link" ~ 'CH-[0-9]+';--> statement-breakpoint
UPDATE "campaigns" SET "link" = regexp_replace("link", 'CH-([0-9]+)', 'FT-\1', 'g') WHERE "link" ~ 'CH-[0-9]+';--> statement-breakpoint
UPDATE "settings" SET "value" = jsonb_set("value", '{business,invoicePrefix}', '"FT-INV-"') WHERE "key" = 'payments' AND "value"->'business'->>'invoicePrefix' = 'CH-INV-';
