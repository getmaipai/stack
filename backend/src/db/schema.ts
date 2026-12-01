// The Stack's state: five tables. Settings values and small facts live
// in `meta`; a model's provenance and measured peaks in `models`; open
// and resolved health items in `health`; the one admin account in
// `admin`; its open sessions in `admin_sessions` (the token's sha256,
// never the token itself). Nothing else is stored (the governor's
// ledger and the event ring are in memory; history a person reads is
// Home's to keep).
import { index, integer, primaryKey, sqliteTable, text } from "drizzle-orm/sqlite-core";

export const admin = sqliteTable("admin", {
  id: integer("id").primaryKey(),
  passwordHash: text("password_hash").notNull(),
  createdAt: text("created_at").notNull(),
  updatedAt: text("updated_at").notNull(),
});

export const adminSessions = sqliteTable("admin_sessions", {
  tokenHash: text("token_hash").primaryKey(),
  createdAt: text("created_at").notNull(),
  lastSeenAt: text("last_seen_at").notNull(),
  expiresAt: text("expires_at").notNull(),
  remote: text("remote").notNull(),
});

export const meta = sqliteTable("meta", {
  key: text("key").primaryKey(),
  value: text("value").notNull(),
});

export const models = sqliteTable("models", {
  id: text("id").primaryKey(),
  roles: text("roles").notNull(),
  source: text("source").notNull(),
  provenance: text("provenance").notNull(),
  revision: text("revision").notNull(),
  sha256: text("sha256"),
  sizeBytes: integer("size_bytes"),
  licence: text("licence"),
  engineRequirements: text("engine_requirements").notNull(),
  installedAt: text("installed_at"),
  verifiedAt: text("verified_at"),
  hostIdentity: text("host_identity"),
  firstBootAt: text("first_boot_at").notNull(),
  modelPath: text("model_path"),
  measuredFootprintBytes: integer("measured_footprint_bytes"),
  measuredContextLength: integer("measured_context_length"),
  diskId: text("disk_id"),
});

export const disks = sqliteTable("disks", {
  id: text("id").primaryKey(), label: text("label").notNull(), rootPath: text("root_path").notNull().unique(),
  removable: integer("removable").notNull().default(0), createdAt: text("created_at").notNull(),
});

// STACK-CONNECTIONS-01: the connections the Stack manages (a paired Home, a custom MCP server). Records only; no secret value is stored
// here (`secret_ref` names a token in the secrets store). `paused` is the only stored state; connected / not seen lately are read from last_seen_at.
export const connections = sqliteTable("connections", {
  id: text("id").primaryKey(), kind: text("kind").notNull(), name: text("name").notNull(), reach: text("reach").notNull(),
  paused: integer("paused").notNull().default(0), lastSeenAt: text("last_seen_at"), lastUsedAt: text("last_used_at"), pairedAt: text("paired_at"),
  keyFingerprint: text("key_fingerprint"), endpointJson: text("endpoint_json"), toolsJson: text("tools_json"), secretRef: text("secret_ref"),
  createdAt: text("created_at").notNull(), provenance: text("provenance").notNull(), hlc: text("hlc").notNull(),
});

// APP-KEYS-01 (Owner-approved 2026-11-28): keys a person makes on the admin page for other programs that speak the OpenAI format.
// The key itself is never stored: `hash` is an HMAC-SHA256 of it under a pepper kept outside the database (keys/app-key-pepper), so a
// copied database cannot be used to call the Stack. `prefix` is the first characters, for telling keys apart in a list.
export const appKeys = sqliteTable("app_keys", {
  id: text("id").primaryKey(), name: text("name").notNull(), prefix: text("prefix").notNull(), hash: text("hash").notNull().unique(),
  scopesJson: text("scopes_json").notNull(), createdAt: text("created_at").notNull(), createdBy: text("created_by").notNull(),
  lastUsedAt: text("last_used_at"), useCount: integer("use_count").notNull().default(0), revokedAt: text("revoked_at"),
});

export const moveJobs = sqliteTable("move_jobs", {
  id: text("id").primaryKey(), modelId: text("model_id").notNull(), fromDisk: text("from_disk").notNull(),
  toDisk: text("to_disk").notNull(), state: text("state").notNull(), oldPath: text("old_path").notNull(),
  newPath: text("new_path").notNull(), bytesDone: integer("bytes_done").notNull().default(0),
  bytesTotal: integer("bytes_total").notNull().default(0), error: text("error"),
  createdAt: text("created_at").notNull(), updatedAt: text("updated_at").notNull(),
});


export const health = sqliteTable("health", {
  code: text("code").primaryKey(),
  severity: text("severity").notNull(),
  title: text("title").notNull(),
  text: text("text").notNull(),
  since: text("since").notNull(),
  cause: text("cause").notNull(),
  fix: text("fix"),
  resolvedAt: text("resolved_at"),
  ignoredAt: text("ignored_at"),
});

export const mediaSegments = sqliteTable("media_segments", {
  fileSha256: text("file_sha256").primaryKey(), pipelineVersion: text("pipeline_version").notNull(),
  recordJson: text("record_json").notNull(), sourcePath: text("source_path").notNull(),
  createdAt: text("created_at").notNull(), updatedAt: text("updated_at").notNull(),
});

export const learnedBumpers = sqliteTable("learned_bumpers", {
  showKey: text("show_key").primaryKey(),
  fingerprintsJson: text("fingerprints_json").notNull(),
  updatedAt: text("updated_at").notNull(),
});

