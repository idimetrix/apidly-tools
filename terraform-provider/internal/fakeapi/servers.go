package fakeapi

import (
	"encoding/json"
	"net/http"
	"regexp"
	"sort"
	"strconv"
	"strings"

	"github.com/apidly/terraform-provider-apidly/internal/client"
)

func strp(s string) *string { return &s }

func strOrNil(s string) *string {
	if s == "" {
		return nil
	}
	return &s
}

func derefStr(p *string) string {
	if p == nil {
		return ""
	}
	return *p
}

func (f *Fake) serversRoute(w http.ResponseWriter, r *http.Request, m string, seg []string, body map[string]any) {
	switch {
	case len(seg) == 1 && m == http.MethodPost && (r.URL.Query().Get("dryRun") == "1" || r.URL.Query().Get("dryRun") == "true"):
		f.quoteServer(w, body)
	case len(seg) == 1 && m == http.MethodPost:
		f.createServer(w, body)
	case len(seg) == 1 && m == http.MethodGet:
		q := r.URL.Query().Get("q")
		ids := make([]string, 0, len(f.servers))
		for id := range f.servers {
			ids = append(ids, id)
		}
		sort.Strings(ids)
		items := []any{}
		for _, id := range ids {
			s := f.servers[id]
			if s.deleted && s.server.Status == "destroyed" {
				continue
			}
			if q != "" && !strings.Contains(strings.ToLower(s.server.Label), strings.ToLower(q)) {
				continue
			}
			items = append(items, s.server)
		}
		f.page(w, r, "servers", items)
	case len(seg) >= 2:
		s, ok := f.servers[seg[1]]
		if !ok {
			writeErr(w, 404, "not_found", "Server not found.")
			return
		}
		if f.FeatureOff["servers"] {
			writeErr(w, 404, "feature_unavailable", "This feature is switched off right now.")
			return
		}
		f.serverItem(w, m, seg, body, s)
	default:
		writeErr(w, 500, "fake_unknown_path", "fakeapi: unknown servers call")
	}
}

func (f *Fake) createServer(w http.ResponseWriter, body map[string]any) {
	raw, _ := json.Marshal(body)
	var req client.CreateServerRequest
	_ = json.Unmarshal(raw, &req)
	if req.PlanID == "" || req.TemplateID == "" || req.Label == "" || req.DiskGb < 1 {
		writeJSON(w, 400, map[string]any{"error": map[string]any{"code": "invalid_body", "message": "Some fields are not valid.", "requestId": "req_fake",
			"fields": []map[string]string{{"path": "diskGb", "message": "Must be at least 1."}}}})
		return
	}
	pl := f.planByID(req.PlanID)
	if pl == nil {
		writeErr(w, 404, "not_found", "Plan not found.")
		return
	}
	if pl.Availability == "unavailable" {
		writeJSON(w, 409, map[string]any{"error": map[string]any{"code": "plan_unavailable", "message": "This plan is out of stock.", "requestId": "req_fake",
			"alternatives": []client.Alternative{{PlanID: "plan_small", Name: "Small 24 GB", HourlyPriceMicros: "300000", HourlyPriceUsd: "0.300000", WithinAgreed: true}}}})
		return
	}
	hourly, _ := strconv.ParseInt(pl.HourlyPriceMicros, 10, 64)
	perGb, _ := strconv.ParseInt(pl.StorageHourlyMicrosPerGb, 10, 64)
	if !f.affords(hourly + perGb*req.DiskGb) {
		writeInsufficient(w, "the first hour of this server")
		return
	}
	if req.VolumeID != "" {
		v, ok := f.volumes[req.VolumeID]
		if !ok {
			writeErr(w, 404, "not_found", "Volume not found. Check the id.")
			return
		}
		if v.Status != "available" || f.volumeReserved(v.ID) {
			writeErr(w, 409, "volume_in_use", "This volume is already used by a server. Pick another volume, or destroy that server first.")
			return
		}
	}
	if req.Pricing == "interruptible" && f.FeatureOff["interruptible"] {
		writeErr(w, 404, "feature_unavailable", "Interruptible servers are switched off right now.")
		return
	}
	if req.Pricing == "" {
		req.Pricing = "on_demand"
	}
	_, hasSSH := body["sshKeyIds"]
	if !hasSSH {
		ids := append([]string(nil), f.DefaultSSHKeyIDs...)
		req.SSHKeyIDs = &ids
	}
	if req.SSHKeyIDs == nil {
		empty := []string{}
		req.SSHKeyIDs = &empty
	}
	autom, hasAutom := body["automation"].(map[string]any)
	if _, present := body["automation"]; !present {
		hasAutom = false
	}
	if !hasAutom && f.DefaultAutomation != nil {
		autom = f.DefaultAutomation
	}
	envKeys := []string{}
	for k := range req.Env {
		envKeys = append(envKeys, k)
	}
	sort.Strings(envKeys)
	allow := req.AllowSelfStop
	d := &deploymentState{
		dep: client.Deployment{ID: f.nextID("dep"), PlanID: req.PlanID, TemplateID: req.TemplateID, Label: req.Label,
			SSHKeyIDs: *req.SSHKeyIDs, EnvKeys: envKeys, Status: "pending_approval", Pricing: req.Pricing, AllowSelfStop: &allow},
		request: req, automation: autom,
	}
	vol, mount := strOrNil(req.VolumeID), strOrNil(req.VolumeMountPath)
	fb := req.FallbackPlanIDs
	if fb == nil {
		fb = []string{}
	}
	d.dep.Requested = &client.RequestedSettings{PlanID: req.PlanID, TemplateID: req.TemplateID, DiskGb: req.DiskGb, Pricing: req.Pricing,
		FallbackPlanIDs: fb, Constraints: req.Constraints, AllowSelfStop: req.AllowSelfStop, WebTerminal: req.WebTerminal,
		SSHKeyIDs: *req.SSHKeyIDs, EnvKeys: envKeys, VolumeID: vol, VolumeMountPath: mount}
	f.deployments[d.dep.ID] = d
	if f.ReviewServers {
		writeJSON(w, 202, map[string]any{"deployment": f.depOut(d), "server": nil, "automation": automationOut(autom, hasAutom)})
		return
	}
	f.approve(d)
	var server any
	if st, ok := f.servers[derefStr(d.dep.ServerID)]; ok {
		server = st.server
	}
	writeJSON(w, 201, map[string]any{"deployment": f.depOut(d), "server": server, "automation": automationOut(autom, hasAutom)})
}

