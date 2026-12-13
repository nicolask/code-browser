package httpserver

import (
	"net"
	"net/http"
	"strings"
)

// HostGuard answers 403 to every request whose Host header is not in the
// allowlist. The server has no authentication, so without this check a web
// page could reach it through DNS rebinding and read the whole root.
func HostGuard(allowed []string, next http.Handler) http.Handler {
	set := make(map[string]bool, len(allowed))
	for _, host := range allowed {
		set[normalizeHost(host)] = true
	}
	return http.HandlerFunc(func(response http.ResponseWriter, request *http.Request) {
		host := request.Host
		if name, _, err := net.SplitHostPort(host); err == nil {
			host = name
		}
		if host == "" || !set[normalizeHost(host)] {
			http.Error(response, "Forbidden host", http.StatusForbidden)
			return
		}
		next.ServeHTTP(response, request)
	})
}

func normalizeHost(host string) string {
	return strings.ToLower(strings.TrimSuffix(strings.Trim(host, "[]"), "."))
}
