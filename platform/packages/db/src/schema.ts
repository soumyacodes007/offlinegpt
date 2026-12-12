import { sql } from "drizzle-orm";
import { bigserial, boolean, customType, index, integer, jsonb, pgTable, primaryKey, text, timestamp } from "drizzle-orm/pg-core";

const createdAt = () => timestamp("created_at", { withTimezone: true }).notNull().defaultNow();

/** Named sets of admin permissions an owner can give to members. */
export const customRoles = pgTable("custom_roles", {
  id: text("id").primaryKey(),
  name: text("name").notNull().unique(),
  permissions: jsonb("permissions").$type<string[]>().notNull().default([]),
  createdAt: createdAt(),
});

export const members = pgTable("members", {
  id: text("id").primaryKey(),
  /** Stored lowercased; the sign-in identity across OIDC, SAML and SCIM. */
  email: text("email").notNull().unique(),
  name: text("name").notNull(),
  /** The IdP's stable id for this person (SCIM externalId or OIDC `sub`). */
  externalId: text("external_id").unique(),
  role: text("role", { enum: ["owner", "admin", "member"] }).notNull().default("member"),
  /** Extra permissions for a `member`; owners and admins already have all of them. */
  customRoleId: text("custom_role_id").references(() => customRoles.id, { onDelete: "set null" }),
  active: boolean("active").notNull().default(true),
  /** Only for the local break-glass owner; IdP users never have one. */
  passwordHash: text("password_hash"),
  createdAt: createdAt(),
  deactivatedAt: timestamp("deactivated_at", { withTimezone: true }),
});

export const teams = pgTable("teams", {
  id: text("id").primaryKey(),
  name: text("name").notNull().unique(),
  externalId: text("external_id").unique(),
  /** `directory` teams are owned by SCIM; `manual` teams are made in the console. */
  source: text("source", { enum: ["directory", "manual"] }).notNull().default("directory"),
  createdAt: createdAt(),
});

export const teamMembers = pgTable("team_members", {
  teamId: text("team_id").notNull().references(() => teams.id, { onDelete: "cascade" }),
  memberId: text("member_id").notNull().references(() => members.id, { onDelete: "cascade" }),
}, (table) => [primaryKey({ columns: [table.teamId, table.memberId] }), index("team_members_member_idx").on(table.memberId)]);

export const sessions = pgTable("sessions", {
  /** SHA-256 of the bearer token; the token itself is never stored. */
  tokenHash: text("token_hash").primaryKey(),
  memberId: text("member_id").notNull().references(() => members.id, { onDelete: "cascade" }),
  createdAt: createdAt(),
  expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
}, (table) => [index("sessions_member_idx").on(table.memberId)]);

export const accessRules = pgTable("access_rules", {
  id: text("id").primaryKey(),
  kind: text("kind").notNull(),
  /** As written by the admin: an exact id or a `prefix*` pattern. */
  target: text("target").notNull(),
  effect: text("effect", { enum: ["allow", "deny"] }).notNull(),
  principalType: text("principal_type", { enum: ["member", "team", "role", "everyone"] }).notNull(),
  /** Member id, team id or role name; null for everyone. */
  principalRef: text("principal_ref"),
  expiresAt: timestamp("expires_at", { withTimezone: true }),
  reason: text("reason").notNull(),
  createdBy: text("created_by").notNull(),
  createdAt: createdAt(),
}, (table) => [index("access_rules_kind_idx").on(table.kind)]);

export const auditEvents = pgTable("audit_events", {
  id: bigserial("id", { mode: "number" }).primaryKey(),
  at: timestamp("at", { withTimezone: true }).notNull().defaultNow(),
  /** Member id, `scim`, or `system`. */
  actor: text("actor").notNull(),
  action: text("action").notNull(),
  details: jsonb("details").$type<Record<string, unknown>>().notNull().default({}),
}, (table) => [
  index("audit_events_at_idx").on(table.at),
  // The audit page filters by actor, or by an action or action prefix (`rule.`), newest first.
  index("audit_events_actor_idx").on(table.actor, table.id),
  index("audit_events_action_idx").on(table.action.op("text_pattern_ops"), table.id),
]);

