package main

import (
	"bytes"
	"context"
	"crypto/subtle"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"net/url"
	"os"
	"regexp"
	"runtime"
	"sort"
	"strings"
	"sync"
	"time"
)

const (
	MCPProtocolRevision = "2026-07-28"
	MCPServerVersion    = "2.5.0"
	MaxMCPBodyBytes     = 1024 * 1024 // 1 MiB
	MaxMCPLogEntries    = 50
	MaxMCPLatencySmps   = 200
)

var (
	mcpStartedAt       = time.Now()
	mcpRouteParamRe    = regexp.MustCompile(`:([a-zA-Z0-9_]+)`)
	mcpNonAlnumRe      = regexp.MustCompile(`[^a-z0-9]+`)
	mcpPluginIDRe      = regexp.MustCompile(`^[a-z0-9][a-z0-9-]{1,48}$`)
	mcpSemverRe        = regexp.MustCompile(`^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$`)
	mcpEntryCharsRe    = regexp.MustCompile(`^[a-zA-Z0-9._/-]+\.(mjs|py|wasm|php)$`)
	mcpSHA256Re        = regexp.MustCompile(`^[a-f0-9]{64}$`)
	mcpAllowedMethods  = []string{"GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"}
	mcpAllowedMethodMp = map[string]bool{
		"GET": true, "POST": true, "PUT": true, "PATCH": true,
		"DELETE": true, "HEAD": true, "OPTIONS": true,
	}
	mcpReadOnlyMethods = map[string]bool{
		"GET": true, "HEAD": true, "OPTIONS": true,
	}
	mcpAllowedRuntimes = map[string]bool{
		"node-26": true, "python-3.15": true, "go-1.27": true, "php-8.6": true,
	}
	mcpAllowedRouteMethods = map[string]bool{
		"GET": true, "POST": true, "PUT": true, "PATCH": true,
		"DELETE": true, "HEAD": true, "OPTIONS": true, "ALL": true,
	}
	mcpStrippedHeaders = map[string]bool{
		"authorization":             true,
		"cookie":                    true,
		"proxy-authorization":       true,
		"x-admin-token":             true,
		"x-forwarded-authorization": true,
		"x-servant-mcp-role":        true,
		"x-servant-confirm":         true,
	}
	mcpRoleRank = map[string]int{
		"readonly": 0,
		"operator": 1,
		"pg-admin": 2,
	}
)

// MCPResponse holds the stateless Streamable HTTP response envelope for /mcp.
type MCPResponse struct {
	Status  int
	Headers map[string]string
	Body    map[string]any // nil means empty body (e.g. 202 Accepted)
}

type MCPServerOptions struct {
	Runtime             string
	Tier                string
	GetMCPToken         func() string
	GetMCPTokenPrevious func() string
	GetMCPReadOnlyToken func() string
	GetPGAdminToken     func() string
	GetAllowedOrigins   func() string
}

type mcpAuthContext struct {
	role         string
	rank         int
	readOnly     bool
	rotationSlot string
}

type mcpLogEntry struct {
	Timestamp  string  `json:"timestamp"`
	Event      string  `json:"event"`
	Tool       *string `json:"tool"`
	Method     *string `json:"method"`
	Status     int     `json:"status"`
	DurationMs float64 `json:"durationMs"`
	Role       *string `json:"role"`
}

// MCPServer implements the stateless Streamable HTTP MCP 2026-07-28 server over PluginManager.
type MCPServer struct {
	pm                  *PluginManager
	runtime             string
	tier                string
	getMCPToken         func() string
	getMCPTokenPrevious func() string
	getMCPReadOnlyToken func() string
	getPGAdminToken     func() string
	getAllowedOrigins   func() string

	mu             sync.Mutex
	totalRequests  int64
	totalToolCalls int64
	totalErrors    int64
	latencySamples []float64
	logBuffer      []mcpLogEntry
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
	getPrev := opts.GetMCPTokenPrevious
	if getPrev == nil {
		getPrev = func() string { return os.Getenv("MCP_TOKEN_PREVIOUS") }
	}
	getRO := opts.GetMCPReadOnlyToken
	if getRO == nil {
		getRO = func() string { return os.Getenv("MCP_READONLY_TOKEN") }
	}
	getPGAdmin := opts.GetPGAdminToken
	if getPGAdmin == nil {
		getPGAdmin = func() string { return os.Getenv("PG_ADMIN_TOKEN") }
	}
	getOrigins := opts.GetAllowedOrigins
	if getOrigins == nil {
		getOrigins = func() string { return os.Getenv("MCP_ALLOWED_ORIGINS") }
	}
	return &MCPServer{
		pm:                  pm,
		runtime:             rt,
		tier:                tier,
		getMCPToken:         getToken,
		getMCPTokenPrevious: getPrev,
		getMCPReadOnlyToken: getRO,
		getPGAdminToken:     getPGAdmin,
		getAllowedOrigins:   getOrigins,
		latencySamples:      make([]float64, 0, MaxMCPLatencySmps),
		logBuffer:           make([]mcpLogEntry, 0, MaxMCPLogEntries),
	}
}

func mcpRound2(v float64) float64 {
	if v < 0 {
		v = 0
	}
	return math.Round(v*100) / 100
}

