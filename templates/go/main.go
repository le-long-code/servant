package main

import (
	"encoding/json"
	"net/http"
	"os"
	"time"
)

func main() {
	port := os.Getenv("PORT")
	if port == "" {
		port = "3000"
	}
	http.HandleFunc("/", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		if r.URL.Path == "/health" {
			_ = json.NewEncoder(w).Encode(map[string]string{"status": "healthy", "runtime": "go-1.27"})
			return
		}
		_ = json.NewEncoder(w).Encode(map[string]string{
			"service":   "servant",
			"runtime":   "go-1.27",
			"status":    "ok",
			"timestamp": time.Now().UTC().Format(time.RFC3339Nano),
		})
	})
	_ = http.ListenAndServe("0.0.0.0:"+port, nil)
}
