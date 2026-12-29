package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"os/signal"
	"strings"
	"syscall"
	"time"
)

func writeJSON(w http.ResponseWriter, status int, payload any) {
	data, err := json.Marshal(payload)
	if err != nil {
		data = []byte(`{"error":true,"code":"PLUGIN_LOAD_FAILED","message":"JSON encoding error"}`)
		status = http.StatusInternalServerError
	}
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(status)
	_, _ = w.Write(data)
}

func writePluginError(w http.ResponseWriter, err error) {
	var pErr *PluginHTTPError
	if errors.As(err, &pErr) {
		writeJSON(w, pErr.Status, pErr.ToEnvelope())
		return
	}
	writeJSON(w, http.StatusInternalServerError, map[string]any{
		"error":   true,
		"code":    "PLUGIN_LOAD_FAILED",
		"message": "Internal server error",
	})
}

func readBoundedBody(w http.ResponseWriter, r *http.Request, maxBytes int64) ([]byte, error) {
	if r.ContentLength > maxBytes {
		return nil, newPluginError(http.StatusRequestEntityTooLarge, "ARCHIVE_TOO_LARGE", fmt.Sprintf("Payload exceeds %d byte limit", maxBytes))
	}
	limited := http.MaxBytesReader(w, r.Body, maxBytes)
	data, err := io.ReadAll(limited)
	if err != nil {
		var maxErr *http.MaxBytesError
		if errors.As(err, &maxErr) {
			return nil, newPluginError(http.StatusRequestEntityTooLarge, "ARCHIVE_TOO_LARGE", fmt.Sprintf("Payload exceeds %d byte limit", maxBytes))
		}
		return nil, newPluginError(http.StatusBadRequest, "INVALID_ARCHIVE", "Failed reading request body")
	}
	return data, nil
}

