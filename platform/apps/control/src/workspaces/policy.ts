import { eq, inArray, like } from "drizzle-orm";
import { settings, teamMembers, type Database } from "@offlinegpt-platform/db";
import { z } from "zod";

/**
 * What members may do inside their workspace, enforced by the workspace
 * server (the same controls a Den organization sets for desktops).
 */
export const workspacePolicySchema = z.object({
  /** `deny` turns off running shell commands entirely. */
  commands: z.enum(["allow", "deny"]),
  /** Command patterns that are never allowed, e.g. `curl *`. */
  blockedCommands: z.array(z.string().trim().min(1).max(500)).max(100),
  /** Command patterns that run only after the member approves them in the chat. Rules saved before this existed have none. */
  approvalCommands: z.array(z.string().trim().min(1).max(500)).max(100).default([]),
  /** Command patterns that run only after the member approves them in the chat. Rules saved before this existed have none. */
  approvalCommands: z.array(z.string().trim().min(1).max(500)).max(100).default([]),
  /** When set, the browser may only open these origins; web fetch and search are off. */
  browserOrigins: z.array(
    z.url({ protocol: /^https?$/ }).max(2048)
      .refine((value) => {
        const url = new URL(value);
        return !url.username && !url.password && url.pathname === "/" && !url.search && !url.hash;
      }, "Give a site without a path, e.g. https://intranet.example.gov")
      .transform((value) => new URL(value).origin),
  ).max(100).nullable(),
  blockBrowserUploads: z.boolean(),
});
export type WorkspacePolicy = z.infer<typeof workspacePolicySchema>;
export const OPEN_POLICY: WorkspacePolicy = { commands: "allow", blockedCommands: [], approvalCommands: [], browserOrigins: null, blockBrowserUploads: false };

/**
 * `*` matches any run of characters and `?` one, ignoring case, the same way
 * the workspace server matches commands. Written without a regular expression
 * so a pattern full of wildcards can't hang on a long command.
 */
export function commandMatches(pattern: string, value: string): boolean {
  const rule = pattern.toLowerCase();
  const command = value.toLowerCase();
  let ruleIndex = 0;
  let commandIndex = 0;
  let star = -1;
  let retry = 0;
  while (commandIndex < command.length) {
    if (rule[ruleIndex] === "?" || rule[ruleIndex] === command[commandIndex]) { ruleIndex++; commandIndex++; }
    else if (rule[ruleIndex] === "*") { star = ruleIndex++; retry = commandIndex; }
    else if (star >= 0) { ruleIndex = star + 1; commandIndex = ++retry; }
    else return false;
  }
  while (rule[ruleIndex] === "*") ruleIndex++;
  return ruleIndex === rule.length;
}

export type CommandVerdict =
  | { outcome: "blocked"; reason: "commands_off" }
  | { outcome: "blocked"; reason: "blocked_pattern"; pattern: string }
  | { outcome: "needs_approval"; pattern: string }
  | { outcome: "allowed" };

/** What the workspace does with this command under these rules: blocks win over approval, approval over running freely. */
export function judgeCommand(policy: WorkspacePolicy, command: string): CommandVerdict {
  if (policy.commands === "deny") return { outcome: "blocked", reason: "commands_off" };
  const blocked = policy.blockedCommands.find((pattern) => commandMatches(pattern, command));
  if (blocked) return { outcome: "blocked", reason: "blocked_pattern", pattern: blocked };
  const approval = policy.approvalCommands.find((pattern) => commandMatches(pattern, command));
  if (approval) return { outcome: "needs_approval", pattern: approval };
  return { outcome: "allowed" };
}
/** Nothing restricted until an admin says otherwise. */
export const OPEN_POLICY: WorkspacePolicy = { commands: "allow", blockedCommands: [], approvalCommands: [], browserOrigins: null, blockBrowserUploads: false };

const KEY = "workspace.policy";

export async function readWorkspacePolicy(db: Database): Promise<WorkspacePolicy> {
  const [row] = await db.select().from(settings).where(eq(settings.key, KEY)).limit(1);
  const parsed = workspacePolicySchema.safeParse(row?.value);
  return parsed.success ? parsed.data : OPEN_POLICY;
}

export async function writeWorkspacePolicy(db: Database, policy: WorkspacePolicy): Promise<void> {
  await db.insert(settings).values({ key: KEY, value: policy }).onConflictDoUpdate({ target: settings.key, set: { value: policy } });
}

const TEAM_PREFIX = "workspace.policy.team:";

