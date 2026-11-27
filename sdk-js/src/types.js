/**
 * Response shapes of API v1. Money fields come as `...Micros` (a string of integer millionths of a US dollar, exact)
 * with a `...Usd` twin (decimal string, six places). Timestamps are ISO 8601 strings.
 * Hand-written from the OpenAPI document; objects may carry extra fields.
 */

/** @typedef {"provisioning" | "starting" | "running" | "stopping" | "stopped" | "restarting" | "error" | "suspended" | "destroyed" | "interrupted"} ServerStatus */
/**
 * Why a server is in its status (`Server.statusReason`); `deletion_scheduled`: suspended for the balance while already
 * stopped, deleted with its disk at the scheduled date unless credit is added. New codes may be added.
 * @typedef {"start_unavailable" | "launch_failed" | "machine_lost" | "machine_problem" | "launch_retrying" | "rental_ended" | "start_crashed" | "deletion_scheduled" | "platform_stopped" | "stopped_outside"} ServerStatusReason
 */
/** @typedef {"read" | "servers" | "full"} KeyScope */
/** @typedef {"owner" | "admin" | "member"} Role */
/** @typedef {"available" | "limited" | "unavailable"} Availability */
/** @typedef {"pending_approval" | "approved" | "provisioning" | "active" | "rejected" | "failed" | "cancelled"} DeploymentStatus */
/** @typedef {"topup" | "usage" | "refund" | "adjustment" | "subscription_credit" | "promo"} LedgerType */

/**
 * @typedef {object} Balance
 * @property {string} balanceMicros
 * @property {string} balanceUsd
 * @property {string} burnPerHourMicros
 * @property {string} burnPerHourUsd
 * @property {number | null} runwayHours
 * @property {"ok" | "low" | "grace" | "suspend"} state
 * @property {string | null} graceUntil
 * @property {string} monthToDateMicros
 * @property {string} monthToDateUsd
 */

/**
 * Read-only billing summary (`GET /billing/summary`): what the console's billing page shows.
 * @typedef {object} BillingSummary
 * @property {string} balanceMicros
 * @property {string} balanceUsd
 * @property {string} burnPerHourMicros
 * @property {string} burnPerHourUsd
 * @property {number | null} runwayHours
 * @property {"ok" | "low" | "grace" | "suspend"} state
 * @property {string | null} graceUntil
 * @property {string} monthToDateMicros
 * @property {string} monthToDateUsd
 * @property {{ enabled: boolean, thresholdMicros: string, thresholdUsd: string, amountCents: number, hasPaymentMethod: boolean }} autoTopup
 * @property {{ brand: string, last4: string } | null} defaultCard
 * @property {{ planId: string | null, status: string, monthlyCreditMicros: string, monthlyCreditUsd: string, currentPeriodEnd: string | null, cancelAtPeriodEnd: boolean } | null} subscription
 * @property {{ minTopupCents: number, maxTopupCents: number, newAccountCap: { capCents: number, remainingCents: number, endsAt: string, blocked: boolean, liftsAt: string | null } | null }} limits
 */

/**
 * One top-up bonus tier: a paid top-up of at least `minCents` earns `bonusCents` of promotional credit.
 * @typedef {object} TopupBonusTier
 * @property {number} minCents
 * @property {number} bonusCents
 */

/**
 * Top-up bonus offer (`GET /billing/topup-bonus`). Promotional credit is used for servers like any credit but is never
 * refunded or transferred.
 * @typedef {object} TopupBonus
 * @property {boolean} firstPayment true while the next top-up of at least `firstPaymentMinCents` would be the organization's first
 * @property {number} firstPaymentExtraCents fixed extra on that first top-up (0 = none)
 * @property {number} firstPaymentMinCents
 * @property {TopupBonusTier[]} tiers
 */

/**
 * A started top-up (`POST /topups`). `bonus` is present only while the top-up bonus is offered; it is granted as
 * promotional credit when the payment completes. `amountCents` is what is charged.
 * @typedef {object} TopupStarted
 * @property {number} amountCents
 * @property {string} checkoutUrl
 * @property {{ bonusCents: number, firstExtraCents: number, totalCents: number, firstPayment: boolean }} [bonus]
 */

/**
 * @typedef {object} Server
 * @property {string} id
 * @property {string | null} deploymentId
 * @property {string} planId
 * @property {string | null} templateId
 * @property {string} label
 * @property {string[]} tags your own tags (up to 10)
 * @property {string | null} [note] your free-text note (plain text, up to 2,000 characters); never sent to the host
 * @property {ServerStatus} status
 * @property {"on_demand" | "interruptible"} pricing
 * @property {string | null} statusMessage
 * @property {string} gpuModel
 * @property {number} gpuCount
 * @property {number} vramGb
 * @property {number} vcpus
 * @property {number} ramGb
 * @property {number} diskGb
 * @property {string | null} region English country name ("South Korea"), "Unknown region" when unreadable
 * @property {string | null} [regionCode] ISO 3166-1 alpha-2 country code of `region`
 * @property {Continent | null} [continent] continent of `regionCode`
 * @property {"ssh" | "jupyter" | "app"} launchMode
 * @property {string} hourlyPriceMicros
 * @property {string} hourlyPriceUsd
 * @property {string} storageHourlyMicros
 * @property {string} storageHourlyUsd
 * @property {string} [transferPriceMicrosPerGb] transfer price per GB locked on the request and the server; 20000 ($0.02) unless the configuration showed another price
 * @property {string} [transferPriceUsdPerGb]
 * @property {string | null} startedAt
 * @property {string | null} stoppedAt
 * @property {string | null} destroyedAt
 * @property {string} createdAt
 * @property {Record<string, any> | null} connection only while the server is running
 * @property {{ n: number, of: number } | null} [launchAttempt] while a failed machine is being replaced: attempt `n` of `of`
 * @property {ServerHardware | null} [hardware] hardware facts of the machine, when known
 * @property {string | null} [reservedUntil] end of a running reserved term
 * @property {true} [autoExtend] present only while "move me automatically" is on
 * @property {true} [keepOnStartError] present only while "never close this server automatically on start errors" is on
 * @property {RequestedSettings | null} [requested] `servers.get` only: what the server was requested with
 * @property {string | null} [maxHourlyPriceMicros] interruptible: the most charged per hour of compute; null on demand
 * @property {string | null} [maxHourlyPriceUsd]
 * @property {string | null} [interruptedAt]
 * @property {ServerStatusReason | null} [statusReason] machine-readable reason (see `ServerStatusReason`)
 * @property {"gpu_unsupported" | "out_of_memory" | "model_auth" | "model_not_found" | "port_in_use" | "exec_format" | null} [startError] with `statusReason: start_crashed`: what stopped the app while starting
 * @property {"gpu_unsupported" | "out_of_memory" | "model_auth" | "model_not_found" | "port_in_use" | "exec_format" | null} [startWarning] while running: a fatal start error the app printed, server kept running
 * @property {{ stage: "downloading_image" | "unpacking_image" | "finishing_setup", minutes?: number, elapsedMinutes?: number, percent: number | null, message: string } | null} [startProgress] progress of the current start step
 * @property {"finishing" | "unconfirmed" | null} [setupState] while running: `finishing` until the app is usable
 * @property {string | null} [availableUntil] when the machine's rental period ends
 * @property {MetricSample | null} [metrics] `servers.get` only: latest utilisation reading
 */

/**
 * What a server request was made with (variable names only, never a value).
 * @typedef {object} RequestedSettings
 * @property {string} planId
 * @property {string} templateId
 * @property {number} diskGb
 * @property {"on_demand" | "interruptible"} pricing
 * @property {string[]} fallbackPlanIds
 * @property {Record<string, any> | null} constraints hardware requirements (the request's merged with the template's)
 * @property {boolean} allowSelfStop
 * @property {boolean} webTerminal
 * @property {string[]} sshKeyIds
 * @property {string[]} envKeys names of the variables and secret values sent
 * @property {string | null} volumeId
 * @property {string | null} volumeMountPath
 * @property {Record<string, any> | null} automation rules kept until the server exists, then null
 */

