package repository

import (
	"context"
	"path/filepath"
	"testing"
)

func TestImageAccountAvailable(t *testing.T) {
	repo, err := Open("sqlite:///" + filepath.Join(t.TempDir(), "test.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer repo.Close()
	ctx := context.Background()
	email := "a@example.com"
	account := Account{AccessToken: "token", Email: &email, AccountID: "acc", Type: "free", Status: "正常", Quota: 5, CreatedAt: "2026-11-22T00:00:00Z"}
	if _, _, err := repo.SaveAccounts(ctx, []Account{account}); err != nil {
		t.Fatal(err)
	}

	for _, test := range []struct {
		name      string
		routes    []string
		plans     []string
		attempted map[string]bool
		want      bool
	}{
		{"available", []string{"web"}, nil, nil, true},
		{"attempted", []string{"web"}, nil, map[string]bool{email: true}, false},
		{"codex route needs codex account", []string{"codex"}, nil, nil, false},
		{"plan mismatch", []string{"web"}, []string{"plus"}, nil, false},
	} {
		available, err := repo.ImageAccountAvailable(ctx, test.routes, test.plans, test.attempted)
		if err != nil {
			t.Fatalf("%s: %v", test.name, err)
		}
		if available != test.want {
			t.Errorf("%s: available = %v, want %v", test.name, available, test.want)
		}
	}

	if _, err := repo.UpdateAccount(ctx, email, map[string]any{"quota": 0}); err != nil {
		t.Fatal(err)
	}
	if available, err := repo.ImageAccountAvailable(ctx, []string{"web"}, nil, nil); err != nil || available {
		t.Fatalf("quota exhausted: available = %v, err = %v", available, err)
	}
}

// 额度只有 1 张的账号不该同时接 3 张图：第一张吃掉额度后，另外两张只会干等上游拒绝。
func TestAcquireImageAccountRespectsRemainingQuota(t *testing.T) {
	repo, err := Open("sqlite:///" + filepath.Join(t.TempDir(), "test.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer repo.Close()
	ctx := context.Background()
	email := "a@example.com"
	account := Account{AccessToken: "token", Email: &email, AccountID: "acc", Type: "free", Status: "正常", Quota: 1, CreatedAt: "2026-11-22T00:00:00Z"}
	if _, _, err := repo.SaveAccounts(ctx, []Account{account}); err != nil {
		t.Fatal(err)
	}
	if _, acquired, err := repo.AcquireImageAccount(ctx, []string{"web"}, nil, 3, map[string]bool{}); err != nil || !acquired {
		t.Fatalf("first acquire: acquired = %v, err = %v", acquired, err)
	}
	if _, acquired, err := repo.AcquireImageAccount(ctx, []string{"web"}, nil, 3, map[string]bool{}); err != nil || acquired {
		t.Fatalf("second acquire on exhausted-inflight account should be skipped: acquired = %v, err = %v", acquired, err)
	}
	// 额度 5 张时同一账号仍可并发接满 3 张。
	if _, err := repo.UpdateAccount(ctx, email, map[string]any{"quota": 5}); err != nil {
		t.Fatal(err)
	}
	if _, acquired, err := repo.AcquireImageAccount(ctx, []string{"web"}, nil, 3, map[string]bool{}); err != nil || !acquired {
		t.Fatalf("acquire with spare quota: acquired = %v, err = %v", acquired, err)
	}
}
