package fakeapi

import (
	"encoding/json"
	"net/http"
	"sort"
	"strconv"

	"github.com/apidly/terraform-provider-apidly/internal/client"
)

func volumeHourly(sizeGb int64) string { return strconv.FormatInt(sizeGb*200, 10) }

func (f *Fake) volumesRoute(w http.ResponseWriter, r *http.Request, m string, seg []string, body map[string]any) {
	switch {
	case len(seg) == 2 && (seg[1] == "options" || seg[1] == "offers") && m == http.MethodGet:
		size, _ := strconv.ParseInt(r.URL.Query().Get("sizeGb"), 10, 64)
		planID := r.URL.Query().Get("planId")
		if f.planByID(planID) == nil {
			writeErr(w, 404, "not_found", "Plan not found.")
			return
		}
		if size > 1000 {
			writeErr(w, 409, "no_volume_space", "No machine of this plan has room for a volume that size.")
			return
		}
		h := volumeHourly(size)
		option := map[string]any{
			"planId": planID, "region": "Testland", "hourlyMicros": h, "hourlyUsd": microsUSD(h),
			"monthlyMicros": "0", "monthlyUsd": "0.000000", "perGbMonthMicros": "0", "perGbMonthUsd": "0.000000", "maxSizeGb": 1000,
		}
		writeJSON(w, 200, map[string]any{"sizeGb": size, "option": option, "offer": option})
	case len(seg) == 1 && m == http.MethodPost:
		if _, ok := body["planId"].(string); !ok {
			writeErr(w, 400, "volume_plan_required", "Send the planId of the GPU plan the volume is for.")
			return
		}
		if f.VolumePriceChanges > 0 {
			f.VolumePriceChanges--
			writeErr(w, 409, "price_changed", "The price changed; quote again.")
			return
		}
		name, _ := body["name"].(string)
		sizeF, _ := body["sizeGb"].(float64)
		size := int64(sizeF)
		planID, _ := body["planId"].(string)
		shown, _ := body["shownHourlyMicros"].(string)
		if shown != volumeHourly(size) {
			writeErr(w, 409, "price_changed", "The price changed; quote again.")
			return
		}
		if hourly, _ := strconv.ParseInt(volumeHourly(size), 10, 64); !f.affords(24 * hourly) {
			writeInsufficient(w, "the first day of this volume")
			return
		}
		v := &client.Volume{ID: f.nextID("vol"), Name: name, SizeGb: size, Status: "available", Region: strp("Testland"), RegionCode: strp("TL"),
			PlanID: &planID, HourlyPriceMicros: volumeHourly(size), HourlyPriceUsd: microsUSD(volumeHourly(size)), Attachable: true, CreatedAt: now()}
		f.volumes[v.ID] = v
		writeJSON(w, 201, map[string]any{"volume": v})
	case len(seg) == 2:
		f.tickRelease(seg[1])
		v, ok := f.volumes[seg[1]]
		if !ok {
			writeErr(w, 404, "not_found", "Volume not found. Check the id.")
			return
		}
		switch m {
		case http.MethodGet:
			writeJSON(w, 200, map[string]any{"volume": v})
		case http.MethodPatch:
			if name, _ := body["name"].(string); name != "" {
				v.Name = name
			}
			writeJSON(w, 200, map[string]any{"volume": v})
		case http.MethodDelete:
			if r.URL.Query().Get("confirm") != v.Name {
				writeErr(w, 400, "confirmation_mismatch", "Type the volume name to confirm.")
				return
			}
			if v.Status == "attached" || v.InstanceID != nil {
				writeErr(w, 409, "volume_attached", "The volume is in use by a server. It is released when that server is destroyed.")
				return
			}
			if f.volumeReserved(v.ID) {
				writeErr(w, 409, "volume_reserved", "A server request is waiting to use this volume. Wait for the decision or cancel it.")
				return
			}
			delete(f.volumes, v.ID)
			writeJSON(w, 200, map[string]any{"deleted": true})
		default:
			writeErr(w, 500, "fake_unknown_path", "fakeapi: unknown volume call")
		}
	default:
		writeErr(w, 500, "fake_unknown_path", "fakeapi: unknown volumes call")
	}
}

