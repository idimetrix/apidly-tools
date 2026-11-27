"""Response shapes of API v1 as TypedDicts (all keys optional: objects may carry more or fewer fields).

Money fields come as ``...Micros`` (a string of integer millionths of a US dollar, exact) with a ``...Usd`` twin.
"""

from __future__ import annotations

from typing import Any, Dict, List, Literal, Optional, TypedDict, Union


#: Why a server is in its status (``Server.statusReason``). ``deletion_scheduled``: suspended for the balance while
#: already stopped, deleted with its disk at the scheduled date unless credit is added. New codes may be added.
ServerStatusReason = Literal[
    "start_unavailable",
    "launch_failed",
    "machine_lost",
    "machine_problem",
    "launch_retrying",
    "rental_ended",
    "start_crashed",
    "deletion_scheduled",
    "platform_stopped",
    "stopped_outside",
]


class Balance(TypedDict, total=False):
    balanceMicros: str
    balanceUsd: str
    burnPerHourMicros: str
    burnPerHourUsd: str
    runwayHours: Optional[float]
    state: str
    graceUntil: Optional[str]
    monthToDateMicros: str
    monthToDateUsd: str


class Server(TypedDict, total=False):
    id: str
    deploymentId: Optional[str]
    planId: str
    templateId: Optional[str]
    label: str
    tags: List[str]
    note: Optional[str]
    status: str
    pricing: str
    statusMessage: Optional[str]
    gpuModel: str
    gpuCount: int
    vramGb: int
    vcpus: int
    ramGb: int
    diskGb: int
    region: Optional[str]  # English country name; "Unknown region" when unreadable
    regionCode: Optional[str]  # ISO 3166-1 alpha-2
    continent: Optional[str]
    launchMode: str
    hourlyPriceMicros: str
    hourlyPriceUsd: str
    storageHourlyMicros: str
    storageHourlyUsd: str
    transferPriceMicrosPerGb: str
    transferPriceUsdPerGb: str
    startedAt: Optional[str]
    stoppedAt: Optional[str]
    destroyedAt: Optional[str]
    createdAt: str
    connection: Optional[Dict[str, Any]]
    launchAttempt: Optional[Dict[str, int]]
    hardware: Optional[Dict[str, Any]]
    reservedUntil: Optional[str]
    autoExtend: bool
    keepOnStartError: bool
    requested: Optional["RequestedSettings"]
    maxHourlyPriceMicros: Optional[str]
    maxHourlyPriceUsd: Optional[str]
    interruptedAt: Optional[str]
    statusReason: Optional[ServerStatusReason]
    startError: Optional[Literal["gpu_unsupported", "out_of_memory", "model_auth", "model_not_found", "port_in_use", "exec_format"]]
    startWarning: Optional[Literal["gpu_unsupported", "out_of_memory", "model_auth", "model_not_found", "port_in_use", "exec_format"]]
    startProgress: Optional[Dict[str, Any]]
    setupState: Optional[Literal["finishing", "unconfirmed"]]
    availableUntil: Optional[str]
    metrics: Optional[Dict[str, Any]]


class Alternative(TypedDict, total=False):
    """An in-stock plan offered instead of one that could not launch. Start a new request with its ``planId``."""

    planId: str
    name: str
    hourlyPriceMicros: str
    hourlyPriceUsd: str
    withinAgreed: bool


class Deployment(TypedDict, total=False):
    id: str
    planId: str
    templateId: str
    label: str
    diskGb: int
    sshKeyIds: List[str]
    envKeys: List[str]
    status: str
    reason: Optional[str]
    hourlyPriceMicros: str
    hourlyPriceUsd: str
    pricing: str
    fallbackPlanIds: List[str]
    alternatives: List[Alternative]
    allowSelfStop: bool
    instanceId: Optional[str]
    serverId: Optional[str]
    requested: "RequestedSettings"
    decidedAt: Optional[str]
    createdAt: str
    startError: Literal["gpu_unsupported", "out_of_memory", "model_auth", "model_not_found", "port_in_use", "exec_format"]
    statusMessage: str
    chargedMicros: str
    chargedUsd: str
    chargedSeconds: Optional[int]
    refundedMicros: str
    refundedUsd: str
    storageHourlyMicros: str
    storageHourlyUsd: str
    tags: List[str]


