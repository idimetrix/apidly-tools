// Package client is a thin HTTP client for the Apidly Cloud public API (/api/v1).
//
// It handles authentication, retries, idempotency keys, pagination and error decoding. It knows nothing about
// Terraform; the provider package maps its errors to diagnostics.
package client

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"sync"
	"time"
)

// DefaultBaseURL is used when neither the provider configuration nor APIDLY_API_URL sets one.
const DefaultBaseURL = "https://apidly.com"

// UserAgentPrefix starts every request's User-Agent: "apidly-terraform/<version> (terraform/<core version>)".
const UserAgentPrefix = "apidly-terraform/"

// APIPrefix is appended to the base URL (the OpenAPI servers[0].url).
const APIPrefix = "/api/v1"

// MaxAttempts is the number of tries for a retryable call (the first try included).
const MaxAttempts = 3

// maxRetryAfter is the longest retry-after the client waits for. A longer one (or one longer than the operation's
// time left) is not waited for, and is never cut short either: retrying before the API said so only earns another 429.
// The call fails at once with the API's answer and how long it asked to wait.
const maxRetryAfter = 2 * time.Minute

// Client talks to the API. The zero value is not usable; use New.
type Client struct {
	baseURL   string
	apiKey    string
	userAgent string
	http      *http.Client

	// Sleep waits between retries. Tests replace it so no test ever waits for real.
	Sleep func(ctx context.Context, d time.Duration) error

	mu       sync.Mutex
	slowDown bool
}

// Options configure New.
type Options struct {
	BaseURL        string
	APIKey         string
	UserAgent      string
	RequestTimeout time.Duration
	HTTPClient     *http.Client
}

// New builds a client. The base URL must be https, or http on loopback (tests and local development).
func New(o Options) (*Client, error) {
	base := strings.TrimRight(strings.TrimSpace(o.BaseURL), "/")
	if base == "" {
		base = DefaultBaseURL
	}
	if err := CheckBaseURL(base); err != nil {
		return nil, err
	}
	hc := o.HTTPClient
	if hc == nil {
		timeout := o.RequestTimeout
		if timeout <= 0 {
			timeout = 60 * time.Second
		}
		hc = &http.Client{Timeout: timeout}
	}
	ua := o.UserAgent
	if ua == "" {
		ua = UserAgentPrefix + "dev"
	}
	return &Client{
		baseURL:   base + APIPrefix,
		apiKey:    o.APIKey,
		userAgent: ua,
		http:      hc,
		Sleep:     sleepCtx,
	}, nil
}

// CheckBaseURL accepts https URLs, and http only for 127.0.0.1, ::1 and localhost.
func CheckBaseURL(raw string) error {
	u, err := url.Parse(raw)
	if err != nil || u.Host == "" {
		return fmt.Errorf("api_url %q is not a valid URL", raw)
	}
	switch u.Scheme {
	case "https":
		return nil
	case "http":
		if IsLoopbackHost(u.Hostname()) {
			return nil
		}
		return fmt.Errorf("api_url must use https:// (http:// is accepted only for 127.0.0.1 or localhost), got %q", raw)
	default:
		return fmt.Errorf("api_url must use https://, got %q", raw)
	}
}

// IsLoopbackHost reports whether host is localhost or a loopback IP.
func IsLoopbackHost(host string) bool {
	if host == "localhost" {
		return true
	}
	ip := net.ParseIP(host)
	return ip != nil && ip.IsLoopback()
}

// BaseURL returns the full API base, including /api/v1.
func (c *Client) BaseURL() string { return c.baseURL }

func sleepCtx(ctx context.Context, d time.Duration) error {
	if d <= 0 {
		return nil
	}
	t := time.NewTimer(d)
	defer t.Stop()
	select {
	case <-ctx.Done():
		return ctx.Err()
	case <-t.C:
		return nil
	}
}

// NewIdempotencyKey returns a random UUIDv4 string.
func NewIdempotencyKey() string {
	var b [16]byte
	if _, err := rand.Read(b[:]); err != nil {
		panic(err)
	}
	b[6] = (b[6] & 0x0f) | 0x40
	b[8] = (b[8] & 0x3f) | 0x80
	h := hex.EncodeToString(b[:])
	return h[0:8] + "-" + h[8:12] + "-" + h[12:16] + "-" + h[16:20] + "-" + h[20:32]
}

