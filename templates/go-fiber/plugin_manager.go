package main

import (
	"archive/zip"
	"bytes"
	"context"
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"mime"
	"mime/multipart"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/tetratelabs/wazero"
	"github.com/tetratelabs/wazero/api"
	"github.com/tetratelabs/wazero/imports/wasi_snapshot_preview1"
)

const (
	HostRuntime                       = "go-1.27"
	MaxPluginZipBytes                 = 5 * 1024 * 1024   // 5 MiB default
	MaxPluginUncompressedBytes        = 25 * 1024 * 1024  // 25 MiB default
	MaxPluginEntryCount               = 200               // default
	MaxPluginCompressionRatio         = 100
	MaxPluginZipBytesCeiling          = 25 * 1024 * 1024  // 25 MiB hard ceiling (use assetPacks for 100 MiB+)
	MaxPluginUncompressedBytesCeiling = 100 * 1024 * 1024 // 100 MiB hard ceiling
	MaxPluginEntryCountCeiling        = 500
	MaxAssetPackBytes                 = 536870912 // 512 MiB
	MaxUploadBodyBytes                = MaxPluginZipBytesCeiling + 256*1024
	MaxDispatchBodyBytes              = 1024 * 1024
	DefaultWasmMemoryMb               = 64
	DefaultWasmTimeoutMs              = 5000
)

// PluginLimits holds effective archive validation caps derived from env vars and hard ceilings.
type PluginLimits struct {
	MaxPluginZipBytes          int64
	MaxPluginUncompressedBytes uint64
	MaxPluginEntryCount        int
	MaxPluginCompressionRatio  uint64
}

func parseBoundedIntEnv(name string, fallback, minVal, maxVal int64) int64 {
	raw := strings.TrimSpace(os.Getenv(name))
	if raw == "" {
		return fallback
	}
	parsed, err := strconv.ParseInt(raw, 10, 64)
	if err != nil || parsed < minVal {
		return fallback
	}
	if parsed > maxVal {
		return maxVal
	}
	return parsed
}

func parseBoundedIntEnvAsInt(name string, fallback, minVal, maxVal int) int {
	raw := strings.TrimSpace(os.Getenv(name))
	if raw == "" {
		return fallback
	}
	parsed, err := strconv.Atoi(raw)
	if err != nil || parsed < minVal {
		return fallback
	}
	if parsed > maxVal {
		return maxVal
	}
	return parsed
}

// ResolvePluginLimits reads optional env overrides and clamps them to safe hard ceilings.
func ResolvePluginLimits() PluginLimits {
	return PluginLimits{
		MaxPluginZipBytes:          parseBoundedIntEnv("MAX_PLUGIN_ZIP_BYTES", MaxPluginZipBytes, 64*1024, MaxPluginZipBytesCeiling),
		MaxPluginUncompressedBytes: uint64(parseBoundedIntEnv("MAX_PLUGIN_UNCOMPRESSED_BYTES", MaxPluginUncompressedBytes, 256*1024, MaxPluginUncompressedBytesCeiling)),
		MaxPluginEntryCount:        parseBoundedIntEnvAsInt("MAX_PLUGIN_ENTRY_COUNT", MaxPluginEntryCount, 1, MaxPluginEntryCountCeiling),
		MaxPluginCompressionRatio:  MaxPluginCompressionRatio,
	}
}

var (
	pluginIDRe    = regexp.MustCompile(`^[a-z0-9][a-z0-9-]{1,48}$`)
	semverRe      = regexp.MustCompile(`^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*)(?:\.(?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*))*))?(?:\+([0-9a-zA-Z-]+(?:\.[0-9a-zA-Z-]+)*))?$`)
	entryCharsRe  = regexp.MustCompile(`^[a-zA-Z0-9._/-]+\.(mjs|py|wasm|php)$`)
	routeCharsRe  = regexp.MustCompile(`^/[a-zA-Z0-9/_.:*-]*$`)
	permRe        = regexp.MustCompile(`^(http:outbound|storage:plugin-rw|db:postgres|env:read:[A-Z][A-Z0-9_]{0,63})$`)
	assetSourceRe = regexp.MustCompile(`^(https://|agent-hub://)[^\s@#]+$`)
	assetMountRe  = regexp.MustCompile(`^[a-zA-Z0-9._/-]+$`)
	sha256Re      = regexp.MustCompile(`^[a-f0-9]{64}$`)
	winDriveRe    = regexp.MustCompile(`^[A-Za-z]:`)

	allowedRuntimes = map[string]bool{
		"node-26":     true,
		"python-3.15": true,
		"go-1.27":     true,
		"php-8.6":     true,
	}
	allowedMethods = map[string]bool{
		"GET": true, "POST": true, "PUT": true, "PATCH": true,
		"DELETE": true, "HEAD": true, "OPTIONS": true, "ALL": true,
	}
	allowedMinRoles = map[string]bool{
		"readonly": true,
		"operator": true,
		"pg-admin": true,
	}
	allowedManifestKeys = map[string]bool{
		"id": true, "name": true, "version": true, "runtime": true,
		"entry": true, "description": true, "routes": true,
		"permissions": true, "limits": true, "assetPacks": true, "checksumSha256": true,
	}
	strippedHeaders = map[string]bool{
		"authorization":             true,
		"cookie":                    true,
		"proxy-authorization":       true,
		"x-admin-token":             true,
		"x-forwarded-authorization": true,
	}
)

// PluginHTTPError maps plugin control-plane and dispatch errors to the shared OpenAPI ErrorEnvelope.
type PluginHTTPError struct {
	Status  int
	Code    string
	Message string
	Details map[string]any
}

func (e *PluginHTTPError) Error() string {
	return fmt.Sprintf("%s (%d): %s", e.Code, e.Status, e.Message)
}

func (e *PluginHTTPError) ToEnvelope() map[string]any {
	env := map[string]any{
		"error":   true,
		"code":    e.Code,
		"message": e.Message,
	}
	if e.Details != nil {
		env["details"] = e.Details
	}
	return env
}

func newPluginError(status int, code, message string) *PluginHTTPError {
	return &PluginHTTPError{Status: status, Code: code, Message: message}
}

func newPluginErrorDetails(status int, code, message string, details map[string]any) *PluginHTTPError {
	return &PluginHTTPError{Status: status, Code: code, Message: message, Details: details}
}

type ManifestRoute struct {
	Method          string         `json:"method"`
	Path            string         `json:"path"`
	Description     string         `json:"description,omitempty"`
	ReadOnly        *bool          `json:"readOnly,omitempty"`
	MinRole         string         `json:"minRole,omitempty"`
	Destructive     *bool          `json:"destructive,omitempty"`
	RequiresConfirm *bool          `json:"requiresConfirm,omitempty"`
	InputSchema     map[string]any `json:"inputSchema,omitempty"`
	OutputSchema    map[string]any `json:"outputSchema,omitempty"`
}

type ManifestLimits struct {
	MaxMemoryMb *int `json:"maxMemoryMb,omitempty"`
	TimeoutMs   *int `json:"timeoutMs,omitempty"`
}

type AssetPack struct {
	ID          string `json:"id"`
	Source      string `json:"source"`
	Sha256      string `json:"sha256"`
	SizeBytes   *int64 `json:"sizeBytes,omitempty"`
	MountPath   string `json:"mountPath,omitempty"`
	Required    *bool  `json:"required,omitempty"`
	Description string `json:"description,omitempty"`
}

type Manifest struct {
	ID             string          `json:"id"`
	Name           string          `json:"name"`
	Version        string          `json:"version"`
	Runtime        string          `json:"runtime"`
	Entry          string          `json:"entry"`
	Description    string          `json:"description,omitempty"`
	Routes         []ManifestRoute `json:"routes"`
	Permissions    []string        `json:"permissions"`
	Limits         *ManifestLimits `json:"limits,omitempty"`
	AssetPacks     []AssetPack     `json:"assetPacks,omitempty"`
	ChecksumSha256 string          `json:"checksumSha256"`
}

type PluginVersionRecord struct {
	Version        string          `json:"version"`
	Runtime        string          `json:"runtime"`
	Name           string          `json:"name"`
	Entry          string          `json:"entry"`
	InstallPath    string          `json:"installPath"`
	Routes         []ManifestRoute `json:"routes"`
	Permissions    []string        `json:"permissions"`
	Limits         *ManifestLimits `json:"limits,omitempty"`
	ChecksumSha256 string          `json:"checksumSha256"`
	InstalledAt    string          `json:"installedAt"`
}

