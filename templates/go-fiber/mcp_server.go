package main

import (
	"bytes"
	"context"
	"crypto/subtle"
	"encoding/json"
	"errors"
	"fmt"
	"net/url"
	"os"
	"regexp"
	"strings"
	"time"
)

const (
	MCPProtocolRevision = "2026-07-28"
	MCPServerVersion    = "2.4.0"
	MaxMCPBodyBytes     = 1024 * 1024 // 1 MiB
)

var (
	mcpStartedAt       = time.Now()
	mcpRouteParamRe    = regexp.MustCompile(`:([a-zA-Z0-9_]+)`)
	mcpNonAlnumRe      = regexp.MustCompile(`[^a-z0-9]+`)
	mcpAllowedMethods  = []string{"GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"}
	mcpAllowedMethodMp = map[string]bool{
		"GET": true, "POST": true, "PUT": true, "PATCH": true,
		"DELETE": true, "HEAD": true, "OPTIONS": true,
	}
	mcpStrippedHeaders = map[string]bool{
		"authorization":             true,
		"cookie":                    true,
		"proxy-authorization":       true,
		"x-admin-token":             true,
		"x-forwarded-authorization": true,
	}
)

// MCPResponse holds the stateless Streamable HTTP response envelope for /mcp.
type MCPResponse struct {
	Status  int
	Headers map[string]string
	Body    map[string]any // nil means empty body (e.g. 202 Accepted)
}

type MCPServerOptions struct {
	Runtime           string
	Tier              string
	GetMCPToken       func() string
	GetAllowedOrigins func() string
}

// MCPServer implements the stateless Streamable HTTP MCP 2026-07-28 server over PluginManager.
type MCPServer struct {
	pm                *PluginManager
	runtime           string
	tier              string
	getMCPToken       func() string
	getAllowedOrigins func() string
}

func NewMCPServer(pm *PluginManager, opts MCPServerOptions) *MCPServer {
	rt := opts.Runtime
	if rt == "" {
		rt = "go-1.27-fiber"
	}
	tier := opts.Tier
	if tier == "" {
		tier = "production"
	}
	getToken := opts.GetMCPToken
	if getToken == nil {
		getToken = func() string { return os.Getenv("MCP_TOKEN") }
	}
	getOrigins := opts.GetAllowedOrigins
	if getOrigins == nil {
		getOrigins = func() string { return os.Getenv("MCP_ALLOWED_ORIGINS") }
	}
	return &MCPServer{
		pm:                pm,
		runtime:           rt,
		tier:              tier,
		getMCPToken:       getToken,
		getAllowedOrigins: getOrigins,
	}
}

func mcpBaseHeaders(extra map[string]string) map[string]string {
	out := map[string]string{
		"Content-Type":         "application/json; charset=utf-8",
		"MCP-Protocol-Version": MCPProtocolRevision,
		"Cache-Control":        "no-store",
	}
	for k, v := range extra {
		out[k] = v
	}
	return out
}

func mcpJSONRPCError(id any, code int, message, errorCode string) map[string]any {
	errObj := map[string]any{
		"code":    code,
		"message": message,
	}
	if errorCode != "" {
		errObj["data"] = map[string]any{"code": errorCode}
	}
	return map[string]any{
		"jsonrpc": "2.0",
		"id":      id,
		"error":   errObj,
	}
}

func mcpJSONRPCResult(id any, result any) map[string]any {
	return map[string]any{
		"jsonrpc": "2.0",
		"id":      id,
		"result":  result,
	}
}

func mcpToolResult(data any, isError bool) map[string]any {
	encoded, err := json.Marshal(data)
	if err != nil {
		encoded = []byte("{}")
	}
	return map[string]any{
		"content": []map[string]any{
			{
				"type": "text",
				"text": string(encoded),
			},
		},
		"structuredContent": data,
		"isError":           isError,
	}
}

func mcpConstantTimeEqual(expected, provided string) bool {
	if expected == "" || provided == "" {
		return false
	}
	return subtle.ConstantTimeCompare([]byte(expected), []byte(provided)) == 1
}

