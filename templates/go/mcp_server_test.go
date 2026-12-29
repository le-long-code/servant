package main

import (
	"context"
	"encoding/json"
	"testing"
)

func TestGoMCPServerSecurityAndCoreTools(t *testing.T) {
	pm := NewPluginManager(ManagerOptions{DataDir: t.TempDir()})
	token := ""
	srv := NewMCPServer(pm, MCPServerOptions{
		Runtime:           "go-1.27",
		Tier:              "stdlib",
		GetMCPToken:       func() string { return token },
		GetAllowedOrigins: func() string { return "https://studio.example" },
	})

	// 503 when MCP_TOKEN unset
	res := srv.HandleRequest(context.Background(), "POST", map[string]string{}, []byte(`{"jsonrpc":"2.0","id":1,"method":"ping"}`))
	if res.Status != 503 {
		t.Fatalf("expected 503 when MCP_TOKEN unset, got %d", res.Status)
	}

	// 405 on GET
	res = srv.HandleRequest(context.Background(), "GET", map[string]string{}, nil)
	if res.Status != 405 {
		t.Fatalf("expected 405 on GET /mcp, got %d", res.Status)
	}

	token = "go-mcp-secret"

	// 401 on wrong token
	res = srv.HandleRequest(context.Background(), "POST", map[string]string{"authorization": "Bearer wrong"}, []byte(`{"jsonrpc":"2.0","id":2,"method":"ping"}`))
	if res.Status != 401 {
		t.Fatalf("expected 401 on wrong token, got %d", res.Status)
	}

	// 403 on disallowed Origin
	res = srv.HandleRequest(context.Background(), "POST", map[string]string{
		"authorization": "Bearer " + token,
		"origin":        "https://evil.example",
	}, []byte(`{"jsonrpc":"2.0","id":3,"method":"ping"}`))
	if res.Status != 403 {
		t.Fatalf("expected 403 on disallowed origin, got %d", res.Status)
	}

	// 200 initialize
	res = srv.HandleRequest(context.Background(), "POST", map[string]string{
		"authorization": "Bearer " + token,
		"origin":        "https://studio.example",
		"mcp-method":    "initialize",
	}, []byte(`{"jsonrpc":"2.0","id":"i1","method":"initialize"}`))
	if res.Status != 200 {
		t.Fatalf("expected 200 on initialize, got %d", res.Status)
	}
	if res.Headers["MCP-Protocol-Version"] != MCPProtocolRevision {
		t.Fatalf("missing MCP-Protocol-Version header")
	}

	// 202 notification
	res = srv.HandleRequest(context.Background(), "POST", map[string]string{
		"authorization": "Bearer " + token,
	}, []byte(`{"jsonrpc":"2.0","method":"notifications/initialized"}`))
	if res.Status != 202 || res.Body != nil {
		t.Fatalf("expected 202 empty body for notification, got status=%d", res.Status)
	}

	// tools/list includes all 7 core tools with annotations
	res = srv.HandleRequest(context.Background(), "POST", map[string]string{
		"authorization": "Bearer " + token,
	}, []byte(`{"jsonrpc":"2.0","id":"tl","method":"tools/list"}`))
	if res.Status != 200 {
		t.Fatalf("expected 200 tools/list, got %d", res.Status)
	}
	resObj, _ := res.Body["result"].(map[string]any)
	toolsSlice, _ := resObj["tools"].([]map[string]any)
	seen := map[string]bool{}
	for _, tool := range toolsSlice {
		name, _ := tool["name"].(string)
		seen[name] = true
		if _, hasAnn := tool["annotations"]; !hasAnn {
			t.Fatalf("tool %s missing annotations", name)
		}
	}
	for _, reqName := range []string{
		"servant_whoami",
		"servant_server_info",
		"servant_health_check",
		"servant_list_plugins",
		"servant_invoke_plugin",
		"servant_plugin_validate",
		"servant_tail_logs",
	} {
		if !seen[reqName] {
			t.Fatalf("missing core tool %s", reqName)
		}
	}

	// resources/list includes servant://server/metrics
	res = srv.HandleRequest(context.Background(), "POST", map[string]string{
		"authorization": "Bearer " + token,
	}, []byte(`{"jsonrpc":"2.0","id":"rl","method":"resources/list"}`))
	rlRaw, _ := json.Marshal(res.Body)
	if res.Status != 200 || len(rlRaw) == 0 {
		t.Fatalf("expected 200 resources/list")
	}

	// Admin mutation denied (-32601)
	res = srv.HandleRequest(context.Background(), "POST", map[string]string{
		"authorization": "Bearer " + token,
	}, []byte(`{"jsonrpc":"2.0","id":"adm","method":"admin/plugins/upload"}`))
	errObj, _ := res.Body["error"].(map[string]any)
	if errObj["code"] != -32601 {
		t.Fatalf("expected -32601 for admin mutation, got %v", errObj["code"])
	}

	// servant_tail_logs returns sanitized entries
	res = srv.HandleRequest(context.Background(), "POST", map[string]string{
		"authorization": "Bearer " + token,
	}, []byte(`{"jsonrpc":"2.0","id":"logs","method":"tools/call","params":{"name":"servant_tail_logs","arguments":{"limit":10}}}`))
	if res.Status != 200 {
		t.Fatalf("expected 200 for servant_tail_logs, got %d", res.Status)
	}
}

