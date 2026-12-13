package main

import (
	"archive/zip"
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"mime/multipart"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"sync"
	"testing"
)

const testAdminSecret = "test-admin-secret-token"

var (
	// Valid WASM modules generated and validated against the WebAssembly 1.0 spec.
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
			hdr.CreatorVersion = 3 << 8 // Unix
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

func startGoTestServer(t *testing.T, adminToken, dataDir string) (*PluginManager, *httptest.Server, string) {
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
	srv := httptest.NewServer(NewServerMux(pm))
	t.Cleanup(func() {
		srv.Close()
		pm.Shutdown(context.Background())
	})
	return pm, srv, dir
}

func decodeJSONResponse(t *testing.T, resp *http.Response) map[string]any {
	t.Helper()
	defer resp.Body.Close()
	raw, err := io.ReadAll(resp.Body)
	if err != nil {
		t.Fatalf("read body: %v", err)
	}
	var out map[string]any
	if err := json.Unmarshal(raw, &out); err != nil {
		t.Fatalf("unmarshal json (%s): %v", string(raw), err)
	}
	return out
}

func TestHealthAndRootEndpoints(t *testing.T) {
	_, srv, _ := startGoTestServer(t, testAdminSecret, "")

	hResp, err := http.Get(srv.URL + "/health")
	if err != nil {
		t.Fatalf("GET /health: %v", err)
	}
	if hResp.StatusCode != http.StatusOK {
		t.Fatalf("expected 200, got %d", hResp.StatusCode)
	}
	hBody := decodeJSONResponse(t, hResp)
	if hBody["status"] != "healthy" || hBody["runtime"] != "go-1.27" {
		t.Fatalf("unexpected health body: %#v", hBody)
	}

	rResp, err := http.Get(srv.URL + "/")
	if err != nil {
		t.Fatalf("GET /: %v", err)
	}
	if rResp.StatusCode != http.StatusOK {
		t.Fatalf("expected 200, got %d", rResp.StatusCode)
	}
	rBody := decodeJSONResponse(t, rResp)
	if rBody["service"] != "servant" || rBody["runtime"] != "go-1.27" || rBody["status"] != "ok" {
		t.Fatalf("unexpected root body: %#v", rBody)
	}
}

func TestFailClosedAdminAuth(t *testing.T) {
	// 1. Empty ADMIN_TOKEN -> 503 ADMIN_TOKEN_UNCONFIGURED
	_, srvUnset, _ := startGoTestServer(t, "", "")
	req, _ := http.NewRequest(http.MethodGet, srvUnset.URL+"/admin/plugins", nil)
	req.Header.Set("Authorization", "Bearer anything")
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("request: %v", err)
	}
	if resp.StatusCode != http.StatusServiceUnavailable {
		t.Fatalf("expected 503, got %d", resp.StatusCode)
	}
	body := decodeJSONResponse(t, resp)
	if body["error"] != true || body["code"] != "ADMIN_TOKEN_UNCONFIGURED" {
		t.Fatalf("unexpected body: %#v", body)
	}

	// 2. Missing / wrong / valid Bearer token
	_, srv, _ := startGoTestServer(t, testAdminSecret, "")

	missingResp, _ := http.Get(srv.URL + "/admin/plugins")
	if missingResp.StatusCode != http.StatusUnauthorized {
		t.Fatalf("expected 401, got %d", missingResp.StatusCode)
	}
	if decodeJSONResponse(t, missingResp)["code"] != "UNAUTHORIZED" {
		t.Fatalf("expected UNAUTHORIZED")
	}

	wrongReq, _ := http.NewRequest(http.MethodPost, srv.URL+"/admin/plugins/audit-webhook/activate", nil)
	wrongReq.Header.Set("Authorization", "Bearer wrong-token")
	wrongResp, _ := http.DefaultClient.Do(wrongReq)
	if wrongResp.StatusCode != http.StatusUnauthorized {
		t.Fatalf("expected 401, got %d", wrongResp.StatusCode)
	}
	if decodeJSONResponse(t, wrongResp)["code"] != "UNAUTHORIZED" {
		t.Fatalf("expected UNAUTHORIZED")
	}

	okReq, _ := http.NewRequest(http.MethodGet, srv.URL+"/admin/plugins", nil)
	okReq.Header.Set("Authorization", "Bearer "+testAdminSecret)
	okResp, _ := http.DefaultClient.Do(okReq)
	if okResp.StatusCode != http.StatusOK {
		t.Fatalf("expected 200, got %d", okResp.StatusCode)
	}
	okBody := decodeJSONResponse(t, okResp)
	if okBody["revision"] != float64(0) {
		t.Fatalf("expected revision 0, got %#v", okBody["revision"])
	}
}