/** Extra rules for each team that has its own. */
export async function readTeamPolicies(db: Database): Promise<Map<string, WorkspacePolicy>> {
  const rows = await db.select().from(settings).where(like(settings.key, `${TEAM_PREFIX}%`));
  const policies = new Map<string, WorkspacePolicy>();
  for (const row of rows) {
    const parsed = workspacePolicySchema.safeParse(row.value);
    if (parsed.success) policies.set(row.key.slice(TEAM_PREFIX.length), parsed.data);
  }
  return policies;
}

/** Set a team's extra rules, or remove them with null. */
export async function writeTeamPolicy(db: Database, teamId: string, policy: WorkspacePolicy | null): Promise<void> {
  const key = `${TEAM_PREFIX}${teamId}`;
  if (!policy) await db.delete(settings).where(eq(settings.key, key));
  else await db.insert(settings).values({ key, value: policy }).onConflictDoUpdate({ target: settings.key, set: { value: policy } });
}

/**
 * Several rule sets together: the strictest of each setting wins. Commands are
 * off if any set turns them off, blocked patterns add up, a member may open only
 * sites every list allows, and uploads are blocked if any set blocks them.
 */
export function combinePolicies(policies: WorkspacePolicy[]): WorkspacePolicy {
  let browserOrigins: string[] | null = null;
  for (const policy of policies) {
    if (policy.browserOrigins === null) continue;
    const allowed = new Set(policy.browserOrigins);
    browserOrigins = browserOrigins === null ? [...allowed] : browserOrigins.filter((origin) => allowed.has(origin));
  }
  return {
    approvalCommands: [...new Set(policies.flatMap((policy) => policy.approvalCommands))],
    commands: policies.some((policy) => policy.commands === "deny") ? "deny" : "allow",
    blockedCommands: [...new Set(policies.flatMap((policy) => policy.blockedCommands))],
    approvalCommands: [...new Set(policies.flatMap((policy) => policy.approvalCommands))],
    browserOrigins,
    blockBrowserUploads: policies.some((policy) => policy.blockBrowserUploads),
  };
}

/** What applies to one member: the organization's rules plus those of every team they belong to. */
export async function memberWorkspacePolicy(db: Database, memberId: string): Promise<WorkspacePolicy> {
  const [org, teams, memberships] = await Promise.all([
    readWorkspacePolicy(db),
    readTeamPolicies(db),
    db.select({ teamId: teamMembers.teamId }).from(teamMembers).where(eq(teamMembers.memberId, memberId)),
  ]);
  return combinePolicies([org, ...memberships.flatMap(({ teamId }) => teams.get(teamId) ?? [])]);
}

/** Members of these teams, e.g. to re-deliver rules after a team's rules change. */
export async function membersOfTeams(db: Database, teamIds: string[]): Promise<string[]> {
  if (!teamIds.length) return [];
  const rows = await db.selectDistinct({ memberId: teamMembers.memberId }).from(teamMembers).where(inArray(teamMembers.teamId, teamIds));
  return rows.map((row) => row.memberId);
}

/** Re-deliver rules to these members' running workspaces after their teams changed, without holding up the caller. */
export function refreshMemberRules(workspaces: { applyPolicy(memberIds?: string[]): Promise<number> } | null, memberIds: string[]): void {
  if (!workspaces || !memberIds.length) return;
  workspaces.applyPolicy(memberIds).catch((error: unknown) => {
    console.warn(JSON.stringify({ level: "warn", service: "control", message: "workspace rules not re-delivered after a team change", error: error instanceof Error ? error.message : String(error) }));
  });
}
  const open = policy.commands === "allow" && !policy.blockedCommands.length && !policy.approvalCommands.length && policy.browserOrigins === null && !policy.blockBrowserUploads;
/** The managed-policy document the workspace server accepts, or null to clear it. */
export function managedPolicyOf(policy: WorkspacePolicy) {
  const open = policy.commands === "allow" && !policy.blockedCommands.length && !policy.approvalCommands.length && policy.browserOrigins === null && !policy.blockBrowserUploads;
  if (open) return null;
  return {
      approvalCommands: policy.approvalCommands,
    execution: {
      commands: policy.commands,
      blockedCommands: policy.blockedCommands,
      approvalCommands: policy.approvalCommands,
      ...(policy.browserOrigins ? { browserOrigins: policy.browserOrigins } : {}),
      blockBrowserUploads: policy.blockBrowserUploads,
    },
  };
}
