package client

import "encoding/json"

// SSHKey is an organization SSH public key.
type SSHKey struct {
	ID          string `json:"id"`
	Name        string `json:"name"`
	Fingerprint string `json:"fingerprint"`
	PublicKey   string `json:"publicKey"`
	CreatedAt   string `json:"createdAt"`
}

// Constraints are hardware needs of a server or endpoint request.
type Constraints struct {
	Region       *string `json:"region,omitempty"`
	Hosting      *string `json:"hosting,omitempty"`
	Reliability  *string `json:"reliability,omitempty"`
	MinCPUCores  *int64  `json:"minCpuCores,omitempty"`
	MinRAMGb     *int64  `json:"minRamGb,omitempty"`
	MinDownMbps  *int64  `json:"minDownMbps,omitempty"`
	MinUpMbps    *int64  `json:"minUpMbps,omitempty"`
	MinCudaMajor *int64  `json:"minCudaMajor,omitempty"`
	DirectPorts  *bool   `json:"directPorts,omitempty"`
}

// CreateServerRequest is the body of POST /servers.
type CreateServerRequest struct {
	PlanID          string            `json:"planId"`
	TemplateID      string            `json:"templateId"`
	Label           string            `json:"label"`
	DiskGb          int64             `json:"diskGb"`
	SSHKeyIDs       *[]string         `json:"sshKeyIds,omitempty"`
	Env             map[string]string `json:"env,omitempty"`
	VolumeID        string            `json:"volumeId,omitempty"`
	VolumeMountPath string            `json:"volumeMountPath,omitempty"`
	Constraints     *Constraints      `json:"constraints,omitempty"`
	Pricing         string            `json:"pricing,omitempty"`
	FallbackPlanIDs []string          `json:"fallbackPlanIds,omitempty"`
	AllowSelfStop   bool              `json:"allowSelfStop,omitempty"`
	WebTerminal     bool              `json:"webTerminal,omitempty"`
	Tags            []string          `json:"tags,omitempty"`
	// Automation is sent as is: absent = organization defaults, {} = none, keys = rules.
	// An empty non-nil map is sent as {} (any, not map, so omitempty keeps it).
	Automation any `json:"automation,omitempty"`
}

// Server is the API's server object (fields the provider reads).
type Server struct {
	ID                   string          `json:"id"`
	DeploymentID         *string         `json:"deploymentId"`
	PlanID               string          `json:"planId"`
	TemplateID           *string         `json:"templateId"`
	Label                string          `json:"label"`
	Tags                 []string        `json:"tags"`
	Note                 *string         `json:"note"`
	Status               string          `json:"status"`
	Pricing              string          `json:"pricing"`
	MaxHourlyPriceMicros *string         `json:"maxHourlyPriceMicros"`
	MaxHourlyPriceUsd    *string         `json:"maxHourlyPriceUsd"`
	StatusMessage        *string         `json:"statusMessage"`
	StatusReason         *string         `json:"statusReason"`
	StartError           *string         `json:"startError"`
	StartWarning         *string         `json:"startWarning"`
	AvailableUntil       *string         `json:"availableUntil"`
	InterruptedAt        *string         `json:"interruptedAt"`
	ReservedUntil        *string         `json:"reservedUntil"`
	LaunchMode           string          `json:"launchMode,omitempty"`
	GPUModel             string          `json:"gpuModel"`
	GPUCount             int64           `json:"gpuCount"`
	VRAMGb               int64           `json:"vramGb"`
	VCPUs                int64           `json:"vcpus"`
	RAMGb                int64           `json:"ramGb"`
	DiskGb               int64           `json:"diskGb"`
	Region               *string         `json:"region"`
	RegionCode           *string         `json:"regionCode"`
	Continent            *string         `json:"continent"`
	AutoExtend           bool            `json:"autoExtend"`
	KeepOnStartError     bool            `json:"keepOnStartError"`
	HourlyPriceMicros    string          `json:"hourlyPriceMicros"`
	HourlyPriceUsd       string          `json:"hourlyPriceUsd"`
	StorageHourlyMicros  string          `json:"storageHourlyMicros"`
	StorageHourlyUsd     string          `json:"storageHourlyUsd"`
	StartedAt            *string         `json:"startedAt"`
	StoppedAt            *string         `json:"stoppedAt"`
	CreatedAt            string          `json:"createdAt"`
	Connection           json.RawMessage `json:"connection"`
	// Requested is GET /servers/{id} only; null for a server without a request.
	Requested *RequestedSettings `json:"requested"`
}

