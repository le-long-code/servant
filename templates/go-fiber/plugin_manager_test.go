package main

import (
	"archive/zip"
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"io"
	"mime/multipart"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"sync"
	"testing"

	"github.com/gofiber/fiber/v2"
)

const testAdminSecret = "test-admin-secret-token"

var (
	infiniteLoopWasmHex = "0061736d01000000010c0260017f017f60027f7f017e03030200010503010001071b03066d656d6f7279020005616c6c6f6300000668616e646c6500010a120205004180080b0a0003400c000b4100ad0b"
	oomGrowWasmHex      = "0061736d01000000010c0260017f017f60027f7f017e03030200010503010001071b03066d656d6f7279020005616c6c6f6300000668616e646c6500010a2c0205004180080b240041c8014000417f4604404100ad4120ad864129ad840f0b4129ad4120ad86412aad840b0b59010041000b537b22737461747573223a3230302c22626f6479223a7b226f6f6d426c6f636b6564223a747275657d7d7b22737461747573223a3230302c22626f6479223a7b226f6f6d426c6f636b6564223a66616c73657d7d"
	envProbeWasmHex     = "0061736d0100000001210660047f7f7f7f017f60017f017f6000017f60000060027f7f017e60037f7f7f000213010773657276616e7407656e765f676574000003060501020304050503010001073105066d656d6f7279020005616c6c6f63000108726567697374657200020874656172646f776e00030668616e646c6500040abe010505004180100b040041000b02000b7f01037f4100410e41800841800110002102410e410b41800a4180011000210341802041194135100541b5202104200241004e0440200441800820021005200420026a21040b200341004e0440200441ce0041181005200441186a210405200441e60041191005200441196a21040b418020ad4120ad8620044180206bad840b2e01017f4100210302400340200320024f0d01200020036a200120036a2d00003a0000200341016a21030c000b0b0b0b8501010041000b7f574542484f4f4b5f53454352455441444d494e5f544f4b454e7b22737461747573223a3230302c22626f6479223a7b22766572223a22312e302e30222c22776562686f6f6b536563726574223a22222c2268617341646d696e546f6b656e223a747275657d7d222c2268617341646d696e546f6b656e223a66616c73657d7d"
	v2ProbeWasmHex      = "0061736d0100000001130460017f017f6000017f60000060027f7f017e030504000102030503010001073105066d656d6f7279020005616c6c6f63000008726567697374657200010874656172646f776e00020668616e646c6500030a1d0405004180080b040041000b02000b0d004100ad4120ad864125ad840b0b2b010041000b257b22737461747573223a3230302c22626f6479223a7b22766572223a22322e302e30227d7d"
)

func mustDecodeHex(t *testing.T, s string) []byte {
	t.Helper()
	b, err := hex.DecodeString(s)
	if err != nil {
		t.Fatalf("hex decode: %v", err)
	}
	return b
}

type zipTestEntry struct {
	name         string
	data         []byte
	externalAttr uint32
}

func buildTestZip(t *testing.T, entries []zipTestEntry) []byte {
	t.Helper()
	var buf bytes.Buffer
	zw := zip.NewWriter(&buf)
	for _, e := range entries {
		hdr := &zip.FileHeader{
			Name:   e.name,
			Method: zip.Deflate,
		}
		if e.externalAttr != 0 {
			hdr.CreatorVersion = 3 << 8
			hdr.ExternalAttrs = e.externalAttr
		}
		w, err := zw.CreateHeader(hdr)
		if err != nil {
			t.Fatalf("zip create %s: %v", e.name, err)
		}
		if _, err := w.Write(e.data); err != nil {
			t.Fatalf("zip write %s: %v", e.name, err)
		}
	}
	if err := zw.Close(); err != nil {
		t.Fatalf("zip close: %v", err)
	}
	return buf.Bytes()
}