/**
 * @typedef {object} ServerHardware
 * @property {string | null} cpuName CPU model in our format ("Xeon E5-2630 v4")
 * @property {number | null} cudaMax
 * @property {number | null} diskBwMBs disk speed in MB/s, rounded (approximate)
 * @property {null} diskName deprecated: always null
 * @property {string | null} driverVersion
 * @property {number | null} gpuMemBwGBs
 * @property {"datacenter" | "independent" | null} hosting
 * @property {number | null} netDownMbps download speed in Mbps, rounded (approximate)
 * @property {number | null} netUpMbps upload speed in Mbps, rounded (approximate)
 * @property {"na" | "eu" | "ap" | "other" | null} regionGroup
 */

/**
 * @typedef {"africa" | "antarctica" | "asia" | "europe" | "north_america" | "oceania" | "south_america"} Continent
 */

/**
 * An in-stock plan offered instead of one that could not launch (`deployment.alternatives`, or `error.alternatives` /
 * `ApiError.alternatives` on a 409 `plan_unavailable`). Start a new request with its `planId`.
 * @typedef {object} Alternative
 * @property {string} planId
 * @property {string} name
 * @property {string} hourlyPriceMicros compute price per hour now
 * @property {boolean} withinAgreed the price, with storage, is within what the original request agreed to
 * @property {string} [hourlyPriceUsd]
 */

/**
 * @typedef {object} Deployment
 * @property {string} id
 * @property {string} planId
 * @property {string} templateId
 * @property {string} label
 * @property {string[]} tags
 * @property {number} diskGb
 * @property {string[]} sshKeyIds
 * @property {string[]} envKeys
 * @property {DeploymentStatus} status
 * @property {string | null} reason
 * @property {string} hourlyPriceMicros
 * @property {string} hourlyPriceUsd
 * @property {"on_demand" | "interruptible"} pricing
 * @property {string[]} [fallbackPlanIds] plans also accepted, tried in order
 * @property {Alternative[]} [alternatives] a failed request only: in-stock plans like it, cheapest first
 * @property {boolean} [allowSelfStop]
 * @property {string | null} instanceId same value as `serverId`
 * @property {string | null} [serverId] the server this request became (`servers.get`); null until `active`
 * @property {RequestedSettings} [requested] what the request was made with
 * @property {string | null} decidedAt
 * @property {string} createdAt
 * @property {"gpu_unsupported" | "out_of_memory" | "model_auth" | "model_not_found" | "port_in_use" | "exec_format"} [startError] with `reason: start_crashed` only
 * @property {string} [statusMessage] with `reason: start_crashed` only
 * @property {string} [chargedMicros] with `reason: start_crashed` only
 * @property {string} [chargedUsd]
 * @property {number | null} [chargedSeconds]
 * @property {string} [refundedMicros]
 * @property {string} [refundedUsd]
 * @property {string} [storageHourlyMicros] locked storage price per hour
 * @property {string} [storageHourlyUsd]
 */

/**
 * @typedef {object} Plan
 * @property {string} id
 * @property {string} slug
 * @property {string} name
 * @property {string} gpuModel
 * @property {number} gpuCount
 * @property {number} vramGb
 * @property {number} vcpus
 * @property {number} ramGb
 * @property {number} diskGb smallest disk you can request
 * @property {string} hourlyPriceMicros
 * @property {string} hourlyPriceUsd
 * @property {string} storageHourlyMicrosPerGb
 * @property {string} storageHourlyUsdPerGb
 * @property {string} [transferPriceMicrosPerGb] price per GB of data transfer beyond the included amount for this configuration; 20000 ($0.02) unless it shows another price
 * @property {string} [transferPriceUsdPerGb]
 * @property {Availability} availability
 * @property {[number, number, string, number][]} [variants] `[region, hosting, hourlyPriceMicros, machines]` options: region 0 North America, 1 Europe, 2 Asia-Pacific, 3 anywhere else; hosting 1 commercial data centre, 0 independent host
 * @property {number[] | null} [fx] what the plan's machines can offer (see the API reference for `Plan.fx`)
 * @property {number | null} [performanceIndex] Apidly performance index: one GPU of the reference model = 100
 * @property {number | null} [perf] deprecated name of `performanceIndex` (same value)
 * @property {number | null} [endsSoon] machines whose rental period ends within 30 days
 * @property {string | null} [earliestEndAt]
 * @property {string | null} [interruptibleHourlyPriceMicros]
 * @property {string | null} [monthlyPriceMicros]
 * @property {string | null} [monthlyPriceUsd]
 * @property {"standard" | "performance" | "enterprise"} [tier]
 * @property {boolean} [featured]
 * @property {number} [sort]
 * @property {string | null} [priceSyncedAt]
 * @property {string | null} [interruptibleHourlyPriceUsd]
 */

/**
 * Hardware a template needs. Plans that miss it are refused at launch and left out of the console's plan list.
 * @typedef {object} TemplateConstraints
 * @property {number} [minGpuCount]
 * @property {number} [minRamGb]
 * @property {number} [minDiskGb]
 * @property {number} [minDownMbps]
 * @property {number} [minCpuCores]
 * @property {number} [minCudaMajor]
 * @property {"datacenter" | "independent"} [hosting]
 * @property {"high"} [reliability]
 */

/**
 * @typedef {object} Template
 * @property {string} id
 * @property {string} slug
 * @property {string} name
 * @property {string} summary
 * @property {string} category
 * @property {string} image
 * @property {string | null} tag
 * @property {"ssh" | "jupyter" | "app"} launchMode
 * @property {Record<string, string>} env
 * @property {Record<string, any>[]} ports
 * @property {number} defaultDiskGb
 * @property {number} minVramGb
 * @property {number | null} [recommendedVramGb]
 * @property {TemplateConstraints} [constraints] stored hardware needs; `{}` = none
 * @property {boolean} [latestCudaTag]
 * @property {boolean} custom
 * @property {string | null} [args] container arguments (own templates)
 * @property {string} [description]
 * @property {string[]} [secretEnvKeys] names of secret variables
 * @property {string | null} [registryId]
 * @property {number | null} [firstBootMinutes]
 * @property {number} [revision]
 * @property {string | null} [startScript] script run after each start; own templates only
 * @property {string | null} [onStart] deprecated name of `startScript` (same value), answered until 2027-05-31
 * @property {number | null} [appPort]
 * @property {{ api: "http" | "openai" | "tgi", healthPath: string, port: number } | null} [inference]
 * @property {number} [sort]
 * @property {string} [createdAt]
 */

/**
 * @typedef {object} TemplateShare
 * @property {string} id
 * @property {string} templateId
 * @property {string} token 128 random bits as hex; the public page is /t/{token}
 * @property {string | null} [displayName]
 * @property {boolean} [includeStartScript]
 * @property {string | null} [expiresAt]
 * @property {"active" | "revoked" | "disabled" | "expired"} status
 * @property {number} [viewCount]
 * @property {number} [importCount]
 * @property {string} [createdAt]
 */

/**
 * The portable template file of `templates.export` (no secret values, no registry login).
 * @typedef {object} PortableTemplate
 * @property {"apidly-template"} format
 * @property {1} version
 * @property {{ name: string, summary?: string, description?: string, image: string, tag?: string, launchMode: "ssh" | "jupyter" | "app", env: Record<string, string>, secretEnvNames: string[], ports: { port: number, protocol: "tcp" | "udp", label?: string }[], appPort?: number | null, inference?: Record<string, any> | null, startScript?: string, onStart?: string, args?: string, defaultDiskGb?: number, minVramGb?: number }} template
 */

/**
 * @typedef {object} SshKey
 * @property {string} id
 * @property {string} name
 * @property {string} fingerprint
 * @property {string} publicKey
 * @property {string} createdAt
 */

/**
 * @typedef {object} LedgerEntry
 * @property {string} id
 * @property {LedgerType} type
 * @property {string} amountMicros signed; negative for charges
 * @property {string} amountUsd
 * @property {string} balanceAfterMicros
 * @property {string} balanceAfterUsd
 * @property {string | null} description
 * @property {string | null} instanceId
 * @property {string} createdAt
 */

/**
 * @typedef {object} Invoice
 * @property {string} id
 * @property {"topup" | "subscription" | "statement"} kind
 * @property {string | null} number
 * @property {number} amountCents
 * @property {string} currency
 * @property {"paid" | "open" | "void" | "refunded"} status
 * @property {string | null} hostedUrl
 * @property {string | null} pdfUrl
 * @property {string} createdAt
 * @property {string | null} [periodStart]
 * @property {string | null} [periodEnd]
 */

