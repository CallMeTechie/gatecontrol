package mirror

// http.handlers.gc_tls_group — reports the TLS key exchange group of the
// connection to GateControl (docs/feature-tls-guard.md, "TLS-
// Schlüsselaustausch").
//
// Caddy v2.11.9 has no placeholder for the negotiated group: the
// {http.request.tls.*} placeholders (modules/caddyhttp/replacer.go,
// getTLSReplacement) know version, cipher_suite, resumed, proto,
// proto_mutual, server_name, ech and client.*, and the access log's
// LoggableTLSConnState has no group either. Go has exposed the group as
// tls.ConnectionState.CurveID since Go 1.25 (the builder image uses Go 1.26).
//
// The handler SETS the request header X-Gc-Tls-Group to the group's name
// (e.g. "X25519MLKEM768", "X25519", "CurveP256") — replacing any copy the
// client sent — and deletes the header when the request came without TLS or
// without a key exchange (TLS 1.2 RSA, a resumption without a fresh one). It
// sits in front of the reverse_proxy to the Node app on the management and
// portal hosts; GateControl counts the value per client type in memory
// (src/services/tlsGroups.js). The header carries no address and no name.

import (
	"crypto/tls"
	"net/http"

	"github.com/caddyserver/caddy/v2"
	"github.com/caddyserver/caddy/v2/modules/caddyhttp"
)

// TLSGroupHeader is the request header the handler sets.
const TLSGroupHeader = "X-Gc-Tls-Group"

func init() {
	caddy.RegisterModule(TLSGroup{})
}

// TLSGroup writes the negotiated key exchange group into TLSGroupHeader.
type TLSGroup struct{}

// CaddyModule returns the Caddy module information.
func (TLSGroup) CaddyModule() caddy.ModuleInfo {
	return caddy.ModuleInfo{
		ID:  "http.handlers.gc_tls_group",
		New: func() caddy.Module { return new(TLSGroup) },
	}
}

// tlsGroupName is the group's name, or "" without TLS or without a key
// exchange (CurveID 0).
func tlsGroupName(cs *tls.ConnectionState) string {
	if cs == nil || cs.CurveID == 0 {
		return ""
	}
	return cs.CurveID.String()
}

// ServeHTTP sets (or deletes) the header and passes the request on.
func (TLSGroup) ServeHTTP(w http.ResponseWriter, r *http.Request, next caddyhttp.Handler) error {
	if name := tlsGroupName(r.TLS); name != "" {
		r.Header.Set(TLSGroupHeader, name)
	} else {
		r.Header.Del(TLSGroupHeader)
	}
	return next.ServeHTTP(w, r)
}

// Interface guard
var _ caddyhttp.MiddlewareHandler = (*TLSGroup)(nil)
