package client

import (
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"strings"
)

// FieldError is one entry of error.fields.
type FieldError struct {
	Path    string `json:"path"`
	Message string `json:"message"`
}

// Alternative is an in-stock plan offered instead of the one asked for.
type Alternative struct {
	PlanID            string `json:"planId"`
	Name              string `json:"name"`
	HourlyPriceMicros string `json:"hourlyPriceMicros"`
	HourlyPriceUsd    string `json:"hourlyPriceUsd"`
	WithinAgreed      bool   `json:"withinAgreed"`
}

// APIError is a non-2xx answer: { error: { code, message, fields[], requestId, docsUrl, alternatives[] } }.
type APIError struct {
	Status       int
	Method       string
	Path         string
	Code         string        `json:"code"`
	Message      string        `json:"message"`
	Fields       []FieldError  `json:"fields"`
	RequestID    string        `json:"requestId"`
	DocsURL      string        `json:"docsUrl"`
	Alternatives []Alternative `json:"alternatives"`
}

func (e *APIError) Error() string {
	msg := e.Message
	if msg == "" {
		msg = http.StatusText(e.Status)
	}
	parts := []string{msg}
	if e.Code != "" {
		parts = append(parts, "code "+e.Code)
	}
	parts = append(parts, fmt.Sprintf("HTTP %d", e.Status))
	if e.RequestID != "" {
		parts = append(parts, "request id "+e.RequestID)
	}
	return strings.Join(parts, "; ")
}

func decodeError(status int, body []byte) *APIError {
	var envelope struct {
		Error *APIError `json:"error"`
	}
	e := &APIError{}
	if json.Unmarshal(body, &envelope) == nil && envelope.Error != nil {
		e = envelope.Error
	} else {
		snippet := strings.TrimSpace(string(body))
		if len(snippet) > 200 {
			snippet = snippet[:200]
		}
		e.Message = fmt.Sprintf("unexpected answer from the API (HTTP %d)", status)
		if snippet != "" && !strings.HasPrefix(snippet, "<") {
			e.Message += ": " + snippet
		}
	}
	e.Status = status
	return e
}

// AsAPIError unwraps err into an *APIError.
func AsAPIError(err error) (*APIError, bool) {
	var e *APIError
	if errors.As(err, &e) {
		return e, true
	}
	return nil, false
}

// IsGone reports a 404 that means the object does not exist. A 404 `feature_unavailable` is never "gone": the
// object may still exist (and cost money) while a platform switch is off.
func IsGone(err error) bool {
	e, ok := AsAPIError(err)
	return ok && e.Status == http.StatusNotFound && e.Code != "feature_unavailable"
}

// IsFeatureUnavailable reports 404 `feature_unavailable`.
func IsFeatureUnavailable(err error) bool {
	e, ok := AsAPIError(err)
	return ok && e.Status == http.StatusNotFound && e.Code == "feature_unavailable"
}

// HasCode reports an API error with one of the given codes.
func HasCode(err error, codes ...string) bool {
	e, ok := AsAPIError(err)
	if !ok {
		return false
	}
	for _, c := range codes {
		if e.Code == c {
			return true
		}
	}
	return false
}
