package main

import (
	"os"
	"path/filepath"
	"testing"

	"github.com/multica-ai/multica/server/internal/migrations"
)

// TestPrivateVersionAliasesTargetExistingMigrations keeps the alias map honest:
// a renamed private migration must still exist under its current version, and
// the alias itself must name a version this tree no longer ships.
func TestPrivateVersionAliasesTargetExistingMigrations(t *testing.T) {
	t.Helper()

	upFiles, err := migrations.Files("up")
	if err != nil {
		t.Fatalf("list migrations: %v", err)
	}
	current := make(map[string]bool, len(upFiles))
	for _, file := range upFiles {
		current[migrations.ExtractVersion(file)] = true
	}

	dir, err := migrations.ResolveDir()
	if err != nil {
		t.Fatalf("resolve migrations dir: %v", err)
	}

	for version, aliases := range privateVersionAliases {
		if !current[version] {
			t.Errorf("alias target %q is not a migration in this tree", version)
		}
		if len(aliases) == 0 {
			t.Errorf("alias target %q has no previous versions", version)
		}
		for _, alias := range aliases {
			if alias == version {
				t.Errorf("alias target %q aliases itself", version)
			}
			if _, err := os.Stat(filepath.Join(dir, alias+".up.sql")); err == nil {
				t.Errorf("alias %q for %q still exists as a migration file; the rename is incomplete", alias, version)
			}
		}
	}
}
