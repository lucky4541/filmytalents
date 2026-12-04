-- Member IDs: CH50231 -> FTS50231 (FilmyTalents). Old links keep working (the API maps CH -> FTS).
UPDATE "users" SET "code" = 'FTS' || substring("code" from 3) WHERE "code" ~ '^CH[0-9]+$';--> statement-breakpoint
UPDATE "notifications" SET "link" = regexp_replace("link", '(talent/|to=|user=)CH([0-9]{4,})', '\1FTS\2', 'g') WHERE "link" ~ 'CH[0-9]{4,}';--> statement-breakpoint
UPDATE "campaigns" SET "link" = regexp_replace("link", '(talent/|to=|user=)CH([0-9]{4,})', '\1FTS\2', 'g') WHERE "link" ~ 'CH[0-9]{4,}';