func mcpStrPtr(s string) *string {
	if s == "" {
		return nil
	}
	c := s
	return &c
}

func mcpReadOnlyAnnotations() map[string]bool {
	return map[string]bool{
		"readOnlyHint":    true,
		"destructiveHint": false,
		"idempotentHint":  true,
		"openWorldHint":   false,
	}
}

func mcpMutatingAnnotations() map[string]bool {
	return map[string]bool{
		"readOnlyHint":    false,
		"destructiveHint": false,
		"idempotentHint":  false,
		"openWorldHint":   false,
	}
}

func mcpRouteAnnotations(routeMethod string, explicitRO *bool, explicitDestructive *bool) map[string]bool {
	dest := routeMethod == "DELETE"
	if explicitDestructive != nil {
		dest = *explicitDestructive
	}
	if explicitRO != nil {
		ro := *explicitRO
		if explicitDestructive == nil {
			dest = (!ro) && routeMethod == "DELETE"
		}
		return map[string]bool{
			"readOnlyHint":    ro,
			"destructiveHint": dest,
			"idempotentHint":  ro || routeMethod == "PUT" || routeMethod == "DELETE",
			"openWorldHint":   false,
		}
	}
	if mcpReadOnlyMethods[routeMethod] {
		ann := mcpReadOnlyAnnotations()
		if explicitDestructive != nil && *explicitDestructive {
			ann["destructiveHint"] = true
			ann["readOnlyHint"] = false
		}
		return ann
	}
	if routeMethod == "DELETE" {
		return map[string]bool{
			"readOnlyHint":    false,
			"destructiveHint": dest,
			"idempotentHint":  true,
			"openWorldHint":   false,
		}
	}
	if routeMethod == "PUT" {
		return map[string]bool{
			"readOnlyHint":    false,
			"destructiveHint": dest,
			"idempotentHint":  true,
			"openWorldHint":   false,
		}
	}
	ann := mcpMutatingAnnotations()
	ann["destructiveHint"] = dest
	return ann
}