class RequestedSettings(TypedDict, total=False):
    """What a server request was made with (variable names only, never a value)."""

    planId: str
    templateId: str
    diskGb: int
    pricing: str
    fallbackPlanIds: List[str]
    constraints: Optional[Dict[str, Any]]
    allowSelfStop: bool
    webTerminal: bool
    sshKeyIds: List[str]
    envKeys: List[str]
    volumeId: Optional[str]
    volumeMountPath: Optional[str]
    automation: Optional[Dict[str, Any]]


class Plan(TypedDict, total=False):
    id: str
    slug: str
    name: str
    gpuModel: str
    gpuCount: int
    vramGb: int
    vcpus: int
    ramGb: int
    diskGb: int
    hourlyPriceMicros: str
    hourlyPriceUsd: str
    storageHourlyMicrosPerGb: str
    storageHourlyUsdPerGb: str
    transferPriceMicrosPerGb: str
    transferPriceUsdPerGb: str
    availability: str
    variants: List[List[Any]]
    fx: Optional[List[float]]
    # Apidly performance index: one GPU of the reference model = 100.
    performanceIndex: Optional[int]
    # Deprecated name of performanceIndex (same value).
    perf: Optional[float]
    endsSoon: Optional[int]
    earliestEndAt: Optional[str]
    interruptibleHourlyPriceMicros: Optional[str]
    monthlyPriceMicros: Optional[str]
    monthlyPriceUsd: Optional[str]
    tier: Literal["standard", "performance", "enterprise"]
    featured: bool
    sort: int
    priceSyncedAt: Optional[str]
    interruptibleHourlyPriceUsd: Optional[str]


class TemplateConstraints(TypedDict, total=False):
    """Hardware a template needs; plans that miss it are refused at launch."""

    minGpuCount: int
    minRamGb: int
    minDiskGb: int
    minDownMbps: int
    minCpuCores: int
    minCudaMajor: int
    hosting: str
    reliability: str


class Template(TypedDict, total=False):
    id: str
    slug: str
    name: str
    summary: str
    category: str
    image: str
    tag: Optional[str]
    launchMode: str
    env: Dict[str, str]
    ports: List[Dict[str, Any]]
    defaultDiskGb: int
    minVramGb: int
    recommendedVramGb: Optional[int]
    constraints: TemplateConstraints
    latestCudaTag: bool
    custom: bool
    args: Optional[str]
    description: str
    secretEnvKeys: List[str]
    registryId: Optional[str]
    firstBootMinutes: Optional[int]
    revision: int
    startScript: Optional[str]
    # Deprecated name of startScript (same value), answered until 2027-05-31.
    onStart: Optional[str]
    appPort: Optional[int]
    inference: Optional[Dict[str, Any]]
    sort: int
    createdAt: str


class SshKey(TypedDict, total=False):
    id: str
    name: str
    fingerprint: str
    publicKey: str
    createdAt: str


class LedgerEntry(TypedDict, total=False):
    id: str
    type: str
    amountMicros: str
    amountUsd: str
    balanceAfterMicros: str
    balanceAfterUsd: str
    description: Optional[str]
    instanceId: Optional[str]
    createdAt: str


class Invoice(TypedDict, total=False):
    id: str
    kind: str
    number: Optional[str]
    amountCents: int
    currency: str
    status: str
    hostedUrl: Optional[str]
    pdfUrl: Optional[str]
    createdAt: str
    periodStart: Optional[str]
    periodEnd: Optional[str]


class Member(TypedDict, total=False):
    userId: str
    name: str
    email: str
    role: str
    roleId: Optional[str]
    roleName: str
    permissions: List[str]
    joinedAt: str
    spendingLimit: Dict[str, Any]


class TeamRole(TypedDict, total=False):
    id: str
    name: str
    description: str
    builtin: bool
    permissions: List[str]
    memberCount: int


class RolesResponse(TypedDict, total=False):
    roles: List[TeamRole]