// NewServerMux constructs the HTTP handler for templates/go with /mcp, /admin/plugins/*, and /p/:pluginId/* dispatch.
func NewServerMux(pm *PluginManager) http.Handler {
	mcpServer := NewMCPServer(pm, MCPServerOptions{Runtime: "go-1.27", Tier: "stdlib"})
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		pathname := r.URL.Path
		method := strings.ToUpper(r.Method)

		if pathname == "/health" && (method == http.MethodGet || method == http.MethodHead) {
			writeJSON(w, http.StatusOK, map[string]string{
				"status":  "healthy",
				"runtime": "go-1.27",
			})
			return
		}

		if pathname == "/" && (method == http.MethodGet || method == http.MethodHead) {
			writeJSON(w, http.StatusOK, map[string]string{
				"service":   "servant",
				"runtime":   "go-1.27",
				"status":    "ok",
				"timestamp": time.Now().UTC().Format(time.RFC3339Nano),
			})
			return
		}

		if pathname == "/mcp" {
			var rawBody []byte
			if method == http.MethodPost {
				var err error
				rawBody, err = readBoundedBody(w, r, MaxMCPBodyBytes)
				if err != nil {
					for hk, hv := range mcpBaseHeaders(nil) {
						w.Header().Set(hk, hv)
					}
					var pErr *PluginHTTPError
					if errors.As(err, &pErr) && pErr.Status == http.StatusRequestEntityTooLarge {
						w.WriteHeader(http.StatusRequestEntityTooLarge)
						_ = json.NewEncoder(w).Encode(mcpJSONRPCError(nil, -32600, fmt.Sprintf("Payload exceeds %d byte limit", MaxMCPBodyBytes), "PAYLOAD_TOO_LARGE"))
						return
					}
					w.WriteHeader(http.StatusBadRequest)
					_ = json.NewEncoder(w).Encode(mcpJSONRPCError(nil, -32700, "Failed reading request body", "PARSE_ERROR"))
					return
				}
			}
			headers := make(map[string]string, len(r.Header))
			for k, vals := range r.Header {
				if len(vals) > 0 {
					headers[strings.ToLower(k)] = strings.Join(vals, ", ")
				}
			}
			resp := mcpServer.HandleRequest(r.Context(), method, headers, rawBody)
			for hk, hv := range resp.Headers {
				w.Header().Set(hk, hv)
			}
			w.WriteHeader(resp.Status)
			if resp.Body != nil {
				_ = json.NewEncoder(w).Encode(resp.Body)
			}
			return
		}

		if pathname == "/admin/plugins" || strings.HasPrefix(pathname, "/admin/plugins/") {
			if err := pm.Authorize(r.Header.Get("Authorization")); err != nil {
				writePluginError(w, err)
				return
			}

			if pathname == "/admin/plugins" && method == http.MethodGet {
				writeJSON(w, http.StatusOK, pm.ListPlugins())
				return
			}

			if pathname == "/admin/plugins/upload" && method == http.MethodPost {
				rawBody, err := readBoundedBody(w, r, MaxUploadBodyBytes)
				if err != nil {
					writePluginError(w, err)
					return
				}
				res, err := pm.UploadPlugin(r.Header.Get("Content-Type"), rawBody)
				if err != nil {
					writePluginError(w, err)
					return
				}
				writeJSON(w, http.StatusCreated, res)
				return
			}

			rest := strings.TrimPrefix(pathname, "/admin/plugins/")
			parts := strings.Split(rest, "/")

			if len(parts) == 2 && parts[1] == "activate" && method == http.MethodPost {
				pluginID, decErr := url.PathUnescape(parts[0])
				if decErr != nil {
					writePluginError(w, newPluginError(http.StatusBadRequest, "INVALID_ARCHIVE", "Malformed plugin id"))
					return
				}
				rawBody, err := readBoundedBody(w, r, 64*1024)
				if err != nil {
					writePluginError(w, err)
					return
				}
				var body struct {
					Version string `json:"version"`
				}
				if len(strings.TrimSpace(string(rawBody))) > 0 {
					if err := json.Unmarshal(rawBody, &body); err != nil {
						writePluginError(w, newPluginError(http.StatusBadRequest, "INVALID_MANIFEST", "Request body contains invalid JSON"))
						return
					}
				}
				res, err := pm.ActivatePlugin(r.Context(), pluginID, body.Version)
				if err != nil {
					writePluginError(w, err)
					return
				}
				writeJSON(w, http.StatusOK, res)
				return
			}

			if len(parts) == 2 && parts[1] == "deactivate" && method == http.MethodPost {
				pluginID, decErr := url.PathUnescape(parts[0])
				if decErr != nil {
					writePluginError(w, newPluginError(http.StatusBadRequest, "INVALID_ARCHIVE", "Malformed plugin id"))
					return
				}
				res, err := pm.DeactivatePlugin(r.Context(), pluginID)
				if err != nil {
					writePluginError(w, err)
					return
				}
				writeJSON(w, http.StatusOK, res)
				return
			}

			if len(parts) == 1 && parts[0] != "" && method == http.MethodDelete {
				pluginID, decErr := url.PathUnescape(parts[0])
				if decErr != nil {
					writePluginError(w, newPluginError(http.StatusBadRequest, "INVALID_ARCHIVE", "Malformed plugin id"))
					return
				}
				res, err := pm.UninstallPlugin(r.Context(), pluginID)
				if err != nil {
					writePluginError(w, err)
					return
				}
				writeJSON(w, http.StatusOK, res)
				return
			}

			writeJSON(w, http.StatusNotFound, map[string]any{
				"error":   true,
				"code":    "ROUTE_NOT_FOUND",
				"message": fmt.Sprintf("Unknown admin route: %s %s", method, pathname),
			})
			return
		}

		if strings.HasPrefix(pathname, "/p/") {
			rest := strings.TrimPrefix(pathname, "/p/")
			var rawPluginID, subpath string
			if idx := strings.IndexByte(rest, '/'); idx == -1 {
				rawPluginID = rest
				subpath = "/"
			} else {
				rawPluginID = rest[:idx]
				subpath = rest[idx:]
				if subpath == "" {
					subpath = "/"
				}
			}

			pluginID, decErr := url.PathUnescape(rawPluginID)
			if decErr != nil {
				writePluginError(w, newPluginError(http.StatusBadRequest, "INVALID_ARCHIVE", "Malformed plugin id"))
				return
			}

			var parsedBody any
			if method != http.MethodGet && method != http.MethodHead {
				rawBody, err := readBoundedBody(w, r, MaxDispatchBodyBytes)
				if err != nil {
					writePluginError(w, err)
					return
				}
				if len(rawBody) > 0 {
					ct := strings.ToLower(r.Header.Get("Content-Type"))
					if strings.Contains(ct, "application/json") {
						if err := json.Unmarshal(rawBody, &parsedBody); err != nil {
							writePluginError(w, newPluginError(http.StatusBadRequest, "INVALID_MANIFEST", "Request body contains invalid JSON"))
							return
						}
					} else {
						parsedBody = string(rawBody)
					}
				}
			}

			query := make(map[string]string)
			for k, vals := range r.URL.Query() {
				if len(vals) > 0 {
					query[k] = vals[0]
				}
			}

			headers := make(map[string]string, len(r.Header))
			for k, vals := range r.Header {
				if len(vals) > 0 {
					headers[strings.ToLower(k)] = strings.Join(vals, ", ")
				}
			}

			delete(headers, "x-servant-mcp-role")
			delete(headers, "x-servant-confirm")

			res, err := pm.Dispatch(r.Context(), pluginID, DispatchRequest{
				Method:  method,
				Path:    subpath,
				Query:   query,
				Headers: headers,
				Body:    parsedBody,
			})
			if err != nil {
				writePluginError(w, err)
				return
			}

			hasContentType := false
			for hk, hv := range res.Headers {
				if strings.EqualFold(hk, "content-type") {
					hasContentType = true
				}
				w.Header().Set(hk, hv)
			}

			if res.Body == nil {
				w.WriteHeader(res.Status)
				return
			}
			if strBody, ok := res.Body.(string); ok {
				if !hasContentType {
					w.Header().Set("Content-Type", "text/plain; charset=utf-8")
				}
				w.WriteHeader(res.Status)
				_, _ = w.Write([]byte(strBody))
				return
			}

			jsonBytes, err := json.Marshal(res.Body)
			if err != nil {
				writePluginError(w, newPluginError(http.StatusInternalServerError, "PLUGIN_LOAD_FAILED", "Failed encoding plugin response"))
				return
			}
			if !hasContentType {
				w.Header().Set("Content-Type", "application/json; charset=utf-8")
			}
			w.WriteHeader(res.Status)
			_, _ = w.Write(jsonBytes)
			return
		}

		writeJSON(w, http.StatusNotFound, map[string]any{
			"error":   true,
			"code":    "ROUTE_NOT_FOUND",
			"message": "Not found",
		})
	})
}

func main() {
	port := os.Getenv("PORT")
	if port == "" {
		port = "3000"
	}

	pm := NewPluginManager(ManagerOptions{})
	_ = pm.Init(context.Background())

	srv := &http.Server{
		Addr:              "0.0.0.0:" + port,
		Handler:           NewServerMux(pm),
		ReadHeaderTimeout: 10 * time.Second,
	}

	stopCh := make(chan os.Signal, 1)
	signal.Notify(stopCh, syscall.SIGTERM, syscall.SIGINT)

	go func() {
		<-stopCh
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		_ = srv.Shutdown(ctx)
		pm.Shutdown(ctx)
	}()

	if err := srv.ListenAndServe(); err != nil && !errors.Is(err, http.ErrServerClosed) {
		os.Exit(1)
	}
}