// approve moves a request on from pending_approval: straight to active with a server, or (LaunchPolls > 0) through
// approved and provisioning first, with no server yet, as a launch on a busy host does.
func (f *Fake) approve(d *deploymentState) {
	if f.LaunchPolls > 0 {
		d.dep.Status = "approved"
		d.launchLeft = f.LaunchPolls
		return
	}
	f.startServer(d)
}

// volumeReserved reports a request still waiting (or launching) with this volume.
func (f *Fake) volumeReserved(id string) bool {
	for _, d := range f.deployments {
		switch d.dep.Status {
		case "pending_approval", "approved", "provisioning":
			if d.request.VolumeID == id {
				return true
			}
		}
	}
	return false
}

func (f *Fake) startServer(d *deploymentState) *serverState {
	req := d.request
	if f.LaunchOnFallback && len(req.FallbackPlanIDs) > 0 && f.planByID(req.FallbackPlanIDs[0]) != nil {
		req.PlanID = req.FallbackPlanIDs[0]
	}
	pl := f.planByID(req.PlanID)
	tpl := req.TemplateID
	launchMode := "ssh"
	if t := f.templateByID(tpl); t != nil {
		launchMode = t.LaunchMode
	}
	id := f.nextID("srv")
	depID := d.dep.ID
	s := &serverState{
		server: client.Server{ID: id, DeploymentID: &depID, PlanID: req.PlanID, TemplateID: &tpl, Label: req.Label, Tags: append([]string{}, req.Tags...),
			Status: "provisioning", Pricing: req.Pricing, GPUModel: pl.GPUModel, GPUCount: pl.GPUCount, VRAMGb: pl.VRAMGb, VCPUs: pl.VCPUs,
			RAMGb: pl.RAMGb, DiskGb: req.DiskGb, LaunchMode: launchMode, Region: strp("Testland"), RegionCode: strp("TL"), Continent: strp("europe"),
			HourlyPriceMicros: pl.HourlyPriceMicros, HourlyPriceUsd: microsUSD(pl.HourlyPriceMicros),
			StorageHourlyMicros: strconv.FormatInt(100*req.DiskGb, 10), StorageHourlyUsd: microsUSD(strconv.FormatInt(100*req.DiskGb, 10)),
			CreatedAt: now()},
		target:    "running",
		pollsLeft: f.StartPolls,
		keyIDs:    append([]string{}, *req.SSHKeyIDs...),
		volumeID:  req.VolumeID,
	}
	if v, ok := f.volumes[req.VolumeID]; ok {
		v.Status = "attached"
		v.InstanceID = strp(id)
		v.Attachable = false
	}
	if req.Pricing == "interruptible" && pl.InterruptibleHourlyPriceMicros != nil {
		s.server.MaxHourlyPriceMicros = pl.InterruptibleHourlyPriceMicros
		s.server.MaxHourlyPriceUsd = strp(microsUSD(*pl.InterruptibleHourlyPriceMicros))
	}
	if s.pollsLeft <= 0 {
		f.settle(s)
	}
	applyAutomation(&s.automation, d.automation)
	f.servers[id] = s
	d.dep.Status = "active"
	d.dep.InstanceID = &id
	sid := id
	d.dep.ServerID = &sid
	return s
}

