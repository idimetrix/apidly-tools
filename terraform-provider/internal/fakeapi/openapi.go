package fakeapi

// Contract check: every answer the stub sent is compared with the OpenAPI snapshot of the public API
// (packages/sdk-js/tests/openapi.snapshot.json, the same file the SDK tests pin). The check covers the operation
// (method and path template), the status code (it must be one the operation documents) and the JSON body against the
// response schema: types, nullability, enums, required properties, items and string patterns (the micros and USD
// formats). Formats, lengths and additionalProperties are not checked. Answers forced with Script are skipped: they
// stand in for edge cases, including gateway errors the API never documents.

import (
	"encoding/json"
	"fmt"
	"math"
	"os"
	"path/filepath"
	"reflect"
	"regexp"
	"sort"
	"strconv"
	"strings"
)

// SnapshotPath finds the OpenAPI snapshot by walking up from the working directory; "" when it is not there (for
// example in a mirror of this folder without the rest of the repository).
func SnapshotPath() string {
	dir, err := os.Getwd()
	if err != nil {
		return ""
	}
	for i := 0; i < 8; i++ {
		for _, rel := range []string{"packages/sdk-js/tests/openapi.snapshot.json", "sdk-js/tests/openapi.snapshot.json"} {
			p := filepath.Join(dir, rel)
			if _, err := os.Stat(p); err == nil {
				return p
			}
		}
		parent := filepath.Dir(dir)
		if parent == dir {
			break
		}
		dir = parent
	}
	return ""
}

type spec struct {
	doc       map[string]any
	templates []pathTemplate
}

type pathTemplate struct {
	raw    string
	re     *regexp.Regexp
	params int
}

var paramRE = regexp.MustCompile(`\{[^}]+\}`)

func loadSpec(file string) (*spec, error) {
	raw, err := os.ReadFile(file)
	if err != nil {
		return nil, err
	}
	var doc map[string]any
	if err := json.Unmarshal(raw, &doc); err != nil {
		return nil, err
	}
	s := &spec{doc: doc}
	paths, _ := doc["paths"].(map[string]any)
	for p := range paths {
		pat := regexp.QuoteMeta(p)
		pat = regexp.MustCompile(`\\\{\\\.\\\.\\\.[^}]+\\\}`).ReplaceAllString(pat, `.+`)
		pat = regexp.MustCompile(`\\\{[^}]+\\\}`).ReplaceAllString(pat, `[^/]+`)
		s.templates = append(s.templates, pathTemplate{raw: p, re: regexp.MustCompile("^" + pat + "$"), params: len(paramRE.FindAllString(p, -1))})
	}
	// The most specific template wins (/servers/{id}/automation before /servers/{id}/{action}).
	sort.Slice(s.templates, func(i, j int) bool {
		if s.templates[i].params != s.templates[j].params {
			return s.templates[i].params < s.templates[j].params
		}
		return s.templates[i].raw < s.templates[j].raw
	})
	return s, nil
}

func (s *spec) match(p string) string {
	for _, t := range s.templates {
		if t.re.MatchString(p) {
			return t.raw
		}
	}
	return ""
}

func (s *spec) resolve(node map[string]any) map[string]any {
	for i := 0; i < 16; i++ {
		ref, ok := node["$ref"].(string)
		if !ok {
			return node
		}
		cur := any(s.doc)
		for _, part := range strings.Split(strings.TrimPrefix(ref, "#/"), "/") {
			m, _ := cur.(map[string]any)
			cur = m[part]
		}
		next, ok := cur.(map[string]any)
		if !ok {
			return map[string]any{}
		}
		node = next
	}
	return node
}