func mcpGetHeader(headers map[string]string, name string) string {
	target := strings.ToLower(name)
	for k, v := range headers {
		if strings.ToLower(k) == target {
			return v
		}
	}
	return ""
}

func mcpSanitizeHeaders(headers map[string]string) map[string]string {
	clean := make(map[string]string, len(headers))
	for k, v := range headers {
		lower := strings.ToLower(strings.TrimSpace(k))
		if lower == "" || mcpStrippedHeaders[lower] {
			continue
		}
		clean[lower] = v
	}
	return clean
}

func mcpNormalizeOrigin(raw string) string {
	trimmed := strings.TrimSpace(raw)
	return strings.TrimSuffix(trimmed, "/")
}

func mcpOriginAllowed(origin, allowlistEnv string) bool {
	norm := mcpNormalizeOrigin(origin)
	if norm == "" {
		return true
	}
	for _, part := range strings.Split(allowlistEnv, ",") {
		if mcpNormalizeOrigin(part) == norm && norm != "" {
			return true
		}
	}
	return false
}

func mcpSlugify(raw string) string {
	cleaned := strings.Trim(mcpNonAlnumRe.ReplaceAllString(strings.ToLower(raw), "_"), "_")
	if cleaned == "" {
		return "root"
	}
	return cleaned
}

func mcpBuildToolName(pluginID, routePath, method string, used map[string]bool) string {
	pluginSlug := strings.ReplaceAll(strings.ToLower(pluginID), "-", "_")
	routeSlug := mcpSlugify(routePath)
	base := "plugin_" + pluginSlug + "_" + routeSlug
	candidate := base
	if len(candidate) > 64 {
		candidate = candidate[:64]
	}
	if !used[candidate] {
		used[candidate] = true
		return candidate
	}
	suffix := "_" + strings.ToLower(method)
	if suffix == "_" {
		suffix = "_all"
	}
	maxBase := 64 - len(suffix)
	if maxBase < 1 {
		maxBase = 1
	}
	prefix := base
	if len(prefix) > maxBase {
		prefix = prefix[:maxBase]
	}
	candidate = prefix + suffix
	if !used[candidate] {
		used[candidate] = true
		return candidate
	}
	for idx := 2; ; idx++ {
		prefix = base
		if len(prefix) > 58 {
			prefix = prefix[:58]
		}
		alt := fmt.Sprintf("%s_%d", prefix, idx)
		if !used[alt] {
			used[alt] = true
			return alt
		}
	}
}

func mcpExtractPathParams(routePath string) []string {
	matches := mcpRouteParamRe.FindAllStringSubmatch(routePath, -1)
	seen := make(map[string]bool, len(matches))
	out := make([]string, 0, len(matches))
	for _, m := range matches {
		if len(m) > 1 && !seen[m[1]] {
			seen[m[1]] = true
			out = append(out, m[1])
		}
	}
	return out
}

func mcpMaterializePath(routePath string, rawParams any) string {
	params, ok := rawParams.(map[string]any)
	if !ok {
		return routePath
	}
	return mcpRouteParamRe.ReplaceAllStringFunc(routePath, func(tok string) string {
		name := strings.TrimPrefix(tok, ":")
		val, exists := params[name]
		if !exists || val == nil {
			return tok
		}
		return url.PathEscape(fmt.Sprint(val))
	})
}

func mcpNormalizeQuery(raw any) map[string]string {
	out := make(map[string]string)
	qMap, ok := raw.(map[string]any)
	if !ok {
		return out
	}
	for k, v := range qMap {
		if v != nil {
			out[k] = fmt.Sprint(v)
		}
	}
	return out
}

type mcpDynamicTool struct {
	pluginID    string
	routeMethod string
	routePath   string
	tool        map[string]any
}

func (s *MCPServer) snapshotPlugins() (int, []PluginSummary) {
	raw := s.pm.ListPlugins()
	rev := 0
	if r, ok := raw["revision"].(int); ok {
		rev = r
	}
	plugins := []PluginSummary{}
	if list, ok := raw["plugins"].([]PluginSummary); ok {
		plugins = list
	}
	return rev, plugins
}