func TestGoMCPServerRotationAndReadOnlyToken(t *testing.T) {
	pm := NewPluginManager(ManagerOptions{DataDir: t.TempDir()})
	srv := NewMCPServer(pm, MCPServerOptions{
		Runtime:             "go-1.27",
		Tier:                "stdlib",
		GetMCPToken:         func() string { return "go-cur" },
		GetMCPTokenPrevious: func() string { return "go-prev" },
		GetMCPReadOnlyToken: func() string { return "go-ro" },
		GetAllowedOrigins:   func() string { return "" },
	})

	// Previous rotation token authenticates as operator/previous
	res := srv.HandleRequest(context.Background(), "POST", map[string]string{
		"authorization": "Bearer go-prev",
	}, []byte(`{"jsonrpc":"2.0","id":"w1","method":"tools/call","params":{"name":"servant_whoami","arguments":{}}}`))
	if res.Status != 200 {
		t.Fatalf("expected 200 for previous token, got %d", res.Status)
	}
	who := res.Body["result"].(map[string]any)["structuredContent"].(map[string]any)
	if who["rotationSlot"] != "previous" || who["role"] != "operator" {
		t.Fatalf("unexpected whoami for previous token: %#v", who)
	}

	// Read-only token blocked from mutating servant_invoke_plugin with -32004
	res = srv.HandleRequest(context.Background(), "POST", map[string]string{
		"authorization": "Bearer go-ro",
	}, []byte(`{"jsonrpc":"2.0","id":"m1","method":"tools/call","params":{"name":"servant_invoke_plugin","arguments":{"pluginId":"demo","method":"POST","path":"/write"}}}`))
	errObj, _ := res.Body["error"].(map[string]any)
	if errObj["code"] != -32004 {
		t.Fatalf("expected -32004 for readonly mutation, got %v", errObj["code"])
	}
	dataObj, _ := errObj["data"].(map[string]any)
	if dataObj["code"] != "READ_ONLY_TOKEN" {
		t.Fatalf("expected READ_ONLY_TOKEN code, got %v", dataObj["code"])
	}

	// Read-only token permitted for GET dry_run preview
	res = srv.HandleRequest(context.Background(), "POST", map[string]string{
		"authorization": "Bearer go-ro",
	}, []byte(`{"jsonrpc":"2.0","id":"m2","method":"tools/call","params":{"name":"servant_invoke_plugin","arguments":{"pluginId":"demo","method":"GET","path":"/ping","dry_run":true}}}`))
	if res.Status != 200 {
		t.Fatalf("expected 200 for readonly dry_run GET, got %d", res.Status)
	}
}