// Volume returns a copy of a volume.
func (f *Fake) Volume(id string) (client.Volume, bool) {
	f.mu.Lock()
	defer f.mu.Unlock()
	v, ok := f.volumes[id]
	if !ok {
		return client.Volume{}, false
	}
	return *v, true
}

// EditVolume changes a volume outside Terraform.
func (f *Fake) EditVolume(id string, fn func(v *client.Volume)) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if v, ok := f.volumes[id]; ok {
		fn(v)
	}
}

// ---- Endpoints ----

func (f *Fake) endpointsRoute(w http.ResponseWriter, r *http.Request, m string, seg []string, body map[string]any) {
	if f.FeatureOff["endpoints"] {
		writeErr(w, 404, "feature_unavailable", "Serverless endpoints are switched off right now.")
		return
	}
	switch {
	case len(seg) == 1 && m == http.MethodPost:
		if r.URL.Query().Get("dryRun") != "" {
			// As the API: only the one-call form (model) has a choice to price.
			model, _ := body["model"].(string)
			if model == "" {
				writeErr(w, 400, "invalid_query", "A dry run needs a model in the body. Send model, or leave out dryRun.")
				return
			}
			if !checkEndpointBody(w, body, endpointBodyModel) {
				return
			}
			micros := f.EndpointDryRunMicros
			if micros == "" {
				micros = "600000"
			}
			per := "306000"
			writeJSON(w, 200, map[string]any{"dryRun": true, "fromModel": map[string]any{
				"model":    map[string]any{"id": model, "kind": "text", "parametersB": 7, "gated": false, "license": nil, "page": "https://example.com/models/" + model},
				"template": map[string]any{"id": "tpl_vllm", "slug": "vllm", "name": "vLLM"},
				"plan":     map[string]any{"id": "plan_small", "slug": "small-24", "name": "Small 24 GB", "gpuModel": "Test GPU 24", "gpuCount": 1, "vramGb": 24},
				"name":     "model-endpoint", "diskGb": 60, "gpuMemoryGb": 16, "readyMinutes": 6, "compat": "ok", "minWorkers": 0, "maxWorkers": 1,
				"startupSeconds": 1200, "env": map[string]any{}, "tokenSecret": nil,
				"workerHourlyMicros": per, "workerHourlyUsd": microsUSD(per), "minHourlyMicros": "0", "minHourlyUsd": "0.000000",
				"maxHourlyMicros": micros, "maxHourlyUsd": microsUSD(micros),
			}})
			return
		}
		f.createEndpoint(w, body)
	case len(seg) >= 2:
		e, ok := f.endpoints[seg[1]]
		if !ok || (e.deleted && e.deletePolls <= 0) {
			writeErr(w, 404, "not_found", "Endpoint not found.")
			return
		}
		switch {
		case len(seg) == 2 && m == http.MethodGet:
			if e.deleted {
				e.deletePolls--
			}
			writeJSON(w, 200, map[string]any{"endpoint": e.ep, "workerHourlyMicros": "350000", "workerHourlyUsd": "0.350000",
				"directMode": false, "workers": []any{}, "groups": []any{}, "events": []any{}, "spendCap": nil})
		case len(seg) == 2 && m == http.MethodPatch:
			if !checkEndpointBody(w, body, endpointBodyPatch) {
				return
			}
			applyEndpoint(&e.ep, body)
			writeJSON(w, 200, map[string]any{"endpoint": e.ep})
		case len(seg) == 2 && m == http.MethodDelete:
			e.deleted = true
			e.deletePolls = 1
			writeJSON(w, 200, map[string]any{"deleted": true})
		case len(seg) == 3 && m == http.MethodPost:
			switch seg[2] {
			case "pause":
				e.ep.Status = "paused"
				e.ep.PausedReason = strp("manual")
			case "resume":
				e.ep.Status = "active"
				e.ep.PausedReason = nil
			case "stop":
				e.ep.Status = "stopped"
			default:
				writeErr(w, 500, "fake_unknown_path", "fakeapi: unknown endpoint action")
				return
			}
			writeJSON(w, 200, map[string]any{"endpoint": e.ep})
		default:
			writeErr(w, 500, "fake_unknown_path", "fakeapi: unknown endpoint call")
		}
	default:
		writeErr(w, 500, "fake_unknown_path", "fakeapi: unknown endpoints call")
	}
}