func microsUSD(m string) string {
	n, _ := strconv.ParseInt(m, 10, 64)
	return client.MicrosToUSD(n)
}

func (f *Fake) settle(s *serverState) {
	s.server.Status = s.target
	switch s.target {
	case "running":
		s.server.StartedAt = strp(now())
		// The API adds the app's sign-in details for a key whose creator may see them: a secret.
		s.server.Connection = json.RawMessage(`{"ssh":{"host":"203.0.113.10","port":22,"user":"root"},"app":{"url":"https://203.0.113.10:8888","password":"` + AppPassword + `"}}`)
	case "stopped":
		s.server.StoppedAt = strp(now())
		s.server.Connection = nil
	case "destroyed":
		s.server.Connection = nil
	}
}

func applyAutomation(rules *client.AutomationRules, body map[string]any) {
	for k, v := range body {
		raw, _ := json.Marshal(v)
		switch k {
		case "maxRuntimeHours":
			rules.MaxRuntimeHours = nil
			_ = json.Unmarshal(raw, &rules.MaxRuntimeHours)
		case "idle":
			rules.Idle = nil
			_ = json.Unmarshal(raw, &rules.Idle)
		case "stopAt":
			rules.StopAt = nil
			_ = json.Unmarshal(raw, &rules.StopAt)
		case "destroyAt":
			rules.DestroyAt = nil
			_ = json.Unmarshal(raw, &rules.DestroyAt)
		case "spendCapCents":
			rules.SpendCapCents = nil
			_ = json.Unmarshal(raw, &rules.SpendCapCents)
		case "schedule":
			rules.Schedule = nil
			_ = json.Unmarshal(raw, &rules.Schedule)
		}
	}
}