// Deployment is a server request.
type Deployment struct {
	ID            string        `json:"id"`
	PlanID        string        `json:"planId"`
	TemplateID    string        `json:"templateId"`
	Label         string        `json:"label"`
	SSHKeyIDs     []string      `json:"sshKeyIds"`
	EnvKeys       []string      `json:"envKeys"`
	Status        string        `json:"status"`
	Reason        *string       `json:"reason"`
	StartError    string        `json:"startError"`
	StatusMessage string        `json:"statusMessage"`
	Pricing       string        `json:"pricing"`
	Alternatives  []Alternative `json:"alternatives"`
	AllowSelfStop *bool         `json:"allowSelfStop"`
	InstanceID    *string       `json:"instanceId"`
	// ServerID is the server this request became; null until the request is active.
	ServerID  *string            `json:"serverId"`
	Requested *RequestedSettings `json:"requested"`
}

// RequestedSettings is what a server was requested with (`requested` on requests and on GET /servers/{id}).
// Variable names only, never values.
type RequestedSettings struct {
	PlanID          string       `json:"planId"`
	TemplateID      string       `json:"templateId"`
	DiskGb          int64        `json:"diskGb"`
	Pricing         string       `json:"pricing"`
	FallbackPlanIDs []string     `json:"fallbackPlanIds"`
	Constraints     *Constraints `json:"constraints"`
	AllowSelfStop   bool         `json:"allowSelfStop"`
	WebTerminal     bool         `json:"webTerminal"`
	SSHKeyIDs       []string     `json:"sshKeyIds"`
	EnvKeys         []string     `json:"envKeys"`
	VolumeID        *string      `json:"volumeId"`
	VolumeMountPath *string      `json:"volumeMountPath"`
}

// CreateServerResponse is the 201/202 answer of POST /servers.
type CreateServerResponse struct {
	Deployment Deployment      `json:"deployment"`
	Server     *Server         `json:"server"`
	Automation json.RawMessage `json:"automation"`
}

// IdleRule stops a server when GPU use stays low.
type IdleRule struct {
	ThresholdPct int64 `json:"thresholdPct"`
	Minutes      int64 `json:"minutes"`
}

// ScheduleWindow is one weekly window.
type ScheduleWindow struct {
	Days  []string `json:"days"`
	Start string   `json:"start"`
	Stop  string   `json:"stop"`
	Count *int64   `json:"count,omitempty"`
}

// Schedule is a weekly start/stop schedule.
type Schedule struct {
	Timezone string           `json:"timezone"`
	Windows  []ScheduleWindow `json:"windows"`
}

// AutomationRules is GET /servers/{id}/automation `rules`.
type AutomationRules struct {
	MaxRuntimeHours *float64  `json:"maxRuntimeHours"`
	Idle            *IdleRule `json:"idle"`
	DestroyAt       *string   `json:"destroyAt"`
	StopAt          *string   `json:"stopAt"`
	SpendCapCents   *int64    `json:"spendCapCents"`
	Schedule        *Schedule `json:"schedule"`
}

// ServerSSHKey is one row of GET /servers/{id}/ssh-keys.
type ServerSSHKey struct {
	ID          string `json:"id"`
	Name        string `json:"name"`
	Fingerprint string `json:"fingerprint"`
	Attached    bool   `json:"attached"`
}

// Volume is a persistent volume.
type Volume struct {
	ID                  string  `json:"id"`
	Name                string  `json:"name"`
	SizeGb              int64   `json:"sizeGb"`
	Status              string  `json:"status"`
	InstanceID          *string `json:"instanceId"`
	Region              *string `json:"region"`
	RegionCode          *string `json:"regionCode"`
	PlanID              *string `json:"planId"`
	HourlyPriceMicros   string  `json:"hourlyPriceMicros"`
	HourlyPriceUsd      string  `json:"hourlyPriceUsd"`
	ScheduledDeletionAt *string `json:"scheduledDeletionAt"`
	Attachable          bool    `json:"attachable"`
	CreatedAt           string  `json:"createdAt"`
}