class GpuModel(TypedDict, total=False):
    gpuModel: str
    vramGb: int
    fromHourlyPriceMicros: str
    fromHourlyPriceUsd: str
    availability: str
    gpuCounts: List[int]
    plans: int


class ServerEvent(TypedDict, total=False):
    id: str
    type: str
    message: Optional[str]
    actorType: str
    createdAt: str
    code: Optional[str]
    params: Optional[Dict[str, Union[str, float]]]
    reason: Optional[str]
    keyName: Optional[str]


class UsageRow(TypedDict, total=False):
    key: str
    label: Optional[str]
    destroyed: bool
    computeMicros: str
    storageMicros: str
    totalMicros: str
    totalUsd: str
    transferMicros: str
    transferUsd: str
    transferTenths: Optional[int]
    tags: List[str]
    computeUsd: str
    computeSeconds: int
    storageUsd: str
    storageSeconds: int
    volumeMicros: str
    volumeUsd: str
    volumeSeconds: int
    isVolume: bool


WebhookEventType = Literal[
    "server.requested",
    "server.approved",
    "server.rejected",
    "server.provisioning",
    "server.running",
    "server.stopped",
    "server.interrupted",
    "server.failed",
    "server.destroyed",
    "server.resumed",
    "server.offline",
    "server.back_online",
    "server.disk_low",
    "server.gpu_idle",
    "server.rental_ending",
    "server.rental_ended",
    "plan.available",
    "endpoint.created",
    "endpoint.paused",
    "endpoint.resumed",
    "endpoint.stopped",
    "endpoint.deleted",
    "endpoint.scaled",
    "endpoint.job.completed",
    "payment.failed",
    "balance.low",
    "balance.exhausted",
    "balance.topped_up",
    "invoice.created",
    "budget.threshold",
    "alert.triggered",
    "member.invited",
    "member.joined",
    "member.removed",
    "api_key.created",
    "api_key.revoked",
    "api_key.rotated",
    "api_key.updated",
    "transfer.completed",
    "transfer.failed",
    "transfer.unverified",
    "volume.created",
    "volume.deleted",
    "server.contract_expiring",
    "server.contract_expired",
]


class Webhook(TypedDict, total=False):
    id: str
    url: str
    description: str
    events: List[WebhookEventType]
    active: bool
    format: Literal["json", "slack", "discord", "teams"]
    disabledReason: Optional[str]
    secretHint: str
    consecutiveFailures: int
    lastDeliveryAt: Optional[str]
    lastSuccessAt: Optional[str]
    createdAt: str
    secret: str


class WebhookDelivery(TypedDict, total=False):
    id: str
    eventId: str
    type: str
    status: str
    attempts: int
    responseCode: Optional[int]
    durationMs: Optional[int]
    createdAt: str
    endpointId: str
    isTest: bool
    responseSnippet: Optional[str]
    lastAttemptAt: Optional[str]
    nextAttemptAt: Optional[str]


class Group(TypedDict, total=False):
    id: str
    name: str
    planId: str
    templateId: str
    diskGb: int
    sshKeyIds: List[str]
    envKeys: List[str]
    maxHourlyPriceMicros: Optional[str]
    maxHourlyPriceUsd: Optional[str]
    desiredCount: int
    minCount: Optional[int]
    maxCount: Optional[int]
    scaleDown: str
    schedule: Optional[Dict[str, Any]]
    status: str
    pausedReason: Optional[str]
    pausedAt: Optional[str]
    createdAt: str


# Pages: ``nextCursor`` is None on the last page.
class ServersPage(TypedDict, total=False):
    servers: List[Server]
    nextCursor: Optional[str]


class PlansPage(TypedDict, total=False):
    plans: List[Plan]
    nextCursor: Optional[str]


class TemplatesPage(TypedDict, total=False):
    templates: List[Template]
    nextCursor: Optional[str]


class SshKeysPage(TypedDict, total=False):
    keys: List[SshKey]
    nextCursor: Optional[str]


class DeploymentsPage(TypedDict, total=False):
    deployments: List[Deployment]
    nextCursor: Optional[str]


class LedgerPage(TypedDict, total=False):
    entries: List[LedgerEntry]
    nextCursor: Optional[str]