func (f *Fake) serverItem(w http.ResponseWriter, m string, seg []string, body map[string]any, s *serverState) {
	switch {
	case len(seg) == 2 && m == http.MethodGet:
		if s.pollsLeft > 0 {
			s.pollsLeft--
		}
		if s.pollsLeft <= 0 && s.server.Status != s.target {
			f.settle(s)
		}
		out := toMap(s.server)
		out["requested"] = nil
		if d, ok := f.deployments[derefStr(s.server.DeploymentID)]; ok {
			out["requested"] = f.requestedOut(d)
		}
		writeJSON(w, 200, map[string]any{"server": out})
	case len(seg) == 2 && m == http.MethodPatch:
		if v, ok := body["label"].(string); ok {
			s.server.Label = v
		}
		if v, ok := body["note"]; ok {
			if str, _ := v.(string); str != "" {
				s.server.Note = &str
			} else {
				s.server.Note = nil
			}
		}
		if v, ok := body["tags"].([]any); ok {
			if len(v) > 10 {
				writeErr(w, 400, "too_many_tags", "A server has up to 10 tags.")
				return
			}
			s.server.Tags = []string{}
			for _, t := range v {
				s.server.Tags = append(s.server.Tags, t.(string))
			}
		}
		if v, ok := body["autoExtend"].(bool); ok {
			if f.FeatureOff["auto_extend"] {
				writeErr(w, 404, "feature_unavailable", "This feature is switched off right now.")
				return
			}
			s.server.AutoExtend = v
		}
		if v, ok := body["keepOnStartError"].(bool); ok {
			s.server.KeepOnStartError = v
		}
		writeJSON(w, 200, map[string]any{"server": s.server})
	case len(seg) == 2 && m == http.MethodDelete:
		if s.server.Status == "destroyed" {
			writeErr(w, 409, "invalid_state", "The server is already destroyed.")
			return
		}
		if s.server.Status == "provisioning" && s.pollsLeft > 0 {
			writeErr(w, 409, "invalid_state", "The server cannot be deleted while it is provisioning.")
			return
		}
		f.destroy(s)
		writeJSON(w, 200, map[string]any{"server": s.server})
	case len(seg) == 3 && seg[2] == "automation" && m == http.MethodGet:
		writeJSON(w, 200, map[string]any{"rules": rulesOut(s.automation), "nextStopAt": nil, "nextStartAt": nil})
	case len(seg) == 3 && seg[2] == "automation" && m == http.MethodPut:
		applyAutomation(&s.automation, body)
		writeJSON(w, 200, map[string]any{"rules": rulesOut(s.automation), "nextStopAt": nil, "nextStartAt": nil})
	case len(seg) == 3 && seg[2] == "ssh-keys" && m == http.MethodGet:
		rows := []map[string]any{}
		ids := make([]string, 0, len(f.keys))
		for id := range f.keys {
			ids = append(ids, id)
		}
		sort.Strings(ids)
		for _, id := range ids {
			k := f.keys[id]
			attached := false
			for _, kid := range s.keyIDs {
				if kid == id {
					attached = true
				}
			}
			rows = append(rows, map[string]any{"id": k.ID, "name": k.Name, "fingerprint": k.Fingerprint, "attached": attached && f.SSHKeysLive})
		}
		writeJSON(w, 200, map[string]any{"keys": rows, "live": f.SSHKeysLive})
	case len(seg) == 3 && m == http.MethodPost && (seg[2] == "start" || seg[2] == "stop" || seg[2] == "restart"):
		f.serverAction(w, seg[2], s)
	default:
		writeErr(w, 500, "fake_unknown_path", "fakeapi: unknown server call")
	}
}

// destroy marks a server destroyed. Its volume (the server's disk is deleted, a volume is kept) is released after
// VolumeReleasePolls volume calls, as the API releases it asynchronously.
func (f *Fake) destroy(s *serverState) {
	s.deleted = true
	s.target = "destroyed"
	s.pollsLeft = 0
	f.settle(s)
	if s.volumeID != "" {
		f.releasing[s.volumeID] = f.VolumeReleasePolls
		f.tickRelease(s.volumeID)
	}
}

// tickRelease counts one call towards releasing a volume whose server is gone.
func (f *Fake) tickRelease(volumeID string) {
	left, ok := f.releasing[volumeID]
	if !ok {
		return
	}
	if left > 0 {
		f.releasing[volumeID] = left - 1
		return
	}
	delete(f.releasing, volumeID)
	if v, ok := f.volumes[volumeID]; ok {
		v.Status = "available"
		v.InstanceID = nil
		v.Attachable = true
	}
}

func (f *Fake) serverAction(w http.ResponseWriter, action string, s *serverState) {
	st := s.server.Status
	switch action {
	case "start":
		hourly, _ := strconv.ParseInt(s.server.HourlyPriceMicros, 10, 64)
		if !f.affords(hourly) {
			writeInsufficient(w, "an hour of this server")
			return
		}
		if s.server.StatusReason != nil && *s.server.StatusReason == "rental_ended" {
			writeErr(w, 409, "rental_ended", "The rental period of this server's machine has ended.")
			return
		}
		if st != "stopped" && st != "interrupted" {
			writeErr(w, 409, "invalid_state", "The server cannot start while it is "+st+".")
			return
		}
		s.server.Status = "starting"
		s.target = "running"
		s.pollsLeft = f.StartPolls
	case "stop":
		if st != "running" {
			writeErr(w, 409, "invalid_state", "The server cannot stop while it is "+st+".")
			return
		}
		s.server.Status = "stopping"
		s.target = "stopped"
		s.pollsLeft = f.StopPolls
	}
	if s.pollsLeft <= 0 {
		f.settle(s)
	}
	writeJSON(w, 200, map[string]any{"server": s.server})
}

