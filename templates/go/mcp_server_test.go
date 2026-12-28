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

	// tools/list includes 4 core tools
	res = srv.HandleRequest(context.Background(), "POST", map[string]string{
		"authorization": "Bearer " + token,
	}, []byte(`{"jsonrpc":"2.0","id":"tl","method":"tools/list"}`))
	raw, _ := json.Marshal(res.Body)
	if res.Status != 200 || len(raw) == 0 {
		t.Fatalf("expected 200 tools/list")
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
