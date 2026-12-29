package main

import (
	"context"
	"encoding/json"
	"testing"
)

func TestGoFiberMCPServerSecurityAndCoreTools(t *testing.T) {
	pm := NewPluginManager(ManagerOptions{DataDir: t.TempDir()})
	token := ""
	srv := NewMCPServer(pm, MCPServerOptions{
		Runtime:           "go-1.27-fiber",
		Tier:              "production",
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

	token = "go-fiber-mcp-secret"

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
	}, []byte(`{"jsonrpc":"2.0","id":"i1","method":"initialize"}`))
	if res.Status != 200 {
		t.Fatalf("expected 200 on initialize, got %d", res.Status)
	}
	raw, _ := json.Marshal(res.Body)
	if len(raw) == 0 {
		t.Fatalf("empty initialize response")
	}

	// tools/list includes 7 core tools
	res = srv.HandleRequest(context.Background(), "POST", map[string]string{
		"authorization": "Bearer " + token,
	}, []byte(`{"jsonrpc":"2.0","id":"tl","method":"tools/list"}`))
	if res.Status != 200 {
		t.Fatalf("expected 200 tools/list, got %d", res.Status)
	}
	resObj, _ := res.Body["result"].(map[string]any)
	toolsSlice, _ := resObj["tools"].([]map[string]any)
	if len(toolsSlice) != 7 {
		t.Fatalf("expected 7 core tools, got %d", len(toolsSlice))
	}

	// Admin mutation denied (-32601)
	res = srv.HandleRequest(context.Background(), "POST", map[string]string{
		"authorization": "Bearer " + token,
	}, []byte(`{"jsonrpc":"2.0","id":"adm","method":"admin/plugins/upload"}`))
	errObj, _ := res.Body["error"].(map[string]any)
	if errObj["code"] != -32601 {
		t.Fatalf("expected -32601 for admin mutation, got %v", errObj["code"])
	}
}