func (f *Fake) deploymentsRoute(w http.ResponseWriter, m string, seg []string) {
	if len(seg) < 2 {
		writeErr(w, 500, "fake_unknown_path", "fakeapi: unknown deployments call")
		return
	}
	d, ok := f.deployments[seg[1]]
	if !ok {
		writeErr(w, 404, "not_found", "Request not found.")
		return
	}
	switch {
	case len(seg) == 2 && m == http.MethodGet:
		d.polls++
		switch {
		case d.dep.Status == "pending_approval" && f.ApproveAfterPolls > 0 && d.polls >= f.ApproveAfterPolls:
			f.decide(d)
		case d.dep.Status == "approved" || d.dep.Status == "provisioning":
			d.launchLeft--
			d.dep.Status = "provisioning"
			if d.launchLeft <= 0 {
				f.startServer(d)
			}
		}
		writeJSON(w, 200, map[string]any{"deployment": f.depOut(d)})
	case len(seg) == 3 && seg[2] == "cancel" && m == http.MethodPost:
		if d.dep.Status != "pending_approval" && d.dep.Status != "approved" {
			writeErr(w, 409, "invalid_state", "Only a request that has not started launching can be cancelled.")
			return
		}
		d.dep.Status = "cancelled"
		writeJSON(w, 200, map[string]any{"deployment": f.depOut(d)})
	default:
		writeErr(w, 500, "fake_unknown_path", "fakeapi: unknown deployments call")
	}
}

func (f *Fake) decide(d *deploymentState) {
	if f.RejectOnApproval {
		d.dep.Status = "rejected"
		return
	}
	f.approve(d)
}

// Approve approves a pending request now (as staff would).
func (f *Fake) Approve(depID string) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if d, ok := f.deployments[depID]; ok && d.dep.Status == "pending_approval" {
		f.decide(d)
	}
}

// FailDeployment marks a request failed with a reason.
func (f *Fake) FailDeployment(depID, reason string) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if d, ok := f.deployments[depID]; ok {
		d.dep.Status = "failed"
		d.dep.Reason = &reason
	}
}

// Deployment returns a copy of a request.
func (f *Fake) Deployment(id string) (client.Deployment, bool) {
	f.mu.Lock()
	defer f.mu.Unlock()
	d, ok := f.deployments[id]
	if !ok {
		return client.Deployment{}, false
	}
	return d.dep, true
}

// Server returns a copy of a server.
func (f *Fake) Server(id string) (client.Server, bool) {
	f.mu.Lock()
	defer f.mu.Unlock()
	s, ok := f.servers[id]
	if !ok {
		return client.Server{}, false
	}
	return s.server, true
}

// ServerAutomation returns a server's rules.
func (f *Fake) ServerAutomation(id string) client.AutomationRules {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.servers[id].automation
}

// ServerCount is the number of servers that are not deleted.
func (f *Fake) ServerCount() int {
	f.mu.Lock()
	defer f.mu.Unlock()
	n := 0
	for _, s := range f.servers {
		if !s.deleted {
			n++
		}
	}
	return n
}

// SetServerStatus changes a server's status behind the provider's back (automation, console, host).
func (f *Fake) SetServerStatus(id, status string, reason *string) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if s, ok := f.servers[id]; ok {
		s.server.StatusReason = reason
		if status == "destroyed" {
			f.destroy(s)
			return
		}
		s.target = status
		s.pollsLeft = 0
		f.settle(s)
	}
}

// EditServer changes a server outside Terraform.
func (f *Fake) EditServer(id string, fn func(s *client.Server)) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if s, ok := f.servers[id]; ok {
		fn(&s.server)
	}
}

// SetServerKeys changes which keys are on a server.
func (f *Fake) SetServerKeys(id string, keyIDs []string) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if s, ok := f.servers[id]; ok {
		s.keyIDs = keyIDs
	}
}

// SetDeploymentEnvKeys changes a request's envKeys.
func (f *Fake) SetDeploymentEnvKeys(id string, keys []string) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if d, ok := f.deployments[id]; ok {
		d.dep.EnvKeys = keys
		if d.dep.Requested != nil {
			d.dep.Requested.EnvKeys = keys
		}
	}
}

// ---- answers in the API's shape ----
//
// The stub keeps its state in the client's Go types; these helpers turn them into the JSON the API sends (required
// keys present, null where the API sends null, [] where it sends an empty list), as CheckOpenAPI verifies.