/**
 * @typedef {object} Member
 * @property {string} userId
 * @property {string} name
 * @property {string | null} email  Null when the owner turned off "Members can see each other's email addresses" and the key lacks `team.manage` (every `read` or `servers` key); your own address is never hidden
 * @property {Role} role
 * @property {string | null} roleId  Id of the custom role, null for a built-in role
 * @property {string} roleName  `owner`, `admin`, `member` or the custom role's name
 * @property {string[]} permissions
 * @property {string} joinedAt
 * @property {{ monthlyLimitMicros: string | null, monthlyLimitUsd: string | null, monthToDateMicros: string, monthToDateUsd: string }} [spendingLimit]  Only while spending limits are available and the caller has `billing.view`
 */

/**
 * @typedef {object} TeamRole
 * @property {string} id  `owner`, `admin`, `member` or the custom role id
 * @property {string} name
 * @property {string} description
 * @property {boolean} builtin
 * @property {string[]} permissions
 * @property {number} memberCount
 */

/**
 * @typedef {object} GpuModel
 * @property {string} gpuModel
 * @property {number} vramGb
 * @property {string} fromHourlyPriceMicros
 * @property {string} fromHourlyPriceUsd
 * @property {Availability} availability
 * @property {number[]} gpuCounts
 * @property {number} plans
 */

/**
 * @typedef {object} GpuBenchmarkMetric
 * @property {string} id one of fp16, fp32, resnet, transformer, vram
 * @property {string} benchmark
 * @property {string} metric
 * @property {string} unit
 * @property {number} median median over the runs
 * @property {number} runs launches behind the median
 * @property {number[]} samples each run's value, ascending
 * @property {number | null} perDollar median per US dollar of the cheapest plan's hourly price, null when unpriced
 */

/**
 * @typedef {object} GpuBenchmark
 * @property {string} gpuModel
 * @property {number} gpuCount
 * @property {number} runs
 * @property {string} measuredAt
 * @property {string} source always "measured"
 * @property {GpuBenchmarkMetric[]} metrics
 */

/**
 * @typedef {object} ServerEvent
 * @property {string} id
 * @property {string} type
 * @property {string | null} message
 * @property {"user" | "admin" | "system"} actorType
 * @property {string} createdAt
 * @property {string | null} [code] stable code of the event, or null
 * @property {Record<string, string | number> | null} [params] values the code refers to
 * @property {string | null} [reason] reason code, e.g. `balance` or `rental_ended`
 * @property {string | null} [keyName] SSH key named by a key event
 */

/**
 * @typedef {object} UsageRow
 * @property {string} key
 * @property {string | null} label
 * @property {boolean} destroyed
 * @property {string} computeMicros
 * @property {string} storageMicros
 * @property {string} totalMicros
 * @property {string} totalUsd
 * @property {string} [transferMicros] data transfer above the included amount (kind `transfer`; 0 when nothing was charged)
 * @property {string} [transferUsd] the same in US dollars
 * @property {number|null} [transferTenths] tenths of a GB behind the transfer charge (10 = 1 GB)
 * @property {string[]} [tags]
 * @property {string} [computeUsd]
 * @property {number} [computeSeconds]
 * @property {string} [storageUsd]
 * @property {number} [storageSeconds]
 * @property {string} [volumeMicros]
 * @property {string} [volumeUsd]
 * @property {number} [volumeSeconds]
 * @property {boolean} [isVolume]
 */

/**
 * One webhook event type. `webhooks.list` returns the current list in `events`; a newer API may send more.
 * @typedef {"server.requested" | "server.approved" | "server.rejected" | "server.provisioning" | "server.running" | "server.stopped" | "server.interrupted" | "server.failed" | "server.destroyed" | "server.resumed" | "server.offline" | "server.back_online" | "server.disk_low" | "server.gpu_idle" | "server.rental_ending" | "server.rental_ended" | "plan.available" | "endpoint.created" | "endpoint.paused" | "endpoint.resumed" | "endpoint.stopped" | "endpoint.deleted" | "endpoint.scaled" | "endpoint.job.completed" | "payment.failed" | "balance.low" | "balance.exhausted" | "balance.topped_up" | "invoice.created" | "budget.threshold" | "alert.triggered" | "member.invited" | "member.joined" | "member.removed" | "api_key.created" | "api_key.revoked" | "api_key.rotated" | "api_key.updated" | "transfer.completed" | "transfer.failed" | "transfer.unverified" | "volume.created" | "volume.deleted" | "server.contract_expiring" | "server.contract_expired"} WebhookEventType
 */

/**
 * @typedef {object} Webhook
 * @property {string} id
 * @property {string} url
 * @property {"json" | "slack" | "discord" | "teams"} [format] `json`: signed envelope; a chat app: short message, no signature
 * @property {string} description
 * @property {WebhookEventType[]} events
 * @property {boolean} active
 * @property {string | null} [disabledReason]
 * @property {string} [secretHint] last characters of the signing secret
 * @property {number} [consecutiveFailures]
 * @property {string | null} [lastDeliveryAt]
 * @property {string | null} [lastSuccessAt]
 * @property {string} [createdAt]
 * @property {string} [secret] signing secret: only in the response that creates the endpoint
 */

/**
 * @typedef {object} WebhookDelivery
 * @property {string} id
 * @property {string} eventId
 * @property {string} type
 * @property {string} status
 * @property {number} attempts
 * @property {number | null} responseCode
 * @property {number | null} durationMs
 * @property {string} createdAt
 * @property {string} [endpointId]
 * @property {boolean} [isTest]
 * @property {string | null} [responseSnippet] first 500 characters of the response
 * @property {string | null} [lastAttemptAt]
 * @property {string | null} [nextAttemptAt]
 */

/**
 * @typedef {object} Group
 * @property {string} id
 * @property {string} name
 * @property {string} [planId]
 * @property {string} [templateId]
 * @property {number} [diskGb]
 * @property {string[]} [sshKeyIds]
 * @property {string[]} [envKeys] names of the group's variables; values are never returned
 * @property {string | null} [maxHourlyPriceMicros] highest compute price per hour a server may launch at; null for no limit
 * @property {string | null} [maxHourlyPriceUsd]
 * @property {number} desiredCount
 * @property {number | null} [minCount]
 * @property {number | null} [maxCount]
 * @property {"stop" | "destroy"} [scaleDown]
 * @property {Record<string, any> | null} [schedule]
 * @property {"active" | "paused"} [status]
 * @property {string | null} [pausedReason]
 * @property {string | null} [pausedAt]
 * @property {string} [createdAt]
 */

/** @typedef {{ nextCursor: string | null }} Paged */

/**
 * Filters and sort of `plans.list`; they run on the server.
 * @typedef {object} PlanListParamsExtra
 * @property {string} [gpu] text in the GPU model or plan name
 * @property {number} [minVramGb] memory of each GPU
 * @property {number} [minRamGb]
 * @property {number} [minVcpus]
 * @property {"na" | "eu" | "ap" | "other"} [region]
 * @property {"datacenter" | "independent" | "any"} [hosting]
 * @property {string | number} [maxPriceUsd] most per hour, for the cheapest option matching region and hosting
 * @property {number} [minPerfIndex] least Apidly performance index (reference GPU = 100)
 * @property {number} [minPerfScore] deprecated name of `minPerfIndex` (same scale)
 * @property {"available" | "limited" | "unavailable"} [availability]
 * @property {"recommended" | "price" | "perf" | "perf_per_dollar" | "vram"} [sort]
 * @property {number} [maxVramGb] most memory of each GPU
 * @property {number} [minGpus] least GPUs per server
 * @property {number} [maxGpus] most GPUs per server
 * @property {number} [minDiskGb] least disk the plan comes with
 * @property {string} [query] the same filters as one line, e.g. `vram>=24 gpus>=2 price<1.5 sort=perf_per_dollar`
 */
/** @typedef {{ limit?: number, cursor?: string } & PlanListParamsExtra} PlanListParams */

