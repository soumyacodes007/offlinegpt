import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState, type FormEvent, type ReactNode } from "react";
import { z } from "zod";
import { api, apiAll, decisionSchema, describeCause, empty, KINDS, memberSchema, policySchema, requestSchema, ruleSchema, teamSchema, verdictSchema, type AccessRule, type CommandVerdict, type Me, type WorkspacePolicy } from "../api";
import { Badge, Button, Card, Empty, ErrorText, Field, formatDate, inputClass } from "../ui";

const membersQuery = { queryKey: ["members"], queryFn: async () => ({ members: await apiAll(z.object({ members: z.array(memberSchema), next: z.string().nullable() }), "/v1/members", (page) => page.members) }) };
const teamsQuery = { queryKey: ["teams"], queryFn: () => api(z.object({ teams: z.array(teamSchema) }), "/v1/teams") };

function usePeopleNames() {
  const members = useQuery(membersQuery);
  const teams = useQuery(teamsQuery);
  const memberName = (id: string | null) => members.data?.members.find((member) => member.id === id)?.email ?? id ?? "";
  const teamName = (id: string | null) => teams.data?.teams.find((team) => team.id === id)?.name ?? id ?? "";
  return { members: members.data?.members ?? [], teams: teams.data?.teams ?? [], memberName, teamName };
}

function PendingRequests() {
  const queryClient = useQueryClient();
  const { memberName } = usePeopleNames();
  const requests = useQuery({ queryKey: ["requests", "pending"], queryFn: async () => ({ requests: await apiAll(z.object({ requests: z.array(requestSchema), next: z.string().nullable() }), "/v1/requests?all=1&status=pending", (page) => page.requests) }) });
  const decide = useMutation({
    mutationFn: ({ id, action, note }: { id: string; action: "approve" | "decline"; note?: string }) => api(z.unknown(), `/v1/requests/${id}/${action}`, { method: "POST", body: note ? { note } : {} }),
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: ["requests"] });
      await queryClient.invalidateQueries({ queryKey: ["rules"] });
    },
  });
  const pending = requests.data?.requests.filter((request) => request.status === "pending") ?? [];
  return (
    <Card title="Waiting for a decision" description="Approving adds a time-limited rule for that person. You can't decide your own requests.">
      <ErrorText error={decide.error} />
      {pending.length === 0 ? <Empty>No requests are waiting.</Empty> : (
        <div className="grid gap-2">
          {pending.map((request) => (
            <div key={request.id} className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-slate-200 p-3 text-sm">
              <div>
                <p className="font-medium">{memberName(request.memberId)} wants {request.kind}: {request.target}</p>
                <p className="text-xs text-slate-500">"{request.purpose}" · {request.durationDays ? `${request.durationDays} days` : "until removed"} · {formatDate(request.createdAt)}</p>
              </div>
              <div className="flex gap-2">
                <Button onClick={() => decide.mutate({ id: request.id, action: "approve" })}>Approve</Button>
                <Button tone="secondary" onClick={() => decide.mutate({ id: request.id, action: "decline", note: window.prompt("Note for the requester (optional)") ?? undefined })}>Decline</Button>
              </div>
            </div>
          ))}
        </div>
      )}
    </Card>
  );
}

type Principal = { type: "everyone" } | { type: "member" | "team"; id: string } | { type: "role"; id: "owner" | "admin" | "member" };