func buildPluginZip(t *testing.T, id, version, runtime, entry string, wasmBytes []byte, routes []ManifestRoute, perms []string, limits *ManifestLimits) []byte {
	t.Helper()
	sum := sha256.Sum256(wasmBytes)
	manifest := map[string]any{
		"id":             id,
		"name":           "Plugin " + id,
		"version":        version,
		"runtime":        runtime,
		"entry":          entry,
		"routes":         routes,
		"permissions":    perms,
		"checksumSha256": hex.EncodeToString(sum[:]),
	}
	if limits != nil {
		manifest["limits"] = limits
	}
	mBytes, err := json.Marshal(manifest)
	if err != nil {
		t.Fatalf("marshal manifest: %v", err)
	}
	return buildTestZip(t, []zipTestEntry{
		{name: "manifest.json", data: mBytes},
		{name: entry, data: wasmBytes},
	})
}

func startFiberTestApp(t *testing.T, adminToken, dataDir string) (*PluginManager, *fiber.App, string) {
	t.Helper()
	dir := dataDir
	if dir == "" {
		dir = t.TempDir()
	}
	pm := NewPluginManager(ManagerOptions{
		DataDir:       dir,
		GetAdminToken: func() string { return adminToken },
	})
	if err := pm.Init(context.Background()); err != nil {
		t.Fatalf("pm.Init: %v", err)
	}
	app := NewFiberApp(pm)
	t.Cleanup(func() {
		_ = app.Shutdown()
		pm.Shutdown(context.Background())
	})
	return pm, app, dir
}

func fiberDo(t *testing.T, app *fiber.App, method, target, authToken, contentType string, body []byte) (*http.Response, map[string]any) {
	t.Helper()
	var bodyReader io.Reader
	if body != nil {
		bodyReader = bytes.NewReader(body)
	}
	req := httptest.NewRequest(method, target, bodyReader)
	if authToken != "" {
		req.Header.Set("Authorization", "Bearer "+authToken)
	}
	if contentType != "" {
		req.Header.Set("Content-Type", contentType)
	}
	resp, err := app.Test(req, 5000)
	if err != nil {
		t.Fatalf("app.Test %s %s: %v", method, target, err)
	}
	raw, err := io.ReadAll(resp.Body)
	_ = resp.Body.Close()
	if err != nil {
		t.Fatalf("read resp body: %v", err)
	}
	var out map[string]any
	if len(raw) > 0 {
		if err := json.Unmarshal(raw, &out); err != nil {
			t.Fatalf("unmarshal json (%s): %v", string(raw), err)
		}
	}
	return resp, out
}

func TestFiberHealthAndRootEndpoints(t *testing.T) {
	_, app, _ := startFiberTestApp(t, testAdminSecret, "")

	hResp, hBody := fiberDo(t, app, http.MethodGet, "/health", "", "", nil)
	if hResp.StatusCode != http.StatusOK || hBody["status"] != "healthy" || hBody["runtime"] != "go-1.27-fiber" {
		t.Fatalf("unexpected /health: %d %#v", hResp.StatusCode, hBody)
	}

	rResp, rBody := fiberDo(t, app, http.MethodGet, "/", "", "", nil)
	if rResp.StatusCode != http.StatusOK || rBody["service"] != "servant" || rBody["runtime"] != "go-1.27-fiber" || rBody["status"] != "ok" {
		t.Fatalf("unexpected /: %d %#v", rResp.StatusCode, rBody)
	}
}

func TestFiberFailClosedAdminAuth(t *testing.T) {
	_, appUnset, _ := startFiberTestApp(t, "", "")
	resp, body := fiberDo(t, appUnset, http.MethodGet, "/admin/plugins", "anything", "", nil)
	if resp.StatusCode != http.StatusServiceUnavailable || body["code"] != "ADMIN_TOKEN_UNCONFIGURED" {
		t.Fatalf("expected 503 ADMIN_TOKEN_UNCONFIGURED, got %d %#v", resp.StatusCode, body)
	}

	_, app, _ := startFiberTestApp(t, testAdminSecret, "")
	mResp, mBody := fiberDo(t, app, http.MethodGet, "/admin/plugins", "", "", nil)
	if mResp.StatusCode != http.StatusUnauthorized || mBody["code"] != "UNAUTHORIZED" {
		t.Fatalf("expected 401 UNAUTHORIZED, got %d %#v", mResp.StatusCode, mBody)
	}

	wResp, wBody := fiberDo(t, app, http.MethodPost, "/admin/plugins/audit-webhook/activate", "wrong-token", "", nil)
	if wResp.StatusCode != http.StatusUnauthorized || wBody["code"] != "UNAUTHORIZED" {
		t.Fatalf("expected 401 UNAUTHORIZED, got %d %#v", wResp.StatusCode, wBody)
	}

	okResp, okBody := fiberDo(t, app, http.MethodGet, "/admin/plugins", testAdminSecret, "", nil)
	if okResp.StatusCode != http.StatusOK || okBody["revision"] != float64(0) {
		t.Fatalf("expected 200 rev 0, got %d %#v", okResp.StatusCode, okBody)
	}
}