export const accessRequests = pgTable("access_requests", {
  id: text("id").primaryKey(),
  memberId: text("member_id").notNull().references(() => members.id, { onDelete: "cascade" }),
  kind: text("kind").notNull(),
  target: text("target").notNull(),
  purpose: text("purpose").notNull(),
  /** How long approved access lasts; null means until someone removes the rule. */
  durationDays: integer("duration_days"),
  status: text("status", { enum: ["pending", "approved", "declined", "cancelled"] }).notNull().default("pending"),
  createdAt: createdAt(),
  /** A pending request stops being decidable at this instant. */
  expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
  decidedBy: text("decided_by"),
  decidedAt: timestamp("decided_at", { withTimezone: true }),
  note: text("note"),
  ruleId: text("rule_id"),
}, (table) => [index("access_requests_member_idx").on(table.memberId), index("access_requests_status_idx").on(table.status)]);

export const inferenceKeys = pgTable("inference_keys", {
  id: text("id").primaryKey(),
  memberId: text("member_id").notNull().references(() => members.id, { onDelete: "cascade" }),
  /** SHA-256 of the key; the key is shown to the member once. */
  keyHash: text("key_hash").notNull().unique(),
  /** The first characters, so people can tell keys apart. */
  prefix: text("prefix").notNull(),
  /** A member holds one live key per purpose: issuing a personal key must not cut off their workspace. */
  purpose: text("purpose", { enum: ["personal", "workspace"] }).notNull().default("personal"),
  createdAt: createdAt(),
  revokedAt: timestamp("revoked_at", { withTimezone: true }),
}, (table) => [index("inference_keys_member_idx").on(table.memberId)]);

/** Snapshots of members' workspace files, newest last. */
export const workspaceCheckpoints = pgTable("workspace_checkpoints", {
  id: text("id").primaryKey(),
  memberId: text("member_id").notNull().references(() => members.id, { onDelete: "cascade" }),
  /** File name inside the checkpoints volume. */
  file: text("file").notNull().unique(),
  createdAt: createdAt(),
}, (table) => [index("workspace_checkpoints_member_idx").on(table.memberId, table.createdAt)]);

export const usageRecords = pgTable("usage_records", {
  id: bigserial("id", { mode: "number" }).primaryKey(),
  at: timestamp("at", { withTimezone: true }).notNull().defaultNow(),
  memberId: text("member_id").notNull().references(() => members.id, { onDelete: "cascade" }),
  model: text("model").notNull(),
  promptTokens: integer("prompt_tokens"),
  completionTokens: integer("completion_tokens"),
  status: text("status", { enum: ["completed", "failed"] }).notNull(),
}, (table) => [index("usage_records_member_at_idx").on(table.memberId, table.at)]);

export const workspaces = pgTable("workspaces", {
  memberId: text("member_id").primaryKey().references(() => members.id, { onDelete: "cascade" }),
  /** Docker container name; also its hostname on the internal network. */
  containerName: text("container_name").notNull().unique(),
  /** Bearer token the router presents to the container. Never sent to the browser. */
  token: text("token").notNull(),
  status: text("status", { enum: ["running", "stopped"] }).notNull(),
  createdAt: createdAt(),
  lastActiveAt: timestamp("last_active_at", { withTimezone: true }).notNull().defaultNow(),
});

const tsvector = customType<{ data: string }>({ dataType: () => "tsvector" });

/**
 * pgvector `vector` without a fixed size, so the deployment picks its embeddings
 * model. Search uses an HNSW index on `embedding::vector(<size>)` for the
 * configured size (see ensureEmbeddingIndex in the control service).
 */
const vector = customType<{ data: number[]; driverData: string }>({
  dataType: () => "vector",
  toDriver: (value) => JSON.stringify(value),
  fromDriver: (value) => {
    const parsed: unknown = JSON.parse(value);
    const numbers = Array.isArray(parsed) ? parsed.filter((entry): entry is number => typeof entry === "number") : [];
    if (!Array.isArray(parsed) || numbers.length !== parsed.length) throw new Error("The database returned a malformed vector.");
    return numbers;
  },
});

export const knowledgeDocuments = pgTable("knowledge_documents", {
  id: text("id").primaryKey(),
  /** The policy resource id, e.g. `policies/hr/leave`. */
  path: text("path").notNull().unique(),
  title: text("title").notNull(),
  /** Path of the document that replaces this one (e.g. a newer circular); search ranks it after current documents. */
  supersededBy: text("superseded_by"),
  createdBy: text("created_by").notNull(),
  createdAt: createdAt(),
});

