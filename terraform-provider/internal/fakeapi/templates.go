package fakeapi

import (
	"encoding/json"
	"net/http"
	"regexp"
	"sort"

	"github.com/apidly/terraform-provider-apidly/internal/client"
)

// The organization's own templates: POST /templates, PATCH and DELETE /templates/{id}, as
// apps/web/src/app/api/v1/templates (createTemplateSchema / updateTemplateSchema limits, the Idempotency-Key on the
// create, the public catalogue read-only with 404, and DELETE hiding a template that servers or requests still use).

var envNameRE = regexp.MustCompile(`^[A-Za-z_][A-Za-z0-9_]{0,63}$`)

func (f *Fake) ownTemplate(id string) (int, bool) {
	for i := range f.templates {
		if f.templates[i].ID == id {
			return i, f.templates[i].Custom
		}
	}
	return -1, false
}

func (f *Fake) ownTemplatesRoute(w http.ResponseWriter, m string, seg []string, body map[string]any) {
	switch m {
	case http.MethodPost:
		for _, k := range []string{"name", "image", "launchMode"} {
			if _, ok := body[k]; !ok {
				writeBodyErr(w, k, "Required.")
				return
			}
		}
		t := client.Template{ID: f.nextID("tpl"), Category: "custom", Custom: true, DefaultDiskGb: 50, Env: map[string]string{},
			Ports: []client.TemplatePort{}, Constraints: json.RawMessage(`{}`), Revision: 1, CreatedAt: now()}
		latest, empty := "latest", ""
		t.Tag, t.OnStart, t.StartScript, t.Args = &latest, &empty, &empty, &empty
		if !f.applyTemplateBody(w, &t, body) {
			return
		}
		f.templates = append(f.templates, t)
		writeJSON(w, 201, map[string]any{"template": templateOut(t)})
	case http.MethodPatch, http.MethodDelete:
		i, own := f.ownTemplate(seg[1])
		if i < 0 || !own || (m == http.MethodPatch && f.hiddenTemplates[seg[1]]) {
			writeErr(w, 404, "not_found", "Template not found. Check the id.")
			return
		}
		if m == http.MethodDelete {
			if f.referencedTemplates[seg[1]] {
				f.hiddenTemplates[seg[1]] = true
				writeJSON(w, 200, map[string]any{"deleted": false, "hidden": true})
				return
			}
			f.templates = append(f.templates[:i], f.templates[i+1:]...)
			writeJSON(w, 200, map[string]any{"deleted": true, "hidden": false})
			return
		}
		t := f.templates[i]
		t.Env = copyStrMap(t.Env)
		if !f.applyTemplateBody(w, &t, body) {
			return
		}
		t.Revision++
		f.templates[i] = t
		writeJSON(w, 200, map[string]any{"template": templateOut(t)})
	}
}