type PluginRecord struct {
	ID            string                         `json:"id"`
	Status        string                         `json:"status"`
	ActiveVersion *string                        `json:"activeVersion"`
	ActivatedAt   *string                        `json:"activatedAt"`
	Versions      map[string]PluginVersionRecord `json:"versions"`
}

type Registry struct {
	SchemaVersion int                      `json:"schemaVersion"`
	Revision      int                      `json:"revision"`
	UpdatedAt     string                   `json:"updatedAt"`
	Plugins       map[string]*PluginRecord `json:"plugins"`
}

type PluginSummary struct {
	ID                string          `json:"id"`
	Name              string          `json:"name"`
	Version           *string         `json:"version"`
	Runtime           string          `json:"runtime"`
	Status            string          `json:"status"`
	Routes            []ManifestRoute `json:"routes"`
	ActivatedAt       *string         `json:"activatedAt"`
	InstalledVersions []string        `json:"installedVersions"`
}

type DispatchRequest struct {
	Method  string            `json:"method"`
	Path    string            `json:"path"`
	Query   map[string]string `json:"query"`
	Headers map[string]string `json:"headers"`
	Body    any               `json:"body"`
}

type DispatchResponse struct {
	Status  int               `json:"status"`
	Headers map[string]string `json:"headers,omitempty"`
	Body    any               `json:"body"`
}

type activePlugin struct {
	pluginID   string
	version    string
	routes     []ManifestRoute
	timeout    time.Duration
	runtime    wazero.Runtime
	compiled   wazero.CompiledModule
	mod        api.Module
	allocFn    api.Function
	deallocFn  api.Function
	handleFn   api.Function
	teardownFn api.Function
	baseCtx    context.Context
	cancel     context.CancelFunc
	execSem    chan struct{}
	wg         sync.WaitGroup
	closed     atomic.Bool
	closeOnce  sync.Once
}

func (ap *activePlugin) retain() bool {
	if ap.closed.Load() {
		return false
	}
	ap.wg.Add(1)
	if ap.closed.Load() {
		ap.wg.Done()
		return false
	}
	return true
}

func (ap *activePlugin) release() {
	ap.wg.Done()
}

func (ap *activePlugin) invoke(reqCtx context.Context, req DispatchRequest) (*DispatchResponse, error) {
	if ap.closed.Load() {
		return nil, newPluginError(404, "PLUGIN_INACTIVE", fmt.Sprintf("Plugin %q is inactive", ap.pluginID))
	}

	callCtx, cancel := context.WithTimeout(reqCtx, ap.timeout)
	defer cancel()
	stopCancel := context.AfterFunc(ap.baseCtx, cancel)
	defer stopCancel()

	select {
	case ap.execSem <- struct{}{}:
		defer func() { <-ap.execSem }()
	case <-callCtx.Done():
		if ap.closed.Load() {
			return nil, newPluginError(503, "PLUGIN_INACTIVE", "Plugin deactivated during request")
		}
		return nil, newPluginError(504, "PLUGIN_LOAD_FAILED", fmt.Sprintf("Plugin %q request timed out", ap.pluginID))
	}

	if ap.closed.Load() {
		return nil, newPluginError(503, "PLUGIN_INACTIVE", "Plugin deactivated during request")
	}

	reqBytes, err := json.Marshal(req)
	if err != nil {
		return nil, newPluginError(400, "INVALID_MANIFEST", "Failed to serialize request payload")
	}

	allocRes, err := ap.allocFn.Call(callCtx, uint64(len(reqBytes)))
	if err != nil {
		if ap.closed.Load() {
			return nil, newPluginError(503, "PLUGIN_INACTIVE", "Plugin deactivated during request")
		}
		if errors.Is(callCtx.Err(), context.DeadlineExceeded) {
			return nil, newPluginError(504, "PLUGIN_LOAD_FAILED", fmt.Sprintf("Plugin %q request timed out", ap.pluginID))
		}
		return nil, newPluginError(500, "PLUGIN_LOAD_FAILED", fmt.Sprintf("WASM alloc failed: %v", err))
	}
	if len(allocRes) == 0 {
		return nil, newPluginError(500, "PLUGIN_LOAD_FAILED", "WASM alloc returned no pointer")
	}

	reqPtr := uint32(allocRes[0])
	mem := ap.mod.Memory()
	if mem == nil {
		return nil, newPluginError(500, "PLUGIN_LOAD_FAILED", "WASM module has no exported memory")
	}
	if len(reqBytes) > 0 {
		if reqPtr == 0 || !mem.Write(reqPtr, reqBytes) {
			return nil, newPluginError(500, "PLUGIN_LOAD_FAILED", "WASM memory write out of bounds")
		}
	}
	if ap.deallocFn != nil {
		defer func() {
			if !ap.closed.Load() {
				dCtx, dCancel := context.WithTimeout(context.Background(), 200*time.Millisecond)
				defer dCancel()
				_, _ = ap.deallocFn.Call(dCtx, uint64(reqPtr), uint64(len(reqBytes)))
			}
		}()
	}

	handleRes, err := ap.handleFn.Call(callCtx, uint64(reqPtr), uint64(len(reqBytes)))
	if err != nil {
		if ap.closed.Load() {
			return nil, newPluginError(503, "PLUGIN_INACTIVE", "Plugin deactivated during request")
		}
		if errors.Is(callCtx.Err(), context.DeadlineExceeded) {
			return nil, newPluginError(504, "PLUGIN_LOAD_FAILED", fmt.Sprintf("Plugin %q request timed out", ap.pluginID))
		}
		return nil, newPluginError(500, "PLUGIN_LOAD_FAILED", fmt.Sprintf("WASM handle trapped: %v", err))
	}
	if len(handleRes) == 0 || handleRes[0] == 0 {
		return nil, newPluginError(500, "PLUGIN_LOAD_FAILED", "WASM handle returned empty response")
	}

	packed := handleRes[0]
	respPtr := uint32(packed >> 32)
	respLen := uint32(packed & 0xffffffff)
	if respLen == 0 {
		return nil, newPluginError(500, "PLUGIN_LOAD_FAILED", "WASM handle returned zero-length response")
	}

	respView, ok := mem.Read(respPtr, respLen)
	if !ok {
		return nil, newPluginError(500, "PLUGIN_LOAD_FAILED", "WASM response pointer out of bounds")
	}
	respCopy := bytes.Clone(respView)

	if ap.deallocFn != nil && !ap.closed.Load() {
		dCtx, dCancel := context.WithTimeout(context.Background(), 200*time.Millisecond)
		_, _ = ap.deallocFn.Call(dCtx, uint64(respPtr), uint64(respLen))
		dCancel()
	}

	var parsed DispatchResponse
	if err := json.Unmarshal(respCopy, &parsed); err != nil {
		return nil, newPluginError(500, "PLUGIN_LOAD_FAILED", fmt.Sprintf("WASM response is invalid JSON: %v", err))
	}
	if parsed.Status == 0 {
		parsed.Status = 200
	}
	return &parsed, nil
}

func (ap *activePlugin) close(ctx context.Context) {
	ap.closeOnce.Do(func() {
		ap.closed.Store(true)
		ap.cancel()
		ap.wg.Wait()

		closeCtx, cancel := context.WithTimeout(ctx, 2*time.Second)
		defer cancel()

		if ap.teardownFn != nil {
			_, _ = ap.teardownFn.Call(closeCtx)
		}
		if ap.mod != nil {
			_ = ap.mod.Close(closeCtx)
		}
		if ap.compiled != nil {
			_ = ap.compiled.Close(closeCtx)
		}
		if ap.runtime != nil {
			_ = ap.runtime.Close(closeCtx)
		}
	})
}

// ConstantTimeTokenEqual compares two secrets in constant time.
func ConstantTimeTokenEqual(expected, provided string) bool {
	if expected == "" || provided == "" {
		return false
	}
	return subtle.ConstantTimeCompare([]byte(expected), []byte(provided)) == 1
}

// ValidateAdminBearerAuth enforces fail-closed Bearer ADMIN_TOKEN authorization.
func ValidateAdminBearerAuth(adminTokenEnv, authHeader string) *PluginHTTPError {
	configured := strings.TrimSpace(adminTokenEnv)
	if configured == "" {
		return newPluginError(503, "ADMIN_TOKEN_UNCONFIGURED", "ADMIN_TOKEN is not configured")
	}
	if !strings.HasPrefix(authHeader, "Bearer ") {
		return newPluginError(401, "UNAUTHORIZED", "Missing or invalid Bearer token")
	}
	token := strings.TrimSpace(strings.TrimPrefix(authHeader, "Bearer "))
	if !ConstantTimeTokenEqual(configured, token) {
		return newPluginError(401, "UNAUTHORIZED", "Invalid Bearer token")
	}
	return nil
}

