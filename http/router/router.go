package router

import (
	"context"
	"errors"
	"net/http"

	"github.com/gorilla/mux"
	"github.com/srimaln91/etcd-adminer/config"
	"github.com/srimaln91/etcd-adminer/etcd"
	"github.com/srimaln91/etcd-adminer/http/handlers"
	"github.com/srimaln91/etcd-adminer/http/middlewares"
	"github.com/srimaln91/etcd-adminer/http/routes"
	"github.com/srimaln91/etcd-adminer/internal/audit"
	"github.com/srimaln91/etcd-adminer/internal/browsersession"
	"github.com/srimaln91/etcd-adminer/log"
)

func NewRouter(logger log.Logger, backendProvider *etcd.BackEndProvider, stores ...*audit.Store) (http.Handler, error) {

	publicOrigin := ""
	readOnly := false
	allowInsecureSessions := false
	if config.AppConfig != nil {
		publicOrigin = config.AppConfig.HTTP.PublicOrigin
		readOnly = config.AppConfig.HTTP.ReadOnly
		allowInsecureSessions = config.AppConfig.HTTP.AllowInsecureSessions
	}
	sessions := browsersession.New(publicOrigin, browsersession.Options{AllowInsecureHTTP: allowInsecureSessions})
	if allowInsecureSessions && logger != nil {
		logger.Warn(context.Background(), "HTTP remembered sessions explicitly enabled; session cookies can be intercepted on unencrypted connections")
	}
	var auditStore *audit.Store
	if len(stores) > 0 {
		auditStore = stores[0]
	}
	if config.AppConfig != nil && config.AppConfig.Audit.Enabled && auditStore == nil {
		return nil, errors.New("enabled audit store was not initialized")
	}
	requestHandler, err := handlers.NewHTTPHandlerWithAudit(logger, sessions, auditStore)
	if err != nil {
		return nil, err
	}

	validator := middlewares.NewRequestValidateMiddleware(backendProvider, sessions)

	r := mux.NewRouter()
	r.Use(middlewares.SameOrigin(publicOrigin))
	r.Use(middlewares.ReadOnly(readOnly))

	routes.Register(r, requestHandler, validator.ValidateRequest)

	spa := spaHandler{staticPath: "static", indexPath: "index.html"}
	r.PathPrefix("/").Handler(spa)

	return r, nil
}