function NewRule() {
  const queryClient = useQueryClient();
  const { members, teams } = usePeopleNames();
  const [form, setForm] = useState({ kind: "model", target: "", effect: "allow", principalType: "team", principalId: "", reason: "", expiresAt: "" });
  const principal = (): Principal => {
    if (form.principalType === "everyone") return { type: "everyone" };
    if (form.principalType === "role") return { type: "role", id: form.principalId === "owner" || form.principalId === "admin" ? form.principalId : "member" };
    return { type: form.principalType === "member" ? "member" : "team", id: form.principalId };
  };
  const create = useMutation({
    mutationFn: () => api(z.unknown(), "/v1/rules", { method: "POST", body: { kind: form.kind, target: form.target, effect: form.effect, principal: principal(), reason: form.reason, expiresAt: form.expiresAt ? new Date(form.expiresAt).toISOString() : null } }),
    onSuccess: async () => {
      setForm({ ...form, target: "", reason: "" });
      await queryClient.invalidateQueries({ queryKey: ["rules"] });
    },
  });
  const set = (key: keyof typeof form) => (event: { target: { value: string } }) => setForm({ ...form, [key]: event.target.value });
  return (
    <Card title="Add a rule" description="A block always wins. An allow rule limits the thing to the people it names. End a target with * to cover everything that starts with it.">
      <form className="grid gap-3 sm:grid-cols-3" onSubmit={(event: FormEvent) => { event.preventDefault(); create.mutate(); }}>
        <Field label="Kind"><select className={inputClass} value={form.kind} onChange={set("kind")}>{KINDS.map((kind) => <option key={kind}>{kind}</option>)}</select></Field>
        <Field label="Target" hint="e.g. qwen-32b or policies/hr/*"><input className={inputClass} value={form.target} onChange={set("target")} required /></Field>
        <Field label="Effect"><select className={inputClass} value={form.effect} onChange={set("effect")}><option value="allow">Allow</option><option value="deny">Block</option></select></Field>
        <Field label="Who">
          <select className={inputClass} value={form.principalType} onChange={(event) => setForm({ ...form, principalType: event.target.value, principalId: "" })}>
            <option value="team">A team</option><option value="member">A person</option><option value="role">A role</option><option value="everyone">Everyone</option>
          </select>
        </Field>
        {form.principalType === "team" ? <Field label="Team"><select className={inputClass} value={form.principalId} onChange={set("principalId")} required><option value="">Choose…</option>{teams.map((team) => <option key={team.id} value={team.id}>{team.name}</option>)}</select></Field> : null}
        {form.principalType === "member" ? <Field label="Person"><select className={inputClass} value={form.principalId} onChange={set("principalId")} required><option value="">Choose…</option>{members.map((member) => <option key={member.id} value={member.id}>{member.email}</option>)}</select></Field> : null}
        {form.principalType === "role" ? <Field label="Role"><select className={inputClass} value={form.principalId} onChange={set("principalId")}><option value="member">Member</option><option value="admin">Admin</option><option value="owner">Owner</option></select></Field> : null}
        <Field label="Ends" hint="Leave empty to keep it until removed."><input className={inputClass} type="datetime-local" value={form.expiresAt} onChange={set("expiresAt")} /></Field>
        <Field label="Reason"><input className={inputClass} value={form.reason} onChange={set("reason")} required /></Field>
        <div className="sm:col-span-3 flex items-center gap-3"><Button type="submit" disabled={create.isPending}>Add rule</Button><ErrorText error={create.error} /></div>
      </form>
    </Card>
  );
}

