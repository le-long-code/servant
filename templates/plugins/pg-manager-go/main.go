package main

import (
	"context"
	"encoding/json"
	"errors"
	"unsafe"
)

// Guest entrypoint for SERVANT Go WASM plugins compiled with TinyGo / GOOS=wasip1.
// Communicates with the host runtime via the exported alloc/dealloc/handle ABI and
// delegates PostgreSQL queries to the host-owned `servant_db` module (no DSNs inside WASM).

var activeClient DBClient

func allocBytes(n uint32) []byte {
	buf := make([]byte, n)
	return buf
}

//export alloc
func alloc(size uint32) uint32 {
	if size == 0 {
		return 0
	}
	b := allocBytes(size)
	return uint32(uintptr(unsafe.Pointer(&b[0])))
}

//export dealloc
func dealloc(_ uint32, _ uint32) {
	// Managed by Go/TinyGo GC inside linear memory.
}

//export handle
func handle(reqPtr, reqLen uint32) uint64 {
	raw := unsafe.Slice((*byte)(unsafe.Pointer(uintptr(reqPtr))), reqLen)
	var req PluginRequest
	if err := json.Unmarshal(raw, &req); err != nil {
		out, _ := json.Marshal(pgJSONResp(400, map[string]any{
			"error":   true,
			"code":    "INVALID_REQUEST",
			"message": "Invalid JSON request envelope",
		}))
		return packPtrLen(out)
	}
	resp := HandlePgRequest(context.Background(), req, activeClient)
	out, _ := json.Marshal(resp)
	return packPtrLen(out)
}

func packPtrLen(b []byte) uint64 {
	if len(b) == 0 {
		return 0
	}
	ptr := uint32(uintptr(unsafe.Pointer(&b[0])))
	return (uint64(ptr) << 32) | uint64(len(b))
}

type unconfiguredClient struct{}

func (unconfiguredClient) Query(_ context.Context, _, _ string, _ []any) (DBQueryResult, error) {
	return DBQueryResult{}, errors.New("servant_db host import not bound")
}

func (unconfiguredClient) WithTx(_ context.Context, _ string, _ func(func(string, []any) (DBQueryResult, error)) error) error {
	return errors.New("servant_db host import not bound")
}

func main() {
	if activeClient == nil {
		activeClient = unconfiguredClient{}
	}
}
