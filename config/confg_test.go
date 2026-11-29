package config

import (
	"os"
	"path/filepath"
	"testing"
)

func TestPublicOriginValidation(t *testing.T) {
	for _, tc := range []struct {
		origin string
		valid  bool
	}{
		{"https://admin.example", true}, {"http://localhost:8080", true},
		{"null", false}, {"*", false}, {"https://admin.example/", false},
		{"https://admin.example/path", false}, {"https://user:pass@admin.example", false},
		{"https://admin.example?query=value", false},
	} {
		t.Run(tc.origin, func(t *testing.T) {
			path := filepath.Join(t.TempDir(), "config.yaml")
			if err := os.WriteFile(path, []byte("http:\n  publicOrigin: \""+tc.origin+"\"\n"), 0600); err != nil {
				t.Fatal(err)
			}
			_, err := Parse(path)
			if (err == nil) != tc.valid {
				t.Fatalf("valid=%v, error=%v", tc.valid, err)
			}
		})
	}
}

func TestDefaultConfigurationHasNoStartupCredentials(t *testing.T) {
	previous := AppConfig
	t.Cleanup(func() {
		AppConfig = previous
	})
	config, err := Parse("../config.default.yaml")
	if err != nil {
		t.Fatal(err)
	}
	if len(config.ETCD) == 0 {
		t.Fatal("missing example backend")
	}
	if config.HTTP.AllowInsecureSessions {
		t.Fatal("HTTP remembered sessions must be disabled by default")
	}
	for _, backend := range config.ETCD {
		if backend.SuperAdmin != (AdminCredentials{}) {
			t.Fatal("example must not contain startup credentials")
		}
	}
}

func TestInsecureSessionsRequireExplicitOrigin(t *testing.T) {
	previous := AppConfig
	t.Cleanup(func() {
		AppConfig = previous
	})
	for _, tc := range []struct {
		origin string
		valid  bool
	}{
		{"", false}, {"http://admin.internal:8080", true}, {"https://admin.internal", true},
	} {
		path := filepath.Join(t.TempDir(), "config.yaml")
		data := "http:\n  allowInsecureSessions: true\n  publicOrigin: \"" + tc.origin + "\"\n"
		if err := os.WriteFile(path, []byte(data), 0600); err != nil {
			t.Fatal(err)
		}
		cfg, err := Parse(path)
		if (err == nil) != tc.valid {
			t.Fatalf("origin %q: %v", tc.origin, err)
		}
		if err == nil && !cfg.HTTP.AllowInsecureSessions {
			t.Fatal("opt-in setting not parsed")
		}
	}
}

func TestAuditConfigurationRequiresPersistentPathAndBoundedSize(t *testing.T) {
	previous := AppConfig
	t.Cleanup(func() {
		AppConfig = previous
	})
	for _, tc := range []struct {
		yaml  string
		valid bool
	}{
		{"audit:\n  enabled: true\n", false},
		{"audit:\n  enabled: true\n  path: ':memory:'\n", false},
		{"audit:\n  enabled: true\n  path: audit/audit.sqlite\n  maxSizeMiB: 8\n", false},
		{"audit:\n  enabled: true\n  path: audit/audit.sqlite\n  maxSizeMiB: 256\n", true},
	} {
		directory := t.TempDir()
		path := filepath.Join(directory, "config.yaml")
		if err := os.WriteFile(path, []byte(tc.yaml), 0600); err != nil {
			t.Fatal(err)
		}
		cfg, err := Parse(path)
		if (err == nil) != tc.valid {
			t.Fatalf("audit configuration: %v", err)
		}
		if err == nil && cfg.Audit.Path != filepath.Join(directory, "audit/audit.sqlite") {
			t.Fatal("audit path not resolved relative to configuration")
		}
	}
}

func TestTLSPathsAreRelativeToConfiguration(t *testing.T) {
	directory := t.TempDir()
	path := filepath.Join(directory, "config.yaml")
	data := "etcd:\n- name: secure\n  endpoints: [https://localhost:2379]\n  superadmin:\n    passwordFile: secrets/password\n  tls:\n    enabled: true\n    caFile: certs/ca.pem\n    certFile: certs/client.pem\n    keyFile: certs/client-key.pem\n"
	if err := os.WriteFile(path, []byte(data), 0600); err != nil {
		t.Fatal(err)
	}
	config, err := Parse(path)
	if err != nil {
		t.Fatal(err)
	}
	if got := config.ETCD[0].TLS.CAFile; got != filepath.Join(directory, "certs/ca.pem") {
		t.Fatalf("CA path = %q", got)
	}
	if got := config.ETCD[0].SuperAdmin.PasswordFile; got != filepath.Join(directory, "secrets/password") {
		t.Fatalf("password path = %q", got)
	}
}

func TestRejectUnknownTLSOptionsAndMultipleDocuments(t *testing.T) {
	for _, data := range []string{
		"etcd:\n- tls:\n    insecureSkipVerify: true\n",
		"http:\n  port: 8080\n---\nhttp:\n  port: 9090\n",
	} {
		path := filepath.Join(t.TempDir(), "config.yaml")
		if err := os.WriteFile(path, []byte(data), 0600); err != nil {
			t.Fatal(err)
		}
		if _, err := Parse(path); err == nil {
			t.Fatal("accepted an ambiguous or insecure configuration")
		}
	}
}
