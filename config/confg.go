package config

import (
	"bytes"
	"errors"
	"io"
	"net/url"
	"os"
	"path/filepath"

	"github.com/srimaln91/etcd-adminer/etcd"
	"github.com/srimaln91/etcd-adminer/log"
	yaml "gopkg.in/yaml.v3"
)

type Config struct {
	HTTP struct {
		Port                  int    `yaml:"port"`
		PublicOrigin          string `yaml:"publicOrigin"`
		ReadOnly              bool   `yaml:"readOnly"`
		AllowInsecureSessions bool   `yaml:"allowInsecureSessions"`
	} `yaml:"http"`
	Logger struct {
		Level log.Level `yaml:"level"`
	} `yaml:"logger"`
	Audit struct {
		Enabled    bool   `yaml:"enabled"`
		Path       string `yaml:"path"`
		MaxSizeMiB int    `yaml:"maxSizeMiB"`
	} `yaml:"audit"`
	ETCD []struct {
		Name           string
		Endpoints      []string        `yaml:"endpoints"`
		TLS            etcd.TLSOptions `yaml:"tls"`
		ProtectedUsers []string        `yaml:"protectedUsers"`
		// Deprecated: accepted for migration only. Password sources are ignored;
		// the old username is treated as an additional protected account.
		SuperAdmin AdminCredentials `yaml:"superadmin"`
	} `yaml:"etcd"`
}

var AppConfig *Config

func Parse(path string) (*Config, error) {
	file, err := os.ReadFile(path)
	if err != nil {
		return nil, err
	}

	config := new(Config)
	decoder := yaml.NewDecoder(bytes.NewReader(file))
	decoder.KnownFields(true)
	err = decoder.Decode(config)
	if err != nil {
		return nil, err
	}
	var extra interface{}
	if err := decoder.Decode(&extra); err != io.EOF {
		return nil, errors.New("configuration must contain exactly one YAML document")
	}
	if config.HTTP.PublicOrigin != "" {
		origin, err := url.Parse(config.HTTP.PublicOrigin)
		if err != nil || (origin.Scheme != "http" && origin.Scheme != "https") || origin.Host == "" || origin.User != nil || origin.Path != "" || origin.RawQuery != "" || origin.Fragment != "" {
			return nil, errors.New("http.publicOrigin must be an http(s) origin without a path, credentials, query, or fragment")
		}
	}
	if config.HTTP.AllowInsecureSessions && config.HTTP.PublicOrigin == "" {
		return nil, errors.New("http.allowInsecureSessions requires an explicit http.publicOrigin")
	}
	resolvePath := func(value string) string {
		if value == "" || filepath.IsAbs(value) {
			return value
		}
		return filepath.Join(filepath.Dir(path), value)
	}
	if config.Audit.MaxSizeMiB == 0 {
		config.Audit.MaxSizeMiB = 256
	}
	if config.Audit.MaxSizeMiB < 16 || config.Audit.MaxSizeMiB > 16384 {
		return nil, errors.New("audit.maxSizeMiB must be between 16 and 16384")
	}
	if config.Audit.Enabled && (config.Audit.Path == "" || config.Audit.Path == ":memory:") {
		return nil, errors.New("enabled audit requires a persistent audit.path")
	}
	config.Audit.Path = resolvePath(config.Audit.Path)
	for index := range config.ETCD {
		tls := &config.ETCD[index].TLS
		tls.CAFile = resolvePath(tls.CAFile)
		tls.CertFile = resolvePath(tls.CertFile)
		tls.KeyFile = resolvePath(tls.KeyFile)
		config.ETCD[index].SuperAdmin.PasswordFile = resolvePath(config.ETCD[index].SuperAdmin.PasswordFile)
	}

	AppConfig = config
	return config, nil
}