class InvoicesPage(TypedDict, total=False):
    invoices: List[Invoice]
    nextCursor: Optional[str]


class MembersPage(TypedDict, total=False):
    members: List[Member]
    nextCursor: Optional[str]


class GpuBenchmarkMetric(TypedDict, total=False):
    id: str
    benchmark: str
    metric: str
    unit: str
    median: float
    runs: int
    samples: List[float]
    perDollar: Optional[float]


class GpuBenchmark(TypedDict, total=False):
    gpuModel: str
    gpuCount: int
    runs: int
    measuredAt: str
    source: str
    metrics: List[GpuBenchmarkMetric]


class BenchmarksPage(TypedDict, total=False):
    benchmarks: List[GpuBenchmark]
    nextCursor: Optional[str]


class GpusPage(TypedDict, total=False):
    gpus: List[GpuModel]
    nextCursor: Optional[str]


class EventsPage(TypedDict, total=False):
    events: List[ServerEvent]
    nextCursor: Optional[str]


class EndpointRollout(TypedDict, total=False):
    state: str
    startedAt: str
    finishedAt: Optional[str]
    total: int
    replaced: int
    reasonCode: Optional[str]
    reason: Optional[str]
    canRollBack: bool
    automatic: bool


class EndpointJobInput(TypedDict, total=False):
    """Body of ``endpoints.create_job``. ``priority`` (-10 to 10, default 0): higher goes to a worker first, oldest
    first within one priority. ``queueTtlSeconds`` (60-3600) and ``resultTtlSeconds`` (60-86400): shorter lifetimes."""

    path: str
    method: str
    query: str
    input: Any
    bodyBase64: str
    contentType: str
    webhook: bool
    cost: int
    priority: int
    queueTtlSeconds: int
    resultTtlSeconds: int


class EndpointModelCache(TypedDict, total=False):
    """`modelCache` of an endpoint (only while the platform offers it). Send `{"enabled": True, "sizeGb": 50}` on
    create or update, `{"enabled": False}` to remove it. The GB are added to each worker's disk and billed as disk;
    weights are reused by the same worker on its own machine, never shared between machines."""

    enabled: bool
    sizeGb: int
    hfHome: str
    path: str
    reuse: str
    hourlyPriceMicros: str
    hourlyPriceUsd: str


class EndpointPlanPerf(TypedDict, total=False):
    perf: int
    samples: int
    at: str


class EndpointGroup(TypedDict, total=False):
    id: Optional[str]
    implicit: bool
    name: str
    position: int
    minWorkers: int
    maxWorkers: int
    maxPriceMicros: Optional[str]
    maxPriceUsd: Optional[str]
    activeWorkers: int
    readyWorkers: int
    plans: List[Dict[str, Any]]


class SubAccount(TypedDict, total=False):
    """A sub-account: an organization under this one with its own members, servers, keys and wallet."""

    id: str
    name: str
    slug: str
    status: str
    createdAt: str
    balanceMicros: str
    balanceUsd: str
    monthSpendMicros: str
    monthSpendUsd: str
    spendLimitMicros: Optional[str]
    spendLimitUsd: Optional[str]
    members: int
    servers: int


class CreditTransfer(TypedDict, total=False):
    """Paid credit moved between an organization and one of its sub-accounts."""

    id: str
    direction: str
    parentId: str
    parentName: str
    childId: str
    childName: str
    amountMicros: str
    amountUsd: str
    note: str
    createdAt: str


class TopupBonusTier(TypedDict, total=False):
    """A paid top-up of at least ``minCents`` earns ``bonusCents`` of promotional credit."""

    minCents: int
    bonusCents: int


class TopupBonus(TypedDict, total=False):
    """``GET /billing/topup-bonus``. Promotional credit is used for servers like any credit but is never refunded or
    transferred."""

    firstPayment: bool
    firstPaymentExtraCents: int
    firstPaymentMinCents: int
    tiers: List[TopupBonusTier]


class TopupBonusQuote(TypedDict, total=False):
    """The bonus a started top-up earns, granted as promotional credit when the payment completes."""

    bonusCents: int
    firstExtraCents: int
    totalCents: int
    firstPayment: bool