func TestFiberUploadSecurityValidation(t *testing.T) {
	_, app, dataDir := startFiberTestApp(t, testAdminSecret, "")
	sampleWasm, err := os.ReadFile(filepath.Join("testdata", "audit-webhook.wasm"))
	if err != nil {
		t.Fatalf("read sample wasm: %v", err)
	}
	sum := sha256.Sum256(sampleWasm)
	validManifest, _ := json.Marshal(map[string]any{
		"id":             "audit-webhook",
		"name":           "Audit Webhook",
		"version":        "1.0.0",
		"runtime":        "go-1.27",
		"entry":          "plugin.wasm",
		"routes":         []ManifestRoute{{Method: "GET", Path: "/status"}},
		"checksumSha256": hex.EncodeToString(sum[:]),
	})

	badCases := []struct {
		name   string
		zip    []byte
		status int
		code   string
	}{
		{"zip-slip-dotdot", buildTestZip(t, []zipTestEntry{{name: "manifest.json", data: validManifest}, {name: "plugin.wasm", data: sampleWasm}, {name: "../../etc/cron.d/pwn", data: []byte("pwn")}}), 400, "ZIP_SLIP_DETECTED"},
		{"zip-slip-abs", buildTestZip(t, []zipTestEntry{{name: "manifest.json", data: validManifest}, {name: "plugin.wasm", data: sampleWasm}, {name: "/tmp/pwn.txt", data: []byte("pwn")}}), 400, "ZIP_SLIP_DETECTED"},
		{"zip-slip-win", buildTestZip(t, []zipTestEntry{{name: "manifest.json", data: validManifest}, {name: "plugin.wasm", data: sampleWasm}, {name: `C:\Windows\pwn.dll`, data: []byte("MZ")}}), 400, "ZIP_SLIP_DETECTED"},
		{"symlink", buildTestZip(t, []zipTestEntry{{name: "manifest.json", data: validManifest}, {name: "plugin.wasm", data: sampleWasm}, {name: "leak", data: []byte("/etc/passwd"), externalAttr: 0o120777 << 16}}), 400, "SYMLINK_REJECTED"},
		{"zip-bomb", buildTestZip(t, []zipTestEntry{{name: "manifest.json", data: validManifest}, {name: "plugin.wasm", data: sampleWasm}, {name: "bomb.bin", data: make([]byte, 26*1024*1024)}}), 413, "ZIP_BOMB_DETECTED"},
		{"runtime-mismatch", buildPluginZip(t, "audit-webhook", "1.0.0", "python-3.15", "main.py", []byte("def handle(r): pass"), []ManifestRoute{{Method: "GET", Path: "/status"}}, nil, nil), 422, "RUNTIME_MISMATCH"},
	}

	for _, tc := range badCases {
		resp, body := fiberDo(t, app, http.MethodPost, "/admin/plugins/upload", testAdminSecret, "application/zip", tc.zip)
		if resp.StatusCode != tc.status || body["code"] != tc.code {
			t.Fatalf("%s: expected (%d, %s), got (%d, %v)", tc.name, tc.status, tc.code, resp.StatusCode, body["code"])
		}
	}

	// Oversized > 5 MiB upload
	oversized := bytes.Repeat([]byte("A"), MaxPluginZipBytes+1024)
	resp, body := fiberDo(t, app, http.MethodPost, "/admin/plugins/upload", testAdminSecret, "application/zip", oversized)
	if resp.StatusCode != 413 || body["code"] != "ARCHIVE_TOO_LARGE" {
		t.Fatalf("oversized: expected (413, ARCHIVE_TOO_LARGE), got (%d, %v)", resp.StatusCode, body["code"])
	}

	// Corrupt archive
	resp, body = fiberDo(t, app, http.MethodPost, "/admin/plugins/upload", testAdminSecret, "application/zip", []byte("corrupt"))
	if resp.StatusCode != 400 || body["code"] != "INVALID_ARCHIVE" {
		t.Fatalf("corrupt: expected (400, INVALID_ARCHIVE), got (%d, %v)", resp.StatusCode, body["code"])
	}

	if _, err := os.Stat(filepath.Join(dataDir, "plugins", "audit-webhook")); !os.IsNotExist(err) {
		t.Fatalf("expected clean plugins dir after failed uploads")
	}
}