func (f *Fake) createEndpoint(w http.ResponseWriter, body map[string]any) {
	id := f.nextID("ep")
	e := client.Endpoint{ID: id, Status: "active", URL: "https://apidly.com/api/v1/endpoints/" + id + "/proxy", HTTPPort: 8000, HealthPath: "/health",
		APIKind: "http", MinWorkers: 0, MaxWorkers: 1, IdleSeconds: 300, TargetConcurrency: 4, StartupSeconds: 1200, MaxQueueSeconds: 300,
		TargetQueueSeconds: 10, FallbackPlanIDs: []string{}, RolloutMaxSurge: 1, JobMode: "sync", JobTimeoutSeconds: 280,
		OpenAIBaseURL: "https://apidly.com/api/v1/endpoints/" + id + "/openai/v1", CreatedAt: now(), EnvKeys: []string{}}
	kind := endpointBodyManual
	if model, _ := body["model"].(string); model != "" {
		kind = endpointBodyModel
	}
	if !checkEndpointBody(w, body, kind) {
		return
	}
	if kind == endpointBodyModel {
		e.Name = "model-endpoint"
		e.PlanID = "plan_small"
		e.TemplateID = "tpl_vllm"
		e.DiskGb = 60
		e.APIKind = "openai"
	} else if body["planId"] == nil || body["templateId"] == nil || body["diskGb"] == nil || body["name"] == nil {
		writeErr(w, 400, "invalid_body", "A manual setup needs name, planId, templateId and diskGb.")
		return
	}
	applyEndpoint(&e, body)
	f.endpoints[id] = &endpointState{ep: e}
	writeJSON(w, 201, map[string]any{"endpoint": e, "monthlySpendCapFromDefault": false})
}

func applyEndpoint(e *client.Endpoint, body map[string]any) {
	ints := map[string]*int64{"diskGb": &e.DiskGb, "httpPort": &e.HTTPPort, "minWorkers": &e.MinWorkers, "maxWorkers": &e.MaxWorkers,
		"idleSeconds": &e.IdleSeconds, "targetConcurrency": &e.TargetConcurrency, "startupSeconds": &e.StartupSeconds,
		"minWarmWorkers": &e.MinWarmWorkers, "warmPercent": &e.WarmPercent, "maxQueueSeconds": &e.MaxQueueSeconds,
		"targetQueueSeconds": &e.TargetQueueSeconds, "jobTimeoutSeconds": &e.JobTimeoutSeconds, "rolloutMaxSurge": &e.RolloutMaxSurge}
	strs := map[string]*string{"name": &e.Name, "planId": &e.PlanID, "templateId": &e.TemplateID, "healthPath": &e.HealthPath,
		"coldStartNote": &e.ColdStartNote, "jobMode": &e.JobMode}
	for k, v := range body {
		if p, ok := ints[k]; ok {
			if n, ok := v.(float64); ok {
				*p = int64(n)
			}
			continue
		}
		if p, ok := strs[k]; ok {
			if s, ok := v.(string); ok {
				*p = s
			}
			continue
		}
		switch k {
		case "env":
			if m, ok := v.(map[string]any); ok {
				keep := map[string]bool{}
				if kl, ok := body["envKeep"].([]any); ok {
					for _, x := range kl {
						keep[x.(string)] = true
					}
				} else if _, isPatch := body["envKeep"]; !isPatch {
					for _, x := range e.EnvKeys {
						keep[x] = true
					}
				}
				keys := []string{}
				for _, x := range e.EnvKeys {
					if keep[x] {
						keys = append(keys, x)
					}
				}
				for name := range m {
					found := false
					for _, x := range keys {
						if x == name {
							found = true
						}
					}
					if !found {
						keys = append(keys, name)
					}
				}
				sort.Strings(keys)
				e.EnvKeys = keys
			}
		case "autoRollback":
			if b, ok := v.(bool); ok {
				e.AutoRollback = b
			}
		case "rateLimitPerMinute":
			if v == nil {
				e.RateLimitPerMinute = nil
			} else if n, ok := v.(float64); ok {
				limit := int64(n)
				e.RateLimitPerMinute = &limit
			}
		case "maxHourlySpendUsd":
			if v == nil {
				e.MaxHourlySpendMicros, e.MaxHourlySpendUsd = nil, nil
			} else if n, ok := v.(float64); ok {
				micros, _ := client.USDToMicros(strconv.FormatFloat(n, 'f', -1, 64))
				ms := strconv.FormatInt(micros, 10)
				us := client.MicrosToUSD(micros)
				e.MaxHourlySpendMicros, e.MaxHourlySpendUsd = &ms, &us
			}
		case "fallbackPlanIds":
			e.FallbackPlanIDs = []string{}
			if l, ok := v.([]any); ok {
				for _, x := range l {
					e.FallbackPlanIDs = append(e.FallbackPlanIDs, x.(string))
				}
			}
		case "constraints":
			if v == nil {
				e.Constraints = nil
			} else {
				raw, _ := json.Marshal(v)
				var c client.Constraints
				_ = json.Unmarshal(raw, &c)
				e.Constraints = &c
			}
		case "modelCache":
			raw, _ := json.Marshal(v)
			var mc client.ModelCache
			_ = json.Unmarshal(raw, &mc)
			e.ModelCache = &mc
		}
	}
}