// Request describes one API call.
type Request struct {
	Method string
	Path   string // relative to /api/v1, starting with "/"
	Query  url.Values
	Body   any // marshalled as JSON when non-nil
	// IdempotencyKey is sent as the Idempotency-Key header. A POST with a key is safe to retry.
	IdempotencyKey string
	// RetrySafe marks a POST that may be resent (state actions the caller re-checks).
	RetrySafe bool
	// RetryOnlyRateLimited marks a POST the API does not deduplicate (no Idempotency-Key support): it is resent only
	// after a 429, which the API answers before doing anything, never after a 5xx or a network error.
	RetryOnlyRateLimited bool
}

// Do sends the request, retrying where safe, and decodes a 2xx JSON body into out (when out is non-nil).
// It returns the HTTP status of the final answer. Non-2xx answers return an *APIError.
func (c *Client) Do(ctx context.Context, r Request, out any) (int, error) {
	var payload []byte
	if r.Body != nil {
		var err error
		payload, err = json.Marshal(r.Body)
		if err != nil {
			return 0, fmt.Errorf("encoding request body: %w", err)
		}
	}
	retryable := r.Method != http.MethodPost || r.IdempotencyKey != "" || r.RetrySafe || r.RetryOnlyRateLimited

	var lastErr error
	inProgressRetries := 0
	for attempt := 1; ; attempt++ {
		if err := c.waitForRateLimit(ctx); err != nil {
			return 0, err
		}
		status, retryAfter, err := c.once(ctx, r, payload, out)
		if err == nil {
			return status, nil
		}
		lastErr = err

		var apiErr *APIError
		isAPI := errors.As(err, &apiErr)
		if ctx.Err() != nil {
			return status, err
		}
		// 409 idempotency_in_progress: the first request with this key is still running; ask again with the
		// same key. Bounded separately so a slow create does not use up the network retries.
		if isAPI && apiErr.Status == http.StatusConflict && apiErr.Code == "idempotency_in_progress" && r.IdempotencyKey != "" {
			if inProgressRetries >= 10 {
				return status, err
			}
			inProgressRetries++
			attempt--
			if serr := c.Sleep(ctx, 2*time.Second); serr != nil {
				return status, err
			}
			continue
		}
		if !retryable || attempt >= MaxAttempts || !shouldRetry(err) {
			return status, err
		}
		if r.RetryOnlyRateLimited && (!isAPI || apiErr.Status != http.StatusTooManyRequests) {
			return status, err
		}
		wait := time.Duration(attempt) * time.Second
		if retryAfter > 0 {
			wait = retryAfter
			left, hasDeadline := time.Duration(0), false
			if dl, ok := ctx.Deadline(); ok {
				left, hasDeadline = time.Until(dl), true
			}
			if wait > maxRetryAfter || (hasDeadline && wait >= left) {
				if isAPI {
					apiErr.Message = strings.TrimSpace(apiErr.Message + fmt.Sprintf(" (The API asked to wait %s before trying again, longer than this operation can wait; run it again later, or raise the resource's timeouts.)", wait.Round(time.Second)))
				}
				return status, err
			}
		}
		if serr := c.Sleep(ctx, wait); serr != nil {
			return status, lastErr
		}
	}
}

func shouldRetry(err error) bool {
	var apiErr *APIError
	if errors.As(err, &apiErr) {
		switch apiErr.Status {
		case http.StatusTooManyRequests, http.StatusBadGateway, http.StatusGatewayTimeout:
			return true
		case http.StatusServiceUnavailable:
			return apiErr.Code != "no_capacity"
		default:
			return false
		}
	}
	var netErr *networkError
	return errors.As(err, &netErr)
}

type networkError struct{ err error }

func (e *networkError) Error() string { return "network error: " + e.err.Error() }
func (e *networkError) Unwrap() error { return e.err }