/**
 * @typedef {object} Invitation
 * @property {string} id
 * @property {string} email
 * @property {"owner" | "admin" | "member"} [role]
 * @property {string} roleKey `admin`, `member` or a custom role id
 * @property {string} [roleName]
 * @property {string} expiresAt
 * @property {string} [createdAt]
 * @property {boolean} [expired]
 * @property {boolean} [mailSent]
 * @property {string | null} [customRoleId]
 * @property {string | null} [customRoleName]
 * @property {string | null} [invitedByName] listed invitations only
 * @property {string | null} [invitedByEmail] listed invitations only
 */

/**
 * @typedef {object} MetricSample
 * @property {string} at
 * @property {number | null} [cpuUtilPct]
 * @property {number | null} [ramUsedMb]
 * @property {number | null} [ramTotalMb]
 * @property {number | null} [gpuUtilPct]
 * @property {number | null} [gpuMemUsedMb]
 * @property {number | null} [gpuMemTotalMb]
 * @property {number | null} [gpuTempC]
 * @property {number | null} [diskUsedPct]
 * @property {number | null} [diskTotalGb]
 */

/**
 * @typedef {object} Statement
 * @property {string} month
 * @property {string} from
 * @property {string} to
 * @property {boolean} current
 * @property {string} computeMicros
 * @property {string} storageMicros
 * @property {string} [transferMicros] data transfer above the included amount (kind `transfer`; 0 when nothing was charged)
 * @property {string} [transferUsd] the same in US dollars
 * @property {number|null} [transferTenths] tenths of a GB behind the transfer charge (10 = 1 GB)
 * @property {string} volumeMicros
 * @property {string} totalMicros
 * @property {string} totalUsd
 * @property {string | null} openingBalanceMicros
 * @property {string | null} closingBalanceMicros
 * @property {{ type: string, amountMicros: string, amountUsd: string }[]} credits
 * @property {UsageRow[]} servers
 * @property {{ volumeId: string, name: string, sizeGb: number | null, hours: number, amountMicros: string, amountUsd: string }[]} volumes
 * @property {UsageRow[]} days
 * @property {string} [computeUsd]
 * @property {string} [storageUsd]
 * @property {string} [volumeUsd]
 * @property {string | null} [openingBalanceUsd]
 * @property {string | null} [closingBalanceUsd]
 */
/** @typedef {{ limit?: number, cursor?: string }} PageParams `limit` 1 to 200, default 50. */

/**
 * Per-call options.
 * @typedef {object} RequestOptions
 * @property {AbortSignal} [signal]
 * @property {number} [timeoutMs]
 * @property {string} [idempotencyKey] on create/topup; generated when missing so a retry cannot run twice
 * @property {string} [sessionId] endpoint proxy calls only: sent as `X-Session-Id`, so requests with the same value reach the same worker (sticky session)
 */

/**
 * @typedef {object} CreateServerParams
 * @property {string} planId
 * @property {string} templateId
 * @property {string} label
 * @property {number} diskGb
 * @property {string[]} [sshKeyIds] left out: the organization's default keys (`organization.defaults`); `[]` for none
 * @property {Record<string, string>} [env]
 * @property {string} [volumeId]
 * @property {string} [volumeMountPath]
 * @property {Record<string, unknown>} [constraints]
 * @property {"on_demand" | "interruptible"} [pricing]
 * @property {string[]} [tags] up to 10 tags, each `[a-z0-9][a-z0-9-_.:]{0,31}`
 * @property {string[]} [fallbackPlanIds] up to 2 plan ids to try, in order, when the main plan has no machine
 * @property {boolean} [allowSelfStop] let the server stop itself with its per-server token
 * @property {boolean} [webTerminal] reserve one extra port and run a browser terminal on the server (only while the platform offers it; read the address and password with `servers.terminal`)
 * @property {string[]} [variableSetIds] saved variable sets to attach (ids or names, up to 5; `variableSets`); a later set wins, a variable in `env` wins over every set
 * @property {{ maxRuntimeHours?: number | null, idle?: { thresholdPct: number, minutes: number } | null, destroyAt?: string | null, stopAt?: string | null, spendCapCents?: number | null, schedule?: Record<string, any> | null }} [automation] automation rules kept with the request (also while our team reviews it) and applied once the server exists; the answer's `automation.saved` says whether they were stored
 */

/**
 * @typedef {object} ServerQuote what `servers.estimate` answers: the price a request would lock, nothing created
 * @property {string} planId
 * @property {string} templateId
 * @property {number} diskGb
 * @property {"on_demand" | "interruptible"} pricing
 * @property {string} hourlyPriceUsd compute per running hour (also `hourlyPriceMicros`)
 * @property {string} storageHourlyUsd disk per hour, while the server exists (also `storageHourlyMicros`)
 * @property {string} [transferPriceMicrosPerGb] transfer price per GB the request would lock; 20000 ($0.02) unless the configuration shows another price
 * @property {string} [transferPriceUsdPerGb]
 * @property {string} totalHourlyUsd compute plus disk per running hour (also `totalHourlyMicros`)
 * @property {string | null} consentHourlyUsd highest hourly total over the plan and its fallback plans; null without them
 * @property {string} balanceUsd prepaid balance now
 * @property {string} requiredBalanceUsd balance a launch needs (what runs per hour plus this server, at least $1)
 * @property {{ code: string, message: string }[]} blockers why a real request would be refused today; empty when it would pass
 * @property {string} hourlyPriceMicros
 * @property {string} storageHourlyMicros
 * @property {string} totalHourlyMicros
 * @property {string | null} consentHourlyMicros
 * @property {string} balanceMicros
 * @property {string} requiredBalanceMicros
 */

/**
 * @typedef {object} EndpointRollout rolling update of an endpoint's workers
 * @property {"rolling" | "paused" | "cancelled" | "done"} state
 * @property {string} startedAt
 * @property {string | null} finishedAt
 * @property {number} total workers on the old setup when it began
 * @property {number} replaced old workers released so far
 * @property {"launch_failed" | "unhealthy" | "spend_cap" | null} reasonCode why it paused or waits
 * @property {string | null} reason
 * @property {boolean} canRollBack
 * @property {boolean} automatic this update is an automatic rollback (`autoRollback`); it never rolls back again by itself
 */

/**
 * @typedef {object} EndpointPlanPerf throughput learned from worker reports (read-only)
 * @property {number} perf average benchmark score, higher is faster
 * @property {number} samples
 * @property {string} at
 */

/**
 * @typedef {object} EndpointInfo
 * @property {string} id
 * @property {string} name
 * @property {string} status
 * @property {EndpointRollout | null} rollout
 * @property {number} rolloutMaxSurge most new workers started above the wanted count while a roll runs (1-5)
 * @property {boolean} autoRollback roll back by itself when a new worker fails its health check during an update (default false; send it on create or update)
 * @property {number | null} rateLimitPerMinute the endpoint's own proxy limit per minute, all keys together (1-1200); null = the platform limit of 1200 (send it on create or update)
 * @property {string | null} monthlySpendCapMicros hard cap per UTC month on the workers' charges; null = none. Left out on create: the platform's default cap for new endpoints, if any (`monthlySpendCapFromDefault` in the create answer); send `monthlySpendCapUsd: null` for no cap
 * @property {string | null} monthlySpendCapUsd
 * @property {boolean} resumeAtNewMonth paused by the monthly cap: resume by itself when a new UTC month starts below the cap (default false: stays paused; send it on create or update)
 * @property {boolean} releaseStoppedAtCap stopped endpoint at the monthly cap: release its stopped workers so their disks stop billing (default false; send it on create or update). `spendCap.afterCap` in `endpoints.get` shows what keeps charging after the cap
 * @property {Record<string, EndpointPlanPerf>} perfByPlan learned throughput per GPU plan id
 * @property {EndpointModelCache | null} [modelCache] model cache on each worker's disk, null = none (only while the platform offers it)
 */