// VolumeOffer is GET /volumes/options `option` (`offer` on the deprecated path and field).
type VolumeOffer struct {
	PlanID       string `json:"planId"`
	Region       string `json:"region"`
	HourlyMicros string `json:"hourlyMicros"`
	HourlyUsd    string `json:"hourlyUsd"`
	MaxSizeGb    int64  `json:"maxSizeGb"`
}

// ModelCache is an endpoint's per-worker model cache.
type ModelCache struct {
	Enabled bool   `json:"enabled"`
	SizeGb  *int64 `json:"sizeGb,omitempty"`
}

// Endpoint is a serverless endpoint.
type Endpoint struct {
	ID                   string       `json:"id"`
	Name                 string       `json:"name"`
	PlanID               string       `json:"planId"`
	TemplateID           string       `json:"templateId"`
	DiskGb               int64        `json:"diskGb"`
	ModelCache           *ModelCache  `json:"modelCache"`
	EnvKeys              []string     `json:"envKeys"`
	Constraints          *Constraints `json:"constraints"`
	Status               string       `json:"status"`
	PausedReason         *string      `json:"pausedReason"`
	URL                  string       `json:"url"`
	HTTPPort             int64        `json:"httpPort"`
	HealthPath           string       `json:"healthPath"`
	APIKind              string       `json:"apiKind"`
	MinWorkers           int64        `json:"minWorkers"`
	MaxWorkers           int64        `json:"maxWorkers"`
	IdleSeconds          int64        `json:"idleSeconds"`
	TargetConcurrency    int64        `json:"targetConcurrency"`
	StartupSeconds       int64        `json:"startupSeconds"`
	ColdStartNote        string       `json:"coldStartNote"`
	MaxHourlySpendMicros *string      `json:"maxHourlySpendMicros"`
	MaxHourlySpendUsd    *string      `json:"maxHourlySpendUsd"`
	DesiredWorkers       int64        `json:"desiredWorkers"`
	MinWarmWorkers       int64        `json:"minWarmWorkers"`
	WarmPercent          int64        `json:"warmPercent"`
	DesiredWarm          int64        `json:"desiredWarm"`
	MaxQueueSeconds      int64        `json:"maxQueueSeconds"`
	TargetQueueSeconds   int64        `json:"targetQueueSeconds"`
	FallbackPlanIDs      []string     `json:"fallbackPlanIds"`
	RolloutMaxSurge      int64        `json:"rolloutMaxSurge"`
	AutoRollback         bool         `json:"autoRollback"`
	RateLimitPerMinute   *int64       `json:"rateLimitPerMinute"`
	JobMode              string       `json:"jobMode"`
	JobTimeoutSeconds    int64        `json:"jobTimeoutSeconds"`
	OpenAIBaseURL        string       `json:"openaiBaseUrl"`
	CreatedAt            string       `json:"createdAt"`
}

// EndpointDetail is GET /endpoints/{id}.
type EndpointDetail struct {
	Endpoint           Endpoint `json:"endpoint"`
	WorkerHourlyMicros string   `json:"workerHourlyMicros"`
	WorkerHourlyUsd    string   `json:"workerHourlyUsd"`
}

