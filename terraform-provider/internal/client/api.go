package client

import (
	"context"
	"encoding/json"
	"net/http"
	"net/url"
	"strconv"
)

// ---- SSH keys ----

// ListSSHKeys lists every SSH key of the organization.
func (c *Client) ListSSHKeys(ctx context.Context) ([]SSHKey, error) {
	return ListAll[SSHKey](ctx, c, "/ssh-keys", nil, "keys", 0)
}

// GetSSHKey reads one key.
func (c *Client) GetSSHKey(ctx context.Context, id string) (*SSHKey, error) {
	var out struct {
		Key SSHKey `json:"key"`
	}
	if err := c.Get(ctx, "/ssh-keys/"+PathEscape(id), nil, &out); err != nil {
		return nil, err
	}
	return &out.Key, nil
}

// CreateSSHKey adds a key.
func (c *Client) CreateSSHKey(ctx context.Context, name, publicKey string) (*SSHKey, error) {
	var out struct {
		Key SSHKey `json:"key"`
	}
	_, err := c.Do(ctx, Request{
		// POST /ssh-keys does not honour Idempotency-Key (the OpenAPI operation has no such parameter), so none is
		// sent, and the call is resent only after a 429: a resend after a 5xx or a dropped connection could add the key
		// twice, or answer 409 key_duplicate for a key this very call added.
		Method: http.MethodPost, Path: "/ssh-keys", RetryOnlyRateLimited: true,
		Body: map[string]string{"name": name, "publicKey": publicKey},
	}, &out)
	if err != nil {
		return nil, err
	}
	return &out.Key, nil
}

// RenameSSHKey changes a key's name.
func (c *Client) RenameSSHKey(ctx context.Context, id, name string) (*SSHKey, error) {
	var out struct {
		Key SSHKey `json:"key"`
	}
	_, err := c.Do(ctx, Request{Method: http.MethodPatch, Path: "/ssh-keys/" + PathEscape(id), Body: map[string]string{"name": name}}, &out)
	if err != nil {
		return nil, err
	}
	return &out.Key, nil
}

// DeleteSSHKey removes a key.
func (c *Client) DeleteSSHKey(ctx context.Context, id string) error {
	_, err := c.Do(ctx, Request{Method: http.MethodDelete, Path: "/ssh-keys/" + PathEscape(id)}, nil)
	return err
}

// ---- Servers ----

// CreateServer sends POST /servers with the given idempotency key. Status is 201 (server exists) or 202 (review).
func (c *Client) CreateServer(ctx context.Context, body CreateServerRequest, idemKey string) (*CreateServerResponse, int, error) {
	var out CreateServerResponse
	status, err := c.Do(ctx, Request{Method: http.MethodPost, Path: "/servers", Body: body, IdempotencyKey: idemKey}, &out)
	if err != nil {
		return nil, status, err
	}
	return &out, status, nil
}

// QuoteServer sends POST /servers?dryRun=1: every check of the request and the price it would lock, with nothing
// created, charged or recorded. Safe to resend (it changes nothing), so it is retried like a GET.
func (c *Client) QuoteServer(ctx context.Context, body CreateServerRequest) (*ServerQuote, error) {
	var out struct {
		Quote ServerQuote `json:"quote"`
	}
	if _, err := c.Do(ctx, Request{Method: http.MethodPost, Path: "/servers", Query: url.Values{"dryRun": {"1"}}, Body: body, RetrySafe: true}, &out); err != nil {
		return nil, err
	}
	return &out.Quote, nil
}

// GetServer reads one server.
func (c *Client) GetServer(ctx context.Context, id string) (*Server, error) {
	var out struct {
		Server Server `json:"server"`
	}
	if err := c.Get(ctx, "/servers/"+PathEscape(id), nil, &out); err != nil {
		return nil, err
	}
	return &out.Server, nil
}

// ListServers lists servers matching q (for example q=<label>).
func (c *Client) ListServers(ctx context.Context, q url.Values) ([]Server, error) {
	return ListAll[Server](ctx, c, "/servers", q, "servers", 0)
}