/**
 * @typedef {object} EndpointJobInput body of `endpoints.createJob`
 * @property {string} path worker path, e.g. `/generate`
 * @property {"POST" | "PUT" | "GET"} [method]
 * @property {string} [query]
 * @property {unknown} [input] sent as a JSON body
 * @property {string} [bodyBase64] raw bytes instead of `input` (with `contentType`)
 * @property {string} [contentType]
 * @property {boolean} [webhook] send `endpoint.job.completed` when it ends
 * @property {number} [cost] load units, 1-100
 * @property {number} [priority] -10 to 10, default 0: a waiting job with a higher priority goes to a worker first (oldest first within one priority)
 * @property {number} [queueTtlSeconds] longest wait for a worker before it expires, 60-3600 (default 3600)
 * @property {number} [resultTtlSeconds] how long the answer is kept, 60-86400 (default 86400)
 * @property {boolean} [keepRequest] keep the request body after the job ends, so `endpoints.retryJob` can send it again (default false)
 */

/**
 * @typedef {object} EndpointModelCache send `{ enabled: true, sizeGb: 50 }` on create or update, `{ enabled: false }` to
 * remove it. The GB are added to each worker's disk and billed as disk; weights are reused by the same worker on its own
 * machine (warm pool, stopped endpoint, restart), never shared between machines.
 * @property {boolean} enabled
 * @property {number} [sizeGb] 10-1000
 * @property {string} [hfHome] `HF_HOME` the workers get
 * @property {string} [path] `MODEL_CACHE_DIR` the workers get
 * @property {"same_worker"} [reuse]
 * @property {string} [hourlyPriceMicros] `endpoints.get` only: the cache's share of one worker's hourly price
 * @property {string} [hourlyPriceUsd]
 */

/**
 * @typedef {object} EndpointGroup
 * @property {string | null} id null for the implicit group of an endpoint without groups
 * @property {boolean} implicit
 * @property {string} name
 * @property {number} position
 * @property {number} minWorkers
 * @property {number} maxWorkers
 * @property {string | null} maxPriceMicros
 * @property {number} activeWorkers
 * @property {number} readyWorkers
 * @property {{ planId: string, name: string, gpuModel: string | null, gpuCount: number | null, hourlyPriceMicros: string | null, learnedPerf: EndpointPlanPerf | null }[]} plans in the order they are tried
 * @property {string | null} [maxPriceUsd]
 */

/**
 * @typedef {object} EndpointGroupInput
 * @property {string} name
 * @property {string[]} planIds GPU plans in the order to try (1 to 3; a plan belongs to one group only)
 * @property {number} [minWorkers]
 * @property {number} maxWorkers
 * @property {number | null} [maxPriceUsd] plans whose worker (compute plus disk) costs more per hour are skipped
 */

/**
 * @typedef {object} ClientOptions
 * @property {string} [apiKey] default: the APIDLY_API_KEY environment variable
 * @property {string} [baseUrl] default: DEFAULT_BASE_URL; APIDLY_API_URL is used when set
 * @property {typeof fetch} [fetch]
 * @property {number} [maxRetries] retries for GET and idempotent calls on 429, 502, 503, 504 and network errors; default 2
 * @property {number} [timeoutMs] default 60000
 * @property {(ms: number) => Promise<void>} [sleep]
 */

export {};

/**
 * The organization's launch defaults (`organization.defaults`). `null` = not chosen.
 * @typedef {object} OrgDefaults
 * @property {string[] | null} sshKeyIds keys installed when a launch names none
 * @property {number | null} autoStopHours automatic stop added when a launch sends no `automation` (0 = none)
 * @property {"na" | "eu" | "ap" | "other" | null} region preferred region (soft: orders suggestions only)
 */

/**
 * A sub-account (`children.*`): an organization under this one with its own members, servers, keys and wallet.
 * @typedef {object} SubAccount
 * @property {string} id
 * @property {string} name
 * @property {string} slug
 * @property {"active" | "paused" | "suspended" | "closed"} status `paused` = paused by this organization
 * @property {string} createdAt
 * @property {string} balanceMicros
 * @property {string} balanceUsd
 * @property {string} monthSpendMicros usage charged this UTC month
 * @property {string} monthSpendUsd
 * @property {string | null} spendLimitMicros monthly limit; null = none
 * @property {string | null} spendLimitUsd
 * @property {number} members
 * @property {number} servers
 */

/**
 * Paid credit moved between an organization and one of its sub-accounts (`creditTransfers.*`).
 * @typedef {object} CreditTransfer
 * @property {string} id
 * @property {"to_child" | "to_parent"} direction
 * @property {string} parentId
 * @property {string} parentName
 * @property {string} childId
 * @property {string} childName
 * @property {string} amountMicros
 * @property {string} amountUsd
 * @property {string} note
 * @property {string} createdAt
 */

/**
 * @typedef {object} Error
 * @property {{ code: string, message: string, fields?: ({ path: string, message: string })[], requestId: string, docsUrl?: string, alternatives?: Alternative[] }} error
 */

/**
 * @typedef {object} Referrals
 * @property {boolean} enabled Always true in an answer: while the referral programme is switched off this operation answers 404.
 * @property {string | null} code Your organization's referral code. Link: /r/{code}. Null for a sub-account, which cannot refer.
 * @property {boolean} [codeActive]
 * @property {number} signups
 * @property {number} qualified
 * @property {number} [underReview] Referrals held for staff review.
 * @property {string} [earnedMicros] Referral credit earned so far, in micros: integer millionths of a US dollar, as a string.
 * @property {string} [earnedUsd] The same amount as a decimal USD string with six places.
 * @property {string} [pendingMicros] Credit accrued but not yet settled, in micros: integer millionths of a US dollar, as a string.
 * @property {string} [pendingUsd] The same amount as a decimal USD string with six places.
 * @property {{ welcomeCents: number, minTopupCents: number, referrerBps: number, windowDays: number, capCents: number, monthlyCapCents: number, welcomeStacks: boolean } | null} [rules]
 */

/**
 * @typedef {object} Region
 * @property {string} region English country name, as `Server.region` ("Unknown region" when the location could not be read).
 * @property {string | null} regionCode ISO 3166-1 alpha-2 country code, null when unknown.
 * @property {"africa" | "antarctica" | "asia" | "europe" | "north_america" | "oceania" | "south_america" | null} continent Continent of `regionCode`.
 * @property {number} servers
 */

/**
 * @typedef {object} Reservation
 * @property {string} id
 * @property {string} serverId
 * @property {string | null} serverLabel
 * @property {"pending" | "active" | "expired" | "ended_early" | "machine_failed" | "failed"} status `active` during the term; `expired` at its end; `ended_early` when the server was destroyed first (no refund); `machine_failed` when the machine failed (unused part credited); `failed` when the term could not be set up (debit reversed).
 * @property {number} termMonths
 * @property {number} termDays
 * @property {string} startsAt
 * @property {string} endsAt
 * @property {string | null} endedAt
 * @property {string} prepaidMicros Charged for the whole term, in micros: integer millionths of a US dollar, as a string.
 * @property {string} prepaidUsd The same amount as a decimal USD string with six places.
 * @property {string} hourlyPriceMicros On-demand compute price per hour the term replaced, in micros: integer millionths of a US dollar, as a string.
 * @property {string} hourlyPriceUsd The same amount as a decimal USD string with six places.
 * @property {string} reservedHourlyMicros Reserved compute price per hour, in micros: integer millionths of a US dollar, as a string.
 * @property {string} reservedHourlyUsd The same amount as a decimal USD string with six places.
 * @property {string} creditedMicros Credited back after a machine failure, in micros: integer millionths of a US dollar, as a string.
 * @property {string} creditedUsd The same amount as a decimal USD string with six places.
 * @property {number} savingBps Share saved against the on-demand price, basis points.
 * @property {string} createdAt
 */

/**
 * @typedef {object} ReservationTerm
 * @property {number} months 1, 3 or 6.
 * @property {number} termDays
 * @property {string} endsAt
 * @property {string} hourlyPriceMicros Current on-demand compute price per hour, in micros: integer millionths of a US dollar, as a string.
 * @property {string} hourlyPriceUsd The same amount as a decimal USD string with six places.
 * @property {string} reservedHourlyMicros Reserved compute price per hour, in micros: integer millionths of a US dollar, as a string.
 * @property {string} reservedHourlyUsd The same amount as a decimal USD string with six places.
 * @property {string} totalMicros Charged from the balance now, once, in micros: integer millionths of a US dollar, as a string.
 * @property {string} totalUsd The same amount as a decimal USD string with six places.
 * @property {string} savingMicros Saved against the same hours at the on-demand price, in micros: integer millionths of a US dollar, as a string.
 * @property {string} savingUsd The same amount as a decimal USD string with six places.
 * @property {number} discountBps Share saved, basis points.
 * @property {boolean} beyondAvailability True when the term ends after the machine's rental period (`availableUntil` of the quote): the server stops at that date. Reserving such a term needs `acceptExpiry: true`.
 * @property {boolean} canAfford The balance covers the total and stays above one hour of the other servers' spend.
 */

