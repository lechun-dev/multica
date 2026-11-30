-- The private project membership overlay predates the upstream project_member
-- table. sqlc singularizes both names to the same Go model, so the private
-- table gets a distinct name; its data, constraints and indexes move with it.
ALTER TABLE IF EXISTS project_members RENAME TO project_access_members;