function RuleList() {
  const queryClient = useQueryClient();
  const { memberName, teamName } = usePeopleNames();
  const rules = useQuery({ queryKey: ["rules"], queryFn: async () => ({ rules: await apiAll(z.object({ rules: z.array(ruleSchema), next: z.string().nullable() }), "/v1/rules", (page) => page.rules) }) });
  const remove = useMutation({
    mutationFn: (id: string) => api(z.unknown(), `/v1/rules/${id}`, { method: "DELETE" }),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ["rules"] }),
  });
  const who = (rule: AccessRule) => rule.principalType === "everyone" ? "Everyone" : rule.principalType === "member" ? memberName(rule.principalRef) : rule.principalType === "team" ? `Team ${teamName(rule.principalRef)}` : `Role ${rule.principalRef ?? ""}`;
  return (
    <Card title="Rules">
      {rules.data?.rules.length === 0 ? <Empty>No rules yet. Everything uses its default.</Empty> : (
        <table className="w-full text-left text-sm">
          <thead className="text-xs text-slate-500"><tr><th className="py-2">Effect</th><th>Kind</th><th>Target</th><th>Who</th><th>Ends</th><th>Reason</th><th /></tr></thead>
          <tbody>
            {rules.data?.rules.map((rule) => (
              <tr key={rule.id} className="border-t border-slate-100">
                <td className="py-2"><Badge tone={rule.effect === "allow" ? "green" : "red"}>{rule.effect === "allow" ? "Allow" : "Block"}</Badge></td>
                <td>{rule.kind}</td><td className="font-mono text-xs">{rule.target}</td><td>{who(rule)}</td><td className="text-xs">{formatDate(rule.expiresAt)}</td><td className="text-xs text-slate-600">{rule.reason}</td>
                <td className="text-right"><Button tone="danger" onClick={() => remove.mutate(rule.id)}>Remove</Button></td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </Card>
  );
}

function CheckAccess() {
  const { members } = usePeopleNames();
  const [form, setForm] = useState({ memberId: "", kind: "model", id: "" });
  const check = useMutation({ mutationFn: () => api(decisionSchema, "/v1/access/check", { method: "POST", body: form }) });
  return (
    <Card title="Check access" description="See whether a person can use something, and which rule decides it.">
      <form className="grid gap-3 sm:grid-cols-4" onSubmit={(event: FormEvent) => { event.preventDefault(); check.mutate(); }}>
        <Field label="Person"><select className={inputClass} value={form.memberId} onChange={(event) => setForm({ ...form, memberId: event.target.value })} required><option value="">Choose…</option>{members.map((member) => <option key={member.id} value={member.id}>{member.email}</option>)}</select></Field>
        <Field label="Kind"><select className={inputClass} value={form.kind} onChange={(event) => setForm({ ...form, kind: event.target.value })}>{KINDS.map((kind) => <option key={kind}>{kind}</option>)}</select></Field>
        <Field label="Id"><input className={inputClass} value={form.id} onChange={(event) => setForm({ ...form, id: event.target.value })} required /></Field>
        <div className="flex items-end"><Button type="submit">Check</Button></div>
      </form>
      <ErrorText error={check.error} />
      {check.data ? <p className="mt-3 text-sm"><Badge tone={check.data.allowed ? "green" : "red"}>{check.data.allowed ? "Allowed" : "Not allowed"}</Badge> {describeCause(check.data.cause)}</p> : null}
    </Card>
  );
}

export function Access({ me }: { me: Me }) {
  const rules = me.permissions.includes("access");
  return (
    <div className="grid gap-5">
      {me.permissions.includes("requests") ? <PendingRequests /> : null}
      {rules ? <WorkspacePolicy /> : null}
      {rules ? <TeamWorkspacePolicies /> : null}
      {rules ? <TestCommand /> : null}
      {rules ? <TeamWorkspacePolicies /> : null}
      {rules ? <CheckAccess /> : null}
      {rules ? <NewRule /> : null}
      {rules ? <RuleList /> : null}
    </div>
  );
}
const EMPTY_POLICY: WorkspacePolicy = { commands: "allow", blockedCommands: [], approvalCommands: [], browserOrigins: null, blockBrowserUploads: false };

type PolicyDraft = { commands: "allow" | "deny"; blocked: string; approval: string; limitBrowser: boolean; origins: string; blockUploads: boolean };

const toDraft = (policy: WorkspacePolicy): PolicyDraft => ({ commands: policy.commands, blocked: policy.blockedCommands.join("\n"), approval: policy.approvalCommands.join("\n"), limitBrowser: policy.browserOrigins !== null, origins: (policy.browserOrigins ?? []).join("\n"), blockUploads: policy.blockBrowserUploads });
const lines = (text: string) => text.split("\n").map((line) => line.trim()).filter(Boolean);
const fromDraft = (draft: PolicyDraft): WorkspacePolicy => ({ commands: draft.commands, blockedCommands: lines(draft.blocked), approvalCommands: lines(draft.approval), browserOrigins: draft.limitBrowser ? lines(draft.origins) : null, blockBrowserUploads: draft.blockUploads });

/** The rule fields, shared by the organization's rules and each team's. */
function PolicyForm({ policy, saveLabel, onSave, saving, extra }: { policy: WorkspacePolicy; saveLabel: string; onSave: (policy: WorkspacePolicy) => void; saving: boolean; extra?: ReactNode }) {
  const [draft, setDraft] = useState<PolicyDraft | null>(null);
  const form = draft ?? toDraft(policy);
  const set = (patch: Partial<PolicyDraft>) => setDraft({ ...form, ...patch });
  return (
    <form className="grid gap-3" onSubmit={(event: FormEvent) => { event.preventDefault(); onSave(fromDraft(form)); setDraft(null); }}>
      <label className="flex items-center gap-2 text-sm"><input type="checkbox" checked={form.commands === "deny"} onChange={(event) => set({ commands: event.target.checked ? "deny" : "allow" })} />Don't let the assistant run commands</label>
      {form.commands === "allow" ? (
        <>
          <Field label="Commands it may never run" hint="One per line, * as a wildcard, e.g. curl *"><textarea className={`${inputClass} h-24 font-mono`} value={form.blocked} onChange={(event) => set({ blocked: event.target.value })} /></Field>
          <Field label="Commands that need the person to approve them first" hint="One per line, e.g. git push*. The assistant stops and asks in the chat before running them."><textarea className={`${inputClass} h-24 font-mono`} value={form.approval} onChange={(event) => set({ approval: event.target.value })} /></Field>
        </>
      ) : null}
      <label className="flex items-center gap-2 text-sm"><input type="checkbox" checked={form.limitBrowser} onChange={(event) => set({ limitBrowser: event.target.checked })} />Only let the browser open these sites (turns off web search)</label>
      {form.limitBrowser ? (
        <Field label="Allowed sites" hint="One per line, e.g. https://intranet.example.gov"><textarea className={`${inputClass} h-24 font-mono`} value={form.origins} onChange={(event) => set({ origins: event.target.value })} /></Field>
      ) : null}
      <label className="flex items-center gap-2 text-sm"><input type="checkbox" checked={form.blockUploads} onChange={(event) => set({ blockUploads: event.target.checked })} />Don't let the browser upload files</label>
      <div className="flex flex-wrap items-center gap-3"><Button type="submit" disabled={saving}>{saveLabel}</Button>{extra}</div>
    </form>
  );
}

function Missed({ count }: { count: number | undefined }) {
  return count ? <span className="text-sm text-amber-700">{count} workspaces didn't answer; they'll follow the rules when they next start.</span> : null;
}
const EMPTY_POLICY: WorkspacePolicy = { commands: "allow", blockedCommands: [], approvalCommands: [], browserOrigins: null, blockBrowserUploads: false };

type PolicyDraft = { commands: "allow" | "deny"; blocked: string; approval: string; limitBrowser: boolean; origins: string; blockUploads: boolean };

/** The rule fields, shared by the organization's rules and each team's. */
    mutationFn: (policy: WorkspacePolicy) => api(z.object({ missed: z.number() }), "/v1/settings/workspace-policy", { method: "PUT", body: policy }),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ["workspace-policy"] }),
    <form className="grid gap-3" onSubmit={(event: FormEvent) => { event.preventDefault(); onSave(fromDraft(form)); setDraft(null); }}>
  if (!current.data) return null;
        <>
          <Field label="Commands it may never run" hint="One per line, * as a wildcard, e.g. curl *"><textarea className={`${inputClass} h-24 font-mono`} value={form.blocked} onChange={(event) => set({ blocked: event.target.value })} /></Field>
      <PolicyForm key={JSON.stringify(current.data.policy)} policy={current.data.policy} saveLabel="Save workspace rules" saving={save.isPending} onSave={(policy) => save.mutate(policy)} extra={<><Missed count={save.data?.missed} /><ErrorText error={save.error} /></>} />
    </Card>
  );
}