func mcpBuildDynamicTools(plugins []PluginSummary) []mcpDynamicTool {
	used := make(map[string]bool)
	entries := make([]mcpDynamicTool, 0)
	for _, p := range plugins {
		if p.Status != "active" {
			continue
		}
		for _, r := range p.Routes {
			rm := strings.ToUpper(strings.TrimSpace(r.Method))
			if rm == "" {
				rm = "ALL"
			}
			toolName := mcpBuildToolName(p.ID, r.Path, rm, used)
			paramNames := mcpExtractPathParams(r.Path)

			props := map[string]any{
				"query": map[string]any{
					"type":                 "object",
					"additionalProperties": map[string]any{"type": "string"},
					"description":          "Optional URL query parameters.",
				},
				"body": map[string]any{
					"description": "Optional JSON or text request body.",
				},
			}
			if rm == "ALL" {
				props["method"] = map[string]any{
					"type":    "string",
					"enum":    mcpAllowedMethods,
					"default": "GET",
				}
			}
			if len(paramNames) > 0 {
				paramProps := make(map[string]any, len(paramNames))
				for _, pn := range paramNames {
					paramProps[pn] = map[string]any{"type": "string"}
				}
				props["pathParams"] = map[string]any{
					"type":                 "object",
					"properties":           paramProps,
					"required":             paramNames,
					"additionalProperties": false,
				}
			}

			entries = append(entries, mcpDynamicTool{
				pluginID:    p.ID,
				routeMethod: rm,
				routePath:   r.Path,
				tool: map[string]any{
					"name":        toolName,
					"description": fmt.Sprintf("Invoke active plugin %q route %s %s.", p.ID, rm, r.Path),
					"inputSchema": map[string]any{
						"type":                 "object",
						"properties":           props,
						"additionalProperties": false,
					},
				},
			})
		}
	}
	return entries
}

func (s *MCPServer) sanitizePluginList() map[string]any {
	rev, plugins := s.snapshotPlugins()
	dynamic := mcpBuildDynamicTools(plugins)
	toolsByPlugin := make(map[string][]string)
	for _, entry := range dynamic {
		if name, ok := entry.tool["name"].(string); ok {
			toolsByPlugin[entry.pluginID] = append(toolsByPlugin[entry.pluginID], name)
		}
	}
	out := make([]map[string]any, 0, len(plugins))
	for _, p := range plugins {
		tools := toolsByPlugin[p.ID]
		if tools == nil {
			tools = []string{}
		}
		out = append(out, map[string]any{
			"id":                p.ID,
			"name":              p.Name,
			"version":           p.Version,
			"runtime":           p.Runtime,
			"status":            p.Status,
			"routes":            p.Routes,
			"activatedAt":       p.ActivatedAt,
			"installedVersions": p.InstalledVersions,
			"mcpTools":          tools,
		})
	}
	return map[string]any{
		"revision": rev,
		"plugins":  out,
	}
}

func (s *MCPServer) buildServerInfo() map[string]any {
	rev, plugins := s.snapshotPlugins()
	activeCount := 0
	for _, p := range plugins {
		if p.Status == "active" {
			activeCount++
		}
	}
	return map[string]any{
		"service":         "servant",
		"runtime":         s.runtime,
		"tier":            s.tier,
		"protocolVersion": MCPProtocolRevision,
		"mcpVersion":      MCPServerVersion,
		"capabilities": map[string]any{
			"tools":     map[string]any{"listChanged": false},
			"resources": map[string]any{"subscribe": false, "listChanged": false},
		},
		"activePluginCount": activeCount,
		"registryRevision":  rev,
		"timestamp":         time.Now().UTC().Format(time.RFC3339Nano),
	}
}

func (s *MCPServer) buildHealthInfo() map[string]any {
	rev, plugins := s.snapshotPlugins()
	activeCount := 0
	for _, p := range plugins {
		if p.Status == "active" {
			activeCount++
		}
	}
	return map[string]any{
		"status":            "healthy",
		"runtime":           s.runtime,
		"protocolVersion":   MCPProtocolRevision,
		"uptimeSeconds":     int(time.Since(mcpStartedAt).Seconds()),
		"activePluginCount": activeCount,
		"registryRevision":  rev,
	}
}

