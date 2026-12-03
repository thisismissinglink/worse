# Migrations

`0001_accounts.sql` is the D1 (SQLite) schema for the account catalog.

The Postgres `session_versions` table is created by `POST /admin/migrate` or
by running the SQL exported as `MIGRATION_SQL` in `src/sessions/sql.ts`.