const teamPoliciesSchema = z.object({ teams: z.array(z.object({ teamId: z.string(), name: z.string(), policy: policySchema })) });

/** Extra rules for one team, on top of everyone's; the strictest setting wins. */
function TeamWorkspacePolicies() {
  const queryClient = useQueryClient();
  const teams = useQuery(teamsQuery);
  const policies = useQuery({ queryKey: ["team-policies"], queryFn: () => api(teamPoliciesSchema, "/v1/settings/workspace-policy/teams") });
  const [teamId, setTeamId] = useState("");
  const refresh = () => queryClient.invalidateQueries({ queryKey: ["team-policies"] });
  const save = useMutation({
    mutationFn: (policy: WorkspacePolicy) => api(z.object({ missed: z.number() }), `/v1/settings/workspace-policy/teams/${encodeURIComponent(teamId)}`, { method: "PUT", body: policy }),
    onSuccess: refresh,
  });
  const remove = useMutation({
    mutationFn: (id: string) => api(empty, `/v1/settings/workspace-policy/teams/${encodeURIComponent(id)}`, { method: "DELETE" }),
    onSuccess: refresh,
  });
  const existing = policies.data?.teams.find((entry) => entry.teamId === teamId);
  return (
    <Card title="Team workspace rules" description="Give a team stricter rules than everyone else, for example no commands for Finance. A person gets the strictest of their organization's and teams' rules.">
      {policies.data?.teams.length ? (
        <ul className="mb-4 grid gap-2 text-sm">
          {policies.data.teams.map((entry) => (
            <li key={entry.teamId} className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-slate-200 px-3 py-2">
              <span className="font-medium">{entry.name}</span>
              <span className="flex gap-2"><Button tone="secondary" onClick={() => setTeamId(entry.teamId)}>Edit</Button><Button tone="danger" onClick={() => remove.mutate(entry.teamId)} disabled={remove.isPending}>Remove</Button></span>
            </li>
          ))}
        </ul>
      ) : null}
      <Field label="Team">
        <select className={inputClass} value={teamId} onChange={(event) => setTeamId(event.target.value)}>
          <option value="">Choose a team…</option>
          {teams.data?.teams.map((team) => <option key={team.id} value={team.id}>{team.name}</option>)}
        </select>
      </Field>
      {teamId ? (
        <div className="mt-3">
          <PolicyForm key={`${teamId}:${JSON.stringify(existing?.policy ?? null)}`} policy={existing?.policy ?? EMPTY_POLICY} saveLabel="Save team rules" saving={save.isPending} onSave={(policy) => save.mutate(policy)} extra={<><Missed count={save.data?.missed} /><ErrorText error={save.error ?? remove.error} /></>} />
        </div>
      ) : null}
    </Card>
  );
}