/**
 * @typedef {object} TopupBonusQuote
 * @property {number} bonusCents Tier bonus, in US cents (0 when the amount reaches no tier).
 * @property {number} firstExtraCents Fixed extra because this would be the organization's first paid top-up of at least `firstPaymentMinCents`, in US cents.
 * @property {number} totalCents Promotional credit added when the payment completes: `bonusCents + firstExtraCents`, in US cents.
 * @property {boolean} firstPayment
 */

/**
 * @typedef {object} Endpoint
 * @property {string} id
 * @property {string} name
 * @property {string} [planId]
 * @property {string} [templateId]
 * @property {number} [diskGb]
 * @property {{ enabled: true, sizeGb: number, hfHome: string, path: string, reuse: "same_worker", hourlyPriceMicros?: string, hourlyPriceUsd?: string } | null} [modelCache]
 * @property {string[]} [envKeys]
 * @property {Record<string, any> | null} [constraints] Hardware needs passed to every worker request (same keys as a template's `constraints`); null = none.
 * @property {"active" | "paused" | "stopped"} status
 * @property {string | null} [pausedReason] `manual`, `runway`, `failures` or `spend_cap`.
 * @property {string | null} [pausedAt]
 * @property {string | null} [lastRequestAt]
 * @property {string} url Proxy base URL: append the worker path, e.g. `/v1/chat/completions`.
 * @property {number} [httpPort]
 * @property {string} [healthPath]
 * @property {"openai" | "tgi" | "http"} [apiKind]
 * @property {number} [minWorkers]
 * @property {number} [maxWorkers]
 * @property {number} [idleSeconds]
 * @property {number} [targetConcurrency]
 * @property {number} [startupSeconds]
 * @property {string} [coldStartNote]
 * @property {string | null} [maxHourlySpendMicros] Most all workers may cost together per hour; null = no cap, in micros: integer millionths of a US dollar, as a string.
 * @property {string | null} [maxHourlySpendUsd] The same amount as a decimal USD string with six places.
 * @property {string | null} [monthlySpendCapMicros] Hard cap on this UTC month's charges for the endpoint's workers; at the cap the endpoint pauses itself (`pausedReason: spend_cap`). Null = none., in micros: integer millionths of a US dollar, as a string.
 * @property {string | null} [monthlySpendCapUsd] The same amount as a decimal USD string with six places.
 * @property {boolean} [resumeAtNewMonth] Paused by the monthly cap: resume by itself when a new UTC month starts below the cap, with a mail to the owner (default false: stays paused). Other pause reasons are never resumed by this.
 * @property {boolean} [releaseStoppedAtCap] Stopped endpoint at the monthly cap: release its stopped workers so their disks stop billing (default false: they are kept and keep billing). See `spendCap.afterCap`.
 * @property {number} [desiredWorkers]
 * @property {number} [minWarmWorkers] Warm pool floor: stopped workers (disk billed only) kept to start first.
 * @property {number} [warmPercent] Warm pool as a percentage of the most workers ready in the last 24 hours (0-500).
 * @property {number} [desiredWarm]
 * @property {number} [maxQueueSeconds] Longest a request is held waiting for a ready worker before 503 (0-900, default 300). A single request is held for at most 240 seconds whatever this says.
 * @property {number} [targetQueueSeconds] Average wait above which another worker is started.
 * @property {string[]} [fallbackPlanIds]
 * @property {EndpointRollout | null} [rollout]
 * @property {number} [rolloutMaxSurge] Most new workers started above the wanted count while a rolling update runs (1-5, default 1).
 * @property {boolean} [autoRollback] When a worker on the new setup fails its health check during a rolling update, the update rolls back to the earlier setup by itself (event `update_auto_rollback`) instead of pausing. Default false.
 * @property {number | null} [rateLimitPerMinute] The endpoint's own proxy limit per minute, all keys together (1-1200); null = the platform limit of 1200.
 * @property {Record<string, EndpointPlanPerf>} [perfByPlan] Throughput learned from worker reports, per GPU plan id. Read-only; empty until workers report a benchmark score.
 * @property {"sync" | "kit"} [jobMode]
 * @property {number} [jobTimeoutSeconds]
 * @property {string} [openaiBaseUrl] OpenAI-style base URL for the official SDKs (forwards to the worker's /v1/...).
 * @property {string} [createdAt]
 * @property {number} [activeWorkers] `GET /endpoints` only: workers starting or running.
 * @property {number} [readyWorkers] `GET /endpoints` only: workers passing the health check.
 */

/**
 * @typedef {object} EndpointWorker
 * @property {string} id
 * @property {"deployment" | "instance"} kind
 * @property {string} label
 * @property {string} status
 * @property {boolean} ready
 * @property {number} inFlight Requests in progress
 * @property {number} requests Requests served
 * @property {string | null} lastProbeAt
 * @property {string | null} readyAt
 * @property {{ stage: "downloading_image" | "unpacking_image" | "finishing_setup", minutes?: number, elapsedMinutes?: number, percent: number | null, message: string } | null} startProgress
 * @property {boolean} warm Stopped worker kept in the warm pool (disk billed only).
 * @property {boolean} outdated Launched on an older setup than the endpoint's current one; a rolling update replaces it.
 * @property {boolean} draining Being retired by a rolling update: no new requests, destroyed when idle.
 * @property {string | null} planId
 * @property {number | null} perf
 * @property {string} hourlyPriceMicros Compute plus disk per hour, in micros: integer millionths of a US dollar, as a string.
 * @property {string} hourlyPriceUsd The same amount as a decimal USD string with six places.
 * @property {string | null} startedAt
 * @property {string} createdAt
 * @property {string | null} directUrl Direct address of a ready worker, when offered
 */

/**
 * @typedef {object} EndpointModelChoice
 * @property {{ id: string, kind: string, parametersB: number | null, gated: boolean, license: { name: string, url: string } | null, page: string }} model
 * @property {{ id: string, slug: string, name: string }} template
 * @property {{ id: string, slug: string, name: string, gpuModel: string, gpuCount: number, vramGb: number }} plan
 * @property {string} name Endpoint name
 * @property {number} diskGb Disk of each worker, GB (the model's download, the image and room to spare)
 * @property {number} gpuMemoryGb GPU memory the model needs: an estimate from its weights, the context and a margin
 * @property {number} readyMinutes Estimated minutes from a cold start to the first answer
 * @property {"ok" | "unverified"} compat `unverified`: the model's architecture is not on the worker's tested list, so it may not load
 * @property {number} minWorkers 0: scale to zero, nothing billed once idle workers are released
 * @property {number} maxWorkers
 * @property {number} startupSeconds How long a new worker may take to pass its health check
 * @property {Record<string, string>} env Variables the workers get. A gated model's token is a `secret:NAME` reference, never a value.
 * @property {string | null} tokenSecret The stored secret used as the Hub access token
 * @property {{ sizeGb: number | null, suggestedSizeGb: number | null, storageHourlyMicrosPerGb?: string, storageHourlyUsdPerGb?: string, hourlyPriceMicros?: string, hourlyPriceUsd?: string }} [modelCache]
 * @property {string} workerHourlyMicros One worker per hour while it runs (compute and disk, model cache included), in micros: integer millionths of a US dollar, as a string.
 * @property {string} workerHourlyUsd The same amount as a decimal USD string with six places.
 * @property {string} minHourlyMicros Per hour with no traffic (minWorkers workers), in micros: integer millionths of a US dollar, as a string.
 * @property {string} minHourlyUsd The same amount as a decimal USD string with six places.
 * @property {string} maxHourlyMicros Per hour at most (maxWorkers workers), in micros: integer millionths of a US dollar, as a string.
 * @property {string} maxHourlyUsd The same amount as a decimal USD string with six places.
 */

