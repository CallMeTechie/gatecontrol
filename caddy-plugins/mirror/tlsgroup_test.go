package mirror

import (
	"crypto/tls"
	"io"
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/caddyserver/caddy/v2/modules/caddyhttp"
)

// runTLSGroup passes r through the handler and returns the header value the
// next handler saw ("" and false when the header was absent).
func runTLSGroup(t *testing.T, r *http.Request) (string, bool) {
	t.Helper()
	var got []string
	next := caddyhttp.HandlerFunc(func(w http.ResponseWriter, r *http.Request) error {
		got = r.Header.Values(TLSGroupHeader)
		return nil
	})
	if err := (TLSGroup{}).ServeHTTP(httptest.NewRecorder(), r, next); err != nil {
		t.Fatalf("ServeHTTP: %v", err)
	}
	if len(got) > 1 {
		t.Fatalf("header must be single-valued, got %q", got)
	}
	if len(got) == 0 {
		return "", false
	}
	return got[0], true
}

func TestTLSGroupSetsHybridPQGroup(t *testing.T) {
	r := httptest.NewRequest("GET", "https://example.test/api/v1/client/ping", nil)
	r.TLS = &tls.ConnectionState{Version: tls.VersionTLS13, CurveID: tls.X25519MLKEM768}
	if v, ok := runTLSGroup(t, r); !ok || v != "X25519MLKEM768" {
		t.Fatalf("want X25519MLKEM768, got %q (present=%v)", v, ok)
	}
}

func TestTLSGroupReplacesClientCopy(t *testing.T) {
	r := httptest.NewRequest("GET", "https://example.test/", nil)
	r.Header.Add(TLSGroupHeader, "X25519MLKEM768")
	r.Header.Add(TLSGroupHeader, "forged")
	r.TLS = &tls.ConnectionState{Version: tls.VersionTLS13, CurveID: tls.X25519}
	if v, ok := runTLSGroup(t, r); !ok || v != "X25519" {
		t.Fatalf("want X25519, got %q (present=%v)", v, ok)
	}
}

func TestTLSGroupDeletesWithoutKeyExchange(t *testing.T) {
	// plain HTTP
	r := httptest.NewRequest("GET", "http://example.test/", nil)
	r.TLS = nil
	r.Header.Set(TLSGroupHeader, "X25519MLKEM768")
	if v, ok := runTLSGroup(t, r); ok {
		t.Fatalf("plain HTTP: header must be removed, got %q", v)
	}
	// TLS without a key exchange group (CurveID 0)
	r = httptest.NewRequest("GET", "https://example.test/", nil)
	r.TLS = &tls.ConnectionState{Version: tls.VersionTLS12}
	r.Header.Set(TLSGroupHeader, "X25519MLKEM768")
	if v, ok := runTLSGroup(t, r); ok {
		t.Fatalf("no group: header must be removed, got %q", v)
	}
}

func TestTLSGroupClassicCurveName(t *testing.T) {
	r := httptest.NewRequest("GET", "https://example.test/", nil)
	r.TLS = &tls.ConnectionState{Version: tls.VersionTLS13, CurveID: tls.CurveP256}
	if v, _ := runTLSGroup(t, r); v != "CurveP256" {
		t.Fatalf("want CurveP256, got %q", v)
	}
}

func TestTLSGroupModuleID(t *testing.T) {
	if id := (TLSGroup{}).CaddyModule().ID; id != "http.handlers.gc_tls_group" {
		t.Fatalf("module id %q", id)
	}
}

// A real handshake: the server's ConnectionState carries the group the
// client offered first (Go's default prefers the hybrid X25519MLKEM768; a
// client limited to X25519 gets X25519).
func TestTLSGroupRealHandshake(t *testing.T) {
	srv := httptest.NewUnstartedServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		next := caddyhttp.HandlerFunc(func(w http.ResponseWriter, r *http.Request) error {
			_, err := w.Write([]byte(r.Header.Get(TLSGroupHeader)))
			return err
		})
		if err := (TLSGroup{}).ServeHTTP(w, r, next); err != nil {
			t.Errorf("ServeHTTP: %v", err)
		}
	}))
	srv.StartTLS()
	defer srv.Close()

	for _, tc := range []struct {
		curves []tls.CurveID
		want   string
	}{
		{nil, "X25519MLKEM768"},
		{[]tls.CurveID{tls.X25519}, "X25519"},
	} {
		tr := srv.Client().Transport.(*http.Transport).Clone()
		tr.TLSClientConfig.CurvePreferences = tc.curves
		resp, err := (&http.Client{Transport: tr}).Get(srv.URL)
		if err != nil {
			t.Fatalf("GET: %v", err)
		}
		body, err := io.ReadAll(resp.Body)
		resp.Body.Close()
		if err != nil {
			t.Fatalf("read: %v", err)
		}
		if got := string(body); got != tc.want {
			t.Fatalf("curves %v: want %q, got %q", tc.curves, tc.want, got)
		}
	}
}