func TestUploadRejectsMaliciousAndInvalidArchives(t *testing.T) {
	_, srv, dataDir := startGoTestServer(t, testAdminSecret, "")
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

	postZip := func(zipBytes []byte) (int, string) {
		req, _ := http.NewRequest(http.MethodPost, srv.URL+"/admin/plugins/upload", bytes.NewReader(zipBytes))
		req.Header.Set("Authorization", "Bearer "+testAdminSecret)
		req.Header.Set("Content-Type", "application/zip")
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatalf("upload: %v", err)
		}
		b := decodeJSONResponse(t, resp)
		code, _ := b["code"].(string)
		return resp.StatusCode, code
	}

	// Self-contained security cases
	cases := []struct {
		name   string
		zip    []byte
		status int
		code   string
	}{
		{
			name:   "zip-slip-dotdot",
			zip:    buildTestZip(t, []zipTestEntry{{name: "manifest.json", data: validManifest}, {name: "plugin.wasm", data: sampleWasm}, {name: "../../etc/cron.d/pwn", data: []byte("pwn")}}),
			status: 400, code: "ZIP_SLIP_DETECTED",
		},
		{
			name:   "zip-slip-abs",
			zip:    buildTestZip(t, []zipTestEntry{{name: "manifest.json", data: validManifest}, {name: "plugin.wasm", data: sampleWasm}, {name: "/tmp/pwn.txt", data: []byte("pwn")}}),
			status: 400, code: "ZIP_SLIP_DETECTED",
		},
		{
			name:   "zip-slip-win-drive",
			zip:    buildTestZip(t, []zipTestEntry{{name: "manifest.json", data: validManifest}, {name: "plugin.wasm", data: sampleWasm}, {name: `C:\Windows\pwn.dll`, data: []byte("MZ")}}),
			status: 400, code: "ZIP_SLIP_DETECTED",
		},
		{
			name:   "zip-symlink",
			zip:    buildTestZip(t, []zipTestEntry{{name: "manifest.json", data: validManifest}, {name: "plugin.wasm", data: sampleWasm}, {name: "leak", data: []byte("/etc/passwd"), externalAttr: 0o120777 << 16}}),
			status: 400, code: "SYMLINK_REJECTED",
		},
		{
			name:   "zip-bomb-uncompressed",
			zip:    buildTestZip(t, []zipTestEntry{{name: "manifest.json", data: validManifest}, {name: "plugin.wasm", data: sampleWasm}, {name: "bomb.bin", data: make([]byte, 26*1024*1024)}}),
			status: 413, code: "ZIP_BOMB_DETECTED",
		},
		{
			name: "zip-bomb-entries",
			zip: func() []byte {
				entries := []zipTestEntry{{name: "manifest.json", data: validManifest}, {name: "plugin.wasm", data: sampleWasm}}
				for i := 0; i < 201; i++ {
					entries = append(entries, zipTestEntry{name: fmt.Sprintf("pad/file-%03d.txt", i), data: []byte("x")})
				}
				return buildTestZip(t, entries)
			}(),
			status: 413, code: "ARCHIVE_TOO_LARGE",
		},
		{
			name: "missing-entry",
			zip: func() []byte {
				badManifest, _ := json.Marshal(map[string]any{
					"id": "audit-webhook", "name": "Audit Webhook", "version": "1.0.0", "runtime": "go-1.27",
					"entry": "missing.wasm", "routes": []ManifestRoute{{Method: "GET", Path: "/status"}}, "checksumSha256": hex.EncodeToString(sum[:]),
				})
				return buildTestZip(t, []zipTestEntry{{name: "manifest.json", data: badManifest}})
			}(),
			status: 422, code: "MISSING_ENTRY",
		},

	// Runtime mismatch + checksum mismatch
	cases = append(cases,
		struct {
			name   string
			zip    []byte
			status int
			code   string
		}{
			name:   "runtime-mismatch",
			zip:    buildPluginZip(t, "audit-webhook", "1.0.0", "node-26", "index.mjs", []byte("export default {}"), []ManifestRoute{{Method: "GET", Path: "/status"}}, nil, nil),
			status: 422, code: "RUNTIME_MISMATCH",
		},
		struct {
			name   string
			zip    []byte
			status int
			code   string
		}{
			name:   "checksum-mismatch",
			zip:    buildTestZip(t, []zipTestEntry{{name: "manifest.json", data: func() []byte { b, _ := json.Marshal(map[string]any{"id": "audit-webhook", "name": "Audit", "version": "1.0.0", "runtime": "go-1.27", "entry": "plugin.wasm", "routes": []ManifestRoute{{Method: "GET", Path: "/status"}}, "checksumSha256": "0000000000000000000000000000000000000000000000000000000000000000"}); return b }()}, {name: "plugin.wasm", data: sampleWasm}}),
			status: 422, code: "CHECKSUM_MISMATCH",
		},
	)

	for _, tc := range cases {
		st, code := postZip(tc.zip)
		if st != tc.status || code != tc.code {
			t.Fatalf("case %s: expected (%d, %s), got (%d, %s)", tc.name, tc.status, tc.code, st, code)
		}
	}

	// Shared contract ZIP fixtures (when running inside repo)
	fixturesDir := filepath.Join("..", "..", "docs", "plugin-contract", "fixtures", "zips")
	if _, err := os.Stat(fixturesDir); err == nil {
		sharedCases := []struct {
			file   string
			status int
			code   string
		}{
			{"malicious-zip-slip-dotdot.zip", 400, "ZIP_SLIP_DETECTED"},
			{"malicious-zip-slip-abs.zip", 400, "ZIP_SLIP_DETECTED"},
			{"malicious-zip-slip-win-drive.zip", 400, "ZIP_SLIP_DETECTED"},
			{"malicious-zip-symlink.zip", 400, "SYMLINK_REJECTED"},
			{"malicious-zip-bomb-uncompressed.zip", 413, "ZIP_BOMB_DETECTED"},
			{"malicious-zip-bomb-entries.zip", 413, "ARCHIVE_TOO_LARGE"},
			{"invalid-missing-entry.zip", 422, "MISSING_ENTRY"},
			{"invalid-checksum-mismatch.zip", 422, "CHECKSUM_MISMATCH"},
			{"valid-node-audit-webhook-1.0.0.zip", 422, "RUNTIME_MISMATCH"},
		}
		for _, sc := range sharedCases {
			zb, err := os.ReadFile(filepath.Join(fixturesDir, sc.file))
			if err != nil {
				t.Fatalf("read shared fixture %s: %v", sc.file, err)
			}
			st, code := postZip(zb)
			if st != sc.status || code != sc.code {
				t.Fatalf("shared fixture %s: expected (%d, %s), got (%d, %s)", sc.file, sc.status, sc.code, st, code)
			}
		}
	}

	// Oversized > 5 MiB raw upload
	oversized := bytes.Repeat([]byte("A"), MaxPluginZipBytes+1024)
	st, code := postZip(oversized)
	if st != 413 || code != "ARCHIVE_TOO_LARGE" {
		t.Fatalf("oversized upload: expected (413, ARCHIVE_TOO_LARGE), got (%d, %s)", st, code)
	}

	// Corrupt non-ZIP payload
	st, code = postZip([]byte("not-a-zip-archive"))
	if st != 400 || code != "INVALID_ARCHIVE" {
		t.Fatalf("corrupt upload: expected (400, INVALID_ARCHIVE), got (%d, %s)", st, code)
	}

	if _, err := os.Stat(filepath.Join(dataDir, "plugins", "audit-webhook")); !os.IsNotExist(err) {
		t.Fatalf("expected no plugin files on disk after rejected uploads")
	}
}