// applyTemplateBody applies the keys present in body with the API's limits; false when it answered 400.
func (f *Fake) applyTemplateBody(w http.ResponseWriter, t *client.Template, body map[string]any) bool {
	str := func(k string, minLen, maxLen int, set func(string)) bool {
		v, ok := body[k]
		if !ok {
			return true
		}
		s, isStr := v.(string)
		if !isStr || len([]rune(s)) < minLen || len([]rune(s)) > maxLen {
			writeBodyErr(w, k, "Use a text of the allowed length.")
			return false
		}
		set(s)
		return true
	}
	num := func(k string, lo, hi int64, nullable bool, set func(*int64)) bool {
		v, ok := body[k]
		if !ok {
			return true
		}
		if v == nil && nullable {
			set(nil)
			return true
		}
		n, isNum := v.(float64)
		if !isNum || n != float64(int64(n)) || int64(n) < lo || int64(n) > hi {
			writeBodyErr(w, k, "Use a whole number in the allowed range.")
			return false
		}
		x := int64(n)
		set(&x)
		return true
	}
	envMap := func(k string, set func(map[string]string)) bool {
		v, ok := body[k]
		if !ok {
			return true
		}
		raw, isObj := v.(map[string]any)
		if !isObj {
			writeBodyErr(w, k, "Use an object of names and values.")
			return false
		}
		out := map[string]string{}
		for name, val := range raw {
			s, isStr := val.(string)
			if !envNameRE.MatchString(name) || !isStr || len(s) > 4096 {
				writeBodyErr(w, k+"."+name, "Not a valid variable.")
				return false
			}
			out[name] = s
		}
		set(out)
		return true
	}
	ok := str("name", 1, 60, func(s string) { t.Name = s }) &&
		str("summary", 0, 280, func(s string) { t.Summary = s }) &&
		str("description", 0, 8000, func(s string) { t.Description = s }) &&
		str("image", 1, 255, func(s string) { t.Image = s }) &&
		str("tag", 0, 128, func(s string) { t.Tag = &s }) &&
		str("onStart", 0, 8000, func(s string) { t.OnStart, t.StartScript = &s, &s }) &&
		str("startScript", 0, 8000, func(s string) { t.OnStart, t.StartScript = &s, &s }) &&
		str("args", 0, 2000, func(s string) { t.Args = &s }) &&
		str("launchMode", 1, 10, func(s string) { t.LaunchMode = s }) &&
		num("appPort", 1, 65535, true, func(p *int64) { t.AppPort = p }) &&
		num("defaultDiskGb", 10, 2000, false, func(p *int64) { t.DefaultDiskGb = *p }) &&
		num("minVramGb", 0, 640, false, func(p *int64) { t.MinVRAMGb = *p }) &&
		num("recommendedVramGb", 1, 640, true, func(p *int64) { t.RecommendedVRAMGb = p }) &&
		envMap("env", func(m map[string]string) { t.Env = m }) &&
		envMap("secretEnv", func(m map[string]string) {
			keys := make([]string, 0, len(m))
			for k := range m {
				keys = append(keys, k)
			}
			sort.Strings(keys)
			t.SecretEnvKeys = keys
		})
	if !ok {
		return false
	}
	if lm := t.LaunchMode; lm != "ssh" && lm != "jupyter" && lm != "app" {
		writeBodyErr(w, "launchMode", "Use ssh, jupyter or app.")
		return false
	}
	if v, has := body["registryId"]; has {
		if v == nil {
			t.RegistryID = nil
		} else if s, isStr := v.(string); isStr && s != "" {
			t.RegistryID = &s
		} else {
			writeBodyErr(w, "registryId", "Use a registry id or null.")
			return false
		}
	}
	if v, has := body["ports"]; has {
		list, isList := v.([]any)
		if !isList || len(list) > 64 {
			writeBodyErr(w, "ports", "Use a list of up to 64 ports.")
			return false
		}
		ports := []client.TemplatePort{}
		for _, item := range list {
			pm, _ := item.(map[string]any)
			n, _ := pm["port"].(float64)
			proto, _ := pm["protocol"].(string)
			if proto == "" {
				proto = "tcp"
			}
			label, _ := pm["label"].(string)
			if n < 1 || n > 65535 || (proto != "tcp" && proto != "udp") || len(label) > 40 {
				writeBodyErr(w, "ports", "Not a valid port.")
				return false
			}
			ports = append(ports, client.TemplatePort{Port: int64(n), Protocol: proto, Label: label})
		}
		t.Ports = ports
	}
	if v, has := body["constraints"]; has {
		c, isObj := v.(map[string]any)
		if !isObj {
			writeBodyErr(w, "constraints", "Use an object.")
			return false
		}
		// As parseConstraints: false, null and empty lists are dropped.
		out := map[string]any{}
		for k, x := range c {
			if l, isList := x.([]any); x == nil || x == false || (isList && len(l) == 0) {
				continue
			}
			out[k] = x
		}
		raw, _ := json.Marshal(out)
		t.Constraints = raw
	}
	return true
}

func copyStrMap(m map[string]string) map[string]string {
	out := make(map[string]string, len(m))
	for k, v := range m {
		out[k] = v
	}
	return out
}

// ReferenceTemplate marks an own template as used by a server or request, so DELETE hides it instead.
func (f *Fake) ReferenceTemplate(id string) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.referencedTemplates[id] = true
}

// EditTemplate changes an own template behind the provider's back (as in the console).
func (f *Fake) EditTemplate(id string, edit func(*client.Template)) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if i, own := f.ownTemplate(id); i >= 0 && own {
		edit(&f.templates[i])
	}
}

// DeleteTemplate removes an own template behind the provider's back.
func (f *Fake) DeleteTemplate(id string) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if i, own := f.ownTemplate(id); i >= 0 && own {
		f.templates = append(f.templates[:i], f.templates[i+1:]...)
	}
}