function describeVerdict(verdict: CommandVerdict): { tone: "green" | "red" | "amber"; label: string; detail: string } {
  if (verdict.outcome === "allowed") return { tone: "green", label: "Runs", detail: "No rule stops it." };
  if (verdict.outcome === "needs_approval") return { tone: "amber", label: "Asks first", detail: `It matches ${verdict.pattern}, so the assistant asks the person before running it.` };
  if (verdict.reason === "commands_off") return { tone: "red", label: "Blocked", detail: "Commands are turned off for this person." };
  return { tone: "red", label: "Blocked", detail: `It matches ${verdict.pattern}.` };
}

/** Try a command against the rules before saving them or when someone asks why one was stopped. */
function TestCommand() {
  const { members } = usePeopleNames();
  const [form, setForm] = useState({ command: "", memberId: "" });
  const test = useMutation({ mutationFn: () => api(z.object({ verdict: verdictSchema }), "/v1/settings/workspace-policy/test", { method: "POST", body: { command: form.command, ...(form.memberId ? { memberId: form.memberId } : {}) } }) });
  const result = test.data ? describeVerdict(test.data.verdict) : null;
  return (
    <Card title="Test a command" description="See what a workspace would do with a command under the saved rules: run it, ask first, or block it.">
      <form className="grid gap-3 sm:grid-cols-[2fr_1fr_auto]" onSubmit={(event: FormEvent) => { event.preventDefault(); test.mutate(); }}>
        <Field label="Command"><input className={`${inputClass} font-mono`} value={form.command} onChange={(event) => setForm({ ...form, command: event.target.value })} placeholder="git push origin main" required /></Field>
        <Field label="For"><select className={inputClass} value={form.memberId} onChange={(event) => setForm({ ...form, memberId: event.target.value })}><option value="">Everyone (organization rules)</option>{members.map((member) => <option key={member.id} value={member.id}>{member.email}</option>)}</select></Field>
        <div className="flex items-end"><Button type="submit" disabled={test.isPending}>Test</Button></div>
      </form>
      <ErrorText error={test.error} />
      {result ? <p className="mt-3 text-sm"><Badge tone={result.tone}>{result.label}</Badge> {result.detail}</p> : null}
function WorkspacePolicy() {
  const queryClient = useQueryClient();
  const current = useQuery({ queryKey: ["workspace-policy"], queryFn: () => api(z.object({ policy: policySchema }), "/v1/settings/workspace-policy") });
  const save = useMutation({
    mutationFn: (policy: WorkspacePolicy) => api(z.object({ missed: z.number() }), "/v1/settings/workspace-policy", { method: "PUT", body: policy }),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ["workspace-policy"] }),
  });
  if (!current.data) return null;
  return (
    <Card title="Workspace rules" description="What everyone's assistant may do inside their workspace. Running workspaces follow a change at once.">
      <PolicyForm key={JSON.stringify(current.data.policy)} policy={current.data.policy} saveLabel="Save workspace rules" saving={save.isPending} onSave={(policy) => save.mutate(policy)} extra={<><Missed count={save.data?.missed} /><ErrorText error={save.error} /></>} />
    </Card>
  );
}