func TestFiberFullWasmPluginLifecycle(t *testing.T) {
	pm, app, dataDir := startFiberTestApp(t, testAdminSecret, "")

	sampleWasm, err := os.ReadFile(filepath.Join("testdata", "audit-webhook.wasm"))
	if err != nil {
		t.Fatalf("read testdata/audit-webhook.wasm: %v", err)
	}
	validZip := buildPluginZip(
		t,
		"audit-webhook",
		"1.0.0",
		"go-1.27",
		"plugin.wasm",
		sampleWasm,
		[]ManifestRoute{{Method: "POST", Path: "/ingest"}, {Method: "GET", Path: "/status"}},
		[]string{"http:outbound"},
		&ManifestLimits{MaxMemoryMb: intPtr(32), TimeoutMs: intPtr(5000)},
	)

	// Upload -> 201
	upResp, upBody := fiberDo(t, app, http.MethodPost, "/admin/plugins/upload", testAdminSecret, "application/zip", validZip)
	if upResp.StatusCode != 201 || upBody["plugin"].(map[string]any)["status"] != "inactive" {
		t.Fatalf("upload failed: %d %#v", upResp.StatusCode, upBody)
	}

	// Duplicate -> 409
	dupResp, dupBody := fiberDo(t, app, http.MethodPost, "/admin/plugins/upload", testAdminSecret, "application/zip", validZip)
	if dupResp.StatusCode != 409 || dupBody["code"] != "DUPLICATE_PLUGIN_VERSION" {
		t.Fatalf("expected 409 DUPLICATE_PLUGIN_VERSION, got %d %#v", dupResp.StatusCode, dupBody)
	}

	// Inactive dispatch -> 404 PLUGIN_INACTIVE
	preResp, preBody := fiberDo(t, app, http.MethodGet, "/p/audit-webhook/status", "", "", nil)
	if preResp.StatusCode != 404 || preBody["code"] != "PLUGIN_INACTIVE" {
		t.Fatalf("expected 404 PLUGIN_INACTIVE, got %d %#v", preResp.StatusCode, preBody)
	}

	// Activate -> 200
	actResp, actBody := fiberDo(t, app, http.MethodPost, "/admin/plugins/audit-webhook/activate", testAdminSecret, "application/json", []byte(`{"version":"1.0.0"}`))
	if actResp.StatusCode != 200 || actBody["plugin"].(map[string]any)["status"] != "active" || pm.ActiveModuleCount() != 1 {
		t.Fatalf("activate failed: %d %#v", actResp.StatusCode, actBody)
	}

	// GET /p/audit-webhook/status
	stResp, stBody := fiberDo(t, app, http.MethodGet, "/p/audit-webhook/status", testAdminSecret, "", nil)
	if stResp.StatusCode != 200 || stBody["plugin"] != "audit-webhook" || stBody["ok"] != true {
		t.Fatalf("status dispatch failed: %d %#v", stResp.StatusCode, stBody)
	}

	// POST /p/audit-webhook/ingest
	ingResp, ingBody := fiberDo(t, app, http.MethodPost, "/p/audit-webhook/ingest", "", "application/json", []byte(`{"event":"deploy.succeeded"}`))
	if ingResp.StatusCode != 200 || ingBody["accepted"] != true || ingBody["event"] != "deploy.succeeded" {
		t.Fatalf("ingest dispatch failed: %d %#v", ingResp.StatusCode, ingBody)
	}

	// Unknown plugin route -> 404 ROUTE_NOT_FOUND
	unkResp, unkBody := fiberDo(t, app, http.MethodGet, "/p/audit-webhook/unknown", "", "", nil)
	if unkResp.StatusCode != 404 || unkBody["code"] != "ROUTE_NOT_FOUND" {
		t.Fatalf("expected 404 ROUTE_NOT_FOUND, got %d %#v", unkResp.StatusCode, unkBody)
	}

	// Deactivate -> mod.Close(ctx)
	deactResp, deactBody := fiberDo(t, app, http.MethodPost, "/admin/plugins/audit-webhook/deactivate", testAdminSecret, "", nil)
	if deactResp.StatusCode != 200 || deactBody["plugin"].(map[string]any)["status"] != "inactive" || pm.ActiveModuleCount() != 0 {
		t.Fatalf("deactivate failed: %d %#v", deactResp.StatusCode, deactBody)
	}

	// Uninstall -> removes from disk & registry
	delResp, _ := fiberDo(t, app, http.MethodDelete, "/admin/plugins/audit-webhook", testAdminSecret, "", nil)
	if delResp.StatusCode != 200 {
		t.Fatalf("delete failed: %d", delResp.StatusCode)
	}
	if _, err := os.Stat(filepath.Join(dataDir, "plugins", "audit-webhook")); !os.IsNotExist(err) {
		t.Fatalf("expected plugin directory deleted")
	}
	postDelResp, postDelBody := fiberDo(t, app, http.MethodGet, "/p/audit-webhook/status", "", "", nil)
	if postDelResp.StatusCode != 404 || postDelBody["code"] != "PLUGIN_NOT_FOUND" {
		t.Fatalf("expected 404 PLUGIN_NOT_FOUND after delete, got %d %#v", postDelResp.StatusCode, postDelBody)
	}
}