func mcpCoreTools() []map[string]any {
	return []map[string]any{
		{
			"name":        "servant_server_info",
			"description": "Return SERVANT variant metadata, runtime identifier, tier, MCP protocol revision, and capabilities.",
			"inputSchema": map[string]any{"type": "object", "properties": map[string]any{}, "additionalProperties": false},
		},
		{
			"name":        "servant_health_check",
			"description": "Return live server health status, uptime seconds, active plugin count, and registry revision.",
			"inputSchema": map[string]any{"type": "object", "properties": map[string]any{}, "additionalProperties": false},
		},
		{
			"name":        "servant_list_plugins",
			"description": "List installed V2.2 plugins with status, version, routes, and auto-exposed MCP tool names.",
			"inputSchema": map[string]any{"type": "object", "properties": map[string]any{}, "additionalProperties": false},
		},
		{
			"name":        "servant_invoke_plugin",
			"description": "Invoke any active V2.2 plugin route through the credential-stripped dispatcher.",
			"inputSchema": map[string]any{
				"type":     "object",
				"required": []string{"pluginId", "path"},
				"properties": map[string]any{
					"pluginId": map[string]any{"type": "string", "description": "Target plugin ID."},
					"method":   map[string]any{"type": "string", "enum": mcpAllowedMethods, "default": "GET"},
					"path":     map[string]any{"type": "string", "description": "Route subpath starting with /."},
					"query":    map[string]any{"type": "object", "additionalProperties": map[string]any{"type": "string"}},
					"body":     map[string]any{"description": "Optional JSON or text body."},
				},
				"additionalProperties": false,
			},
		},
	}
}

func mcpResources() []map[string]any {
	return []map[string]any{
		{
			"uri":         "servant://server/info",
			"name":        "SERVANT Server Info",
			"description": "Read-only JSON descriptor for the running SERVANT variant and MCP protocol revision.",
			"mimeType":    "application/json",
		},
		{
			"uri":         "servant://plugins/registry",
			"name":        "SERVANT Plugin Registry",
			"description": "Read-only sanitized projection of /app/data/registry.json.",
			"mimeType":    "application/json",
		},
	}
}

