-- Rename the default admin login from the old Casting Hub address to FilmyTalents (password unchanged).
UPDATE "admins" SET "email" = 'admin@filmytalents.com'
WHERE "email" = 'admin@castinghub.in'
  AND NOT EXISTS (SELECT 1 FROM "admins" WHERE "email" = 'admin@filmytalents.com');