class Error(TypedDict, total=False):
    error: Dict[str, Any]


class ServerHardware(TypedDict, total=False):
    cpuName: Optional[str]
    cudaMax: Optional[float]
    diskBwMBs: Optional[float]
    diskName: Any
    driverVersion: Optional[str]
    gpuMemBwGBs: Optional[float]
    hosting: Optional[Literal["datacenter", "independent"]]
    netDownMbps: Optional[float]
    netUpMbps: Optional[float]
    regionGroup: Optional[Literal["na", "eu", "ap", "other"]]


class TemplateShare(TypedDict, total=False):
    id: str
    templateId: str
    token: str
    displayName: Optional[str]
    includeStartScript: bool
    expiresAt: Optional[str]
    status: Literal["active", "revoked", "disabled", "expired"]
    viewCount: int
    importCount: int
    createdAt: str


class Referrals(TypedDict, total=False):
    enabled: bool
    code: Optional[str]
    codeActive: bool
    signups: int
    qualified: int
    underReview: int
    earnedMicros: str
    earnedUsd: str
    pendingMicros: str
    pendingUsd: str
    rules: Optional[Dict[str, Any]]


class Region(TypedDict, total=False):
    region: str
    regionCode: Optional[str]
    continent: Optional[Literal["africa", "antarctica", "asia", "europe", "north_america", "oceania", "south_america"]]
    servers: int


class Reservation(TypedDict, total=False):
    id: str
    serverId: str
    serverLabel: Optional[str]
    status: Literal["pending", "active", "expired", "ended_early", "machine_failed", "failed"]
    termMonths: int
    termDays: int
    startsAt: str
    endsAt: str
    endedAt: Optional[str]
    prepaidMicros: str
    prepaidUsd: str
    hourlyPriceMicros: str
    hourlyPriceUsd: str
    reservedHourlyMicros: str
    reservedHourlyUsd: str
    creditedMicros: str
    creditedUsd: str
    savingBps: int
    createdAt: str


class ReservationTerm(TypedDict, total=False):
    months: int
    termDays: int
    endsAt: str
    hourlyPriceMicros: str
    hourlyPriceUsd: str
    reservedHourlyMicros: str
    reservedHourlyUsd: str
    totalMicros: str
    totalUsd: str
    savingMicros: str
    savingUsd: str
    discountBps: int
    beyondAvailability: bool
    canAfford: bool


class ServerQuote(TypedDict, total=False):
    planId: str
    templateId: str
    diskGb: int
    pricing: Literal["on_demand", "interruptible"]
    hourlyPriceMicros: str
    hourlyPriceUsd: str
    storageHourlyMicros: str
    storageHourlyUsd: str
    totalHourlyMicros: str
    totalHourlyUsd: str
    transferPriceMicrosPerGb: str
    transferPriceUsdPerGb: str
    consentHourlyMicros: Optional[str]
    consentHourlyUsd: Optional[str]
    balanceMicros: str
    balanceUsd: str
    requiredBalanceMicros: str
    requiredBalanceUsd: str
    blockers: List[Dict[str, Any]]


class TopupStarted(TypedDict, total=False):
    amountCents: int
    checkoutUrl: str
    bonus: TopupBonusQuote


class Endpoint(TypedDict, total=False):
    id: str
    name: str
    planId: str
    templateId: str
    diskGb: int
    modelCache: Optional[Dict[str, Any]]
    envKeys: List[str]
    constraints: Optional[Dict[str, Any]]
    status: Literal["active", "paused", "stopped"]
    pausedReason: Optional[str]
    pausedAt: Optional[str]
    lastRequestAt: Optional[str]
    url: str
    httpPort: int
    healthPath: str
    apiKind: Literal["openai", "tgi", "http"]
    minWorkers: int
    maxWorkers: int
    idleSeconds: int
    targetConcurrency: int
    startupSeconds: int
    coldStartNote: str
    maxHourlySpendMicros: Optional[str]
    maxHourlySpendUsd: Optional[str]
    monthlySpendCapMicros: Optional[str]
    monthlySpendCapUsd: Optional[str]
    resumeAtNewMonth: bool
    releaseStoppedAtCap: bool
    desiredWorkers: int
    minWarmWorkers: int
    warmPercent: int
    desiredWarm: int
    maxQueueSeconds: int
    targetQueueSeconds: int
    fallbackPlanIds: List[str]
    rollout: Union[EndpointRollout, Any]
    rolloutMaxSurge: int
    autoRollback: bool
    rateLimitPerMinute: Optional[int]
    perfByPlan: Dict[str, EndpointPlanPerf]
    jobMode: Literal["sync", "kit"]
    jobTimeoutSeconds: int
    openaiBaseUrl: str
    createdAt: str
    activeWorkers: int
    readyWorkers: int