// HandleRequest executes a single stateless Streamable HTTP MCP JSON-RPC 2.0 request.
func (s *MCPServer) HandleRequest(ctx context.Context, httpMethod string, headers map[string]string, rawBody []byte) MCPResponse {
	if strings.ToUpper(httpMethod) != "POST" {
		return MCPResponse{
			Status:  405,
			Headers: mcpBaseHeaders(map[string]string{"Allow": "POST"}),
			Body:    mcpJSONRPCError(nil, -32600, "Only POST is supported on /mcp (stateless Streamable HTTP)", "METHOD_NOT_ALLOWED"),
		}
	}

	configuredToken := strings.TrimSpace(s.getMCPToken())
	if configuredToken == "" {
		return MCPResponse{
			Status:  503,
			Headers: mcpBaseHeaders(nil),
			Body:    mcpJSONRPCError(nil, -32003, "MCP_TOKEN is not configured", "MCP_TOKEN_UNCONFIGURED"),
		}
	}

	authHeader := mcpGetHeader(headers, "authorization")
	if !strings.HasPrefix(authHeader, "Bearer ") {
		return MCPResponse{
			Status:  401,
			Headers: mcpBaseHeaders(nil),
			Body:    mcpJSONRPCError(nil, -32001, "Missing or invalid Bearer token", "UNAUTHORIZED"),
		}
	}
	providedToken := strings.TrimSpace(strings.TrimPrefix(authHeader, "Bearer "))
	if !mcpConstantTimeEqual(configuredToken, providedToken) {
		return MCPResponse{
			Status:  401,
			Headers: mcpBaseHeaders(nil),
			Body:    mcpJSONRPCError(nil, -32001, "Invalid Bearer token", "UNAUTHORIZED"),
		}
	}

	origin := mcpGetHeader(headers, "origin")
	if !mcpOriginAllowed(origin, s.getAllowedOrigins()) {
		return MCPResponse{
			Status:  403,
			Headers: mcpBaseHeaders(nil),
			Body:    mcpJSONRPCError(nil, -32002, "Origin is not allowed", "ORIGIN_NOT_ALLOWED"),
		}
	}

	if len(rawBody) > MaxMCPBodyBytes {
		return MCPResponse{
			Status:  413,
			Headers: mcpBaseHeaders(nil),
			Body:    mcpJSONRPCError(nil, -32600, fmt.Sprintf("Payload exceeds %d byte limit", MaxMCPBodyBytes), "PAYLOAD_TOO_LARGE"),
		}
	}

	trimmed := bytes.TrimSpace(rawBody)
	if len(trimmed) == 0 {
		return MCPResponse{
			Status:  400,
			Headers: mcpBaseHeaders(nil),
			Body:    mcpJSONRPCError(nil, -32700, "Empty JSON-RPC payload", "PARSE_ERROR"),
		}
	}

	var decoded any
	if err := json.Unmarshal(trimmed, &decoded); err != nil {
		return MCPResponse{
			Status:  400,
			Headers: mcpBaseHeaders(nil),
			Body:    mcpJSONRPCError(nil, -32700, "Invalid JSON payload", "PARSE_ERROR"),
		}
	}

	msg, ok := decoded.(map[string]any)
	if !ok {
		return MCPResponse{
			Status:  400,
			Headers: mcpBaseHeaders(nil),
			Body:    mcpJSONRPCError(nil, -32600, "Expected a single JSON-RPC 2.0 request object", "INVALID_REQUEST"),
		}
	}

	reqID, hasID := msg["id"]
	if !hasID {
		reqID = nil
	}
	jsonrpcVer, _ := msg["jsonrpc"].(string)
	rpcMethodRaw, _ := msg["method"].(string)
	rpcMethod := strings.TrimSpace(rpcMethodRaw)
	if jsonrpcVer != "2.0" || rpcMethod == "" {
		return MCPResponse{
			Status:  400,
			Headers: mcpBaseHeaders(nil),
			Body:    mcpJSONRPCError(reqID, -32600, `Request must specify jsonrpc "2.0" and string method`, "INVALID_REQUEST"),
		}
	}

	params := map[string]any{}
	if rawParams, exists := msg["params"]; exists && rawParams != nil {
		pMap, ok := rawParams.(map[string]any)
		if !ok {
			return MCPResponse{
				Status:  200,
				Headers: mcpBaseHeaders(nil),
				Body:    mcpJSONRPCError(reqID, -32602, "params must be an object", "INVALID_PARAMS"),
			}
		}
		params = pMap
	}

	mirroredMethod := strings.TrimSpace(mcpGetHeader(headers, "mcp-method"))
	if mirroredMethod != "" && mirroredMethod != rpcMethod {
		return MCPResponse{
			Status:  200,
			Headers: mcpBaseHeaders(nil),
			Body:    mcpJSONRPCError(reqID, -32602, "Mcp-Method header does not match JSON-RPC method", "INVALID_PARAMS"),
		}
	}

	mirroredName := strings.TrimSpace(mcpGetHeader(headers, "mcp-name"))
	if mirroredName != "" {
		if rpcMethod == "tools/call" {
			if name, ok := params["name"].(string); ok && name != "" && mirroredName != name {
				return MCPResponse{
					Status:  200,
					Headers: mcpBaseHeaders(nil),
					Body:    mcpJSONRPCError(reqID, -32602, "Mcp-Name header does not match tool name", "INVALID_PARAMS"),
				}
			}
		} else if rpcMethod == "resources/read" {
			if uri, ok := params["uri"].(string); ok && uri != "" && mirroredName != uri {
				return MCPResponse{
					Status:  200,
					Headers: mcpBaseHeaders(nil),
					Body:    mcpJSONRPCError(reqID, -32602, "Mcp-Name header does not match resource URI", "INVALID_PARAMS"),
				}
			}
		}
	}

	if strings.HasPrefix(rpcMethod, "notifications/") {
		if !hasID {
			return MCPResponse{
				Status:  202,
				Headers: mcpBaseHeaders(nil),
				Body:    nil,
			}
		}
		return MCPResponse{
			Status:  200,
			Headers: mcpBaseHeaders(nil),
			Body:    mcpJSONRPCResult(reqID, map[string]any{}),
		}
	}

	switch rpcMethod {
	case "initialize":
		return MCPResponse{
			Status:  200,
			Headers: mcpBaseHeaders(nil),
			Body: mcpJSONRPCResult(reqID, map[string]any{
				"protocolVersion": MCPProtocolRevision,
				"capabilities": map[string]any{
					"tools":     map[string]any{"listChanged": false},
					"resources": map[string]any{"subscribe": false, "listChanged": false},
				},
				"serverInfo": map[string]any{
					"name":    "servant-" + s.runtime,
					"version": MCPServerVersion,
				},
			}),
		}

	case "ping":
		return MCPResponse{
			Status:  200,
			Headers: mcpBaseHeaders(nil),
			Body:    mcpJSONRPCResult(reqID, map[string]any{}),
		}

	case "tools/list":
		_, plugins := s.snapshotPlugins()
		tools := mcpCoreTools()
		for _, entry := range mcpBuildDynamicTools(plugins) {
			tools = append(tools, entry.tool)
		}
		return MCPResponse{
			Status:  200,
			Headers: mcpBaseHeaders(nil),
			Body:    mcpJSONRPCResult(reqID, map[string]any{"tools": tools}),
		}

	case "resources/list":
		return MCPResponse{
			Status:  200,
			Headers: mcpBaseHeaders(nil),
			Body:    mcpJSONRPCResult(reqID, map[string]any{"resources": mcpResources()}),
		}

	case "resources/read":
		uri, _ := params["uri"].(string)
		switch uri {
		case "servant://server/info":
			encoded, _ := json.Marshal(s.buildServerInfo())
			return MCPResponse{
				Status:  200,
				Headers: mcpBaseHeaders(nil),
				Body: mcpJSONRPCResult(reqID, map[string]any{
					"contents": []map[string]any{
						{"uri": uri, "mimeType": "application/json", "text": string(encoded)},
					},
				}),
			}
		case "servant://plugins/registry":
			encoded, _ := json.Marshal(s.sanitizePluginList())
			return MCPResponse{
				Status:  200,
				Headers: mcpBaseHeaders(nil),
				Body: mcpJSONRPCResult(reqID, map[string]any{
					"contents": []map[string]any{
						{"uri": uri, "mimeType": "application/json", "text": string(encoded)},
					},
				}),
			}
		default:
			return MCPResponse{
				Status:  200,
				Headers: mcpBaseHeaders(nil),
				Body:    mcpJSONRPCError(reqID, -32602, fmt.Sprintf("Unknown resource URI: %s", uri), "RESOURCE_NOT_FOUND"),
			}
		}

	case "tools/call":
		toolName, _ := params["name"].(string)
		args := map[string]any{}
		if rawArgs, exists := params["arguments"]; exists && rawArgs != nil {
			aMap, ok := rawArgs.(map[string]any)
			if !ok {
				return MCPResponse{
					Status:  200,
					Headers: mcpBaseHeaders(nil),
					Body:    mcpJSONRPCError(reqID, -32602, "tools/call requires string name and object arguments", "INVALID_PARAMS"),
				}
			}
			args = aMap
		}
		if toolName == "" {
			return MCPResponse{
				Status:  200,
				Headers: mcpBaseHeaders(nil),
				Body:    mcpJSONRPCError(reqID, -32602, "tools/call requires string name and object arguments", "INVALID_PARAMS"),
			}
		}

		switch toolName {
		case "servant_server_info":
			return MCPResponse{Status: 200, Headers: mcpBaseHeaders(nil), Body: mcpJSONRPCResult(reqID, mcpToolResult(s.buildServerInfo(), false))}
		case "servant_health_check":
			return MCPResponse{Status: 200, Headers: mcpBaseHeaders(nil), Body: mcpJSONRPCResult(reqID, mcpToolResult(s.buildHealthInfo(), false))}
		case "servant_list_plugins":
			return MCPResponse{Status: 200, Headers: mcpBaseHeaders(nil), Body: mcpJSONRPCResult(reqID, mcpToolResult(s.sanitizePluginList(), false))}
		case "servant_invoke_plugin":
			pluginID, _ := args["pluginId"].(string)
			pluginID = strings.TrimSpace(pluginID)
			rawPath, _ := args["path"].(string)
			rawPath = strings.TrimSpace(rawPath)
			invokeMethod, _ := args["method"].(string)
			if invokeMethod == "" {
				invokeMethod = "GET"
			}
			invokeMethod = strings.ToUpper(invokeMethod)
			if pluginID == "" || !strings.HasPrefix(rawPath, "/") || strings.Contains(rawPath, "..") || !mcpAllowedMethodMp[invokeMethod] {
				return MCPResponse{
					Status:  200,
					Headers: mcpBaseHeaders(nil),
					Body:    mcpJSONRPCError(reqID, -32602, "Invalid pluginId, method, or path for servant_invoke_plugin", "INVALID_PARAMS"),
				}
			}
			return s.dispatchMCPTool(ctx, reqID, pluginID, invokeMethod, rawPath, mcpNormalizeQuery(args["query"]), mcpSanitizeHeaders(headers), args["body"])
		}

		_, plugins := s.snapshotPlugins()
		for _, entry := range mcpBuildDynamicTools(plugins) {
			if name, _ := entry.tool["name"].(string); name == toolName {
				dispatchMethod := entry.routeMethod
				if dispatchMethod == "ALL" {
					override, _ := args["method"].(string)
					if override == "" {
						override = "GET"
					}
					dispatchMethod = strings.ToUpper(override)
				}
				if !mcpAllowedMethodMp[dispatchMethod] {
					return MCPResponse{
						Status:  200,
						Headers: mcpBaseHeaders(nil),
						Body:    mcpJSONRPCError(reqID, -32602, fmt.Sprintf("Invalid HTTP method: %s", dispatchMethod), "INVALID_PARAMS"),
					}
				}
				targetPath := mcpMaterializePath(entry.routePath, args["pathParams"])
				if strings.Contains(targetPath, "..") {
					return MCPResponse{
						Status:  200,
						Headers: mcpBaseHeaders(nil),
						Body:    mcpJSONRPCError(reqID, -32602, "Invalid route path parameters", "INVALID_PARAMS"),
					}
				}
				return s.dispatchMCPTool(ctx, reqID, entry.pluginID, dispatchMethod, targetPath, mcpNormalizeQuery(args["query"]), mcpSanitizeHeaders(headers), args["body"])
			}
		}

		return MCPResponse{
			Status:  200,
			Headers: mcpBaseHeaders(nil),
			Body:    mcpJSONRPCError(reqID, -32602, fmt.Sprintf("Unknown tool: %s", toolName), "TOOL_NOT_FOUND"),
		}

	default:
		return MCPResponse{
			Status:  200,
			Headers: mcpBaseHeaders(nil),
			Body:    mcpJSONRPCError(reqID, -32601, fmt.Sprintf("Method not found: %s", rpcMethod), "METHOD_NOT_FOUND"),
		}
	}
}

func (s *MCPServer) dispatchMCPTool(
	ctx context.Context,
	reqID any,
	pluginID string,
	method string,
	path string,
	query map[string]string,
	headers map[string]string,
	body any,
) MCPResponse {
	res, err := s.pm.Dispatch(ctx, pluginID, DispatchRequest{
		Method:  method,
		Path:    path,
		Query:   query,
		Headers: headers,
		Body:    body,
	})
	if err != nil {
		var pErr *PluginHTTPError
		if errors.As(err, &pErr) {
			return MCPResponse{Status: 200, Headers: mcpBaseHeaders(nil), Body: mcpJSONRPCResult(reqID, mcpToolResult(pErr.ToEnvelope(), true))}
		}
		return MCPResponse{
			Status:  200,
			Headers: mcpBaseHeaders(nil),
			Body:    mcpJSONRPCResult(reqID, mcpToolResult(map[string]any{"error": true, "code": "PLUGIN_LOAD_FAILED", "message": "Plugin invocation failed"}, true)),
		}
	}
	return MCPResponse{
		Status:  200,
		Headers: mcpBaseHeaders(nil),
		Body:    mcpJSONRPCResult(reqID, mcpToolResult(res, res.Status >= 400)),
	}
}