// Endpoint returns a copy of an endpoint.
func (f *Fake) Endpoint(id string) (client.Endpoint, bool) {
	f.mu.Lock()
	defer f.mu.Unlock()
	e, ok := f.endpoints[id]
	if !ok || e.deleted {
		return client.Endpoint{}, false
	}
	return e.ep, true
}

// EditEndpoint changes an endpoint outside Terraform.
func (f *Fake) EditEndpoint(id string, fn func(e *client.Endpoint)) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if e, ok := f.endpoints[id]; ok {
		fn(&e.ep)
	}
}

type endpointBodyKind int

const (
	endpointBodyManual endpointBodyKind = iota
	endpointBodyModel
	endpointBodyPatch
)

// endpointModelKeys are the only fields POST /endpoints takes with model (lib/endpoints/config.ts
// endpointFromModelSchema, a strict object): anything else is refused, as the API does.
var endpointModelKeys = map[string]bool{"model": true, "name": true, "hfTokenSecret": true, "minWorkers": true, "maxWorkers": true, "modelCache": true}

// endpointPatchKeys are the fields of PATCH /endpoints/{id} (endpointPatchSchema, strict).
var endpointPatchKeys = map[string]bool{"name": true, "healthPath": true, "minWorkers": true, "maxWorkers": true, "idleSeconds": true,
	"targetConcurrency": true, "startupSeconds": true, "coldStartNote": true, "maxHourlySpendUsd": true, "minWarmWorkers": true,
	"warmPercent": true, "maxQueueSeconds": true, "targetQueueSeconds": true, "fallbackPlanIds": true, "jobMode": true,
	"jobTimeoutSeconds": true, "rolloutMaxSurge": true, "autoRollback": true, "rateLimitPerMinute": true, "templateId": true,
	"diskGb": true, "env": true, "envKeep": true, "modelCache": true, "constraints": true}

// checkEndpointBody applies the endpoint schemas' key sets and the limits of the settings added in 0.1.29
// (autoRollback a boolean; rateLimitPerMinute a whole number 1-1200, or null to keep the platform limit), answering
// 400 invalid_body as the API does. false when it answered.
func checkEndpointBody(w http.ResponseWriter, body map[string]any, kind endpointBodyKind) bool {
	for k := range body {
		switch {
		case kind == endpointBodyModel && !endpointModelKeys[k]:
			writeBodyErr(w, k, "Unrecognized key: with model, send only name, minWorkers, maxWorkers, hfTokenSecret and modelCache.")
			return false
		case kind == endpointBodyPatch && !endpointPatchKeys[k]:
			writeBodyErr(w, k, "Unrecognized key.")
			return false
		}
	}
	if kind == endpointBodyPatch && len(body) == 0 {
		writeBodyErr(w, "", "Nothing to change")
		return false
	}
	if v, ok := body["autoRollback"]; ok {
		if _, isBool := v.(bool); !isBool {
			writeBodyErr(w, "autoRollback", "Expected boolean.")
			return false
		}
	}
	if v, ok := body["rateLimitPerMinute"]; ok && v != nil {
		n, isNum := v.(float64)
		if !isNum || n != float64(int64(n)) || n < 1 || n > 1200 {
			writeBodyErr(w, "rateLimitPerMinute", "Use a whole number from 1 to 1200, or null for the platform limit.")
			return false
		}
	}
	return true
}
