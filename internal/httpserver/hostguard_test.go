package httpserver

import (
	"net/http"
	"net/http/httptest"
	"testing"
)

func TestHostGuard(t *testing.T) {
	next := http.HandlerFunc(func(response http.ResponseWriter, _ *http.Request) {
		response.WriteHeader(http.StatusOK)
	})
	guard := HostGuard([]string{"127.0.0.1", "localhost", "::1", "devbox.tail1234.ts.net"}, next)

	cases := map[string]int{
		"127.0.0.1:8787":              http.StatusOK,
		"localhost:8787":              http.StatusOK,
		"LOCALHOST":                   http.StatusOK,
		"[::1]:8787":                  http.StatusOK,
		"devbox.tail1234.ts.net:8787": http.StatusOK,
		"localhost.:8787":             http.StatusOK,
		"evil.example:8787":           http.StatusForbidden,
		"127.0.0.1.nip.io:8787":       http.StatusForbidden,
		"":                            http.StatusForbidden,
	}
	for host, want := range cases {
		request := httptest.NewRequest(http.MethodGet, "/api/info", nil)
		request.Host = host
		recorder := httptest.NewRecorder()
		guard.ServeHTTP(recorder, request)
		if recorder.Code != want {
			t.Errorf("Host %q: status %d, want %d", host, recorder.Code, want)
		}
	}
}