class EndpointWorker(TypedDict, total=False):
    id: str
    kind: Literal["deployment", "instance"]
    label: str
    status: str
    ready: bool
    inFlight: int
    requests: int
    lastProbeAt: Optional[str]
    readyAt: Optional[str]
    startProgress: Optional[Dict[str, Any]]
    warm: bool
    outdated: bool
    draining: bool
    planId: Optional[str]
    perf: Optional[float]
    hourlyPriceMicros: str
    hourlyPriceUsd: str
    startedAt: Optional[str]
    createdAt: str
    directUrl: Optional[str]


class EndpointModelChoice(TypedDict, total=False):
    model: Dict[str, Any]
    template: Dict[str, Any]
    plan: Dict[str, Any]
    name: str
    diskGb: int
    gpuMemoryGb: int
    readyMinutes: int
    compat: Literal["ok", "unverified"]
    minWorkers: int
    maxWorkers: int
    startupSeconds: int
    env: Dict[str, str]
    tokenSecret: Optional[str]
    modelCache: Dict[str, Any]
    workerHourlyMicros: str
    workerHourlyUsd: str
    minHourlyMicros: str
    minHourlyUsd: str
    maxHourlyMicros: str
    maxHourlyUsd: str


class EndpointCreated(TypedDict, total=False):
    endpoint: Endpoint
    monthlySpendCapFromDefault: bool
    fromModel: EndpointModelChoice


class EndpointJob(TypedDict, total=False):
    id: str
    endpointId: str
    status: Literal["queued", "running", "succeeded", "failed", "cancelled", "expired"]
    mode: Literal["sync", "kit"]
    method: str
    path: str
    requestBytes: int
    cost: int
    priority: int
    queueTtlSeconds: int
    resultTtlSeconds: int
    timeoutSeconds: int
    webhook: bool
    keepRequest: bool
    retryOf: Optional[str]
    retryable: bool
    attempts: int
    errorCode: Optional[str]
    resultStatus: Optional[int]
    resultBytes: Optional[int]
    progress: Any
    createdAt: str
    startedAt: Optional[str]
    finishedAt: Optional[str]
    expiresAt: str


class Volume(TypedDict, total=False):
    id: str
    name: str
    sizeGb: int
    status: str
    instanceId: Optional[str]
    region: str
    regionCode: Optional[str]
    planId: Optional[str]
    hourlyPriceMicros: str
    hourlyPriceUsd: str
    scheduledDeletionAt: Optional[str]
    attachable: bool
    legacy: bool
    createdAt: str


class Transfer(TypedDict, total=False):
    id: str
    kind: Literal["copy", "backup", "restore", "import"]
    status: Literal["running", "verifying", "completed", "failed", "cancelled", "unverified"]
    srcInstanceId: Optional[str]
    dstInstanceId: Optional[str]
    srcPath: Optional[str]
    dstPath: Optional[str]
    connectionId: Optional[str]
    scheduled: bool
    percent: Optional[int]
    phase: Optional[Literal["copying", "checking"]]
    reason: Optional[str]
    message: Optional[str]
    createdAt: str
    finishedAt: Optional[str]


class CloudConnection(TypedDict, total=False):
    id: str
    name: str
    kind: Literal["s3", "b2"]
    endpoint: Optional[str]
    region: Optional[str]
    bucket: str
    keyHint: str
    status: str
    createdAt: str


class Registry(TypedDict, total=False):
    id: str
    host: str
    username: str
    last4: str
    createdAt: str


class ServerSshKey(TypedDict, total=False):
    id: str
    name: str
    fingerprint: str
    attached: bool