func TestFullWasmPluginLifecycle(t *testing.T) {
	pm, srv, dataDir := startGoTestServer(t, testAdminSecret, "")

	var validZip []byte
	sharedZipPath := filepath.Join("..", "..", "docs", "plugin-contract", "fixtures", "zips", "valid-go-audit-webhook-1.0.0.zip")
	if b, err := os.ReadFile(sharedZipPath); err == nil {
		validZip = b
	} else {
		sampleWasm, err := os.ReadFile(filepath.Join("testdata", "audit-webhook.wasm"))
		if err != nil {
			t.Fatalf("read testdata/audit-webhook.wasm: %v", err)
		}
		validZip = buildPluginZip(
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
	}

	// 1. Upload -> 201 inactive
	upReq, _ := http.NewRequest(http.MethodPost, srv.URL+"/admin/plugins/upload", bytes.NewReader(validZip))
	upReq.Header.Set("Authorization", "Bearer "+testAdminSecret)
	upReq.Header.Set("Content-Type", "application/zip")
	upResp, err := http.DefaultClient.Do(upReq)
	if err != nil {
		t.Fatalf("upload: %v", err)
	}
	if upResp.StatusCode != http.StatusCreated {
		t.Fatalf("expected 201, got %d", upResp.StatusCode)
	}
	upBody := decodeJSONResponse(t, upResp)
	pluginMap := upBody["plugin"].(map[string]any)
	if pluginMap["id"] != "audit-webhook" || pluginMap["status"] != "inactive" {
		t.Fatalf("unexpected upload response: %#v", upBody)
	}

	// 2. Duplicate upload -> 409 Conflict
	dupReq, _ := http.NewRequest(http.MethodPost, srv.URL+"/admin/plugins/upload", bytes.NewReader(validZip))
	dupReq.Header.Set("Authorization", "Bearer "+testAdminSecret)
	dupReq.Header.Set("Content-Type", "application/zip")
	dupResp, _ := http.DefaultClient.Do(dupReq)
	if dupResp.StatusCode != http.StatusConflict || decodeJSONResponse(t, dupResp)["code"] != "DUPLICATE_PLUGIN_VERSION" {
		t.Fatalf("expected 409 DUPLICATE_PLUGIN_VERSION")
	}

	// 3. Dispatch before activation -> 404 PLUGIN_INACTIVE
	preResp, _ := http.Get(srv.URL + "/p/audit-webhook/status")
	if preResp.StatusCode != http.StatusNotFound || decodeJSONResponse(t, preResp)["code"] != "PLUGIN_INACTIVE" {
		t.Fatalf("expected 404 PLUGIN_INACTIVE before activation")
	}

	// 4. Activate -> loads wazero module
	actReq, _ := http.NewRequest(http.MethodPost, srv.URL+"/admin/plugins/audit-webhook/activate", bytes.NewBufferString(`{"version":"1.0.0"}`))
	actReq.Header.Set("Authorization", "Bearer "+testAdminSecret)
	actReq.Header.Set("Content-Type", "application/json")
	actResp, _ := http.DefaultClient.Do(actReq)
	if actResp.StatusCode != http.StatusOK {
		t.Fatalf("activate status: %d", actResp.StatusCode)
	}
	if decodeJSONResponse(t, actResp)["plugin"].(map[string]any)["status"] != "active" {
		t.Fatalf("expected active status")
	}
	if pm.ActiveModuleCount() != 1 {
		t.Fatalf("expected ActiveModuleCount == 1, got %d", pm.ActiveModuleCount())
	}

	// 5. GET /p/audit-webhook/status
	stReq, _ := http.NewRequest(http.MethodGet, srv.URL+"/p/audit-webhook/status", nil)
	stReq.Header.Set("Authorization", "Bearer "+testAdminSecret)
	stResp, _ := http.DefaultClient.Do(stReq)
	if stResp.StatusCode != http.StatusOK {
		t.Fatalf("GET status: %d", stResp.StatusCode)
	}
	stBody := decodeJSONResponse(t, stResp)
	if stBody["plugin"] != "audit-webhook" || stBody["ok"] != true {
		t.Fatalf("unexpected /status body: %#v", stBody)
	}

	// 6. POST /p/audit-webhook/ingest
	ingResp, _ := http.Post(srv.URL+"/p/audit-webhook/ingest", "application/json", bytes.NewBufferString(`{"event":"deploy.succeeded"}`))
	if ingResp.StatusCode != http.StatusOK {
		t.Fatalf("POST ingest: %d", ingResp.StatusCode)
	}
	ingBody := decodeJSONResponse(t, ingResp)
	if ingBody["accepted"] != true || ingBody["event"] != "deploy.succeeded" {
		t.Fatalf("unexpected /ingest body: %#v", ingBody)
	}

	// 7. Undeclared route -> 404 ROUTE_NOT_FOUND
	unkResp, _ := http.Get(srv.URL + "/p/audit-webhook/unknown")
	if unkResp.StatusCode != http.StatusNotFound || decodeJSONResponse(t, unkResp)["code"] != "ROUTE_NOT_FOUND" {
		t.Fatalf("expected 404 ROUTE_NOT_FOUND")
	}

	// 8. Deactivate -> calls mod.Close(ctx) and unmounts /p/audit-webhook/*
	deactReq, _ := http.NewRequest(http.MethodPost, srv.URL+"/admin/plugins/audit-webhook/deactivate", nil)
	deactReq.Header.Set("Authorization", "Bearer "+testAdminSecret)
	deactResp, _ := http.DefaultClient.Do(deactReq)
	if deactResp.StatusCode != http.StatusOK || decodeJSONResponse(t, deactResp)["plugin"].(map[string]any)["status"] != "inactive" {
		t.Fatalf("expected 200 inactive")
	}
	if pm.ActiveModuleCount() != 0 {
		t.Fatalf("expected ActiveModuleCount == 0 after deactivate, got %d", pm.ActiveModuleCount())
	}

	// Idempotent deactivate
	deactAgainReq, _ := http.NewRequest(http.MethodPost, srv.URL+"/admin/plugins/audit-webhook/deactivate", nil)
	deactAgainReq.Header.Set("Authorization", "Bearer "+testAdminSecret)
	deactAgainResp, _ := http.DefaultClient.Do(deactAgainReq)
	if deactAgainResp.StatusCode != http.StatusOK {
		t.Fatalf("expected idempotent 200 on second deactivate")
	}

	postDeactResp, _ := http.Get(srv.URL + "/p/audit-webhook/status")
	if postDeactResp.StatusCode != http.StatusNotFound || decodeJSONResponse(t, postDeactResp)["code"] != "PLUGIN_INACTIVE" {
		t.Fatalf("expected 404 PLUGIN_INACTIVE after deactivate")
	}

	// 9. DELETE -> removes files from disk & registry
	delReq, _ := http.NewRequest(http.MethodDelete, srv.URL+"/admin/plugins/audit-webhook", nil)
	delReq.Header.Set("Authorization", "Bearer "+testAdminSecret)
	delResp, _ := http.DefaultClient.Do(delReq)
	if delResp.StatusCode != http.StatusOK {
		t.Fatalf("expected 200 delete, got %d", delResp.StatusCode)
	}
	if _, err := os.Stat(filepath.Join(dataDir, "plugins", "audit-webhook")); !os.IsNotExist(err) {
		t.Fatalf("expected plugin directory deleted from disk")
	}

	postDelResp, _ := http.Get(srv.URL + "/p/audit-webhook/status")
	if postDelResp.StatusCode != http.StatusNotFound || decodeJSONResponse(t, postDelResp)["code"] != "PLUGIN_NOT_FOUND" {
		t.Fatalf("expected 404 PLUGIN_NOT_FOUND after delete")
	}
}

func TestMultipartEnvIsolationUpgradeAndBootHydration(t *testing.T) {
	sharedDir := t.TempDir()
	t.Setenv("WEBHOOK_SECRET", "whsec_go_test_123")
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

	pm1, srv1, _ := startGoTestServer(t, testAdminSecret, sharedDir)

	// Upload v1 via multipart/form-data
	var mpBuf bytes.Buffer
	mw := multipart.NewWriter(&mpBuf)
	fw, err := mw.CreateFormFile("file", "echo-probe-1.0.0.zip")
	if err != nil {
		t.Fatalf("create form file: %v", err)
	}
	_, _ = fw.Write(v1Zip)
	_ = mw.Close()

	upReq, _ := http.NewRequest(http.MethodPost, srv1.URL+"/admin/plugins/upload", &mpBuf)
	upReq.Header.Set("Authorization", "Bearer "+testAdminSecret)
	upReq.Header.Set("Content-Type", mw.FormDataContentType())
	upResp, _ := http.DefaultClient.Do(upReq)
	if upResp.StatusCode != http.StatusCreated {
		t.Fatalf("multipart upload expected 201, got %d", upResp.StatusCode)
	}

	act1Req, _ := http.NewRequest(http.MethodPost, srv1.URL+"/admin/plugins/echo-probe/activate", nil)
	act1Req.Header.Set("Authorization", "Bearer "+testAdminSecret)
	act1Resp, _ := http.DefaultClient.Do(act1Req)
	if act1Resp.StatusCode != http.StatusOK {
		t.Fatalf("activate v1 expected 200, got %d", act1Resp.StatusCode)
	}

	info1Resp, _ := http.Get(srv1.URL + "/p/echo-probe/info")
	if info1Resp.StatusCode != http.StatusOK {
		t.Fatalf("GET info v1: %d", info1Resp.StatusCode)
	}
	info1Body := decodeJSONResponse(t, info1Resp)
	if info1Body["ver"] != "1.0.0" || info1Body["webhookSecret"] != "whsec_go_test_123" || info1Body["hasAdminToken"] != false {
		t.Fatalf("unexpected env isolation response: %#v", info1Body)
	}

	// Upload & activate v2 -> deterministic mod.Close(ctx) of v1
	up2Req, _ := http.NewRequest(http.MethodPost, srv1.URL+"/admin/plugins/upload", bytes.NewReader(v2Zip))
	up2Req.Header.Set("Authorization", "Bearer "+testAdminSecret)
	up2Req.Header.Set("Content-Type", "application/zip")
	up2Resp, _ := http.DefaultClient.Do(up2Req)
	if up2Resp.StatusCode != http.StatusCreated {
		t.Fatalf("upload v2 expected 201, got %d", up2Resp.StatusCode)
	}

	act2Req, _ := http.NewRequest(http.MethodPost, srv1.URL+"/admin/plugins/echo-probe/activate", bytes.NewBufferString(`{"version":"2.0.0"}`))
	act2Req.Header.Set("Authorization", "Bearer "+testAdminSecret)
	act2Req.Header.Set("Content-Type", "application/json")
	act2Resp, _ := http.DefaultClient.Do(act2Req)
	if act2Resp.StatusCode != http.StatusOK {
		t.Fatalf("activate v2 expected 200, got %d", act2Resp.StatusCode)
	}
	if pm1.ActiveModuleCount() != 1 {
		t.Fatalf("expected 1 active module after upgrade, got %d", pm1.ActiveModuleCount())
	}

	info2Resp, _ := http.Get(srv1.URL + "/p/echo-probe/info")
	if decodeJSONResponse(t, info2Resp)["ver"] != "2.0.0" {
		t.Fatalf("expected v2.0.0 after upgrade")
	}

	// Shutdown server 1 and boot server 2 on sharedDir -> boot-time hydration
	srv1.Close()
	pm1.Shutdown(context.Background())

	pm2, srv2, _ := startGoTestServer(t, testAdminSecret, sharedDir)
	if pm2.ActiveModuleCount() != 1 {
		t.Fatalf("expected 1 hydrated module on boot, got %d", pm2.ActiveModuleCount())
	}
	hydratedResp, _ := http.Get(srv2.URL + "/p/echo-probe/info")
	if hydratedResp.StatusCode != http.StatusOK || decodeJSONResponse(t, hydratedResp)["ver"] != "2.0.0" {
		t.Fatalf("expected hydrated v2.0.0 plugin to serve immediately")
	}
}

func TestWasmLimitsAndConcurrentDispatch(t *testing.T) {
	pm, srv, _ := startGoTestServer(t, testAdminSecret, "")

	// 1. Timeout guardrail (infinite loop aborted via WithCloseOnContextDone)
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
	req, _ := http.NewRequest(http.MethodPost, srv.URL+"/admin/plugins/upload", bytes.NewReader(loopZip))
	req.Header.Set("Authorization", "Bearer "+testAdminSecret)
	req.Header.Set("Content-Type", "application/zip")
	if r, _ := http.DefaultClient.Do(req); r.StatusCode != 201 {
		t.Fatalf("upload loop-bomb failed: %d", r.StatusCode)
	}
	actReq, _ := http.NewRequest(http.MethodPost, srv.URL+"/admin/plugins/loop-bomb/activate", nil)
	actReq.Header.Set("Authorization", "Bearer "+testAdminSecret)
	if r, _ := http.DefaultClient.Do(actReq); r.StatusCode != 200 {
		t.Fatalf("activate loop-bomb failed: %d", r.StatusCode)
	}
	spinResp, _ := http.Get(srv.URL + "/p/loop-bomb/spin")
	if spinResp.StatusCode != http.StatusGatewayTimeout {
		t.Fatalf("expected 504 on infinite loop timeout, got %d", spinResp.StatusCode)
	}

	// 2. Memory limit guardrail (maxMemoryMb=4 -> 64 pages; memory.grow(200) must fail)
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
	req2, _ := http.NewRequest(http.MethodPost, srv.URL+"/admin/plugins/upload", bytes.NewReader(oomZip))
	req2.Header.Set("Authorization", "Bearer "+testAdminSecret)
	req2.Header.Set("Content-Type", "application/zip")
	if r, _ := http.DefaultClient.Do(req2); r.StatusCode != 201 {
		t.Fatalf("upload oom-probe failed: %d", r.StatusCode)
	}
	act2Req, _ := http.NewRequest(http.MethodPost, srv.URL+"/admin/plugins/oom-probe/activate", nil)
	act2Req.Header.Set("Authorization", "Bearer "+testAdminSecret)
	if r, _ := http.DefaultClient.Do(act2Req); r.StatusCode != 200 {
		t.Fatalf("activate oom-probe failed: %d", r.StatusCode)
	}
	growResp, _ := http.Get(srv.URL + "/p/oom-probe/grow")
	if growResp.StatusCode != http.StatusOK || decodeJSONResponse(t, growResp)["oomBlocked"] != true {
		t.Fatalf("expected oomBlocked=true under WithMemoryLimitPages")
	}

	// 3. Concurrent sync.RWMutex dispatch + list/deactivate race safety
	v2Zip := buildPluginZip(
		t,
		"race-probe",
		"2.0.0",
		"go-1.27",
		"plugin.wasm",
		mustDecodeHex(t, v2ProbeWasmHex),
		[]ManifestRoute{{Method: "GET", Path: "/info"}},
		nil,
		nil,
	)
	req3, _ := http.NewRequest(http.MethodPost, srv.URL+"/admin/plugins/upload", bytes.NewReader(v2Zip))
	req3.Header.Set("Authorization", "Bearer "+testAdminSecret)
	req3.Header.Set("Content-Type", "application/zip")
	if r, _ := http.DefaultClient.Do(req3); r.StatusCode != 201 {
		t.Fatalf("upload race-probe failed: %d", r.StatusCode)
	}
	act3Req, _ := http.NewRequest(http.MethodPost, srv.URL+"/admin/plugins/race-probe/activate", nil)
	act3Req.Header.Set("Authorization", "Bearer "+testAdminSecret)
	if r, _ := http.DefaultClient.Do(act3Req); r.StatusCode != 200 {
		t.Fatalf("activate race-probe failed: %d", r.StatusCode)
	}

	var wg sync.WaitGroup
	for i := 0; i < 12; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			resp, err := http.Get(srv.URL + "/p/race-probe/info")
			if err == nil {
				_ = resp.Body.Close()
			}
		}()
	}
	wg.Add(1)
	go func() {
		defer wg.Done()
		_ = pm.ListPlugins()
	}()
	wg.Wait()
}

func intPtr(v int) *int {
	return &v
}