/**
 * @typedef {object} EndpointCreated
 * @property {Endpoint} endpoint
 * @property {boolean} monthlySpendCapFromDefault True when the request left out `monthlySpendCapUsd` and the endpoint got the platform's default monthly cap for new endpoints (shown in `endpoint.monthlySpendCapMicros`). Send `null` for no cap.
 * @property {EndpointModelChoice} [fromModel]
 */

/**
 * @typedef {object} EndpointJob
 * @property {string} id
 * @property {string} [endpointId]
 * @property {"queued" | "running" | "succeeded" | "failed" | "cancelled" | "expired"} status
 * @property {"sync" | "kit"} [mode]
 * @property {string} [method]
 * @property {string} path
 * @property {number} [requestBytes]
 * @property {number} [cost]
 * @property {number} [priority] Dispatch order within the endpoint (-10 to 10, default 0): higher first, oldest first within one priority.
 * @property {number} [queueTtlSeconds] Longest the job waits for a worker before it expires (60-3600, default 3600).
 * @property {number} [resultTtlSeconds] How long the finished job and its answer are kept (60-86400, default 86400).
 * @property {number} [timeoutSeconds]
 * @property {boolean} [webhook]
 * @property {boolean} [keepRequest] The request body is kept after the job ends (until the job is removed), so it can be retried.
 * @property {string | null} [retryOf] The job this one retries (`POST .../retry`), or null.
 * @property {boolean} [retryable] The job failed, was cancelled or expired and its request is still stored: `POST .../retry` sends it again.
 * @property {number} [attempts]
 * @property {string | null} [errorCode] `timeout`, `lost`, `no_worker`, `worker_lost`, `worker_stopped`, `result_too_large`, `dispatch_rejected`, `kit_missing`, `purged` (cancelled by `POST .../jobs/purge`), ...
 * @property {number | null} [resultStatus] HTTP status of the worker's answer.
 * @property {number | null} [resultBytes]
 * @property {any} [progress] Worker kit jobs only: the last value the handler reported with `req.progress(...)` (any JSON, at most 1000 bytes), or null.
 * @property {string} [createdAt]
 * @property {string | null} [startedAt]
 * @property {string | null} [finishedAt]
 * @property {string} [expiresAt]
 */

/**
 * @typedef {object} Volume
 * @property {string} id
 * @property {string} name
 * @property {number} sizeGb
 * @property {string} status `available`, `in_use`, ...
 * @property {string | null} [instanceId] The server it is mounted on.
 * @property {string} [region] Country of the machine the volume lives on: English country name, as `Server.region` ("Unknown region" when it could not be read).
 * @property {string | null} [regionCode] ISO 3166-1 alpha-2 country code, null when unknown.
 * @property {string | null} [planId] The GPU plan the volume was created for (it lives on a machine that offered it). Null for an older volume placed by region only.
 * @property {string} [hourlyPriceMicros] Price per hour, in micros: integer millionths of a US dollar, as a string.
 * @property {string} [hourlyPriceUsd] The same amount as a decimal USD string with six places.
 * @property {string | null} [scheduledDeletionAt]
 * @property {boolean} [attachable]
 * @property {boolean} [legacy]
 * @property {string} [createdAt]
 */

/**
 * @typedef {object} Transfer
 * @property {string} id
 * @property {"copy" | "backup" | "restore" | "import"} kind `import`: a volume filled by `POST /volumes/{id}/import` (`srcPath` is the source without any query string, `dstPath` the volume and folder).
 * @property {"running" | "verifying" | "completed" | "failed" | "cancelled" | "unverified"} status
 * @property {string | null} [srcInstanceId]
 * @property {string | null} [dstInstanceId]
 * @property {string | null} [srcPath]
 * @property {string | null} [dstPath]
 * @property {string | null} [connectionId]
 * @property {boolean} [scheduled]
 * @property {number | null} [percent]
 * @property {"copying" | "checking" | null} [phase] While running: copying, then checking the copy.
 * @property {string | null} [reason] For `unverified`: why the copy could not be confirmed.
 * @property {string | null} [message]
 * @property {string} [createdAt]
 * @property {string | null} [finishedAt]
 */

/**
 * @typedef {object} CloudConnection
 * @property {string} id
 * @property {string} name
 * @property {"s3" | "b2"} kind
 * @property {string | null} [endpoint]
 * @property {string | null} [region]
 * @property {string} bucket
 * @property {string} [keyHint] Last characters of the access key id.
 * @property {string} [status]
 * @property {string} [createdAt]
 */

/**
 * @typedef {object} Registry
 * @property {string} id
 * @property {string} host
 * @property {string} username
 * @property {string} last4 Last four characters of the token; the token is never returned.
 * @property {string} createdAt
 */

/**
 * @typedef {object} ServerSshKey
 * @property {string} id
 * @property {string} name
 * @property {string} fingerprint
 * @property {boolean} attached On the server right now (false too when `live` is false).
 */

/**
 * @typedef {object} ServerSshKeys
 * @property {ServerSshKey[]} keys
 * @property {boolean} live False when the server could not be asked (not running, or the host did not answer); `attached` is then unknown.
 */

/**
 * @typedef {object} GatewayDomain
 * @property {string} id
 * @property {"pending" | "verified" | "active" | "failed"} status `pending`: waiting for the DNS records; `verified`: records found, certificate being issued; `active`: serving.
 * @property {string | null} verifiedAt
 * @property {{ name: string, value: string }} txt
 * @property {{ name: string, value: string }} cname
 */

/**
 * @typedef {object} GatewayRoute
 * @property {string} id
 * @property {number} port Container port.
 * @property {string} host The HTTPS host name.
 * @property {string} url `https://` plus `host`.
 * @property {"public" | "private"} access A private address opens only with a signed link (`POST .../link`) or an API key of the organization.
 * @property {string[] | null} allowedIps
 * @property {boolean} isApp The server's main web app address; it cannot be removed.
 * @property {GatewayDomain[]} domains
 */

/**
 * @typedef {object} GatewayView
 * @property {boolean} enabled False while HTTPS addresses are switched off; the other fields are then empty.
 * @property {string | null} baseDomain
 * @property {boolean} customDomains Customer domains can be attached.
 * @property {GatewayRoute[]} routes
 * @property {number[]} available
 */

/**
 * @typedef {object} TransferSchedule
 * @property {string} id
 * @property {string} connectionId
 * @property {string} instanceId
 * @property {string} instancePath
 * @property {string} cloudPath
 * @property {boolean} enabled
 * @property {"hourly" | "daily" | "weekly"} frequency
 * @property {number | null} weekday Weekly only: 0 = Sunday .. 6 = Saturday, UTC.
 * @property {number | null} hourUtc Hour of the day, 0-23, UTC. Null for an hourly backup, or a daily one that runs 24 hours after the last.
 * @property {string | null} endsAt No backup starts after this time.
 * @property {string | null} nextRunAt Expected start of the next backup; null once ended or paused.
 * @property {string | null} lastRunAt
 * @property {string} createdAt
 */

/**
 * @typedef {object} StatementMonth
 * @property {string} month `YYYY-MM`, UTC
 * @property {string} from
 * @property {string} to Exclusive end of the month.
 * @property {boolean} current The month in progress: its figures are not final.
 */

/**
 * @typedef {object} ApiKey
 * @property {string} id
 * @property {string} name
 * @property {string} prefix
 * @property {"read" | "servers" | "full"} scope
 * @property {string | null} [expiresAt]
 * @property {string[]} [allowedCidrs] IP allowlist (CIDR blocks or single addresses, at most 20). Empty: calls are accepted from any address.
 * @property {string[] | null} [permissions]
 * @property {string | null} [endpointId] Set when the key is bound to one serverless endpoint: it can only invoke that endpoint and answers 403 or 404 everywhere else.
 * @property {string | null} [lastUsedAt]
 * @property {string | null} [lastUsedNetwork] Network of the last call, truncated for privacy: the /24 of an IPv4 address (`203.0.113.0/24`) or the /48 of an IPv6 address. Updated at most once a minute, with `lastUsedAt`; never the full address.
 * @property {number} [callCount] Approximate number of calls made with the key. Counted with the once-a-minute `lastUsedAt` update, so the last minute's calls may be missing and a few may be lost; a lower bound, not a bill.
 * @property {string | null} [monthlyLimitMicros] Monthly spending limit of the key; null when none. At the limit, new launches, starts and volume creates with this key answer 403 `key_limit_reached`; servers already running are not stopped and volumes are not deleted, in micros: integer millionths of a US dollar, as a string.
 * @property {string | null} [monthlyLimitUsd] The same amount as a decimal USD string with six places.
 * @property {string} [monthToDateMicros] This UTC month's usage of the servers and endpoints launched with this key and the storage of volumes created with it, in micros: integer millionths of a US dollar, as a string.
 * @property {string} [monthToDateUsd] The same amount as a decimal USD string with six places.
 * @property {string} [createdAt]
 */