// Plan is one row of GET /plans.
type Plan struct {
	ID                             string   `json:"id"`
	Slug                           string   `json:"slug"`
	Name                           string   `json:"name"`
	GPUModel                       string   `json:"gpuModel"`
	GPUCount                       int64    `json:"gpuCount"`
	VRAMGb                         int64    `json:"vramGb"`
	VCPUs                          int64    `json:"vcpus"`
	RAMGb                          int64    `json:"ramGb"`
	DiskGb                         int64    `json:"diskGb"`
	HourlyPriceMicros              string   `json:"hourlyPriceMicros"`
	HourlyPriceUsd                 string   `json:"hourlyPriceUsd"`
	StorageHourlyMicrosPerGb       string   `json:"storageHourlyMicrosPerGb"`
	StorageHourlyUsdPerGb          string   `json:"storageHourlyUsdPerGb"`
	InterruptibleHourlyPriceMicros *string  `json:"interruptibleHourlyPriceMicros"`
	InterruptibleHourlyPriceUsd    *string  `json:"interruptibleHourlyPriceUsd"`
	Tier                           string   `json:"tier"`
	Availability                   string   `json:"availability"`
	PerformanceIndex               *float64 `json:"performanceIndex"`
	// Perf is the deprecated name of PerformanceIndex (same value).
	Perf *float64 `json:"perf"`
}

// TemplatePort is one exposed port of a template.
type TemplatePort struct {
	Port     int64  `json:"port"`
	Protocol string `json:"protocol"`
	Label    string `json:"label"`
}

// Template is a launch template.
type Template struct {
	ID                string            `json:"id"`
	Slug              string            `json:"slug"`
	Name              string            `json:"name"`
	Category          string            `json:"category"`
	Image             string            `json:"image"`
	LaunchMode        string            `json:"launchMode"`
	Env               map[string]string `json:"env"`
	Ports             []TemplatePort    `json:"ports"`
	AppPort           *int64            `json:"appPort"`
	DefaultDiskGb     int64             `json:"defaultDiskGb"`
	MinVRAMGb         int64             `json:"minVramGb"`
	RecommendedVRAMGb *int64            `json:"recommendedVramGb"`
	Constraints       json.RawMessage   `json:"constraints"`
	Custom            bool              `json:"custom"`
	// Fields below matter for the organization's own templates (apidly_template resource).
	Summary       string   `json:"summary"`
	Description   string   `json:"description"`
	Tag           *string  `json:"tag"`
	StartScript   *string  `json:"startScript"`
	OnStart       *string  `json:"onStart"` // deprecated name of startScript, same value
	Args          *string  `json:"args"`
	SecretEnvKeys []string `json:"secretEnvKeys,omitempty"`
	RegistryID    *string  `json:"registryId"`
	Revision      int64    `json:"revision,omitempty"`
	CreatedAt     string   `json:"createdAt,omitempty"`
}

// DeleteTemplateResult is the answer of DELETE /templates/{id}: a template that servers or requests still reference
// is hidden instead of deleted.
type DeleteTemplateResult struct {
	Deleted bool `json:"deleted"`
	Hidden  bool `json:"hidden"`
}

// QuoteBlocker is one reason a real request would be refused today (`quote.blockers`).
type QuoteBlocker struct {
	Code    string `json:"code"`
	Message string `json:"message"`
}

// ServerQuote is the `quote` of POST /servers?dryRun=1: the price the request would lock, and what would refuse it.
// The balance fields are present only for a key that may view billing (`billing.view`).
type ServerQuote struct {
	PlanID                string         `json:"planId"`
	TemplateID            string         `json:"templateId"`
	DiskGb                int64          `json:"diskGb"`
	Pricing               string         `json:"pricing"`
	HourlyPriceMicros     string         `json:"hourlyPriceMicros"`
	HourlyPriceUsd        string         `json:"hourlyPriceUsd,omitempty"`
	StorageHourlyMicros   string         `json:"storageHourlyMicros"`
	StorageHourlyUsd      string         `json:"storageHourlyUsd,omitempty"`
	TotalHourlyMicros     string         `json:"totalHourlyMicros"`
	TotalHourlyUsd        string         `json:"totalHourlyUsd,omitempty"`
	ConsentHourlyMicros   *string        `json:"consentHourlyMicros"`
	ConsentHourlyUsd      *string        `json:"consentHourlyUsd"`
	BalanceMicros         *string        `json:"balanceMicros,omitempty"`
	BalanceUsd            *string        `json:"balanceUsd,omitempty"`
	RequiredBalanceMicros *string        `json:"requiredBalanceMicros,omitempty"`
	RequiredBalanceUsd    *string        `json:"requiredBalanceUsd,omitempty"`
	Blockers              []QuoteBlocker `json:"blockers"`
}