// UpdateServer sends PATCH /servers/{id}. Body keys are API field names; a nil value is sent as null.
func (c *Client) UpdateServer(ctx context.Context, id string, body map[string]any) (*Server, error) {
	var out struct {
		Server Server `json:"server"`
	}
	if _, err := c.Do(ctx, Request{Method: http.MethodPatch, Path: "/servers/" + PathEscape(id), Body: body}, &out); err != nil {
		return nil, err
	}
	return &out.Server, nil
}

// ServerAction posts start, stop or restart. The caller re-checks state before resending, so it is retry-safe.
func (c *Client) ServerAction(ctx context.Context, id, action string) (*Server, error) {
	var out struct {
		Server Server `json:"server"`
	}
	if _, err := c.Do(ctx, Request{Method: http.MethodPost, Path: "/servers/" + PathEscape(id) + "/" + action, RetrySafe: true}, &out); err != nil {
		return nil, err
	}
	return &out.Server, nil
}

// DeleteServer deletes a server and its disk.
func (c *Client) DeleteServer(ctx context.Context, id string) error {
	_, err := c.Do(ctx, Request{Method: http.MethodDelete, Path: "/servers/" + PathEscape(id)}, nil)
	return err
}

// GetServerAutomation reads a server's automation rules.
func (c *Client) GetServerAutomation(ctx context.Context, id string) (*AutomationRules, error) {
	var out struct {
		Rules AutomationRules `json:"rules"`
	}
	if err := c.Get(ctx, "/servers/"+PathEscape(id)+"/automation", nil, &out); err != nil {
		return nil, err
	}
	return &out.Rules, nil
}

// PutServerAutomation changes rules: a key present is set, a nil value clears it, an absent key is left alone.
func (c *Client) PutServerAutomation(ctx context.Context, id string, body map[string]any) (*AutomationRules, error) {
	var out struct {
		Rules AutomationRules `json:"rules"`
	}
	if _, err := c.Do(ctx, Request{Method: http.MethodPut, Path: "/servers/" + PathEscape(id) + "/automation", Body: body}, &out); err != nil {
		return nil, err
	}
	return &out.Rules, nil
}

// GetServerSSHKeys lists saved keys flagged by whether they are on the server. live=false: attached is unknown.
func (c *Client) GetServerSSHKeys(ctx context.Context, id string) ([]ServerSSHKey, bool, error) {
	var out struct {
		Keys []ServerSSHKey `json:"keys"`
		Live bool           `json:"live"`
	}
	if err := c.Get(ctx, "/servers/"+PathEscape(id)+"/ssh-keys", nil, &out); err != nil {
		return nil, false, err
	}
	return out.Keys, out.Live, nil
}

// GetDeployment reads one server request.
func (c *Client) GetDeployment(ctx context.Context, id string) (*Deployment, error) {
	var out struct {
		Deployment Deployment `json:"deployment"`
	}
	if err := c.Get(ctx, "/deployments/"+PathEscape(id), nil, &out); err != nil {
		return nil, err
	}
	return &out.Deployment, nil
}

// CancelDeployment cancels a request that waits for approval.
func (c *Client) CancelDeployment(ctx context.Context, id string) (*Deployment, error) {
	var out struct {
		Deployment Deployment `json:"deployment"`
	}
	if _, err := c.Do(ctx, Request{Method: http.MethodPost, Path: "/deployments/" + PathEscape(id) + "/cancel", RetrySafe: true}, &out); err != nil {
		return nil, err
	}
	return &out.Deployment, nil
}

// ServerIDForDeployment returns the server an approved request became (`serverId`, same value as `instanceId`),
// or "" while there is none yet.
func ServerIDForDeployment(d *Deployment) string {
	if d.ServerID != nil && *d.ServerID != "" {
		return *d.ServerID
	}
	if d.InstanceID != nil && *d.InstanceID != "" {
		return *d.InstanceID
	}
	return ""
}

// ---- Volumes ----

// VolumeOffer quotes a volume of sizeGb for a plan.
func (c *Client) VolumeOffer(ctx context.Context, planID string, sizeGb int64) (*VolumeOffer, error) {
	var out struct {
		Option *VolumeOffer `json:"option"`
		Offer  *VolumeOffer `json:"offer"` // deprecated name of option
	}
	q := url.Values{"planId": {planID}, "sizeGb": {strconv.FormatInt(sizeGb, 10)}}
	if err := c.Get(ctx, "/volumes/options", q, &out); err != nil {
		return nil, err
	}
	if out.Option == nil {
		out.Option = out.Offer
	}
	if out.Option == nil {
		return nil, &APIError{Status: http.StatusConflict, Code: "no_volume_space", Message: "No machine of this plan has room for a volume of that size right now.", Method: http.MethodGet, Path: "/volumes/options"}
	}
	return out.Option, nil
}