/**
 * @typedef {object} ApiKeyCreated
 * @property {string} id
 * @property {string} name
 * @property {string} prefix
 * @property {"read" | "servers" | "full"} scope
 * @property {string | null} [expiresAt]
 * @property {string[]} [allowedCidrs]
 * @property {string[] | null} [permissions]
 * @property {string | null} [endpointId] The endpoint the key is bound to, or null.
 * @property {string | null} [monthlyLimitMicros] Monthly spending limit; null when none, in micros: integer millionths of a US dollar, as a string.
 * @property {string | null} [monthlyLimitUsd] The same amount as a decimal USD string with six places.
 * @property {string} [createdAt]
 * @property {string} key The full key. Shown once, never retrievable again.
 */

/**
 * @typedef {object} Budget
 * @property {string | null} [monthlyBudgetMicros] Monthly budget; null when none, in micros: integer millionths of a US dollar, as a string.
 * @property {string | null} [monthlyBudgetUsd] The same amount as a decimal USD string with six places.
 * @property {number[]} [alertThresholds]
 * @property {boolean} hardStop Servers are stopped when the budget is reached.
 * @property {string | null} [lowBalanceThresholdMicros] Low-balance warning level; null = default, in micros: integer millionths of a US dollar, as a string.
 * @property {string | null} [lowBalanceThresholdUsd] The same amount as a decimal USD string with six places.
 * @property {"none" | "ok" | "warn" | "critical" | "reached"} level
 * @property {string} month UTC month, YYYY-MM.
 * @property {number} percent
 * @property {string} [spentMicros] Spent this month, in micros: integer millionths of a US dollar, as a string.
 * @property {string} [spentUsd] The same amount as a decimal USD string with six places.
 * @property {({ userId: string | null, name: string | null, email: string | null, spentMicros: string, spentUsd: string, servers: number })[] | null} [members] Spend per member; owners only, otherwise null.
 */

/**
 * @typedef {object} BillingDetails
 * @property {string} billingName
 * @property {string} line1
 * @property {string} line2
 * @property {string} city
 * @property {string} state
 * @property {string} postalCode
 * @property {string} country ISO 3166-1 alpha-2.
 * @property {string} taxId
 * @property {string | null} taxIdType
 */

/**
 * @typedef {object} NotificationCategory
 * @property {string} id
 * @property {boolean} [forcedMail]
 * @property {{ value: boolean } | null} [email]
 * @property {{ value: boolean } | null} [inApp]
 * @property {{ value: boolean } | null} [webhook]
 * @property {string[]} [webhookEvents]
 */

/**
 * @typedef {object} ActivityEntry
 * @property {string} id
 * @property {string} at
 * @property {"signIn" | "team" | "keys" | "servers" | "billing" | "settings"} category
 * @property {string} action
 * @property {{ kind: string, label: string }} [actor]
 * @property {string | null} [ip] Masked to the /24 unless the key's creator is the owner.
 * @property {Record<string, any>} [params]
 */

/**
 * @typedef {object} AutomationRules
 * @property {number | null} maxRuntimeHours
 * @property {{ thresholdPct: number, minutes: number } | null} idle
 * @property {string | null} destroyAt
 * @property {string | null} stopAt
 * @property {number | null} spendCapCents
 * @property {Record<string, any> | null} schedule
 * @property {{ kind: string | null, at: string } | null} lastFired
 */

/**
 * @typedef {object} PlanHistory
 * @property {string} planId
 * @property {({ day: string, priceMicros: string, priceUsd: string, availability: "available" | "limited" | "unavailable" } | null)[]} days
 * @property {string | null} [minMicros] Lowest hourly price observed, in micros: integer millionths of a US dollar, as a string.
 * @property {string | null} [minUsd] The same amount as a decimal USD string with six places.
 * @property {string | null} [maxMicros] Highest hourly price observed, in micros: integer millionths of a US dollar, as a string.
 * @property {string | null} [maxUsd] The same amount as a decimal USD string with six places.
 * @property {number} observedDays
 */

/**
 * @typedef {object} Alert
 * @property {string} id
 * @property {"gpu_idle" | "disk_full" | "gpu_memory" | "server_stopped" | "spend_today"} kind
 * @property {string | null} serverId The server it watches; null = every server of the organization
 * @property {"server" | "organization"} scope
 * @property {number | null} thresholdPercent gpu_idle: utilisation under this; disk_full and gpu_memory: at or above this
 * @property {number | null} minutes gpu_idle: how long the GPU stayed under the level
 * @property {string | null} amountMicros spend_today: the amount, in micros: integer millionths of a US dollar, as a string.
 * @property {string | null} amountUsd The same amount as a decimal USD string with six places.
 * @property {boolean} enabled
 * @property {"ok" | "triggered"} state `triggered` while an episode is open (it was notified once); `ok` again after recovery
 * @property {string[]} triggeredServerIds
 * @property {string | null} lastTriggeredAt
 * @property {string} createdAt
 */

/**
 * @typedef {object} Ticket
 * @property {string} id
 * @property {string} subject
 * @property {string} category
 * @property {"open" | "pending" | "closed"} status
 * @property {string} priority
 * @property {string | null} openedBy
 * @property {string} createdAt
 * @property {string} updatedAt
 */

/**
 * @typedef {object} PlanFilterPreset
 * @property {string} id
 * @property {string} name
 * @property {{ core: Record<string, any>, hw: Record<string, any> }} filters
 * @property {string} createdAt
 */

/**
 * @typedef {object} WebhookMoney
 * @property {string} micros Amount, in micros: integer millionths of a US dollar, as a string.
 * @property {string} usd The same amount as a decimal USD string with six places.
 */

/**
 * @typedef {object} WebhookServer
 * @property {string} id
 * @property {string | null} deploymentId
 * @property {string | null} planId
 * @property {string | null} templateId
 * @property {string} label
 * @property {string[]} tags
 * @property {string} status Same values as `Server.status`
 * @property {string | null} statusMessage
 * @property {string | null} statusReason Same values as `Server.statusReason`.
 * @property {string} gpuModel
 * @property {number} gpuCount
 * @property {number} vramGb
 * @property {number} vcpus
 * @property {number} ramGb
 * @property {number} diskGb
 * @property {string | null} region Same as `Server.region`.
 * @property {string | null} regionCode Same as `Server.regionCode`.
 * @property {"africa" | "antarctica" | "asia" | "europe" | "north_america" | "oceania" | "south_america" | null} continent Continent of `regionCode`.
 * @property {string} launchMode
 * @property {WebhookMoney} hourlyPrice
 * @property {WebhookMoney} storageHourlyPrice
 * @property {string | null} startedAt
 * @property {string | null} stoppedAt
 * @property {string | null} destroyedAt
 * @property {string} createdAt
 */

/**
 * @typedef {object} WebhookRequest
 * @property {string} id
 * @property {string | null} planId
 * @property {string | null} templateId
 * @property {string} label
 * @property {string[]} tags
 * @property {number} diskGb
 * @property {string} status Same values as `Deployment.status`
 * @property {string | null} reason
 * @property {WebhookMoney} hourlyPrice
 * @property {WebhookMoney} storageHourlyPrice
 * @property {string | null} serverId
 * @property {string | null} decidedAt
 * @property {string} createdAt
 */

/**
 * @typedef {object} WebhookEndpoint
 * @property {string} id
 * @property {string} name
 * @property {string} status
 * @property {number} minWorkers
 * @property {number} maxWorkers
 * @property {number} desiredWorkers
 * @property {string | null} pausedReason `manual`, `runway` or `failures`
 */