func TestFiberMultipartEnvUpgradeHydrationAndLimits(t *testing.T) {
	sharedDir := t.TempDir()
	t.Setenv("WEBHOOK_SECRET", "whsec_fiber_123")
	t.Setenv("ADMIN_TOKEN", testAdminSecret)

	v1Zip := buildPluginZip(
		t,
		"echo-probe",
		"1.0.0",
		"go-1.27",
		"plugin.wasm",
		mustDecodeHex(t, envProbeWasmHex),
		[]ManifestRoute{{Method: "GET", Path: "/info"}},
		[]string{"env:read:WEBHOOK_SECRET"},
		&ManifestLimits{MaxMemoryMb: intPtr(16), TimeoutMs: intPtr(3000)},
	)
	v2Zip := buildPluginZip(
		t,
		"echo-probe",
		"2.0.0",
		"go-1.27",
		"plugin.wasm",
		mustDecodeHex(t, v2ProbeWasmHex),
		[]ManifestRoute{{Method: "GET", Path: "/info"}},
		nil,
		&ManifestLimits{MaxMemoryMb: intPtr(16), TimeoutMs: intPtr(3000)},
	)
	loopZip := buildPluginZip(
		t,
		"loop-bomb",
		"1.0.0",
		"go-1.27",
		"plugin.wasm",
		mustDecodeHex(t, infiniteLoopWasmHex),
		[]ManifestRoute{{Method: "GET", Path: "/spin"}},
		nil,
		&ManifestLimits{MaxMemoryMb: intPtr(8), TimeoutMs: intPtr(80)},
	)
	oomZip := buildPluginZip(
		t,
		"oom-probe",
		"1.0.0",
		"go-1.27",
		"plugin.wasm",
		mustDecodeHex(t, oomGrowWasmHex),
		[]ManifestRoute{{Method: "GET", Path: "/grow"}},
		nil,
		&ManifestLimits{MaxMemoryMb: intPtr(4), TimeoutMs: intPtr(2000)},
	)

	pm1, app1, _ := startFiberTestApp(t, testAdminSecret, sharedDir)

	var mpBuf bytes.Buffer
	mw := multipart.NewWriter(&mpBuf)
	fw, _ := mw.CreateFormFile("file", "echo-probe-1.0.0.zip")
	_, _ = fw.Write(v1Zip)
	_ = mw.Close()

	upResp, _ := fiberDo(t, app1, http.MethodPost, "/admin/plugins/upload", testAdminSecret, mw.FormDataContentType(), mpBuf.Bytes())
	if upResp.StatusCode != 201 {
		t.Fatalf("multipart upload expected 201, got %d", upResp.StatusCode)
	}
	act1Resp, _ := fiberDo(t, app1, http.MethodPost, "/admin/plugins/echo-probe/activate", testAdminSecret, "", nil)
	if act1Resp.StatusCode != 200 {
		t.Fatalf("activate v1 expected 200, got %d", act1Resp.StatusCode)
	}

	info1Resp, info1Body := fiberDo(t, app1, http.MethodGet, "/p/echo-probe/info", testAdminSecret, "", nil)
	if info1Resp.StatusCode != 200 || info1Body["webhookSecret"] != "whsec_fiber_123" || info1Body["hasAdminToken"] != false {
		t.Fatalf("env isolation failed: %d %#v", info1Resp.StatusCode, info1Body)
	}

	// Upgrade to v2
	_, _ = fiberDo(t, app1, http.MethodPost, "/admin/plugins/upload", testAdminSecret, "application/zip", v2Zip)
	act2Resp, _ := fiberDo(t, app1, http.MethodPost, "/admin/plugins/echo-probe/activate", testAdminSecret, "application/json", []byte(`{"version":"2.0.0"}`))
	if act2Resp.StatusCode != 200 || pm1.ActiveModuleCount() != 1 {
		t.Fatalf("upgrade to v2 failed")
	}

	// Test timeout & OOM limits
	_, _ = fiberDo(t, app1, http.MethodPost, "/admin/plugins/upload", testAdminSecret, "application/zip", loopZip)
	_, _ = fiberDo(t, app1, http.MethodPost, "/admin/plugins/loop-bomb/activate", testAdminSecret, "", nil)
	spinResp, _ := fiberDo(t, app1, http.MethodGet, "/p/loop-bomb/spin", "", "", nil)
	if spinResp.StatusCode != 504 {
		t.Fatalf("expected 504 timeout on loop-bomb, got %d", spinResp.StatusCode)
	}

	_, _ = fiberDo(t, app1, http.MethodPost, "/admin/plugins/upload", testAdminSecret, "application/zip", oomZip)
	_, _ = fiberDo(t, app1, http.MethodPost, "/admin/plugins/oom-probe/activate", testAdminSecret, "", nil)
	growResp, growBody := fiberDo(t, app1, http.MethodGet, "/p/oom-probe/grow", "", "", nil)
	if growResp.StatusCode != 200 || growBody["oomBlocked"] != true {
		t.Fatalf("expected oomBlocked=true, got %d %#v", growResp.StatusCode, growBody)
	}

	// Concurrent sync.RWMutex dispatch check
	var wg sync.WaitGroup
	for i := 0; i < 10; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			req := httptest.NewRequest(http.MethodGet, "/p/echo-probe/info", nil)
			resp, err := app1.Test(req, 5000)
			if err == nil {
				_ = resp.Body.Close()
			}
		}()
	}
	wg.Wait()

	// Boot hydration check
	_ = app1.Shutdown()
	pm1.Shutdown(context.Background())

	pm2, app2, _ := startFiberTestApp(t, testAdminSecret, sharedDir)
	if pm2.ActiveModuleCount() != 3 {
		t.Fatalf("expected 3 hydrated plugins, got %d", pm2.ActiveModuleCount())
	}
	hydResp, hydBody := fiberDo(t, app2, http.MethodGet, "/p/echo-probe/info", "", "", nil)
	if hydResp.StatusCode != 200 || hydBody["ver"] != "2.0.0" {
		t.Fatalf("expected hydrated v2.0.0, got %d %#v", hydResp.StatusCode, hydBody)
	}
}

func intPtr(v int) *int {
	return &v
}
