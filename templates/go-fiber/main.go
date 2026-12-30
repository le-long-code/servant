package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/url"
	"os"
	"os/signal"
	"strings"
	"syscall"
	"time"

	"github.com/gofiber/fiber/v2"
)

// NewFiberApp builds the Fiber v2 HTTP server with /mcp, /admin/plugins/* control plane, and single catch-all /p/:pluginId/*.
func NewFiberApp(pm *PluginManager) *fiber.App {
	mcpServer := NewMCPServer(pm, MCPServerOptions{Runtime: "go-1.27-fiber", Tier: "production"})
	app := fiber.New(fiber.Config{
		DisableStartupMessage: true,
		Immutable:             true, // Prevent fasthttp buffer reuse from mutating c.Params() stored as map keys (e.g. pm.active)
		BodyLimit:             MaxUploadBodyBytes,
		ErrorHandler: func(c *fiber.Ctx, err error) error {
			var pErr *PluginHTTPError
			if errors.As(err, &pErr) {
				return c.Status(pErr.Status).JSON(pErr.ToEnvelope())
			}
			var fErr *fiber.Error
			if errors.As(err, &fErr) {
				if fErr.Code == fiber.StatusRequestEntityTooLarge {
					return c.Status(fiber.StatusRequestEntityTooLarge).JSON(fiber.Map{
						"error":   true,
						"code":    "ARCHIVE_TOO_LARGE",
						"message": "Upload exceeds maximum allowed size",
					})
				}
				return c.Status(fErr.Code).JSON(fiber.Map{
					"error":   true,
					"code":    "ROUTE_NOT_FOUND",
					"message": fErr.Message,
				})
			}
			return c.Status(fiber.StatusInternalServerError).JSON(fiber.Map{
				"error":   true,
				"code":    "PLUGIN_LOAD_FAILED",
				"message": "Internal server error",
			})
		},
	})

	app.Get("/health", func(c *fiber.Ctx) error {
		return c.JSON(fiber.Map{"status": "healthy", "runtime": "go-1.27-fiber"})
	})

	app.Get("/", func(c *fiber.Ctx) error {
		return c.JSON(fiber.Map{
			"service":   "servant",
			"runtime":   "go-1.27-fiber",
			"status":    "ok",
			"timestamp": time.Now().UTC().Format(time.RFC3339Nano),
		})
	})

	app.All("/mcp", func(c *fiber.Ctx) error {
		headers := make(map[string]string)
		c.Request().Header.VisitAll(func(k, v []byte) {
			lk := strings.ToLower(string(k))
			if prev, exists := headers[lk]; exists {
				headers[lk] = prev + ", " + string(v)
			} else {
				headers[lk] = string(v)
			}
		})
		resp := mcpServer.HandleRequest(c.UserContext(), c.Method(), headers, bytes.Clone(c.Body()))
		for hk, hv := range resp.Headers {
			c.Set(hk, hv)
		}
		if resp.Body == nil {
			return c.Status(resp.Status).Send(nil)
		}
		data, err := json.Marshal(resp.Body)
		if err != nil {
			return c.Status(fiber.StatusInternalServerError).JSON(mcpJSONRPCError(nil, -32603, "JSON encoding error", ""))
		}
		return c.Status(resp.Status).Send(data)
	})

	admin := app.Group("/admin/plugins", func(c *fiber.Ctx) error {
		if err := pm.Authorize(c.Get("Authorization")); err != nil {
			return err
		}
		return c.Next()
	})

	admin.Get("/", func(c *fiber.Ctx) error {
		return c.JSON(pm.ListPlugins())
	})

	admin.Post("/upload", func(c *fiber.Ctx) error {
		rawBody := bytes.Clone(c.Body())
		res, err := pm.UploadPlugin(c.Get("Content-Type"), rawBody)
		if err != nil {
			return err
		}
		return c.Status(fiber.StatusCreated).JSON(res)
	})

	admin.Post("/:id/activate", func(c *fiber.Ctx) error {
		pluginID, decErr := url.PathUnescape(c.Params("id"))
		if decErr != nil {
			return newPluginError(fiber.StatusBadRequest, "INVALID_ARCHIVE", "Malformed plugin id")
		}
		var body struct {
			Version string `json:"version"`
		}
		if raw := bytes.TrimSpace(c.Body()); len(raw) > 0 {
			if err := json.Unmarshal(raw, &body); err != nil {
				return newPluginError(fiber.StatusBadRequest, "INVALID_MANIFEST", "Request body contains invalid JSON")
			}
		}
		res, err := pm.ActivatePlugin(c.UserContext(), pluginID, body.Version)
		if err != nil {
			return err
		}
		return c.JSON(res)
	})

	admin.Post("/:id/deactivate", func(c *fiber.Ctx) error {
		pluginID, decErr := url.PathUnescape(c.Params("id"))
		if decErr != nil {
			return newPluginError(fiber.StatusBadRequest, "INVALID_ARCHIVE", "Malformed plugin id")
		}
		res, err := pm.DeactivatePlugin(c.UserContext(), pluginID)
		if err != nil {
			return err
		}
		return c.JSON(res)
	})

	admin.Delete("/:id", func(c *fiber.Ctx) error {
		pluginID, decErr := url.PathUnescape(c.Params("id"))
		if decErr != nil {
			return newPluginError(fiber.StatusBadRequest, "INVALID_ARCHIVE", "Malformed plugin id")
		}
		res, err := pm.UninstallPlugin(c.UserContext(), pluginID)
		if err != nil {
			return err
		}
		return c.JSON(res)
	})

	// Single dynamic catch-all dispatcher mounted once at boot so Fiber's fasthttp route tree stays immutable.
	dispatchHandler := func(c *fiber.Ctx) error {
		pluginID, decErr := url.PathUnescape(c.Params("pluginId"))
		if decErr != nil {
			return newPluginError(fiber.StatusBadRequest, "INVALID_ARCHIVE", "Malformed plugin id")
		}
		wildcard := c.Params("*")
		subpath := "/"
		if wildcard != "" {
			subpath = "/" + wildcard
		}

		method := strings.ToUpper(c.Method())
		var parsedBody any
		if method != fiber.MethodGet && method != fiber.MethodHead {
			rawBody := c.Body()
			if len(rawBody) > MaxDispatchBodyBytes {
				return newPluginError(fiber.StatusRequestEntityTooLarge, "ARCHIVE_TOO_LARGE", fmt.Sprintf("Payload exceeds %d byte limit", MaxDispatchBodyBytes))
			}
			if len(rawBody) > 0 {
				ct := strings.ToLower(c.Get("Content-Type"))
				if strings.Contains(ct, "application/json") {
					if err := json.Unmarshal(rawBody, &parsedBody); err != nil {
						return newPluginError(fiber.StatusBadRequest, "INVALID_MANIFEST", "Request body contains invalid JSON")
					}
				} else {
					parsedBody = string(bytes.Clone(rawBody))
				}
			}
		}

		query := make(map[string]string)
		c.Request().URI().QueryArgs().VisitAll(func(k, v []byte) {
			ks := string(k)
			if _, exists := query[ks]; !exists {
				query[ks] = string(v)
			}
		})

		headers := make(map[string]string)
		c.Request().Header.VisitAll(func(k, v []byte) {
			lk := strings.ToLower(string(k))
			if prev, exists := headers[lk]; exists {
				headers[lk] = prev + ", " + string(v)
			} else {
				headers[lk] = string(v)
			}
		})

		delete(headers, "x-servant-mcp-role")
		delete(headers, "x-servant-confirm")

		res, err := pm.Dispatch(c.UserContext(), pluginID, DispatchRequest{
			Method:  method,
			Path:    subpath,
			Query:   query,
			Headers: headers,
			Body:    parsedBody,
		})
		if err != nil {
			return err
		}

		hasContentType := false
		for hk, hv := range res.Headers {
			if strings.EqualFold(hk, "content-type") {
				hasContentType = true
			}
			c.Set(hk, hv)
		}

		if res.Body == nil {
			return c.Status(res.Status).Send(nil)
		}
		if strBody, ok := res.Body.(string); ok {
			if !hasContentType {
				c.Set(fiber.HeaderContentType, "text/plain; charset=utf-8")
			}
			return c.Status(res.Status).SendString(strBody)
		}

		jsonBytes, err := json.Marshal(res.Body)
		if err != nil {
			return newPluginError(fiber.StatusInternalServerError, "PLUGIN_LOAD_FAILED", "Failed encoding plugin response")
		}
		if !hasContentType {
			c.Set(fiber.HeaderContentType, "application/json; charset=utf-8")
		}
		return c.Status(res.Status).Send(jsonBytes)
	}

	app.All("/p/:pluginId", dispatchHandler)
	app.All("/p/:pluginId/*", dispatchHandler)

	app.Use(func(c *fiber.Ctx) error {
		return c.Status(fiber.StatusNotFound).JSON(fiber.Map{
			"error":   true,
			"code":    "ROUTE_NOT_FOUND",
			"message": fmt.Sprintf("Route not found: %s %s", c.Method(), c.Path()),
		})
	})

	return app
}

func main() {
	port := os.Getenv("PORT")
	if port == "" {
		port = "3000"
	}

	pm := NewPluginManager(ManagerOptions{})
	_ = pm.Init(context.Background())
	app := NewFiberApp(pm)

	stopCh := make(chan os.Signal, 1)
	signal.Notify(stopCh, syscall.SIGTERM, syscall.SIGINT)

	go func() {
		<-stopCh
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		_ = app.ShutdownWithContext(ctx)
		pm.Shutdown(ctx)
	}()

	_ = app.Listen("0.0.0.0:" + port)
}