class ServerSshKeys(TypedDict, total=False):
    keys: List[ServerSshKey]
    live: bool


class GatewayDomain(TypedDict, total=False):
    id: str
    status: Literal["pending", "verified", "active", "failed"]
    verifiedAt: Optional[str]
    txt: Dict[str, Any]
    cname: Dict[str, Any]


class GatewayRoute(TypedDict, total=False):
    id: str
    port: int
    host: str
    url: str
    access: Literal["public", "private"]
    allowedIps: Optional[List[str]]
    isApp: bool
    domains: List[GatewayDomain]


class GatewayView(TypedDict, total=False):
    enabled: bool
    baseDomain: Optional[str]
    customDomains: bool
    routes: List[GatewayRoute]
    available: List[int]


class Invitation(TypedDict, total=False):
    id: str
    email: str
    role: Literal["owner", "admin", "member"]
    roleKey: str
    roleName: str
    customRoleId: Optional[str]
    customRoleName: Optional[str]
    invitedByName: Optional[str]
    invitedByEmail: Optional[str]
    expiresAt: str
    createdAt: str
    expired: bool
    mailSent: bool


class MetricSample(TypedDict, total=False):
    at: str
    cpuUtilPct: Optional[float]
    ramUsedMb: Optional[float]
    ramTotalMb: Optional[float]
    gpuUtilPct: Optional[float]
    gpuMemUsedMb: Optional[float]
    gpuMemTotalMb: Optional[float]
    gpuTempC: Optional[float]
    diskUsedPct: Optional[float]
    diskTotalGb: Optional[float]


class TransferSchedule(TypedDict, total=False):
    id: str
    connectionId: str
    instanceId: str
    instancePath: str
    cloudPath: str
    enabled: bool
    frequency: Literal["hourly", "daily", "weekly"]
    weekday: Optional[int]
    hourUtc: Optional[int]
    endsAt: Optional[str]
    nextRunAt: Optional[str]
    lastRunAt: Optional[str]
    createdAt: str


StatementMonth = TypedDict(
    "StatementMonth",
    {
        "month": "str",
        "from": "str",
        "to": "str",
        "current": "bool",
    },
    total=False,
)


Statement = TypedDict(
    "Statement",
    {
        "month": "str",
        "from": "str",
        "to": "str",
        "current": "bool",
        "computeMicros": "str",
        "computeUsd": "str",
        "storageMicros": "str",
        "storageUsd": "str",
        "transferMicros": "str",
        "transferUsd": "str",
        "transferTenths": "int",
        "volumeMicros": "str",
        "volumeUsd": "str",
        "totalMicros": "str",
        "totalUsd": "str",
        "openingBalanceMicros": "Optional[str]",
        "openingBalanceUsd": "Optional[str]",
        "closingBalanceMicros": "Optional[str]",
        "closingBalanceUsd": "Optional[str]",
        "credits": "List[Dict[str, Any]]",
        "servers": "List[UsageRow]",
        "volumes": "List[Dict[str, Any]]",
        "days": "List[UsageRow]",
    },
    total=False,
)


class ApiKey(TypedDict, total=False):
    id: str
    name: str
    prefix: str
    scope: Literal["read", "servers", "full"]
    expiresAt: Optional[str]
    allowedCidrs: List[str]
    permissions: Optional[List[str]]
    endpointId: Optional[str]
    lastUsedAt: Optional[str]
    lastUsedNetwork: Optional[str]
    callCount: int
    monthlyLimitMicros: Optional[str]
    monthlyLimitUsd: Optional[str]
    monthToDateMicros: str
    monthToDateUsd: str
    createdAt: str


class ApiKeyCreated(TypedDict, total=False):
    id: str
    name: str
    prefix: str
    scope: Literal["read", "servers", "full"]
    expiresAt: Optional[str]
    allowedCidrs: List[str]
    permissions: Optional[List[str]]
    endpointId: Optional[str]
    monthlyLimitMicros: Optional[str]
    monthlyLimitUsd: Optional[str]
    createdAt: str
    key: str