func (c *Client) once(ctx context.Context, r Request, payload []byte, out any) (int, time.Duration, error) {
	u := c.baseURL + r.Path
	if len(r.Query) > 0 {
		u += "?" + r.Query.Encode()
	}
	var body io.Reader
	if payload != nil {
		body = bytes.NewReader(payload)
	}
	req, err := http.NewRequestWithContext(ctx, r.Method, u, body)
	if err != nil {
		return 0, 0, err
	}
	req.Header.Set("Authorization", "Bearer "+c.apiKey)
	req.Header.Set("Accept", "application/json")
	req.Header.Set("User-Agent", c.userAgent)
	if payload != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	if r.IdempotencyKey != "" {
		req.Header.Set("Idempotency-Key", r.IdempotencyKey)
	}
	resp, err := c.http.Do(req)
	if err != nil {
		if ctx.Err() != nil {
			return 0, 0, ctx.Err()
		}
		return 0, 0, &networkError{err: err}
	}
	defer resp.Body.Close()
	c.noteRateLimit(resp.Header)
	data, err := io.ReadAll(io.LimitReader(resp.Body, 32<<20))
	if err != nil {
		return resp.StatusCode, 0, &networkError{err: err}
	}
	if resp.StatusCode >= 200 && resp.StatusCode < 300 {
		if out != nil && len(bytes.TrimSpace(data)) > 0 {
			if err := json.Unmarshal(data, out); err != nil {
				return resp.StatusCode, 0, fmt.Errorf("decoding %s %s answer: %w", r.Method, r.Path, err)
			}
		}
		return resp.StatusCode, 0, nil
	}
	apiErr := decodeError(resp.StatusCode, data)
	apiErr.Method, apiErr.Path = r.Method, r.Path
	if apiErr.RequestID == "" {
		apiErr.RequestID = resp.Header.Get("X-Request-Id")
	}
	return resp.StatusCode, parseRetryAfter(resp.Header.Get("Retry-After")), apiErr
}

func parseRetryAfter(v string) time.Duration {
	v = strings.TrimSpace(v)
	if v == "" {
		return 0
	}
	if n, err := strconv.Atoi(v); err == nil && n >= 0 {
		if n > 86400 {
			n = 86400
		}
		return time.Duration(n) * time.Second
	}
	if t, err := http.ParseTime(v); err == nil {
		d := time.Until(t)
		if d < 0 {
			d = 0
		}
		return d
	}
	return 0
}

// noteRateLimit records X-RateLimit-Remaining; under 5 the next call waits a little first.
func (c *Client) noteRateLimit(h http.Header) {
	v := h.Get("X-RateLimit-Remaining")
	if v == "" {
		return
	}
	n, err := strconv.Atoi(v)
	if err != nil {
		return
	}
	c.mu.Lock()
	c.slowDown = n < 5
	c.mu.Unlock()
}

func (c *Client) waitForRateLimit(ctx context.Context) error {
	c.mu.Lock()
	slow := c.slowDown
	c.slowDown = false
	c.mu.Unlock()
	if !slow {
		return nil
	}
	return c.Sleep(ctx, time.Second)
}

// Get is a GET with no body.
func (c *Client) Get(ctx context.Context, path string, q url.Values, out any) error {
	_, err := c.Do(ctx, Request{Method: http.MethodGet, Path: path, Query: q}, out)
	return err
}

// PathEscape escapes one path segment (ids come from state and configuration).
func PathEscape(s string) string { return url.PathEscape(s) }

// ListAll follows nextCursor with limit=200, repeating the same filters, and collects the array in field.
// max > 0 stops after that many items.
func ListAll[T any](ctx context.Context, c *Client, path string, q url.Values, field string, max int) ([]T, error) {
	query := url.Values{}
	for k, v := range q {
		query[k] = append([]string(nil), v...)
	}
	query.Set("limit", "200")
	var all []T
	for page := 0; page < 10000; page++ {
		var raw map[string]json.RawMessage
		if err := c.Get(ctx, path, query, &raw); err != nil {
			return nil, err
		}
		var items []T
		if v, ok := raw[field]; ok && len(v) > 0 {
			if err := json.Unmarshal(v, &items); err != nil {
				return nil, fmt.Errorf("decoding %s: %w", path, err)
			}
		}
		all = append(all, items...)
		if max > 0 && len(all) >= max {
			return all[:max], nil
		}
		var next *string
		if v, ok := raw["nextCursor"]; ok {
			_ = json.Unmarshal(v, &next)
		}
		if next == nil || *next == "" {
			return all, nil
		}
		query.Set("cursor", *next)
	}
	return nil, fmt.Errorf("listing %s: too many pages", path)
}