// CreateVolume creates a volume at the quoted price.
func (c *Client) CreateVolume(ctx context.Context, name string, sizeGb int64, planID, shownHourlyMicros string) (*Volume, error) {
	var out struct {
		Volume Volume `json:"volume"`
	}
	body := map[string]any{"name": name, "sizeGb": sizeGb, "planId": planID, "shownHourlyMicros": shownHourlyMicros}
	if _, err := c.Do(ctx, Request{Method: http.MethodPost, Path: "/volumes", Body: body, IdempotencyKey: NewIdempotencyKey()}, &out); err != nil {
		return nil, err
	}
	return &out.Volume, nil
}

// GetVolume reads one volume.
func (c *Client) GetVolume(ctx context.Context, id string) (*Volume, error) {
	var out struct {
		Volume Volume `json:"volume"`
	}
	if err := c.Get(ctx, "/volumes/"+PathEscape(id), nil, &out); err != nil {
		return nil, err
	}
	return &out.Volume, nil
}

// RenameVolume changes a volume's name.
func (c *Client) RenameVolume(ctx context.Context, id, name string) (*Volume, error) {
	var out struct {
		Volume Volume `json:"volume"`
	}
	if _, err := c.Do(ctx, Request{Method: http.MethodPatch, Path: "/volumes/" + PathEscape(id), Body: map[string]string{"name": name}}, &out); err != nil {
		return nil, err
	}
	return &out.Volume, nil
}

// DeleteVolume deletes a volume for good; confirm is its current name.
func (c *Client) DeleteVolume(ctx context.Context, id, confirm string) error {
	_, err := c.Do(ctx, Request{Method: http.MethodDelete, Path: "/volumes/" + PathEscape(id), Query: url.Values{"confirm": {confirm}}}, nil)
	return err
}

// ---- Endpoints ----

// CreateEndpoint sends POST /endpoints. Body keys are API field names.
func (c *Client) CreateEndpoint(ctx context.Context, body map[string]any, idemKey string) (*Endpoint, error) {
	var out struct {
		Endpoint Endpoint `json:"endpoint"`
	}
	if _, err := c.Do(ctx, Request{Method: http.MethodPost, Path: "/endpoints", Body: body, IdempotencyKey: idemKey}, &out); err != nil {
		return nil, err
	}
	return &out.Endpoint, nil
}

// EndpointDryRunMaxHourlyMicros prices a POST /endpoints body with ?dryRun=1 (nothing is created) and returns the
// most it may cost per hour.
func (c *Client) EndpointDryRunMaxHourlyMicros(ctx context.Context, body map[string]any) (string, error) {
	var out struct {
		MaxHourlyMicros string `json:"maxHourlyMicros"`
		FromModel       *struct {
			MaxHourlyMicros string `json:"maxHourlyMicros"`
		} `json:"fromModel"`
	}
	if _, err := c.Do(ctx, Request{Method: http.MethodPost, Path: "/endpoints", Query: url.Values{"dryRun": {"1"}}, Body: body, RetrySafe: true}, &out); err != nil {
		return "", err
	}
	if out.MaxHourlyMicros != "" {
		return out.MaxHourlyMicros, nil
	}
	if out.FromModel != nil {
		return out.FromModel.MaxHourlyMicros, nil
	}
	return "", nil
}

// GetEndpoint reads one endpoint.
func (c *Client) GetEndpoint(ctx context.Context, id string) (*EndpointDetail, error) {
	var out EndpointDetail
	if err := c.Get(ctx, "/endpoints/"+PathEscape(id), nil, &out); err != nil {
		return nil, err
	}
	return &out, nil
}