export const knowledgeSections = pgTable("knowledge_sections", {
  id: text("id").primaryKey(),
  documentId: text("document_id").notNull().references(() => knowledgeDocuments.id, { onDelete: "cascade" }),
  /** 1-based; the section's policy id is `<path>#<position>`. */
  position: integer("position").notNull(),
  heading: text("heading").notNull(),
  body: text("body").notNull(),
  /** 1-based page (PDF), slide (PowerPoint) or sheet (Excel) the section came from; null for plain text. */
  page: integer("page"),
  sensitivity: text("sensitivity", { enum: ["ordinary", "sensitive", "restricted"] }).notNull().default("ordinary"),
  search: tsvector("search").notNull().generatedAlwaysAs(sql`to_tsvector('simple', heading || ' ' || body)`),
  /** Unit-length embedding of heading and body, when the deployment has an embeddings model. */
  embedding: vector("embedding"),
}, (table) => [
  index("knowledge_sections_document_idx").on(table.documentId),
  index("knowledge_sections_search_idx").using("gin", table.search),
]);

export const libraryPlugins = pgTable("library_plugins", {
  id: text("id").primaryKey(),
  /** The policy resource id for kind `plugin`. */
  slug: text("slug").notNull().unique(),
  title: text("title").notNull(),
  description: text("description").notNull(),
  version: text("version"),
  createdBy: text("created_by").notNull(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});

export const librarySkills = pgTable("library_skills", {
  id: text("id").primaryKey(),
  /** The policy resource id for kind `skill`. */
  slug: text("slug").notNull().unique(),
  title: text("title").notNull(),
  description: text("description").notNull(),
  instructions: text("instructions").notNull(),
  /** Set when a plugin installed this skill; the plugin's rule then also applies. */
  pluginSlug: text("plugin_slug").references(() => libraryPlugins.slug, { onDelete: "cascade" }),
  createdBy: text("created_by").notNull(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});

export const mcpConnections = pgTable("mcp_connections", {
  id: text("id").primaryKey(),
  /** The policy resource id for kind `mcp-connection`, and the tool name prefix. */
  slug: text("slug").notNull().unique(),
  title: text("title").notNull(),
  description: text("description").notNull(),
  url: text("url").notNull(),
  headerName: text("header_name"),
  /** The header value, encrypted with SECRETS_KEY. */
  headerValueSealed: text("header_value_sealed"),
  /** Set when a plugin installed this connection; the plugin's rule then decides access. */
  pluginSlug: text("plugin_slug").references(() => libraryPlugins.slug, { onDelete: "cascade" }),
  createdBy: text("created_by").notNull(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});

/** People the identity provider knows but this workspace doesn't, asking an admin to let them in. */
export const joinRequests = pgTable("join_requests", {
  id: text("id").primaryKey(),
  /** Stored lowercased, as the identity provider asserted it. */
  email: text("email").notNull(),
  name: text("name").notNull(),
  /** The identity provider's id for them, kept on the member if approved. */
  externalId: text("external_id"),
  /** SHA-256 of the browser token that lets the refused person send the request without signing in again. */
  tokenHash: text("token_hash").notNull().unique(),
  /** Short code shown on the refusal screen, so the helpdesk can find this attempt. */
  ref: text("ref").notNull(),
  note: text("note"),
  /** `draft` until the person presses Ask for access. */
  status: text("status", { enum: ["draft", "pending", "approved", "declined"] }).notNull().default("draft"),
  createdAt: createdAt(),
  sentAt: timestamp("sent_at", { withTimezone: true }),
  decidedBy: text("decided_by"),
  decidedAt: timestamp("decided_at", { withTimezone: true }),
}, (table) => [index("join_requests_status_idx").on(table.status), index("join_requests_ref_idx").on(table.ref)]);

/** An admin's invitation: the named person may sign in through the identity provider even without an account. */
export const invites = pgTable("invites", {
  id: text("id").primaryKey(),
  /** SHA-256 of the link's token; the link is shown to the admin once. */
  tokenHash: text("token_hash").notNull().unique(),
  email: text("email").notNull(),
  role: text("role", { enum: ["admin", "member"] }).notNull().default("member"),
  teamId: text("team_id").references(() => teams.id, { onDelete: "set null" }),
  createdBy: text("created_by").notNull(),
  createdAt: createdAt(),
  expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
  acceptedAt: timestamp("accepted_at", { withTimezone: true }),
  revokedAt: timestamp("revoked_at", { withTimezone: true }),
}, (table) => [index("invites_email_idx").on(table.email)]);

export const settings = pgTable("settings", {
  key: text("key").primaryKey(),
  value: jsonb("value").$type<unknown>().notNull(),
});

export const schema = { customRoles, members, teams, teamMembers, sessions, accessRules, auditEvents, accessRequests, inferenceKeys, usageRecords, workspaces, workspaceCheckpoints, knowledgeDocuments, knowledgeSections, libraryPlugins, librarySkills, mcpConnections, joinRequests, invites, settings };