func (s *MCPServer) record(event string, status int, start time.Time, tool, method, role string, isError, incTool bool) {
	dur := mcpRound2(float64(time.Since(start).Microseconds()) / 1000.0)
	entry := mcpLogEntry{
		Timestamp:  time.Now().UTC().Format(time.RFC3339Nano),
		Event:      event,
		Tool:       mcpStrPtr(tool),
		Method:     mcpStrPtr(method),
		Status:     status,
		DurationMs: dur,
		Role:       mcpStrPtr(role),
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if incTool {
		s.totalToolCalls++
	}
	if isError {
		s.totalErrors++
	}
	if len(s.latencySamples) >= MaxMCPLatencySmps {
		copy(s.latencySamples, s.latencySamples[1:])
		s.latencySamples[len(s.latencySamples)-1] = dur
	} else {
		s.latencySamples = append(s.latencySamples, dur)
	}
	if len(s.logBuffer) >= MaxMCPLogEntries {
		copy(s.logBuffer, s.logBuffer[1:])
		s.logBuffer[len(s.logBuffer)-1] = entry
	} else {
		s.logBuffer = append(s.logBuffer, entry)
	}
}

func mcpComputeLatencyStats(samples []float64) (float64, float64) {
	if len(samples) == 0 {
		return 0, 0
	}
	var sum float64
	ordered := make([]float64, len(samples))
	copy(ordered, samples)
	for _, v := range ordered {
		sum += v
	}
	sort.Float64s(ordered)
	idx := int(math.Ceil(float64(len(ordered))*0.95)) - 1
	if idx < 0 {
		idx = 0
	}
	if idx >= len(ordered) {
		idx = len(ordered) - 1
	}
	return mcpRound2(sum / float64(len(ordered))), mcpRound2(ordered[idx])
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

func mcpNormalizeHostRuntime(raw string) string {
	switch {
	case strings.HasPrefix(raw, "node-"):
		return "node-26"
	case strings.HasPrefix(raw, "python-"):
		return "python-3.15"
	case strings.HasPrefix(raw, "go-"):
		return "go-1.27"
	case strings.HasPrefix(raw, "php-"):
		return "php-8.6"
	default:
		return raw
	}
}

func mcpValidEntryPath(entry string) bool {
	if entry == "" || len(entry) > 128 {
		return false
	}
	if strings.HasPrefix(entry, "/") || strings.HasPrefix(entry, `\`) || strings.Contains(entry, "..") {
		return false
	}
	if len(entry) >= 2 && entry[1] == ':' && ((entry[0] >= 'A' && entry[0] <= 'Z') || (entry[0] >= 'a' && entry[0] <= 'z')) {
		return false
	}
	return mcpEntryCharsRe.MatchString(entry)
}

func mcpValidateCandidateManifest(raw any, hostRuntime string) map[string]any {
	normHost := mcpNormalizeHostRuntime(hostRuntime)
	manifest, ok := raw.(map[string]any)
	if !ok {
		return map[string]any{
			"valid":              false,
			"errors":             []string{"manifest must be a JSON object"},
			"derivedTools":       []map[string]any{},
			"hostRuntime":        normHost,
			"matchesHostRuntime": false,
		}
	}

	errs := []string{}
	pid, _ := manifest["id"].(string)
	if !mcpPluginIDRe.MatchString(pid) {
		errs = append(errs, "id must match ^[a-z0-9][a-z0-9-]{1,48}$")
	}
	name, _ := manifest["name"].(string)
	if strings.TrimSpace(name) == "" || len(name) > 80 {
		errs = append(errs, "name must be a non-empty string (max 80 chars)")
	}
	ver, _ := manifest["version"].(string)
	if !mcpSemverRe.MatchString(ver) {
		errs = append(errs, "version must be a valid SemVer 2.0.0 string")
	}
	rt, _ := manifest["runtime"].(string)
	if !mcpAllowedRuntimes[rt] {
		errs = append(errs, "runtime must be one of: node-26, python-3.15, go-1.27, php-8.6")
	}
	entry, _ := manifest["entry"].(string)
	if !mcpValidEntryPath(entry) {
		errs = append(errs, "entry must be a safe relative POSIX path ending in .mjs, .py, .wasm, or .php")
	}
	checksum, _ := manifest["checksumSha256"].(string)
	if !mcpSHA256Re.MatchString(checksum) {
		errs = append(errs, "checksumSha256 must be a 64-character lowercase hex SHA-256 digest")
	}

	derivedTools := []map[string]any{}
	used := make(map[string]bool)
	routes, rOk := manifest["routes"].([]any)
	if !rOk || len(routes) == 0 || len(routes) > 64 {
		errs = append(errs, "routes must be a non-empty array (1-64 items)")
	} else {
		for idx, item := range routes {
			rMap, ok := item.(map[string]any)
			if !ok {
				errs = append(errs, fmt.Sprintf("routes[%d] must be an object", idx))
				continue
			}
			rmRaw, _ := rMap["method"].(string)
			rm := strings.ToUpper(rmRaw)
			rp, _ := rMap["path"].(string)
			if !mcpAllowedRouteMethods[rm] {
				errs = append(errs, fmt.Sprintf("routes[%d].method is invalid", idx))
			}
			if !strings.HasPrefix(rp, "/") || strings.Contains(rp, "..") {
				errs = append(errs, fmt.Sprintf("routes[%d].path must start with / and not contain ..", idx))
			}
			var explicitRO *bool
			if roVal, exists := rMap["readOnly"].(bool); exists {
				roCopy := roVal
				explicitRO = &roCopy
			}
			var explicitDest *bool
			if dVal, exists := rMap["destructive"].(bool); exists {
				dCopy := dVal
				explicitDest = &dCopy
			}
			if pid != "" && rp != "" {
				methodForName := rm
				if methodForName == "" {
					methodForName = "ALL"
				}
				derivedTools = append(derivedTools, map[string]any{
					"name":        mcpBuildToolName(pid, rp, methodForName, used),
					"method":      methodForName,
					"path":        rp,
					"annotations": mcpRouteAnnotations(methodForName, explicitRO, explicitDest),
				})
			}
		}
	}

	return map[string]any{
		"valid":              len(errs) == 0,
		"errors":             errs,
		"derivedTools":       derivedTools,
		"hostRuntime":        normHost,
		"matchesHostRuntime": rt == normHost,
	}
}

type mcpDynamicTool struct {
	pluginID        string
	routeMethod     string
	routePath       string
	readOnly        bool
	minRole         string
	requiresConfirm bool
	tool            map[string]any
}

func mcpMatchRoutePath(pattern, actualPath string) bool {
	pParts := strings.Split(strings.Trim(pattern, "/"), "/")
	aParts := strings.Split(strings.Trim(actualPath, "/"), "/")
	if strings.Trim(pattern, "/") == "" {
		pParts = []string{}
	}
	if strings.Trim(actualPath, "/") == "" {
		aParts = []string{}
	}
	if len(pParts) != len(aParts) {
		return false
	}
	for i := range pParts {
		if strings.HasPrefix(pParts[i], ":") || pParts[i] == "*" {
			continue
		}
		if pParts[i] != aParts[i] {
			return false
		}
	}
	return true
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
			annotations := mcpRouteAnnotations(rm, r.ReadOnly, r.Destructive)
			minRole := r.MinRole
			if minRole == "" {
				if annotations["readOnlyHint"] {
					minRole = "readonly"
				} else {
					minRole = "operator"
				}
			}
			requiresConfirm := r.RequiresConfirm != nil && *r.RequiresConfirm

			var bodySchema any = map[string]any{"description": "Optional JSON or text request body."}
			if r.InputSchema != nil {
				bodySchema = r.InputSchema
			}
			props := map[string]any{
				"query": map[string]any{
					"type":                 "object",
					"additionalProperties": map[string]any{"type": "string"},
					"description":          "Optional URL query parameters.",
				},
				"body": bodySchema,
				"dry_run": map[string]any{
					"type":        "boolean",
					"description": "Validate request and preview dispatch without executing plugin code.",
					"default":     false,
				},
			}
			if requiresConfirm {
				props["confirm"] = map[string]any{
					"type":        "string",
					"description": "Explicit target confirmation string required for destructive execution.",
				}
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

			desc := fmt.Sprintf("Invoke active plugin %q route %s %s.", p.ID, rm, r.Path)
			if strings.TrimSpace(r.Description) != "" {
				desc = fmt.Sprintf("%s (%s %s on plugin %q)", strings.TrimSpace(r.Description), rm, r.Path, p.ID)
			}

			toolDef := map[string]any{
				"name":        toolName,
				"description": desc,
				"annotations": annotations,
				"inputSchema": map[string]any{
					"type":                 "object",
					"properties":           props,
					"additionalProperties": false,
				},
			}
			if r.OutputSchema != nil {
				toolDef["outputSchema"] = r.OutputSchema
			}

			entries = append(entries, mcpDynamicTool{
				pluginID:        p.ID,
				routeMethod:     rm,
				routePath:       r.Path,
				readOnly:        annotations["readOnlyHint"],
				minRole:         minRole,
				requiresConfirm: requiresConfirm,
				tool:            toolDef,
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

func (s *MCPServer) buildWhoAmI(auth mcpAuthContext) map[string]any {
	scope := "all core and active plugin tools"
	if auth.readOnly {
		scope = "read-only core and plugin tools"
	} else if auth.rank >= mcpRoleRank["pg-admin"] {
		scope = "all core, plugin, and pg-admin tools"
	}
	return map[string]any{
		"service":           "servant",
		"runtime":           s.runtime,
		"tier":              s.tier,
		"role":              auth.role,
		"roleRank":          auth.rank,
		"readOnly":          auth.readOnly,
		"rotationSlot":      auth.rotationSlot,
		"mcpVersion":        MCPServerVersion,
		"protocolVersion":   MCPProtocolRevision,
		"allowedToolsScope": scope,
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

func (s *MCPServer) buildMetricsInfo() map[string]any {
	rev, plugins := s.snapshotPlugins()
	activeCount := 0
	for _, p := range plugins {
		if p.Status == "active" {
			activeCount++
		}
	}
	var ms runtime.MemStats
	runtime.ReadMemStats(&ms)

	s.mu.Lock()
	totalReq := s.totalRequests
	totalTools := s.totalToolCalls
	totalErr := s.totalErrors
	samples := make([]float64, len(s.latencySamples))
	copy(samples, s.latencySamples)
	recentErr := 0
	for _, e := range s.logBuffer {
		if e.Status >= 400 || e.Event == "tool_error" {
			recentErr++
		}
	}
	s.mu.Unlock()

	avgMs, p95Ms := mcpComputeLatencyStats(samples)
	return map[string]any{
		"runtime":           s.runtime,
		"tier":              s.tier,
		"mcpVersion":        MCPServerVersion,
		"protocolVersion":   MCPProtocolRevision,
		"uptimeSeconds":     int(time.Since(mcpStartedAt).Seconds()),
		"rssBytes":          ms.Sys,
		"activePluginCount": activeCount,
		"registryRevision":  rev,
		"totalMcpRequests":  totalReq,
		"totalToolCalls":    totalTools,
		"totalErrors":       totalErr,
		"recentErrorCount":  recentErr,
		"avgLatencyMs":      avgMs,
		"p95LatencyMs":      p95Ms,
	}
}

func mcpCoreTools() []map[string]any {
	return []map[string]any{
		{
			"name":        "servant_whoami",
			"description": "Return active MCP token role, read-only state, rotation slot, and server scope.",
			"annotations": mcpReadOnlyAnnotations(),
			"inputSchema": map[string]any{"type": "object", "properties": map[string]any{}, "additionalProperties": false},
		},
		{
			"name":        "servant_server_info",
			"description": "Return SERVANT variant metadata, runtime identifier, tier, MCP protocol revision, and capabilities.",
			"annotations": mcpReadOnlyAnnotations(),
			"inputSchema": map[string]any{"type": "object", "properties": map[string]any{}, "additionalProperties": false},
		},
		{
			"name":        "servant_health_check",
			"description": "Return live server health status, uptime seconds, active plugin count, and registry revision.",
			"annotations": mcpReadOnlyAnnotations(),
			"inputSchema": map[string]any{"type": "object", "properties": map[string]any{}, "additionalProperties": false},
		},
		{
			"name":        "servant_list_plugins",
			"description": "List installed V2.2 plugins with status, version, routes, and auto-exposed MCP tool names.",
			"annotations": mcpReadOnlyAnnotations(),
			"inputSchema": map[string]any{"type": "object", "properties": map[string]any{}, "additionalProperties": false},
		},
		{
			"name":        "servant_invoke_plugin",
			"description": "Invoke any active V2.2 plugin route through the credential-stripped dispatcher (supports dry_run).",
			"annotations": mcpMutatingAnnotations(),
			"inputSchema": map[string]any{
				"type":     "object",
				"required": []string{"pluginId", "path"},
				"properties": map[string]any{
					"pluginId": map[string]any{"type": "string", "description": "Target plugin ID."},
					"method":   map[string]any{"type": "string", "enum": mcpAllowedMethods, "default": "GET"},
					"path":     map[string]any{"type": "string", "description": "Route subpath starting with /."},
					"query":    map[string]any{"type": "object", "additionalProperties": map[string]any{"type": "string"}},
					"body":     map[string]any{"description": "Optional JSON or text body."},
					"dry_run":  map[string]any{"type": "boolean", "description": "Validate and preview invocation without executing.", "default": false},
				},
				"additionalProperties": false,
			},
		},
		{
			"name":        "servant_plugin_validate",
			"description": "Validate a candidate plugin manifest.json and preview derived 64-char MCP tool names without writing to disk.",
			"annotations": mcpReadOnlyAnnotations(),
			"inputSchema": map[string]any{
				"type":     "object",
				"required": []string{"manifest"},
				"properties": map[string]any{
					"manifest": map[string]any{"type": "object", "description": "Candidate manifest.json object."},
				},
				"additionalProperties": false,
			},
		},
		{
			"name":        "servant_tail_logs",
			"description": "Return recent sanitized MCP invocation and error log entries from the in-memory ring buffer.",
			"annotations": mcpReadOnlyAnnotations(),
			"inputSchema": map[string]any{
				"type": "object",
				"properties": map[string]any{
					"limit": map[string]any{"type": "integer", "minimum": 1, "maximum": MaxMCPLogEntries, "default": 20},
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
		{
			"uri":         "servant://server/metrics",
			"name":        "SERVANT Server Metrics",
			"description": "Live runtime memory, MCP request/tool/error counters, and avg/p95 latency.",
			"mimeType":    "application/json",
		},
	}
}

func (s *MCPServer) authenticate(headers map[string]string) (mcpAuthContext, *MCPResponse) {
	primary := strings.TrimSpace(s.getMCPToken())
	previous := strings.TrimSpace(s.getMCPTokenPrevious())
	readonly := strings.TrimSpace(s.getMCPReadOnlyToken())
	pgAdmin := strings.TrimSpace(s.getPGAdminToken())
	if primary == "" && readonly == "" && pgAdmin == "" {
		resp := MCPResponse{
			Status:  503,
			Headers: mcpBaseHeaders(nil),
			Body:    mcpJSONRPCError(nil, -32003, "MCP_TOKEN is not configured", "MCP_TOKEN_UNCONFIGURED"),
		}
		return mcpAuthContext{}, &resp
	}

	authHeader := mcpGetHeader(headers, "authorization")
	if !strings.HasPrefix(authHeader, "Bearer ") {
		resp := MCPResponse{
			Status:  401,
			Headers: mcpBaseHeaders(nil),
			Body:    mcpJSONRPCError(nil, -32001, "Missing or invalid Bearer token", "UNAUTHORIZED"),
		}
		return mcpAuthContext{}, &resp
	}
	provided := strings.TrimSpace(strings.TrimPrefix(authHeader, "Bearer "))
	if pgAdmin != "" && mcpConstantTimeEqual(pgAdmin, provided) {
		return mcpAuthContext{role: "pg-admin", rank: mcpRoleRank["pg-admin"], readOnly: false, rotationSlot: "pg-admin"}, nil
	}
	if primary != "" && mcpConstantTimeEqual(primary, provided) {
		return mcpAuthContext{role: "operator", rank: mcpRoleRank["operator"], readOnly: false, rotationSlot: "current"}, nil
	}
	if previous != "" && mcpConstantTimeEqual(previous, provided) {
		return mcpAuthContext{role: "operator", rank: mcpRoleRank["operator"], readOnly: false, rotationSlot: "previous"}, nil
	}
	if readonly != "" && mcpConstantTimeEqual(readonly, provided) {
		return mcpAuthContext{role: "readonly", rank: mcpRoleRank["readonly"], readOnly: true, rotationSlot: "readonly"}, nil
	}
	resp := MCPResponse{
		Status:  401,
		Headers: mcpBaseHeaders(nil),
		Body:    mcpJSONRPCError(nil, -32001, "Invalid Bearer token", "UNAUTHORIZED"),
	}
	return mcpAuthContext{}, &resp
}

// HandleRequest executes a single stateless Streamable HTTP MCP JSON-RPC 2.0 request.
func (s *MCPServer) HandleRequest(ctx context.Context, httpMethod string, headers map[string]string, rawBody []byte) MCPResponse {
	start := time.Now()
	s.mu.Lock()
	s.totalRequests++
	s.mu.Unlock()

	upperHTTP := strings.ToUpper(httpMethod)
	if upperHTTP != "POST" {
		s.record("http_error", 405, start, "", upperHTTP, "", true, false)
		return MCPResponse{
			Status:  405,
			Headers: mcpBaseHeaders(map[string]string{"Allow": "POST"}),
			Body:    mcpJSONRPCError(nil, -32600, "Only POST is supported on /mcp (stateless Streamable HTTP)", "METHOD_NOT_ALLOWED"),
		}
	}

	auth, authErr := s.authenticate(headers)
	if authErr != nil {
		s.record("auth_error", authErr.Status, start, "", upperHTTP, "", true, false)
		return *authErr
	}

	origin := mcpGetHeader(headers, "origin")
	if !mcpOriginAllowed(origin, s.getAllowedOrigins()) {
		s.record("origin_denied", 403, start, "", upperHTTP, auth.role, true, false)
		return MCPResponse{
			Status:  403,
			Headers: mcpBaseHeaders(nil),
			Body:    mcpJSONRPCError(nil, -32002, "Origin is not allowed", "ORIGIN_NOT_ALLOWED"),
		}
	}

	if len(rawBody) > MaxMCPBodyBytes {
		s.record("payload_too_large", 413, start, "", "", auth.role, true, false)
		return MCPResponse{
			Status:  413,
			Headers: mcpBaseHeaders(nil),
			Body:    mcpJSONRPCError(nil, -32600, fmt.Sprintf("Payload exceeds %d byte limit", MaxMCPBodyBytes), "PAYLOAD_TOO_LARGE"),
		}
	}

	trimmed := bytes.TrimSpace(rawBody)
	if len(trimmed) == 0 {
		s.record("parse_error", 400, start, "", "", auth.role, true, false)
		return MCPResponse{
			Status:  400,
			Headers: mcpBaseHeaders(nil),
			Body:    mcpJSONRPCError(nil, -32700, "Empty JSON-RPC payload", "PARSE_ERROR"),
		}
	}

	var decoded any
	if err := json.Unmarshal(trimmed, &decoded); err != nil {
		s.record("parse_error", 400, start, "", "", auth.role, true, false)
		return MCPResponse{
			Status:  400,
			Headers: mcpBaseHeaders(nil),
			Body:    mcpJSONRPCError(nil, -32700, "Invalid JSON payload", "PARSE_ERROR"),
		}
	}

	msg, ok := decoded.(map[string]any)
	if !ok {
		s.record("invalid_request", 400, start, "", "", auth.role, true, false)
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
		s.record("invalid_request", 400, start, "", "", auth.role, true, false)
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
			s.record("invalid_params", 200, start, "", rpcMethod, auth.role, true, false)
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
		s.record("header_mismatch", 200, start, "", rpcMethod, auth.role, true, false)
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
				s.record("header_mismatch", 200, start, name, rpcMethod, auth.role, true, false)
				return MCPResponse{
					Status:  200,
					Headers: mcpBaseHeaders(nil),
					Body:    mcpJSONRPCError(reqID, -32602, "Mcp-Name header does not match tool name", "INVALID_PARAMS"),
				}
			}
		} else if rpcMethod == "resources/read" {
			if uri, ok := params["uri"].(string); ok && uri != "" && mirroredName != uri {
				s.record("header_mismatch", 200, start, "", rpcMethod, auth.role, true, false)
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
			s.record("notification", 202, start, "", rpcMethod, auth.role, false, false)
			return MCPResponse{
				Status:  202,
				Headers: mcpBaseHeaders(nil),
				Body:    nil,
			}
		}
		s.record("notification", 200, start, "", rpcMethod, auth.role, false, false)
		return MCPResponse{
			Status:  200,
			Headers: mcpBaseHeaders(nil),
			Body:    mcpJSONRPCResult(reqID, map[string]any{}),
		}
	}

	switch rpcMethod {
	case "initialize":
		s.record("initialize", 200, start, "", rpcMethod, auth.role, false, false)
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
		s.record("ping", 200, start, "", rpcMethod, auth.role, false, false)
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
		s.record("tools_list", 200, start, "", rpcMethod, auth.role, false, false)
		return MCPResponse{
			Status:  200,
			Headers: mcpBaseHeaders(nil),
			Body:    mcpJSONRPCResult(reqID, map[string]any{"tools": tools}),
		}

	case "resources/list":
		s.record("resources_list", 200, start, "", rpcMethod, auth.role, false, false)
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
			s.record("resource_read", 200, start, "", uri, auth.role, false, false)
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
			s.record("resource_read", 200, start, "", uri, auth.role, false, false)
			return MCPResponse{
				Status:  200,
				Headers: mcpBaseHeaders(nil),
				Body: mcpJSONRPCResult(reqID, map[string]any{
					"contents": []map[string]any{
						{"uri": uri, "mimeType": "application/json", "text": string(encoded)},
					},
				}),
			}
		case "servant://server/metrics":
			encoded, _ := json.Marshal(s.buildMetricsInfo())
			s.record("resource_read", 200, start, "", uri, auth.role, false, false)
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
			s.record("resource_not_found", 200, start, "", uri, auth.role, true, false)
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
				s.record("invalid_params", 200, start, toolName, "", auth.role, true, true)
				return MCPResponse{
					Status:  200,
					Headers: mcpBaseHeaders(nil),
					Body:    mcpJSONRPCError(reqID, -32602, "tools/call requires string name and object arguments", "INVALID_PARAMS"),
				}
			}
			args = aMap
		}
		if toolName == "" {
			s.record("invalid_params", 200, start, "", "", auth.role, true, true)
			return MCPResponse{
				Status:  200,
				Headers: mcpBaseHeaders(nil),
				Body:    mcpJSONRPCError(reqID, -32602, "tools/call requires string name and object arguments", "INVALID_PARAMS"),
			}
		}

		switch toolName {
		case "servant_whoami":
			s.record("tool_call", 200, start, toolName, "", auth.role, false, true)
			return MCPResponse{Status: 200, Headers: mcpBaseHeaders(nil), Body: mcpJSONRPCResult(reqID, mcpToolResult(s.buildWhoAmI(auth), false))}
		case "servant_server_info":
			s.record("tool_call", 200, start, toolName, "", auth.role, false, true)
			return MCPResponse{Status: 200, Headers: mcpBaseHeaders(nil), Body: mcpJSONRPCResult(reqID, mcpToolResult(s.buildServerInfo(), false))}
		case "servant_health_check":
			s.record("tool_call", 200, start, toolName, "", auth.role, false, true)
			return MCPResponse{Status: 200, Headers: mcpBaseHeaders(nil), Body: mcpJSONRPCResult(reqID, mcpToolResult(s.buildHealthInfo(), false))}
		case "servant_list_plugins":
			s.record("tool_call", 200, start, toolName, "", auth.role, false, true)
			return MCPResponse{Status: 200, Headers: mcpBaseHeaders(nil), Body: mcpJSONRPCResult(reqID, mcpToolResult(s.sanitizePluginList(), false))}
		case "servant_plugin_validate":
			res := mcpValidateCandidateManifest(args["manifest"], s.runtime)
			s.record("tool_call", 200, start, toolName, "", auth.role, false, true)
			return MCPResponse{Status: 200, Headers: mcpBaseHeaders(nil), Body: mcpJSONRPCResult(reqID, mcpToolResult(res, false))}
		case "servant_tail_logs":
			limit := 20
			if rawLim, ok := args["limit"].(float64); ok {
				limit = int(rawLim)
			}
			if limit < 1 {
				limit = 1
			}
			if limit > MaxMCPLogEntries {
				limit = MaxMCPLogEntries
			}
			s.mu.Lock()
			totalBuf := len(s.logBuffer)
			offset := 0
			if totalBuf > limit {
				offset = totalBuf - limit
			}
			entries := make([]mcpLogEntry, totalBuf-offset)
			copy(entries, s.logBuffer[offset:])
			s.mu.Unlock()
			s.record("tool_call", 200, start, toolName, "", auth.role, false, true)
			return MCPResponse{
				Status:  200,
				Headers: mcpBaseHeaders(nil),
				Body: mcpJSONRPCResult(reqID, mcpToolResult(map[string]any{
					"entries":       entries,
					"totalBuffered": totalBuf,
				}, false)),
			}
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
				s.record("invalid_params", 200, start, toolName, invokeMethod, auth.role, true, true)
				return MCPResponse{
					Status:  200,
					Headers: mcpBaseHeaders(nil),
					Body:    mcpJSONRPCError(reqID, -32602, "Invalid pluginId, method, or path for servant_invoke_plugin", "INVALID_PARAMS"),
				}
			}
			if auth.readOnly && !mcpReadOnlyMethods[invokeMethod] {
				s.record("readonly_denied", 403, start, toolName, invokeMethod, auth.role, true, true)
				return MCPResponse{
					Status:  200,
					Headers: mcpBaseHeaders(nil),
					Body:    mcpJSONRPCError(reqID, -32004, "Read-only MCP token cannot invoke mutating methods", "READ_ONLY_TOKEN"),
				}
			}
			_, plugins := s.snapshotPlugins()
			var matchedRoute *mcpDynamicTool
			pluginActive := false
			for _, p := range plugins {
				if p.ID == pluginID && p.Status == "active" {
					pluginActive = true
					for _, dt := range mcpBuildDynamicTools([]PluginSummary{p}) {
						if (dt.routeMethod == "ALL" || dt.routeMethod == invokeMethod) && mcpMatchRoutePath(dt.routePath, rawPath) {
							dtCopy := dt
							matchedRoute = &dtCopy
							break
						}
					}
					break
				}
			}
			confirmVal, hasConfirm := args["confirm"].(string)
			if matchedRoute != nil {
				reqRank, ok := mcpRoleRank[matchedRoute.minRole]
				if !ok {
					reqRank = mcpRoleRank["operator"]
				}
				if auth.rank < reqRank {
					s.record("role_denied", 403, start, toolName, invokeMethod, auth.role, true, true)
					return MCPResponse{
						Status:  200,
						Headers: mcpBaseHeaders(nil),
						Body:    mcpJSONRPCError(reqID, -32004, fmt.Sprintf("Role %q cannot invoke route requiring %q", auth.role, matchedRoute.minRole), "INSUFFICIENT_ROLE"),
					}
				}
				if dryRun, _ := args["dry_run"].(bool); !dryRun && matchedRoute.requiresConfirm && (!hasConfirm || strings.TrimSpace(confirmVal) == "") {
					s.record("confirm_required", 200, start, toolName, invokeMethod, auth.role, true, true)
					return MCPResponse{
						Status:  200,
						Headers: mcpBaseHeaders(nil),
						Body:    mcpJSONRPCError(reqID, -32602, "Destructive route requires explicit confirm string (or dry_run: true)", "CONFIRMATION_REQUIRED"),
					}
				}
			}
			query := mcpNormalizeQuery(args["query"])
			if dryRun, ok := args["dry_run"].(bool); ok && dryRun {
				recStatus := 200
				if !pluginActive {
					recStatus = 404
				}
				s.record("tool_dry_run", recStatus, start, toolName, invokeMethod, auth.role, false, true)
				return MCPResponse{
					Status:  200,
					Headers: mcpBaseHeaders(nil),
					Body: mcpJSONRPCResult(reqID, mcpToolResult(map[string]any{
						"dryRun":       true,
						"pluginActive": pluginActive,
						"wouldInvoke": map[string]any{
							"pluginId": pluginID,
							"method":   invokeMethod,
							"path":     rawPath,
							"query":    query,
						},
						"role":     auth.role,
						"readOnly": auth.readOnly,
					}, !pluginActive)),
				}
			}
			pluginHeaders := mcpSanitizeHeaders(headers)
			pluginHeaders["x-servant-mcp-role"] = auth.role
			if hasConfirm {
				pluginHeaders["x-servant-confirm"] = confirmVal
			}
			return s.dispatchMCPTool(ctx, reqID, toolName, auth.role, start, pluginID, invokeMethod, rawPath, query, pluginHeaders, args["body"])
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
					s.record("invalid_params", 200, start, toolName, dispatchMethod, auth.role, true, true)
					return MCPResponse{
						Status:  200,
						Headers: mcpBaseHeaders(nil),
						Body:    mcpJSONRPCError(reqID, -32602, fmt.Sprintf("Invalid HTTP method: %s", dispatchMethod), "INVALID_PARAMS"),
					}
				}
				effectiveRO := entry.readOnly
				if entry.routeMethod == "ALL" {
					effectiveRO = mcpReadOnlyMethods[dispatchMethod]
				}
				if auth.readOnly && !effectiveRO {
					s.record("readonly_denied", 403, start, toolName, dispatchMethod, auth.role, true, true)
					return MCPResponse{
						Status:  200,
						Headers: mcpBaseHeaders(nil),
						Body:    mcpJSONRPCError(reqID, -32004, "Read-only MCP token cannot invoke mutating plugin tools", "READ_ONLY_TOKEN"),
					}
				}
				reqRank, ok := mcpRoleRank[entry.minRole]
				if !ok {
					reqRank = mcpRoleRank["operator"]
				}
				if auth.rank < reqRank {
					s.record("role_denied", 403, start, toolName, dispatchMethod, auth.role, true, true)
					return MCPResponse{
						Status:  200,
						Headers: mcpBaseHeaders(nil),
						Body:    mcpJSONRPCError(reqID, -32004, fmt.Sprintf("Role %q cannot invoke tool requiring %q", auth.role, entry.minRole), "INSUFFICIENT_ROLE"),
					}
				}
				confirmVal, hasConfirm := args["confirm"].(string)
				if dryRun, _ := args["dry_run"].(bool); !dryRun && entry.requiresConfirm && (!hasConfirm || strings.TrimSpace(confirmVal) == "") {
					s.record("confirm_required", 200, start, toolName, dispatchMethod, auth.role, true, true)
					return MCPResponse{
						Status:  200,
						Headers: mcpBaseHeaders(nil),
						Body:    mcpJSONRPCError(reqID, -32602, "Destructive tool requires explicit confirm string (or dry_run: true)", "CONFIRMATION_REQUIRED"),
					}
				}
				targetPath := mcpMaterializePath(entry.routePath, args["pathParams"])
				if strings.Contains(targetPath, "..") {
					s.record("invalid_params", 200, start, toolName, dispatchMethod, auth.role, true, true)
					return MCPResponse{
						Status:  200,
						Headers: mcpBaseHeaders(nil),
						Body:    mcpJSONRPCError(reqID, -32602, "Invalid route path parameters", "INVALID_PARAMS"),
					}
				}
				query := mcpNormalizeQuery(args["query"])
				if dryRun, ok := args["dry_run"].(bool); ok && dryRun {
					s.record("tool_dry_run", 200, start, toolName, dispatchMethod, auth.role, false, true)
					return MCPResponse{
						Status:  200,
						Headers: mcpBaseHeaders(nil),
						Body: mcpJSONRPCResult(reqID, mcpToolResult(map[string]any{
							"dryRun":       true,
							"pluginActive": true,
							"wouldInvoke": map[string]any{
								"pluginId": entry.pluginID,
								"method":   dispatchMethod,
								"path":     targetPath,
								"query":    query,
							},
							"role":            auth.role,
							"minRole":         entry.minRole,
							"requiresConfirm": entry.requiresConfirm,
							"readOnly":        auth.readOnly,
						}, false)),
					}
				}
				pluginHeaders := mcpSanitizeHeaders(headers)
				pluginHeaders["x-servant-mcp-role"] = auth.role
				if hasConfirm {
					pluginHeaders["x-servant-confirm"] = confirmVal
				}
				return s.dispatchMCPTool(ctx, reqID, toolName, auth.role, start, entry.pluginID, dispatchMethod, targetPath, query, pluginHeaders, args["body"])
			}
		}

		s.record("tool_not_found", 200, start, toolName, "", auth.role, true, true)
		return MCPResponse{
			Status:  200,
			Headers: mcpBaseHeaders(nil),
			Body:    mcpJSONRPCError(reqID, -32602, fmt.Sprintf("Unknown tool: %s", toolName), "TOOL_NOT_FOUND"),
		}

	default:
		s.record("method_not_found", 200, start, "", rpcMethod, auth.role, true, false)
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
	toolName string,
	role string,
	start time.Time,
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
		s.record("tool_error", 500, start, toolName, method, role, true, true)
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
	isErr := res.Status >= 400
	ev := "tool_call"
	if isErr {
		ev = "tool_error"
	}
	s.record(ev, res.Status, start, toolName, method, role, isErr, true)
	return MCPResponse{
		Status:  200,
		Headers: mcpBaseHeaders(nil),
		Body:    mcpJSONRPCResult(reqID, mcpToolResult(res, isErr)),
	}
}