// UpdateEndpoint sends PATCH /endpoints/{id}.
func (c *Client) UpdateEndpoint(ctx context.Context, id string, body map[string]any) (*Endpoint, error) {
	var out struct {
		Endpoint Endpoint `json:"endpoint"`
	}
	if _, err := c.Do(ctx, Request{Method: http.MethodPatch, Path: "/endpoints/" + PathEscape(id), Body: body}, &out); err != nil {
		return nil, err
	}
	return &out.Endpoint, nil
}

// EndpointAction posts pause, resume or stop.
func (c *Client) EndpointAction(ctx context.Context, id, action string) (*Endpoint, error) {
	var out struct {
		Endpoint Endpoint `json:"endpoint"`
	}
	if _, err := c.Do(ctx, Request{Method: http.MethodPost, Path: "/endpoints/" + PathEscape(id) + "/" + action, RetrySafe: true}, &out); err != nil {
		return nil, err
	}
	return &out.Endpoint, nil
}

// DeleteEndpoint deletes an endpoint.
func (c *Client) DeleteEndpoint(ctx context.Context, id string) error {
	_, err := c.Do(ctx, Request{Method: http.MethodDelete, Path: "/endpoints/" + PathEscape(id)}, nil)
	return err
}

// ---- Catalogue ----

// ListPlans lists plans with the given filters; max > 0 stops after that many.
func (c *Client) ListPlans(ctx context.Context, q url.Values, max int) ([]Plan, error) {
	return ListAll[Plan](ctx, c, "/plans", q, "plans", max)
}

// FindPlan returns the plan with this id (or slug), or nil.
func (c *Client) FindPlan(ctx context.Context, id string) (*Plan, error) {
	plans, err := c.ListPlans(ctx, nil, 0)
	if err != nil {
		return nil, err
	}
	for i := range plans {
		if plans[i].ID == id || (plans[i].Slug != "" && plans[i].Slug == id) {
			return &plans[i], nil
		}
	}
	return nil, nil
}

// ListTemplates lists public templates and the organization's own, with the API's search filters (q, category,
// source, vramGb); the filters are repeated on every page, as the cursor needs.
func (c *Client) ListTemplates(ctx context.Context, q url.Values) ([]Template, error) {
	return ListAll[Template](ctx, c, "/templates", q, "templates", 0)
}

// GetTemplate reads one template by id or catalogue slug.
func (c *Client) GetTemplate(ctx context.Context, idOrSlug string) (*Template, error) {
	var out struct {
		Template Template `json:"template"`
	}
	if err := c.Get(ctx, "/templates/"+PathEscape(idOrSlug), nil, &out); err != nil {
		return nil, err
	}
	return &out.Template, nil
}

// CreateTemplate sends POST /templates (the organization's own template) with an Idempotency-Key, so a resend after a
// dropped connection cannot create two. Body keys are API field names.
func (c *Client) CreateTemplate(ctx context.Context, body map[string]any, idemKey string) (*Template, error) {
	var out struct {
		Template Template `json:"template"`
	}
	if _, err := c.Do(ctx, Request{Method: http.MethodPost, Path: "/templates", Body: body, IdempotencyKey: idemKey}, &out); err != nil {
		return nil, err
	}
	return &out.Template, nil
}

// UpdateTemplate sends PATCH /templates/{id}; only the keys present change (env, secretEnv and ports are whole
// replacements; a nil value is sent as null).
func (c *Client) UpdateTemplate(ctx context.Context, id string, body map[string]any) (*Template, error) {
	var out struct {
		Template Template `json:"template"`
	}
	if _, err := c.Do(ctx, Request{Method: http.MethodPatch, Path: "/templates/" + PathEscape(id), Body: body}, &out); err != nil {
		return nil, err
	}
	return &out.Template, nil
}

// DeleteTemplate deletes one of the organization's templates, or hides it while servers or requests use it.
func (c *Client) DeleteTemplate(ctx context.Context, id string) (*DeleteTemplateResult, error) {
	var out DeleteTemplateResult
	if _, err := c.Do(ctx, Request{Method: http.MethodDelete, Path: "/templates/" + PathEscape(id)}, &out); err != nil {
		return nil, err
	}
	return &out, nil
}

// RawJSON returns v as compact JSON, or "" for null/empty.
func RawJSON(v json.RawMessage) string {
	if len(v) == 0 || string(v) == "null" {
		return ""
	}
	return string(v)
}