// STACK-WATCH-01 (Owner-approved 2026-11-28): anonymous feed watches. A watch is keyed by the normalised feed address alone; no person, no
// per-person setting. The Stack polls the feed on a schedule, downloads and analyses new episodes through the media.segments job, and
// forgets the episode rows when the watch is deleted (the segment records by file hash stay).
export const mediaWatches = sqliteTable("media_watches", {
  id: text("id").primaryKey(), feedUrl: text("feed_url").notNull().unique(), intervalMin: integer("interval_min").notNull().default(60),
  enabled: integer("enabled").notNull().default(1), backfill: integer("backfill").notNull().default(1), userAgent: text("user_agent"),
  initialised: integer("initialised").notNull().default(0), title: text("title"), state: text("state").notNull().default("idle"),
  failCount: integer("fail_count").notNull().default(0), lastError: text("last_error"), lastCheckedAt: text("last_checked_at"),
  nextCheckAt: text("next_check_at").notNull(), createdAt: text("created_at").notNull(), updatedAt: text("updated_at").notNull(),
});

export const mediaWatchEpisodes = sqliteTable("media_watch_episodes", {
  watchId: text("watch_id").notNull(), guid: text("guid").notNull(), enclosureUrl: text("enclosure_url").notNull(), title: text("title").notNull(),
  publishedAt: text("published_at"), feedOrder: integer("feed_order").notNull().default(0), state: text("state").notNull(), percent: integer("percent"),
  fileSha256: text("file_sha256"), reason: text("reason"), createdAt: text("created_at").notNull(), updatedAt: text("updated_at").notNull(),
}, (table) => [primaryKey({ columns: [table.watchId, table.guid] }), index("media_watch_episodes_watch_idx").on(table.watchId)]);
// EGRESS-01: a proxy route out of the home network. `login_cipher` and `status_key_cipher` hold
// ciphertext from lib/secrets, never a plain value; `state` / `state_since` are the honest state
// the route test writes, and `paused` is the only switch a person sets here.
export const egressRoutes = sqliteTable("egress_routes", {
  id: text("id").primaryKey(), name: text("name").notNull().unique(), kind: text("kind").notNull(),
  url: text("url").notNull(), loginCipher: text("login_cipher"), exitHint: text("exit_hint").notNull().default(""),
  statusUrl: text("status_url"), statusKeyCipher: text("status_key_cipher"), paused: integer("paused").notNull().default(0),
  state: text("state").notNull().default("unknown"), stateSince: text("state_since"),
  createdAt: text("created_at").notNull(), provenance: text("provenance").notNull(), hlc: text("hlc").notNull(),
});

// One rule per match (`default`, `purpose:<id>` or `host:<pattern>`); `route` is a route id or `direct`.
export const egressRules = sqliteTable("egress_rules", {
  key: text("key").primaryKey(), matchKind: text("match_kind").notNull(), matchValue: text("match_value").notNull().default(""),
  route: text("route").notNull(), strict: integer("strict").notNull().default(0),
  updatedAt: text("updated_at").notNull(), hlc: text("hlc").notNull(),
});

// BROWSER-07: a saved sign-in state of a hosted browser session. `cipher` is lib/secrets ciphertext of the state JSON, never plain.
/** Addresses a saved browser profile visited (no query strings), for the address bar's suggestions. Removed with the profile. */
export const browserHistory = sqliteTable("browser_history", {
  profile: text("profile").notNull(), address: text("address").notNull(), title: text("title").notNull(),
  visits: integer("visits").notNull(), lastAt: integer("last_at").notNull(),
}, (t) => [primaryKey({ columns: [t.profile, t.address] })]);
export const browserProfiles = sqliteTable("browser_profiles", {
  name: text("name").primaryKey(), cipher: text("cipher").notNull(), bytes: integer("bytes").notNull(),
  createdAt: text("created_at").notNull(), updatedAt: text("updated_at").notNull(),
});

// NOTIFY-01: the Stack's operator notifications (plan stack-notifications-2026-12-01). A notifier's secret is lib/secrets
// ciphertext only. The inbox and the log hold catalog text and codes, never a message body from a person or a job.
export const notifiers = sqliteTable("notifiers", {
  id: text("id").primaryKey(), kind: text("kind").notNull(), name: text("name").notNull().unique(),
  enabled: integer("enabled").notNull().default(1), state: text("state").notNull().default("not_tested"),
  shortMessages: integer("short_messages").notNull().default(1), route: text("route"), eventsJson: text("events_json"),
  configJson: text("config_json").notNull().default("{}"), secretCipher: text("secret_cipher"),
  lastUsedAt: text("last_used_at"), lastError: text("last_error"), createdAt: text("created_at").notNull(),
});
export const notifyInbox = sqliteTable("notify_inbox", {
  id: text("id").primaryKey(), at: text("at").notNull(), entryId: text("entry_id").notNull(), key: text("key").notNull(),
  level: text("level").notNull(), title: text("title").notNull(), text: text("text").notNull(), fixJson: text("fix_json"),
  read: integer("read").notNull().default(0), resolved: integer("resolved").notNull().default(0),
});
export const notifyLog = sqliteTable("notify_log", {
  id: text("id").primaryKey(), at: text("at").notNull(), entryId: text("entry_id").notNull(), key: text("key").notNull(),
  notifier: text("notifier").notNull(), result: text("result").notNull(), attempts: integer("attempts").notNull().default(0),
  errorCode: text("error_code"),
});
// Dedupe state: one row per open notice key.
export const notifyOpen = sqliteTable("notify_open", {
  key: text("key").primaryKey(), entryId: text("entry_id").notNull(), openedAt: text("opened_at").notNull(),
  lastSentAt: text("last_sent_at"), flapsJson: text("flaps_json").notNull().default("[]"), count: integer("count").notNull().default(0),
});