func toMap(v any) map[string]any {
	raw, _ := json.Marshal(v)
	m := map[string]any{}
	_ = json.Unmarshal(raw, &m)
	return m
}

func emptyIfNull(m map[string]any, keys ...string) {
	for _, k := range keys {
		if m[k] == nil {
			m[k] = []any{}
		}
	}
}

func (f *Fake) requestedOut(d *deploymentState) any {
	if d.dep.Requested == nil {
		return nil
	}
	m := toMap(d.dep.Requested)
	emptyIfNull(m, "sshKeyIds", "envKeys", "fallbackPlanIds")
	m["automation"] = nil
	if d.automation != nil {
		m["automation"] = d.automation
	}
	return m
}

func (f *Fake) depOut(d *deploymentState) map[string]any {
	m := toMap(d.dep)
	// startError, statusMessage and alternatives are present only on a failed request that has them.
	for _, k := range []string{"startError", "statusMessage"} {
		if v, _ := m[k].(string); v == "" {
			delete(m, k)
		}
	}
	if a, _ := m["alternatives"].([]any); len(a) == 0 {
		delete(m, "alternatives")
	}
	emptyIfNull(m, "sshKeyIds", "envKeys")
	m["createdAt"] = now()
	m["requested"] = f.requestedOut(d)
	return m
}

func automationOut(rules map[string]any, sent bool) any {
	if rules == nil {
		return nil
	}
	out := map[string]any{"saved": true, "rules": rules}
	if !sent {
		out["fromDefaults"] = true
	}
	return out
}

func rulesOut(r client.AutomationRules) map[string]any {
	m := toMap(r)
	for _, k := range []string{"maxRuntimeHours", "idle", "destroyAt", "stopAt", "spendCapCents", "schedule", "lastFired"} {
		if _, ok := m[k]; !ok {
			m[k] = nil
		}
	}
	return m
}

func (f *Fake) templateByID(id string) *client.Template {
	for i := range f.templates {
		if f.templates[i].ID == id || (f.templates[i].Slug != "" && f.templates[i].Slug == id) {
			return &f.templates[i]
		}
	}
	return nil
}

var controlChars = regexp.MustCompile(`[\x00-\x1f\x7f]`)

// checkServerBody applies the limits of the API's request schema (lib/api/v1/server-request.ts and
// lib/deployments/validate.ts createDeploymentSchema) that the provider can send wrong; false when it answered 400.
func checkServerBody(w http.ResponseWriter, body map[string]any) bool {
	for _, k := range []string{"planId", "templateId"} {
		v, _ := body[k].(string)
		if n := len(v); n < 1 || n > 64 {
			writeBodyErr(w, k, "Use 1 to 64 characters.")
			return false
		}
	}
	label, _ := body["label"].(string)
	label = strings.TrimSpace(label)
	if n := len([]rune(label)); n < 1 || n > 60 || controlChars.MatchString(label) {
		writeBodyErr(w, "label", "Use 1 to 60 characters without control characters.")
		return false
	}
	disk, ok := body["diskGb"].(float64)
	if !ok || disk != float64(int64(disk)) {
		writeBodyErr(w, "diskGb", "Send a whole number.")
		return false
	}
	if p, ok := body["pricing"]; ok && p != "on_demand" && p != "interruptible" {
		writeBodyErr(w, "pricing", "Use on_demand or interruptible.")
		return false
	}
	if fb, ok := body["fallbackPlanIds"].([]any); ok && len(fb) > 2 {
		writeBodyErr(w, "fallbackPlanIds", "Up to 2 plans.")
		return false
	}
	return true
}