// ValidateZipEntrySafety rejects Zip Slip paths, null bytes, Windows drives, and POSIX symlinks.
func ValidateZipEntrySafety(entryName string, externalAttrs uint32) (string, *PluginHTTPError) {
	if entryName == "" || strings.ContainsRune(entryName, '\x00') {
		return "", newPluginError(400, "ZIP_SLIP_DETECTED", "Empty or null-byte entry path")
	}
	unixMode := (externalAttrs >> 16) & 0o170000
	if unixMode == 0o120000 {
		return "", newPluginError(400, "SYMLINK_REJECTED", fmt.Sprintf("Symbolic link rejected: %s", entryName))
	}
	if strings.HasPrefix(entryName, "/") || strings.HasPrefix(entryName, `\`) || winDriveRe.MatchString(entryName) {
		return "", newPluginError(400, "ZIP_SLIP_DETECTED", fmt.Sprintf("Absolute or drive path rejected: %s", entryName))
	}
	posix := strings.ReplaceAll(entryName, `\`, "/")
	segments := strings.Split(posix, "/")
	cleanSegs := make([]string, 0, len(segments))
	for _, seg := range segments {
		if seg == ".." {
			return "", newPluginError(400, "ZIP_SLIP_DETECTED", fmt.Sprintf("Parent traversal rejected: %s", entryName))
		}
		if seg != "" && seg != "." {
			cleanSegs = append(cleanSegs, seg)
		}
	}
	normalized := strings.Join(cleanSegs, "/")
	if normalized == "" {
		return "", newPluginError(400, "ZIP_SLIP_DETECTED", fmt.Sprintf("Empty normalized path: %s", entryName))
	}
	return normalized, nil
}

// ExtractZipBytesFromRequest extracts the uploaded .zip bytes from raw application/zip or multipart/form-data.
func ExtractZipBytesFromRequest(contentType string, rawBody []byte) ([]byte, error) {
	limits := ResolvePluginLimits()
	if len(rawBody) == 0 {
		return nil, newPluginError(400, "INVALID_ARCHIVE", "Empty upload body")
	}
	lowerCT := strings.ToLower(contentType)
	if strings.Contains(lowerCT, "multipart/form-data") {
		_, params, err := mime.ParseMediaType(contentType)
		if err != nil || params["boundary"] == "" {
			return nil, newPluginError(400, "INVALID_ARCHIVE", "Invalid multipart/form-data payload")
		}
		mr := multipart.NewReader(bytes.NewReader(rawBody), params["boundary"])
		for {
			part, err := mr.NextPart()
			if errors.Is(err, io.EOF) {
				break
			}
			if err != nil {
				return nil, newPluginError(400, "INVALID_ARCHIVE", "Invalid multipart/form-data payload")
			}
			if part.FormName() == "file" {
				data, readErr := io.ReadAll(io.LimitReader(part, limits.MaxPluginZipBytes+1))
				_ = part.Close()
				if readErr != nil {
					return nil, newPluginError(400, "INVALID_ARCHIVE", "Failed reading multipart file field")
				}
				if int64(len(data)) > limits.MaxPluginZipBytes {
					return nil, newPluginError(413, "ARCHIVE_TOO_LARGE", fmt.Sprintf("Archive exceeds %d byte limit", limits.MaxPluginZipBytes))
				}
				if len(data) == 0 {
					return nil, newPluginError(400, "INVALID_ARCHIVE", "Uploaded file is empty")
				}
				return data, nil
			}
			_ = part.Close()
		}
		return nil, newPluginError(400, "INVALID_ARCHIVE", `Multipart upload requires a binary "file" field`)
	}

	if int64(len(rawBody)) > limits.MaxPluginZipBytes {
		return nil, newPluginError(413, "ARCHIVE_TOO_LARGE", fmt.Sprintf("Archive exceeds %d byte limit", limits.MaxPluginZipBytes))
	}
	return rawBody, nil
}

// ExtractZipSafely validates archive limits, Zip Slip, symlinks, and zip bombs using archive/zip.
func ExtractZipSafely(zipBytes []byte) (map[string][]byte, error) {
	limits := ResolvePluginLimits()
	if int64(len(zipBytes)) > limits.MaxPluginZipBytes {
		return nil, newPluginError(413, "ARCHIVE_TOO_LARGE", fmt.Sprintf("Archive exceeds %d byte limit", limits.MaxPluginZipBytes))
	}
	if len(zipBytes) < 22 {
		return nil, newPluginError(400, "INVALID_ARCHIVE", "Uploaded payload is not a valid ZIP archive")
	}

	zr, err := zip.NewReader(bytes.NewReader(zipBytes), int64(len(zipBytes)))
	if err != nil {
		return nil, newPluginError(400, "INVALID_ARCHIVE", fmt.Sprintf("Uploaded payload is not a valid ZIP archive: %v", err))
	}

	if len(zr.File) > limits.MaxPluginEntryCount {
		return nil, newPluginError(413, "ARCHIVE_TOO_LARGE", fmt.Sprintf("Archive contains %d entries, exceeding cap of %d", len(zr.File), limits.MaxPluginEntryCount))
	}

	var totalDeclared uint64
	var totalActual uint64
	entryCount := 0
	files := make(map[string][]byte, len(zr.File))

	for _, f := range zr.File {
		if f.Flags&0x0001 != 0 {
			return nil, newPluginError(400, "INVALID_ARCHIVE", "Encrypted ZIP entries are not supported")
		}
		if f.Mode()&os.ModeSymlink != 0 {
			return nil, newPluginError(400, "SYMLINK_REJECTED", fmt.Sprintf("Symbolic link rejected: %s", f.Name))
		}
		normPath, safetyErr := ValidateZipEntrySafety(f.Name, f.ExternalAttrs)
		if safetyErr != nil {
			return nil, safetyErr
		}
		if strings.HasSuffix(f.Name, "/") || f.FileInfo().IsDir() {
			continue
		}

		entryCount++
		if entryCount > limits.MaxPluginEntryCount {
			return nil, newPluginError(413, "ARCHIVE_TOO_LARGE", fmt.Sprintf("Archive exceeds maximum entry count of %d", limits.MaxPluginEntryCount))
		}

		if f.UncompressedSize64 > limits.MaxPluginUncompressedBytes || totalDeclared > limits.MaxPluginUncompressedBytes-f.UncompressedSize64 {
			return nil, newPluginError(413, "ZIP_BOMB_DETECTED", fmt.Sprintf("Archive exceeds %d uncompressed byte limit", limits.MaxPluginUncompressedBytes))
		}
		totalDeclared += f.UncompressedSize64

		if f.UncompressedSize64 > 64*1024 && f.CompressedSize64 > 0 && f.UncompressedSize64/f.CompressedSize64 > limits.MaxPluginCompressionRatio {
			return nil, newPluginError(413, "ZIP_BOMB_DETECTED", fmt.Sprintf("Entry %s exceeds maximum compression ratio", normPath))
		}

		rc, openErr := f.Open()
		if openErr != nil {
			return nil, newPluginError(400, "INVALID_ARCHIVE", fmt.Sprintf("ZIP decompression failed: %v", openErr))
		}
		remaining := int64(limits.MaxPluginUncompressedBytes - totalActual)
		data, readErr := io.ReadAll(io.LimitReader(rc, remaining+1))
		_ = rc.Close()
		if readErr != nil {
			return nil, newPluginError(400, "INVALID_ARCHIVE", fmt.Sprintf("ZIP decompression failed: %v", readErr))
		}
		if int64(len(data)) > remaining {
			return nil, newPluginError(413, "ZIP_BOMB_DETECTED", fmt.Sprintf("Archive exceeds %d uncompressed byte limit", limits.MaxPluginUncompressedBytes))
		}
		totalActual += uint64(len(data))
		if totalActual > 64*1024 && uint64(len(zipBytes)) > 0 && totalActual/uint64(len(zipBytes)) > limits.MaxPluginCompressionRatio {
			return nil, newPluginError(413, "ZIP_BOMB_DETECTED", "Archive exceeds maximum decompression ratio")
		}

		files[normPath] = data
	}

	return files, nil
}

func jsonInt(v any) (int, bool) {
	num, ok := v.(json.Number)
	if !ok {
		return 0, false
	}
	s := num.String()
	if strings.ContainsAny(s, ".eE") {
		return 0, false
	}
	val, err := strconv.Atoi(s)
	if err != nil {
		return 0, false
	}
	return val, true
}

// ValidateManifest validates manifest.json strictly against docs/plugin-contract/manifest.schema.json.
func ValidateManifest(raw []byte) (*Manifest, *PluginHTTPError) {
	dec := json.NewDecoder(bytes.NewReader(raw))
	dec.UseNumber()
	var obj map[string]any
	if err := dec.Decode(&obj); err != nil || obj == nil {
		return nil, newPluginError(400, "INVALID_MANIFEST", "manifest.json contains invalid JSON")
	}
	var extra any
	if err := dec.Decode(&extra); !errors.Is(err, io.EOF) {
		return nil, newPluginError(400, "INVALID_MANIFEST", "manifest.json contains trailing JSON data")
	}

	var errs []string
	for k := range obj {
		if !allowedManifestKeys[k] {
			errs = append(errs, fmt.Sprintf("Unexpected property: %s", k))
		}
	}

	manifest := &Manifest{
		Permissions: []string{},
	}

	if idVal, ok := obj["id"].(string); !ok || !pluginIDRe.MatchString(idVal) {
		errs = append(errs, "id must match ^[a-z0-9][a-z0-9-]{1,48}$")
	} else {
		manifest.ID = idVal
	}

	if nameVal, ok := obj["name"].(string); !ok || len(nameVal) < 1 || len(nameVal) > 80 {
		errs = append(errs, "name must be 1..80 characters")
	} else {
		manifest.Name = nameVal
	}

	if verVal, ok := obj["version"].(string); !ok || !semverRe.MatchString(verVal) {
		errs = append(errs, "version must be valid SemVer")
	} else {
		manifest.Version = verVal
	}

	if rtVal, ok := obj["runtime"].(string); !ok || !allowedRuntimes[rtVal] {
		errs = append(errs, "runtime must be node-26, python-3.15, go-1.27, or php-8.6")
	} else {
		manifest.Runtime = rtVal
	}

	if entryVal, ok := obj["entry"].(string); !ok || len(entryVal) < 1 || len(entryVal) > 128 ||
		strings.HasPrefix(entryVal, "/") || strings.HasPrefix(entryVal, `\`) ||
		strings.Contains(entryVal, "..") || winDriveRe.MatchString(entryVal) || !entryCharsRe.MatchString(entryVal) {
		errs = append(errs, "entry must be a safe relative .mjs, .py, .wasm, or .php path")
	} else {
		manifest.Entry = entryVal
	}

	if rawDesc, hasDesc := obj["description"]; hasDesc {
		descVal, ok := rawDesc.(string)
		if !ok || len(descVal) > 500 {
			errs = append(errs, "description must be a string <= 500 chars")
		} else {
			manifest.Description = descVal
		}
	}

	rawRoutes, ok := obj["routes"].([]any)
	if !ok || len(rawRoutes) < 1 || len(rawRoutes) > 64 {
		errs = append(errs, "routes must be a non-empty array (max 64)")
	} else {
		manifest.Routes = make([]ManifestRoute, 0, len(rawRoutes))
		for idx, item := range rawRoutes {
			rm, ok := item.(map[string]any)
			if !ok {
				errs = append(errs, fmt.Sprintf("routes[%d] must be an object", idx))
				continue
			}
			for rk := range rm {
				if rk != "method" && rk != "path" && rk != "description" && rk != "readOnly" && rk != "minRole" && rk != "destructive" && rk != "requiresConfirm" && rk != "inputSchema" && rk != "outputSchema" {
					errs = append(errs, fmt.Sprintf("routes[%d] has unexpected property: %s", idx, rk))
				}
			}
			mVal, mOk := rm["method"].(string)
			if !mOk || !allowedMethods[mVal] {
				errs = append(errs, fmt.Sprintf("routes[%d].method is invalid", idx))
			}
			pVal, pOk := rm["path"].(string)
			if !pOk || strings.Contains(pVal, "..") || !routeCharsRe.MatchString(pVal) {
				errs = append(errs, fmt.Sprintf("routes[%d].path must start with / without ..", idx))
			}
			route := ManifestRoute{Method: mVal, Path: pVal}
			if rawDesc, exists := rm["description"]; exists && rawDesc != nil {
				desc, dOk := rawDesc.(string)
				if !dOk || len(desc) > 280 {
					errs = append(errs, fmt.Sprintf("routes[%d].description must be a string <= 280 chars", idx))
				} else {
					route.Description = desc
				}
			}
			if rawRO, exists := rm["readOnly"]; exists && rawRO != nil {
				ro, roOk := rawRO.(bool)
				if !roOk {
					errs = append(errs, fmt.Sprintf("routes[%d].readOnly must be a boolean", idx))
				} else {
					roCopy := ro
					route.ReadOnly = &roCopy
				}
			}
			if rawMR, exists := rm["minRole"]; exists && rawMR != nil {
				mr, mrOk := rawMR.(string)
				if !mrOk || !allowedMinRoles[mr] {
					errs = append(errs, fmt.Sprintf("routes[%d].minRole must be readonly, operator, or pg-admin", idx))
				} else {
					route.MinRole = mr
				}
			}
			if rawDest, exists := rm["destructive"]; exists && rawDest != nil {
				dv, dOk := rawDest.(bool)
				if !dOk {
					errs = append(errs, fmt.Sprintf("routes[%d].destructive must be a boolean", idx))
				} else {
					dCopy := dv
					route.Destructive = &dCopy
				}
			}
			if rawConf, exists := rm["requiresConfirm"]; exists && rawConf != nil {
				cv, cOk := rawConf.(bool)
				if !cOk {
					errs = append(errs, fmt.Sprintf("routes[%d].requiresConfirm must be a boolean", idx))
				} else {
					cCopy := cv
					route.RequiresConfirm = &cCopy
				}
			}
			if rawIn, exists := rm["inputSchema"]; exists && rawIn != nil {
				inMap, inOk := rawIn.(map[string]any)
				if !inOk {
					errs = append(errs, fmt.Sprintf("routes[%d].inputSchema must be an object", idx))
				} else {
					route.InputSchema = inMap
				}
			}
			if rawOut, exists := rm["outputSchema"]; exists && rawOut != nil {
				outMap, outOk := rawOut.(map[string]any)
				if !outOk {
					errs = append(errs, fmt.Sprintf("routes[%d].outputSchema must be an object", idx))
				} else {
					route.OutputSchema = outMap
				}
			}
			manifest.Routes = append(manifest.Routes, route)
		}
	}

	if rawPerms, hasPerms := obj["permissions"]; hasPerms {
		permsArr, ok := rawPerms.([]any)
		if !ok || len(permsArr) > 32 {
			errs = append(errs, "permissions must be an array (max 32)")
		} else {
			seen := make(map[string]bool, len(permsArr))
			for _, item := range permsArr {
				pStr, ok := item.(string)
				if !ok || !permRe.MatchString(pStr) || seen[pStr] {
					errs = append(errs, fmt.Sprintf("invalid or duplicate permission: %v", item))
				} else {
					seen[pStr] = true
					manifest.Permissions = append(manifest.Permissions, pStr)
				}
			}
		}
	}

	if rawLimits, hasLimits := obj["limits"]; hasLimits {
		limMap, ok := rawLimits.(map[string]any)
		if !ok {
			errs = append(errs, "limits must be an object")
		} else {
			limits := &ManifestLimits{}
			for lk := range limMap {
				if lk != "maxMemoryMb" && lk != "timeoutMs" {
					errs = append(errs, fmt.Sprintf("Unexpected limits property: %s", lk))
				}
			}
			if rawMem, ok := limMap["maxMemoryMb"]; ok {
				val, valid := jsonInt(rawMem)
				if !valid || val < 4 || val > 256 {
					errs = append(errs, "limits.maxMemoryMb must be integer 4..256")
				} else {
					limits.MaxMemoryMb = &val
				}
			}
			if rawTO, ok := limMap["timeoutMs"]; ok {
				val, valid := jsonInt(rawTO)
				if !valid || val < 50 || val > 30000 {
					errs = append(errs, "limits.timeoutMs must be integer 50..30000")
				} else {
					limits.TimeoutMs = &val
				}
			}
			manifest.Limits = limits
		}
	}

	if rawPacks, hasPacks := obj["assetPacks"]; hasPacks && rawPacks != nil {
		packsArr, ok := rawPacks.([]any)
		if !ok || len(packsArr) > 16 {
			errs = append(errs, "assetPacks must be an array (max 16)")
		} else {
			seenPacks := make(map[string]bool, len(packsArr))
			manifest.AssetPacks = make([]AssetPack, 0, len(packsArr))
			for idx, item := range packsArr {
				pm, ok := item.(map[string]any)
				if !ok {
					errs = append(errs, fmt.Sprintf("assetPacks[%d] must be an object", idx))
					continue
				}
				for pk := range pm {
					if pk != "id" && pk != "source" && pk != "sha256" && pk != "sizeBytes" && pk != "mountPath" && pk != "required" && pk != "description" {
						errs = append(errs, fmt.Sprintf("assetPacks[%d] has unexpected property: %s", idx, pk))
					}
				}
				pack := AssetPack{}
				pid, pidOk := pm["id"].(string)
				if !pidOk || !pluginIDRe.MatchString(pid) || seenPacks[pid] {
					errs = append(errs, fmt.Sprintf("assetPacks[%d].id is invalid or duplicate", idx))
				} else {
					seenPacks[pid] = true
					pack.ID = pid
				}
				src, srcOk := pm["source"].(string)
				if !srcOk || len(src) < 10 || len(src) > 512 || !assetSourceRe.MatchString(src) {
					errs = append(errs, fmt.Sprintf("assetPacks[%d].source must be an https:// or agent-hub:// URI without credentials", idx))
				} else {
					pack.Source = src
				}
				psha, pshaOk := pm["sha256"].(string)
				if !pshaOk || !sha256Re.MatchString(psha) {
					errs = append(errs, fmt.Sprintf("assetPacks[%d].sha256 must be a 64-char lowercase hex string", idx))
				} else {
					pack.Sha256 = psha
				}
				if rawSize, exists := pm["sizeBytes"]; exists && rawSize != nil {
					sz, szOk := jsonInt(rawSize)
					if !szOk || sz < 1 || int64(sz) > MaxAssetPackBytes {
						errs = append(errs, fmt.Sprintf("assetPacks[%d].sizeBytes must be integer 1..%d", idx, MaxAssetPackBytes))
					} else {
						sz64 := int64(sz)
						pack.SizeBytes = &sz64
					}
				}
				if rawMount, exists := pm["mountPath"]; exists && rawMount != nil {
					mp, mpOk := rawMount.(string)
					if !mpOk || len(mp) < 1 || len(mp) > 128 || strings.HasPrefix(mp, "/") || strings.Contains(mp, "..") || !assetMountRe.MatchString(mp) {
						errs = append(errs, fmt.Sprintf("assetPacks[%d].mountPath must be a safe relative POSIX path", idx))
					} else {
						pack.MountPath = mp
					}
				}
				if rawReq, exists := pm["required"]; exists && rawReq != nil {
					rv, rOk := rawReq.(bool)
					if !rOk {
						errs = append(errs, fmt.Sprintf("assetPacks[%d].required must be a boolean", idx))
					} else {
						rCopy := rv
						pack.Required = &rCopy
					}
				}
				if rawDesc, exists := pm["description"]; exists && rawDesc != nil {
					dv, dOk := rawDesc.(string)
					if !dOk || len(dv) > 240 {
						errs = append(errs, fmt.Sprintf("assetPacks[%d].description must be a string <= 240 chars", idx))
					} else {
						pack.Description = dv
					}
				}
				manifest.AssetPacks = append(manifest.AssetPacks, pack)
			}
		}
	}

	if shaVal, ok := obj["checksumSha256"].(string); !ok || !sha256Re.MatchString(shaVal) {
		errs = append(errs, "checksumSha256 must be a 64-char lowercase hex string")
	} else {
		manifest.ChecksumSha256 = shaVal
	}

	if len(errs) > 0 {
		sort.Strings(errs)
		return nil, newPluginErrorDetails(400, "INVALID_MANIFEST", "manifest.json failed schema validation", map[string]any{
			"errors": errs,
		})
	}
	return manifest, nil
}

func resolveConfinedPath(baseDir string, elem ...string) (string, error) {
	absBase, err := filepath.Abs(baseDir)
	if err != nil {
		return "", newPluginError(400, "ZIP_SLIP_DETECTED", "Invalid base path")
	}
	parts := append([]string{absBase}, elem...)
	target := filepath.Join(parts...)
	absTarget, err := filepath.Abs(target)
	if err != nil {
		return "", newPluginError(400, "ZIP_SLIP_DETECTED", "Invalid target path")
	}
	if absTarget != absBase && !strings.HasPrefix(absTarget, absBase+string(filepath.Separator)) {
		return "", newPluginError(400, "ZIP_SLIP_DETECTED", "Path escapes confined directory")
	}
	return absTarget, nil
}

func normalizeSubpath(rawSubpath string) string {
	if rawSubpath == "" || rawSubpath == "/" {
		return "/"
	}
	cleaned := rawSubpath
	if !strings.HasPrefix(cleaned, "/") {
		cleaned = "/" + cleaned
	}
	if len(cleaned) > 1 && strings.HasSuffix(cleaned, "/") {
		cleaned = strings.TrimRight(cleaned, "/")
		if cleaned == "" {
			return "/"
		}
	}
	return cleaned
}

func routeMatches(routes []ManifestRoute, method, reqPath string) bool {
	normMethod := strings.ToUpper(strings.TrimSpace(method))
	if normMethod == "" {
		normMethod = "GET"
	}
	var targetSegs []string
	if reqPath != "/" {
		targetSegs = strings.Split(strings.TrimPrefix(reqPath, "/"), "/")
	}

	for _, route := range routes {
		rm := strings.ToUpper(strings.TrimSpace(route.Method))
		if rm == "" {
			rm = "ALL"
		}
		if rm != "ALL" && rm != normMethod {
			continue
		}
		pattern := normalizeSubpath(route.Path)
		if pattern == "/*" || pattern == "*" || pattern == reqPath {
			return true
		}

		var patSegs []string
		if pattern != "/" {
			patSegs = strings.Split(strings.TrimPrefix(pattern, "/"), "/")
		}

		matched := true
		pi, ti := 0, 0
		for pi < len(patSegs) {
			pSeg := patSegs[pi]
			if pSeg == "*" {
				return true
			}
			if ti >= len(targetSegs) {
				matched = false
				break
			}
			if strings.HasPrefix(pSeg, ":") && len(pSeg) > 1 {
				pi++
				ti++
				continue
			}
			if pSeg != targetSegs[ti] {
				matched = false
				break
			}
			pi++
			ti++
		}
		if matched && pi == len(patSegs) && ti == len(targetSegs) {
			return true
		}
	}
	return false
}

func sanitizeDispatchHeaders(headers map[string]string) map[string]string {
	clean := make(map[string]string, len(headers))
	for k, v := range headers {
		lower := strings.ToLower(strings.TrimSpace(k))
		if lower == "" || strippedHeaders[lower] {
			continue
		}
		clean[lower] = v
	}
	return clean
}

func randomHexToken() string {
	var buf [16]byte
	if _, err := rand.Read(buf[:]); err != nil {
		return strconv.FormatInt(time.Now().UnixNano(), 16)
	}
	return hex.EncodeToString(buf[:])
}

func utcNowISO() string {
	return time.Now().UTC().Format(time.RFC3339Nano)
}

func toPluginSummary(rec *PluginRecord) PluginSummary {
	versions := make([]string, 0, len(rec.Versions))
	for v := range rec.Versions {
		versions = append(versions, v)
	}
	sort.Strings(versions)

	var displayVer *string
	if rec.ActiveVersion != nil && *rec.ActiveVersion != "" {
		v := *rec.ActiveVersion
		displayVer = &v
	} else if len(versions) > 0 {
		v := versions[len(versions)-1]
		displayVer = &v
	}

	name := rec.ID
	runtimeName := HostRuntime
	routes := []ManifestRoute{}
	if displayVer != nil {
		if meta, ok := rec.Versions[*displayVer]; ok {
			name = meta.Name
			runtimeName = meta.Runtime
			if meta.Routes != nil {
				routes = meta.Routes
			}
		}
	}

	return PluginSummary{
		ID:                rec.ID,
		Name:              name,
		Version:           displayVer,
		Runtime:           runtimeName,
		Status:            rec.Status,
		Routes:            routes,
		ActivatedAt:       rec.ActivatedAt,
		InstalledVersions: versions,
	}
}

// PluginManager manages dynamic .wasm plugin archives, registry persistence, and wazero sandboxes.
type PluginManager struct {
	mu            sync.RWMutex
	dataDir       string
	pluginsDir    string
	registryPath  string
	getAdminToken func() string
	registry      *Registry
	active        map[string]*activePlugin
}

type ManagerOptions struct {
	DataDir       string
	GetAdminToken func() string
}

func NewPluginManager(opts ManagerOptions) *PluginManager {
	dataDir := opts.DataDir
	if dataDir == "" {
		dataDir = os.Getenv("SERVANT_DATA_DIR")
	}
	if dataDir == "" {
		dataDir = os.Getenv("PLUGIN_DATA_DIR")
	}
	if dataDir == "" {
		dataDir = "/app/data"
	}
	absDataDir, err := filepath.Abs(dataDir)
	if err == nil {
		dataDir = absDataDir
	}

	getToken := opts.GetAdminToken
	if getToken == nil {
		getToken = func() string { return os.Getenv("ADMIN_TOKEN") }
	}

	return &PluginManager{
		dataDir:       dataDir,
		pluginsDir:    filepath.Join(dataDir, "plugins"),
		registryPath:  filepath.Join(dataDir, "registry.json"),
		getAdminToken: getToken,
		registry: &Registry{
			SchemaVersion: 1,
			Revision:      0,
			UpdatedAt:     utcNowISO(),
			Plugins:       make(map[string]*PluginRecord),
		},
		active: make(map[string]*activePlugin),
	}
}

func (pm *PluginManager) DataDir() string {
	return pm.dataDir
}

func (pm *PluginManager) ensureDirs() error {
	return os.MkdirAll(pm.pluginsDir, 0o750)
}

func (pm *PluginManager) saveRegistryLocked() error {
	if err := os.MkdirAll(pm.dataDir, 0o750); err != nil {
		return err
	}
	pm.registry.Revision++
	pm.registry.UpdatedAt = utcNowISO()
	payload, err := json.MarshalIndent(pm.registry, "", "  ")
	if err != nil {
		return err
	}
	payload = append(payload, '\n')

	tmpPath := filepath.Join(pm.dataDir, fmt.Sprintf("registry.json.tmp.%s", randomHexToken()))
	if err := os.WriteFile(tmpPath, payload, 0o640); err != nil {
		return err
	}
	if err := os.Rename(tmpPath, pm.registryPath); err != nil {
		_ = os.Remove(tmpPath)
		return err
	}
	return nil
}

func (pm *PluginManager) instantiateWasmPlugin(ctx context.Context, pluginID string, ver PluginVersionRecord) (*activePlugin, error) {
	entryPath, err := resolveConfinedPath(ver.InstallPath, ver.Entry)
	if err != nil {
		return nil, err
	}
	wasmBytes, err := os.ReadFile(entryPath)
	if err != nil {
		return nil, newPluginError(422, "PLUGIN_LOAD_FAILED", fmt.Sprintf("Failed to read WASM entry %q: %v", ver.Entry, err))
	}

	maxMemoryMb := DefaultWasmMemoryMb
	timeoutMs := DefaultWasmTimeoutMs
	if ver.Limits != nil {
		if ver.Limits.MaxMemoryMb != nil {
			maxMemoryMb = *ver.Limits.MaxMemoryMb
		}
		if ver.Limits.TimeoutMs != nil {
			timeoutMs = *ver.Limits.TimeoutMs
		}
	}
	memoryPages := uint32(maxMemoryMb) * 16

	allowedEnv := make(map[string]string)
	for _, perm := range ver.Permissions {
		if strings.HasPrefix(perm, "env:read:") {
			varName := strings.TrimPrefix(perm, "env:read:")
			if val, ok := os.LookupEnv(varName); ok {
				allowedEnv[varName] = val
			}
		}
	}

	if containsPerm(ver.Permissions, "storage:plugin-rw") {
		storageDir, err := resolveConfinedPath(pm.dataDir, "plugin-storage", pluginID)
		if err != nil {
			return nil, err
		}
		if err := os.MkdirAll(storageDir, 0o750); err != nil {
			return nil, newPluginError(422, "PLUGIN_LOAD_FAILED", fmt.Sprintf("Failed creating plugin storage: %v", err))
		}
	}

	baseCtx, cancel := context.WithCancel(context.Background())
	cfg := wazero.NewRuntimeConfig().
		WithMemoryLimitPages(memoryPages).
		WithCloseOnContextDone(true)

	r := wazero.NewRuntimeWithConfig(baseCtx, cfg)
	cleanup := func() {
		cancel()
		_ = r.Close(context.Background())
	}

	if _, err := r.NewHostModuleBuilder("servant").
		NewFunctionBuilder().
		WithFunc(func(_ context.Context, mod api.Module, keyPtr, keyLen, outPtr, outCap uint32) int32 {
			mem := mod.Memory()
			if mem == nil {
				return -1
			}
			keyBytes, ok := mem.Read(keyPtr, keyLen)
			if !ok {
				return -1
			}
			val, allowed := allowedEnv[string(keyBytes)]
			if !allowed {
				return -1
			}
			valBytes := []byte(val)
			if uint32(len(valBytes)) > outCap {
				if outCap > 0 {
					_ = mem.Write(outPtr, valBytes[:outCap])
				}
				return int32(len(valBytes))
			}
			if len(valBytes) > 0 && !mem.Write(outPtr, valBytes) {
				return -1
			}
			return int32(len(valBytes))
		}).
		Export("env_get").
		Instantiate(baseCtx); err != nil {
		cleanup()
		return nil, newPluginError(422, "PLUGIN_LOAD_FAILED", fmt.Sprintf("Failed to register host module: %v", err))
	}

	if _, err := wasi_snapshot_preview1.Instantiate(baseCtx, r); err != nil {
		cleanup()
		return nil, newPluginError(422, "PLUGIN_LOAD_FAILED", fmt.Sprintf("Failed to instantiate WASI shim: %v", err))
	}

	loadCtx, loadCancel := context.WithTimeout(ctx, 5*time.Second)
	defer loadCancel()

	compiled, err := r.CompileModule(loadCtx, wasmBytes)
	if err != nil {
		cleanup()
		return nil, newPluginError(422, "PLUGIN_LOAD_FAILED", fmt.Sprintf("Failed to compile WASM module: %v", err))
	}

	modCfg := wazero.NewModuleConfig().WithName(fmt.Sprintf("%s@%s", pluginID, ver.Version))
	mod, err := r.InstantiateModule(loadCtx, compiled, modCfg)
	if err != nil {
		_ = compiled.Close(context.Background())
		cleanup()
		return nil, newPluginError(422, "PLUGIN_LOAD_FAILED", fmt.Sprintf("Failed to instantiate WASM module: %v", err))
	}

	if mod.Memory() == nil {
		_ = mod.Close(context.Background())
		_ = compiled.Close(context.Background())
		cleanup()
		return nil, newPluginError(422, "PLUGIN_LOAD_FAILED", "WASM plugin must export linear memory")
	}

	allocFn := mod.ExportedFunction("alloc")
	handleFn := mod.ExportedFunction("handle")
	if allocFn == nil || handleFn == nil {
		_ = mod.Close(context.Background())
		_ = compiled.Close(context.Background())
		cleanup()
		return nil, newPluginError(422, "PLUGIN_LOAD_FAILED", "WASM plugin must export alloc and handle functions")
	}

	if regFn := mod.ExportedFunction("register"); regFn != nil {
		res, regErr := regFn.Call(loadCtx)
		if regErr != nil || (len(res) > 0 && int32(res[0]) != 0) {
			_ = mod.Close(context.Background())
			_ = compiled.Close(context.Background())
			cleanup()
			return nil, newPluginError(422, "PLUGIN_LOAD_FAILED", fmt.Sprintf("WASM register() failed: %v", regErr))
		}
	}

	routesCopy := make([]ManifestRoute, len(ver.Routes))
	copy(routesCopy, ver.Routes)

	return &activePlugin{
		pluginID:   pluginID,
		version:    ver.Version,
		routes:     routesCopy,
		timeout:    time.Duration(timeoutMs) * time.Millisecond,
		runtime:    r,
		compiled:   compiled,
		mod:        mod,
		allocFn:    allocFn,
		deallocFn:  mod.ExportedFunction("dealloc"),
		handleFn:   handleFn,
		teardownFn: mod.ExportedFunction("teardown"),
		baseCtx:    baseCtx,
		cancel:     cancel,
		execSem:    make(chan struct{}, 1),
	}, nil
}

func containsPerm(perms []string, target string) bool {
	for _, p := range perms {
		if p == target {
			return true
		}
	}
	return false
}

// Init ensures data directories (when writable), reads registry.json, and hydrates active plugins.
func (pm *PluginManager) Init(ctx context.Context) error {
	_ = pm.ensureDirs()

	raw, err := os.ReadFile(pm.registryPath)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return nil
		}
		return nil
	}

	var parsed Registry
	if err := json.Unmarshal(raw, &parsed); err != nil || parsed.SchemaVersion != 1 || parsed.Plugins == nil {
		return nil
	}

	pm.mu.Lock()
	pm.registry = &parsed
	toHydrate := make([]struct {
		id  string
		ver PluginVersionRecord
	}, 0)
	for id, rec := range parsed.Plugins {
		if rec != nil && rec.Status == "active" && rec.ActiveVersion != nil {
			if verRec, ok := rec.Versions[*rec.ActiveVersion]; ok {
				toHydrate = append(toHydrate, struct {
					id  string
					ver PluginVersionRecord
				}{id: id, ver: verRec})
			}
		}
	}
	pm.mu.Unlock()

	for _, item := range toHydrate {
		ap, err := pm.instantiateWasmPlugin(ctx, item.id, item.ver)
		if err != nil {
			continue
		}
		pm.mu.Lock()
		if rec, ok := pm.registry.Plugins[item.id]; ok && rec.Status == "active" && rec.ActiveVersion != nil && *rec.ActiveVersion == item.ver.Version {
			pm.active[item.id] = ap
			pm.mu.Unlock()
		} else {
			pm.mu.Unlock()
			ap.close(ctx)
		}
	}
	return nil
}

func (pm *PluginManager) Authorize(authHeader string) error {
	if err := ValidateAdminBearerAuth(pm.getAdminToken(), authHeader); err != nil {
		return err
	}
	return nil
}

func (pm *PluginManager) ListPlugins() map[string]any {
	pm.mu.RLock()
	defer pm.mu.RUnlock()

	ids := make([]string, 0, len(pm.registry.Plugins))
	for id := range pm.registry.Plugins {
		ids = append(ids, id)
	}
	sort.Strings(ids)

	plugins := make([]PluginSummary, 0, len(ids))
	for _, id := range ids {
		plugins = append(plugins, toPluginSummary(pm.registry.Plugins[id]))
	}
	return map[string]any{
		"revision": pm.registry.Revision,
		"plugins":  plugins,
	}
}

func (pm *PluginManager) UploadPlugin(contentType string, rawBody []byte) (map[string]any, error) {
	zipBytes, err := ExtractZipBytesFromRequest(contentType, rawBody)
	if err != nil {
		return nil, err
	}
	files, err := ExtractZipSafely(zipBytes)
	if err != nil {
		return nil, err
	}

	manifestBytes, ok := files["manifest.json"]
	if !ok {
		return nil, newPluginError(400, "INVALID_MANIFEST", "Archive is missing root manifest.json")
	}

	manifest, mErr := ValidateManifest(manifestBytes)
	if mErr != nil {
		return nil, mErr
	}

	if manifest.Runtime != HostRuntime {
		return nil, newPluginError(422, "RUNTIME_MISMATCH", fmt.Sprintf("Manifest runtime %q does not match host %q", manifest.Runtime, HostRuntime))
	}

	normEntry, entrySafetyErr := ValidateZipEntrySafety(manifest.Entry, 0)
	if entrySafetyErr != nil {
		return nil, newPluginError(400, "INVALID_MANIFEST", "Invalid manifest entry path")
	}
	if !strings.HasSuffix(normEntry, ".wasm") {
		return nil, newPluginError(422, "RUNTIME_MISMATCH", "Go WASM runtime requires a .wasm entrypoint")
	}

	entryBytes, ok := files[normEntry]
	if !ok {
		return nil, newPluginError(422, "MISSING_ENTRY", fmt.Sprintf("Entrypoint %q not found in archive", normEntry))
	}

	sum := sha256.Sum256(entryBytes)
	actualSha := hex.EncodeToString(sum[:])
	if !ConstantTimeTokenEqual(manifest.ChecksumSha256, actualSha) {
		return nil, newPluginError(422, "CHECKSUM_MISMATCH", "Entrypoint SHA-256 checksum mismatch")
	}

	pm.mu.Lock()
	defer pm.mu.Unlock()

	existing := pm.registry.Plugins[manifest.ID]
	if existing != nil {
		if _, dup := existing.Versions[manifest.Version]; dup {
			return nil, newPluginError(409, "DUPLICATE_PLUGIN_VERSION", fmt.Sprintf("Plugin %s@%s is already installed", manifest.ID, manifest.Version))
		}
	}

	if err := pm.ensureDirs(); err != nil {
		return nil, newPluginError(500, "PLUGIN_LOAD_FAILED", fmt.Sprintf("Failed to prepare plugins directory: %v", err))
	}

	stagingDir := filepath.Join(pm.dataDir, ".staging", randomHexToken())
	if err := os.MkdirAll(stagingDir, 0o750); err != nil {
		return nil, newPluginError(500, "PLUGIN_LOAD_FAILED", fmt.Sprintf("Failed to create staging directory: %v", err))
	}

	installPath, pathErr := resolveConfinedPath(pm.pluginsDir, manifest.ID, manifest.Version)
	if pathErr != nil {
		_ = os.RemoveAll(stagingDir)
		return nil, pathErr
	}

	stageFailed := true
	defer func() {
		if stageFailed {
			_ = os.RemoveAll(stagingDir)
		}
	}()

	for relPath, content := range files {
		targetFile, targetErr := resolveConfinedPath(stagingDir, filepath.FromSlash(relPath))
		if targetErr != nil {
			return nil, targetErr
		}
		if err := os.MkdirAll(filepath.Dir(targetFile), 0o750); err != nil {
			return nil, newPluginError(500, "PLUGIN_LOAD_FAILED", fmt.Sprintf("Failed creating staged directory: %v", err))
		}
		if err := os.WriteFile(targetFile, content, 0o640); err != nil {
			return nil, newPluginError(500, "PLUGIN_LOAD_FAILED", fmt.Sprintf("Failed writing staged file: %v", err))
		}
	}

	if err := os.MkdirAll(filepath.Dir(installPath), 0o750); err != nil {
		return nil, newPluginError(500, "PLUGIN_LOAD_FAILED", fmt.Sprintf("Failed creating plugin version directory: %v", err))
	}
	if err := os.Rename(stagingDir, installPath); err != nil {
		return nil, newPluginError(500, "PLUGIN_LOAD_FAILED", fmt.Sprintf("Failed promoting plugin directory: %v", err))
	}
	stageFailed = false

	verRec := PluginVersionRecord{
		Version:        manifest.Version,
		Runtime:        manifest.Runtime,
		Name:           manifest.Name,
		Entry:          normEntry,
		InstallPath:    installPath,
		Routes:         manifest.Routes,
		Permissions:    manifest.Permissions,
		Limits:         manifest.Limits,
		ChecksumSha256: manifest.ChecksumSha256,
		InstalledAt:    utcNowISO(),
	}

	if existing == nil {
		pm.registry.Plugins[manifest.ID] = &PluginRecord{
			ID:            manifest.ID,
			Status:        "inactive",
			ActiveVersion: nil,
			ActivatedAt:   nil,
			Versions: map[string]PluginVersionRecord{
				manifest.Version: verRec,
			},
		}
	} else {
		existing.Versions[manifest.Version] = verRec
	}

	if err := pm.saveRegistryLocked(); err != nil {
		return nil, newPluginError(500, "PLUGIN_LOAD_FAILED", fmt.Sprintf("Failed saving registry: %v", err))
	}

	return map[string]any{
		"plugin":   toPluginSummary(pm.registry.Plugins[manifest.ID]),
		"revision": pm.registry.Revision,
	}, nil
}

func (pm *PluginManager) ActivatePlugin(ctx context.Context, pluginID, requestedVersion string) (map[string]any, error) {
	if !pluginIDRe.MatchString(pluginID) {
		return nil, newPluginError(404, "PLUGIN_NOT_FOUND", fmt.Sprintf("Plugin not found: %s", pluginID))
	}

	pm.mu.RLock()
	rec := pm.registry.Plugins[pluginID]
	if rec == nil {
		pm.mu.RUnlock()
		return nil, newPluginError(404, "PLUGIN_NOT_FOUND", fmt.Sprintf("Plugin %q is not installed", pluginID))
	}

	targetVersion := requestedVersion
	if targetVersion == "" {
		if rec.ActiveVersion != nil && *rec.ActiveVersion != "" {
			targetVersion = *rec.ActiveVersion
		} else {
			versions := make([]string, 0, len(rec.Versions))
			for v := range rec.Versions {
				versions = append(versions, v)
			}
			sort.Strings(versions)
			if len(versions) > 0 {
				targetVersion = versions[len(versions)-1]
			}
		}
	}

	verRec, ok := rec.Versions[targetVersion]
	if !ok {
		pm.mu.RUnlock()
		return nil, newPluginError(404, "VERSION_NOT_FOUND", fmt.Sprintf("Version %q not found for plugin %q", requestedVersion, pluginID))
	}

	if existingActive := pm.active[pluginID]; existingActive != nil && existingActive.version == targetVersion && rec.Status == "active" {
		summary := toPluginSummary(rec)
		rev := pm.registry.Revision
		pm.mu.RUnlock()
		return map[string]any{
			"plugin":   summary,
			"revision": rev,
		}, nil
	}
	pm.mu.RUnlock()

	newActive, err := pm.instantiateWasmPlugin(ctx, pluginID, verRec)
	if err != nil {
		return nil, err
	}

	pm.mu.Lock()
	rec = pm.registry.Plugins[pluginID]
	if rec == nil {
		pm.mu.Unlock()
		newActive.close(ctx)
		return nil, newPluginError(404, "PLUGIN_NOT_FOUND", fmt.Sprintf("Plugin %q is not installed", pluginID))
	}
	if _, ok := rec.Versions[targetVersion]; !ok {
		pm.mu.Unlock()
		newActive.close(ctx)
		return nil, newPluginError(404, "VERSION_NOT_FOUND", fmt.Sprintf("Version %q not found for plugin %q", targetVersion, pluginID))
	}

	prevActive := pm.active[pluginID]
	pm.active[pluginID] = newActive
	prevStatus := rec.Status
	prevVer := rec.ActiveVersion
	prevActivatedAt := rec.ActivatedAt

	now := utcNowISO()
	verCopy := targetVersion
	rec.Status = "active"
	rec.ActiveVersion = &verCopy
	rec.ActivatedAt = &now

	if err := pm.saveRegistryLocked(); err != nil {
		if prevActive != nil {
			pm.active[pluginID] = prevActive
		} else {
			delete(pm.active, pluginID)
		}
		rec.Status = prevStatus
		rec.ActiveVersion = prevVer
		rec.ActivatedAt = prevActivatedAt
		pm.mu.Unlock()
		newActive.close(ctx)
		return nil, newPluginError(500, "PLUGIN_LOAD_FAILED", fmt.Sprintf("Failed saving registry: %v", err))
	}

	summary := toPluginSummary(rec)
	rev := pm.registry.Revision
	pm.mu.Unlock()

	if prevActive != nil {
		prevActive.close(ctx)
	}

	return map[string]any{
		"plugin":   summary,
		"revision": rev,
	}, nil
}

func (pm *PluginManager) DeactivatePlugin(ctx context.Context, pluginID string) (map[string]any, error) {
	if !pluginIDRe.MatchString(pluginID) {
		return nil, newPluginError(404, "PLUGIN_NOT_FOUND", fmt.Sprintf("Plugin not found: %s", pluginID))
	}

	pm.mu.Lock()
	rec := pm.registry.Plugins[pluginID]
	if rec == nil {
		pm.mu.Unlock()
		return nil, newPluginError(404, "PLUGIN_NOT_FOUND", fmt.Sprintf("Plugin %q is not installed", pluginID))
	}

	oldActive := pm.active[pluginID]
	delete(pm.active, pluginID)

	changed := rec.Status != "inactive" || rec.ActiveVersion != nil
	if changed {
		rec.Status = "inactive"
		rec.ActiveVersion = nil
		rec.ActivatedAt = nil
		if err := pm.saveRegistryLocked(); err != nil {
			pm.mu.Unlock()
			if oldActive != nil {
				oldActive.close(ctx)
			}
			return nil, newPluginError(500, "PLUGIN_LOAD_FAILED", fmt.Sprintf("Failed saving registry: %v", err))
		}
	}

	summary := toPluginSummary(rec)
	rev := pm.registry.Revision
	pm.mu.Unlock()

	if oldActive != nil {
		oldActive.close(ctx)
	}

	return map[string]any{
		"plugin":   summary,
		"revision": rev,
	}, nil
}

func (pm *PluginManager) UninstallPlugin(ctx context.Context, pluginID string) (map[string]any, error) {
	if !pluginIDRe.MatchString(pluginID) {
		return nil, newPluginError(404, "PLUGIN_NOT_FOUND", fmt.Sprintf("Plugin not found: %s", pluginID))
	}

	pm.mu.Lock()
	rec := pm.registry.Plugins[pluginID]
	if rec == nil {
		pm.mu.Unlock()
		return nil, newPluginError(404, "PLUGIN_NOT_FOUND", fmt.Sprintf("Plugin %q is not installed", pluginID))
	}

	oldActive := pm.active[pluginID]
	delete(pm.active, pluginID)
	delete(pm.registry.Plugins, pluginID)
	if err := pm.saveRegistryLocked(); err != nil {
		pm.registry.Plugins[pluginID] = rec
		if oldActive != nil {
			pm.active[pluginID] = oldActive
		}
		pm.mu.Unlock()
		return nil, newPluginError(500, "PLUGIN_LOAD_FAILED", fmt.Sprintf("Failed saving registry: %v", err))
	}
	rev := pm.registry.Revision
	pm.mu.Unlock()

	if oldActive != nil {
		oldActive.close(ctx)
	}

	if pluginDir, err := resolveConfinedPath(pm.pluginsDir, pluginID); err == nil {
		_ = os.RemoveAll(pluginDir)
	}
	if storageDir, err := resolveConfinedPath(pm.dataDir, "plugin-storage", pluginID); err == nil {
		_ = os.RemoveAll(storageDir)
	}

	return map[string]any{
		"deleted":  true,
		"id":       pluginID,
		"revision": rev,
	}, nil
}

func (pm *PluginManager) Dispatch(ctx context.Context, pluginID string, req DispatchRequest) (*DispatchResponse, error) {
	if !pluginIDRe.MatchString(pluginID) {
		return nil, newPluginError(404, "PLUGIN_NOT_FOUND", fmt.Sprintf("Plugin not found: %s", pluginID))
	}

	subpath := normalizeSubpath(req.Path)
	method := strings.ToUpper(strings.TrimSpace(req.Method))
	if method == "" {
		method = "GET"
	}

	pm.mu.RLock()
	rec := pm.registry.Plugins[pluginID]
	if rec == nil {
		pm.mu.RUnlock()
		return nil, newPluginError(404, "PLUGIN_NOT_FOUND", fmt.Sprintf("Plugin %q is not installed", pluginID))
	}
	if rec.Status != "active" {
		pm.mu.RUnlock()
		return nil, newPluginError(404, "PLUGIN_INACTIVE", fmt.Sprintf("Plugin %q is inactive", pluginID))
	}
	ap := pm.active[pluginID]
	if ap == nil || !routeMatches(ap.routes, method, subpath) {
		pm.mu.RUnlock()
		if ap == nil {
			return nil, newPluginError(404, "PLUGIN_INACTIVE", fmt.Sprintf("Plugin %q runtime is not active", pluginID))
		}
		return nil, newPluginError(404, "ROUTE_NOT_FOUND", fmt.Sprintf("No declared plugin route matches %s %s", method, subpath))
	}
	retained := ap.retain()
	pm.mu.RUnlock()

	if !retained {
		return nil, newPluginError(404, "PLUGIN_INACTIVE", fmt.Sprintf("Plugin %q is inactive", pluginID))
	}
	defer ap.release()

	query := req.Query
	if query == nil {
		query = map[string]string{}
	}
	sanitized := DispatchRequest{
		Method:  method,
		Path:    subpath,
		Query:   query,
		Headers: sanitizeDispatchHeaders(req.Headers),
		Body:    req.Body,
	}
	return ap.invoke(ctx, sanitized)
}

func (pm *PluginManager) Shutdown(ctx context.Context) {
	pm.mu.Lock()
	toClose := make([]*activePlugin, 0, len(pm.active))
	for id, ap := range pm.active {
		toClose = append(toClose, ap)
		delete(pm.active, id)
	}
	pm.mu.Unlock()

	for _, ap := range toClose {
		ap.close(ctx)
	}
}

func (pm *PluginManager) ActiveModuleCount() int {
	pm.mu.RLock()
	defer pm.mu.RUnlock()
	return len(pm.active)
}