class Budget(TypedDict, total=False):
    monthlyBudgetMicros: Optional[str]
    monthlyBudgetUsd: Optional[str]
    alertThresholds: List[int]
    hardStop: bool
    lowBalanceThresholdMicros: Optional[str]
    lowBalanceThresholdUsd: Optional[str]
    level: Literal["none", "ok", "warn", "critical", "reached"]
    month: str
    percent: int
    spentMicros: str
    spentUsd: str
    members: Optional[List[Dict[str, Any]]]


class BillingDetails(TypedDict, total=False):
    billingName: str
    line1: str
    line2: str
    city: str
    state: str
    postalCode: str
    country: str
    taxId: str
    taxIdType: Optional[str]


class NotificationCategory(TypedDict, total=False):
    id: str
    forcedMail: bool
    email: Optional[Dict[str, Any]]
    inApp: Optional[Dict[str, Any]]
    webhook: Optional[Dict[str, Any]]
    webhookEvents: List[str]


class ActivityEntry(TypedDict, total=False):
    id: str
    at: str
    category: Literal["signIn", "team", "keys", "servers", "billing", "settings"]
    action: str
    actor: Dict[str, Any]
    ip: Optional[str]
    params: Dict[str, Any]


class AutomationRules(TypedDict, total=False):
    maxRuntimeHours: Optional[float]
    idle: Optional[Dict[str, Any]]
    destroyAt: Optional[str]
    stopAt: Optional[str]
    spendCapCents: Optional[int]
    schedule: Optional[Dict[str, Any]]
    lastFired: Optional[Dict[str, Any]]


class PlanHistory(TypedDict, total=False):
    planId: str
    days: List[Optional[Dict[str, Any]]]
    minMicros: Optional[str]
    minUsd: Optional[str]
    maxMicros: Optional[str]
    maxUsd: Optional[str]
    observedDays: int


class Alert(TypedDict, total=False):
    id: str
    kind: Literal["gpu_idle", "disk_full", "gpu_memory", "server_stopped", "spend_today"]
    serverId: Optional[str]
    scope: Literal["server", "organization"]
    thresholdPercent: Optional[int]
    minutes: Optional[int]
    amountMicros: Optional[str]
    amountUsd: Optional[str]
    enabled: bool
    state: Literal["ok", "triggered"]
    triggeredServerIds: List[str]
    lastTriggeredAt: Optional[str]
    createdAt: str


class Ticket(TypedDict, total=False):
    id: str
    subject: str
    category: str
    status: Literal["open", "pending", "closed"]
    priority: str
    openedBy: Optional[str]
    createdAt: str
    updatedAt: str


class PlanFilterPreset(TypedDict, total=False):
    id: str
    name: str
    filters: Dict[str, Any]
    createdAt: str


class WebhookMoney(TypedDict, total=False):
    micros: str
    usd: str


class WebhookServer(TypedDict, total=False):
    id: str
    deploymentId: Optional[str]
    planId: Optional[str]
    templateId: Optional[str]
    label: str
    tags: List[str]
    status: str
    statusMessage: Optional[str]
    statusReason: Optional[str]
    gpuModel: str
    gpuCount: int
    vramGb: int
    vcpus: int
    ramGb: int
    diskGb: int
    region: Optional[str]
    regionCode: Optional[str]
    continent: Optional[Literal["africa", "antarctica", "asia", "europe", "north_america", "oceania", "south_america"]]
    launchMode: str
    hourlyPrice: WebhookMoney
    storageHourlyPrice: WebhookMoney
    startedAt: Optional[str]
    stoppedAt: Optional[str]
    destroyedAt: Optional[str]
    createdAt: str


class WebhookRequest(TypedDict, total=False):
    id: str
    planId: Optional[str]
    templateId: Optional[str]
    label: str
    tags: List[str]
    diskGb: int
    status: str
    reason: Optional[str]
    hourlyPrice: WebhookMoney
    storageHourlyPrice: WebhookMoney
    serverId: Optional[str]
    decidedAt: Optional[str]
    createdAt: str


class WebhookEndpoint(TypedDict, total=False):
    id: str
    name: str
    status: str
    minWorkers: int
    maxWorkers: int
    desiredWorkers: int
    pausedReason: Optional[str]