const teamPoliciesSchema = z.object({ teams: z.array(z.object({ teamId: z.string(), name: z.string(), policy: policySchema })) });

/** Extra rules for one team, on top of everyone's; the strictest setting wins. */
function TeamWorkspacePolicies() {
  const queryClient = useQueryClient();
  const teams = useQuery(teamsQuery);
  const policies = useQuery({ queryKey: ["team-policies"], queryFn: () => api(teamPoliciesSchema, "/v1/settings/workspace-policy/teams") });
  const [teamId, setTeamId] = useState("");
  const refresh = () => queryClient.invalidateQueries({ queryKey: ["team-policies"] });
  const save = useMutation({
    mutationFn: (policy: WorkspacePolicy) => api(z.object({ missed: z.number() }), `/v1/settings/workspace-policy/teams/${encodeURIComponent(teamId)}`, { method: "PUT", body: policy }),
    onSuccess: refresh,
  });
  const remove = useMutation({
    mutationFn: (id: string) => api(empty, `/v1/settings/workspace-policy/teams/${encodeURIComponent(id)}`, { method: "DELETE" }),
    onSuccess: refresh,
  });
  const existing = policies.data?.teams.find((entry) => entry.teamId === teamId);
  return (
    <Card title="Team workspace rules" description="Give a team stricter rules than everyone else, for example no commands for Finance. A person gets the strictest of their organization's and teams' rules.">
      {policies.data?.teams.length ? (
        <ul className="mb-4 grid gap-2 text-sm">
          {policies.data.teams.map((entry) => (
            <li key={entry.teamId} className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-slate-200 px-3 py-2">
              <span className="font-medium">{entry.name}</span>
              <span className="flex gap-2"><Button tone="secondary" onClick={() => setTeamId(entry.teamId)}>Edit</Button><Button tone="danger" onClick={() => remove.mutate(entry.teamId)} disabled={remove.isPending}>Remove</Button></span>
            </li>
          ))}
        </ul>
      ) : null}
      <Field label="Team">
        <select className={inputClass} value={teamId} onChange={(event) => setTeamId(event.target.value)}>
          <option value="">Choose a team…</option>
          {teams.data?.teams.map((team) => <option key={team.id} value={team.id}>{team.name}</option>)}
        </select>
      </Field>
      {teamId ? (
        <div className="mt-3">
          <PolicyForm key={`${teamId}:${JSON.stringify(existing?.policy ?? null)}`} policy={existing?.policy ?? EMPTY_POLICY} saveLabel="Save team rules" saving={save.isPending} onSave={(policy) => save.mutate(policy)} extra={<><Missed count={save.data?.missed} /><ErrorText error={save.error ?? remove.error} /></>} />
        </div>
      ) : null}
    </Card>
  );
}

    </Card>
  );
}