// CheckOpenAPI returns one line per recorded answer that the snapshot at file does not allow.
func CheckOpenAPI(file string, recs []Recorded) ([]string, error) {
	s, err := loadSpec(file)
	if err != nil {
		return nil, err
	}
	var problems []string
	seen := map[string]bool{}
	add := func(msg string) {
		if !seen[msg] {
			seen[msg] = true
			problems = append(problems, msg)
		}
	}
	paths, _ := s.doc["paths"].(map[string]any)
	for _, r := range recs {
		if r.Scripted || r.Status == 0 || r.Status == 401 {
			continue
		}
		where := r.Method + " " + r.Path
		tpl := s.match(r.Path)
		if tpl == "" {
			add(where + ": no such path in the OpenAPI snapshot")
			continue
		}
		item, _ := paths[tpl].(map[string]any)
		op, _ := item[strings.ToLower(r.Method)].(map[string]any)
		if op == nil {
			add(fmt.Sprintf("%s: %s has no %s operation", where, tpl, r.Method))
			continue
		}
		responses, _ := op["responses"].(map[string]any)
		resp, ok := responses[strconv.Itoa(r.Status)].(map[string]any)
		if !ok {
			resp, ok = responses["default"].(map[string]any)
		}
		if !ok {
			add(fmt.Sprintf("%s: status %d is not documented for %s %s", where, r.Status, r.Method, tpl))
			continue
		}
		resp = s.resolve(resp)
		content, _ := resp["content"].(map[string]any)
		media, _ := content["application/json"].(map[string]any)
		schema, _ := media["schema"].(map[string]any)
		if schema == nil || len(strings.TrimSpace(string(r.Response))) == 0 {
			continue
		}
		var body any
		if err := json.Unmarshal(r.Response, &body); err != nil {
			add(fmt.Sprintf("%s: answer %d is not JSON: %v", where, r.Status, err))
			continue
		}
		for _, p := range s.validate(schema, body, "$") {
			add(fmt.Sprintf("%s -> %d: %s", where, r.Status, p))
		}
	}
	return problems, nil
}

func (s *spec) validate(node map[string]any, v any, at string) []string {
	node = s.resolve(node)
	var out []string
	if all, ok := node["allOf"].([]any); ok {
		for _, sub := range all {
			if m, ok := sub.(map[string]any); ok {
				out = append(out, s.validate(m, v, at)...)
			}
		}
	}
	for _, key := range []string{"anyOf", "oneOf"} {
		if alts, ok := node[key].([]any); ok && len(alts) > 0 {
			var first []string
			matched := false
			for i, sub := range alts {
				m, _ := sub.(map[string]any)
				errs := s.validate(m, v, at)
				if len(errs) == 0 {
					matched = true
					break
				}
				if i == 0 {
					first = errs
				}
			}
			if !matched {
				out = append(out, fmt.Sprintf("%s matches none of %s (first: %s)", at, key, strings.Join(first, "; ")))
			}
		}
	}
	if enum, ok := node["enum"].([]any); ok {
		found := false
		for _, e := range enum {
			if reflect.DeepEqual(e, v) {
				found = true
				break
			}
		}
		if !found {
			out = append(out, fmt.Sprintf("%s = %v is not one of %v", at, v, enum))
		}
	}
	if t, ok := node["type"]; ok && !typeAllows(t, v) {
		return append(out, fmt.Sprintf("%s has type %s, want %v", at, jsonType(v), t))
	}
	switch x := v.(type) {
	case map[string]any:
		if req, ok := node["required"].([]any); ok {
			for _, k := range req {
				if name, _ := k.(string); name != "" {
					if _, ok := x[name]; !ok {
						out = append(out, fmt.Sprintf("%s.%s is required", at, name))
					}
				}
			}
		}
		props, _ := node["properties"].(map[string]any)
		keys := make([]string, 0, len(x))
		for k := range x {
			keys = append(keys, k)
		}
		sort.Strings(keys)
		for _, k := range keys {
			if ps, ok := props[k].(map[string]any); ok {
				out = append(out, s.validate(ps, x[k], at+"."+k)...)
			}
		}
	case []any:
		if items, ok := node["items"].(map[string]any); ok {
			for i, item := range x {
				out = append(out, s.validate(items, item, fmt.Sprintf("%s[%d]", at, i))...)
			}
		}
	case string:
		if pat, ok := node["pattern"].(string); ok {
			if re, err := regexp.Compile(pat); err == nil && !re.MatchString(x) {
				out = append(out, fmt.Sprintf("%s = %q does not match %s", at, x, pat))
			}
		}
	}
	return out
}

func jsonType(v any) string {
	switch x := v.(type) {
	case nil:
		return "null"
	case map[string]any:
		return "object"
	case []any:
		return "array"
	case string:
		return "string"
	case bool:
		return "boolean"
	case float64:
		if x == math.Trunc(x) {
			return "integer"
		}
		return "number"
	}
	return fmt.Sprintf("%T", v)
}

func typeAllows(t any, v any) bool {
	var names []string
	switch x := t.(type) {
	case string:
		names = []string{x}
	case []any:
		for _, n := range x {
			if s, ok := n.(string); ok {
				names = append(names, s)
			}
		}
	default:
		return true
	}
	got := jsonType(v)
	for _, n := range names {
		if n == got || (n == "number" && got == "integer") {
			return true
		}
	}
	return false
}