// quoteServer answers POST /servers?dryRun=1 as the API does: the same checks as a real request (an unknown plan,
// template or volume, a disk out of range, an out-of-stock plan and a switched-off feature still refuse), but a short
// balance is listed in quote.blockers instead of a 402, and nothing is created or recorded.
func (f *Fake) quoteServer(w http.ResponseWriter, body map[string]any) {
	if !checkServerBody(w, body) {
		return
	}
	raw, _ := json.Marshal(body)
	var req client.CreateServerRequest
	_ = json.Unmarshal(raw, &req)
	pl := f.planByID(req.PlanID)
	if pl == nil {
		writeErr(w, 404, "not_found", "Plan not found.")
		return
	}
	if f.templateByID(req.TemplateID) == nil {
		writeErr(w, 404, "not_found", "Template not found.")
		return
	}
	if req.DiskGb < pl.DiskGb || req.DiskGb > 2000 {
		writeErr(w, 400, "invalid_disk", "Disk size is out of range")
		return
	}
	if pl.Availability == "unavailable" {
		writeJSON(w, 409, map[string]any{"error": map[string]any{"code": "plan_unavailable", "message": "This plan is out of stock.", "requestId": "req_fake",
			"alternatives": []client.Alternative{{PlanID: "plan_small", Name: "Small 24 GB", HourlyPriceMicros: "300000", HourlyPriceUsd: "0.300000", WithinAgreed: true}}}})
		return
	}
	if req.Pricing == "interruptible" && f.FeatureOff["interruptible"] {
		writeErr(w, 404, "feature_unavailable", "Interruptible servers are switched off right now.")
		return
	}
	if req.VolumeID != "" {
		v, ok := f.volumes[req.VolumeID]
		if !ok {
			writeErr(w, 404, "not_found", "Volume not found. Check the id.")
			return
		}
		if v.Status != "available" || f.volumeReserved(v.ID) {
			writeErr(w, 409, "volume_in_use", "This volume is already used by a server. Pick another volume, or destroy that server first.")
			return
		}
	}
	if req.Pricing == "" {
		req.Pricing = "on_demand"
	}
	price := func(p *client.Plan) (compute, storage int64, ok bool) {
		cs := p.HourlyPriceMicros
		if req.Pricing == "interruptible" {
			if p.InterruptibleHourlyPriceMicros == nil {
				return 0, 0, false
			}
			cs = *p.InterruptibleHourlyPriceMicros
		}
		compute, _ = strconv.ParseInt(cs, 10, 64)
		perGb, _ := strconv.ParseInt(p.StorageHourlyMicrosPerGb, 10, 64)
		return compute, perGb * req.DiskGb, true
	}
	compute, storage, ok := price(pl)
	if !ok {
		writeErr(w, 409, "interruptible_unavailable", "This plan has no interruptible price right now.")
		return
	}
	sum := compute + storage
	str := func(n int64) string { return strconv.FormatInt(n, 10) }
	var consent, consentUsd any
	if len(req.FallbackPlanIDs) > 0 {
		most := sum
		for _, id := range req.FallbackPlanIDs {
			fp := f.planByID(id)
			if fp == nil {
				writeErr(w, 404, "not_found", "Plan not found.")
				return
			}
			if c, s, ok := price(fp); ok && c+s > most {
				most = c + s
			}
		}
		consent, consentUsd = str(most), microsUSD(str(most))
	}
	// What a launch needs: what already runs per hour plus this server, at least $1.
	var running int64
	for _, s := range f.servers {
		if !s.deleted && s.server.Status == "running" {
			h, _ := strconv.ParseInt(s.server.HourlyPriceMicros, 10, 64)
			running += h
		}
	}
	required := running + sum
	if required < 1_000_000 {
		required = 1_000_000
	}
	balance := int64(50_000_000)
	if f.Balance != nil {
		balance = *f.Balance
	}
	blockers := []map[string]string{}
	if balance < required {
		blockers = append(blockers, map[string]string{"code": "insufficient_balance",
			"message": "Your balance does not cover the first hour of this server. Add credit, then try again."})
	}
	quote := map[string]any{
		"planId": pl.ID, "templateId": req.TemplateID, "diskGb": req.DiskGb, "pricing": req.Pricing,
		"hourlyPriceMicros": str(compute), "hourlyPriceUsd": microsUSD(str(compute)),
		"storageHourlyMicros": str(storage), "storageHourlyUsd": microsUSD(str(storage)),
		"totalHourlyMicros": str(sum), "totalHourlyUsd": microsUSD(str(sum)),
		"consentHourlyMicros": consent, "consentHourlyUsd": consentUsd,
		"blockers": blockers,
	}
	if !f.QuoteWithoutBilling {
		quote["balanceMicros"], quote["balanceUsd"] = str(balance), microsUSD(str(balance))
		quote["requiredBalanceMicros"], quote["requiredBalanceUsd"] = str(required), microsUSD(str(required))
	}
	writeJSON(w, 200, map[string]any{"dryRun": true, "quote": quote})
}
