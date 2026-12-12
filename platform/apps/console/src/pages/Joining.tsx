import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState, type FormEvent } from "react";
import { z } from "zod";
import { api, empty, teamSchema, type Me } from "../api";
import { Button, Card, Empty, ErrorText, Field, formatDate, inputClass } from "../ui";

const joinRequestSchema = z.object({ id: z.string(), email: z.string(), name: z.string(), note: z.string().nullable(), ref: z.string(), sentAt: z.string().nullable() });
const inviteSchema = z.object({ id: z.string(), email: z.string(), role: z.enum(["admin", "member"]), teamId: z.string().nullable(), createdAt: z.string(), expiresAt: z.string() });
const teamsQuery = { queryKey: ["teams"], queryFn: () => api(z.object({ teams: z.array(teamSchema) }), "/v1/teams") };

/** People your identity provider knows who signed in, weren't set up here, and asked to be let in. */
export function JoinRequests() {
  const queryClient = useQueryClient();
  const requests = useQuery({ queryKey: ["join-requests"], queryFn: () => api(z.object({ requests: z.array(joinRequestSchema) }), "/v1/join-requests") });
  const teams = useQuery(teamsQuery);
  const [teamFor, setTeamFor] = useState<Record<string, string>>({});
  const refresh = () => queryClient.invalidateQueries({ queryKey: ["join-requests"] }).then(() => queryClient.invalidateQueries({ queryKey: ["members"] }));
  const approve = useMutation({ mutationFn: (id: string) => api(empty, `/v1/join-requests/${id}/approve`, { method: "POST", body: teamFor[id] ? { teamId: teamFor[id] } : {} }), onSuccess: refresh });
  const decline = useMutation({ mutationFn: (id: string) => api(empty, `/v1/join-requests/${id}/decline`, { method: "POST" }), onSuccess: refresh });
  if (!requests.data?.requests.length) return null;
  return (
    <Card title="Asking to join" description="They signed in with your identity provider but have no account here yet. Letting someone in gives them a member account.">
      <ul className="grid gap-2 text-sm">
        {requests.data.requests.map((request) => (
          <li key={request.id} className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-slate-200 px-3 py-2">
            <div>
              <p className="font-medium">{request.name} <span className="font-normal text-slate-500">{request.email}</span></p>
              {request.note ? <p className="text-slate-600">“{request.note}”</p> : null}
              <p className="text-xs text-slate-500">Asked {formatDate(request.sentAt)} · reference {request.ref}</p>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <select className={inputClass} value={teamFor[request.id] ?? ""} onChange={(event) => setTeamFor({ ...teamFor, [request.id]: event.target.value })}>
                <option value="">No team</option>
                {teams.data?.teams.map((team) => <option key={team.id} value={team.id}>{team.name}</option>)}
              </select>
              <Button onClick={() => approve.mutate(request.id)} disabled={approve.isPending}>Let in</Button>
              <Button tone="danger" onClick={() => decline.mutate(request.id)} disabled={decline.isPending}>Decline</Button>
            </div>
          </li>
        ))}
      </ul>
      <ErrorText error={approve.error ?? decline.error} />
    </Card>
  );
}

/** Invite someone before your directory knows them; they sign in with your identity provider using the invited email. */
export function Invites({ me }: { me: Me }) {
  const queryClient = useQueryClient();
  const invites = useQuery({ queryKey: ["invites"], queryFn: () => api(z.object({ invites: z.array(inviteSchema) }), "/v1/invites") });
  const teams = useQuery(teamsQuery);
  const [form, setForm] = useState({ email: "", role: "member", teamId: "", days: "7" });
  const refresh = () => queryClient.invalidateQueries({ queryKey: ["invites"] });
  const create = useMutation({
    mutationFn: () => api(z.object({ link: z.string() }), "/v1/invites", { method: "POST", body: { email: form.email, role: form.role, days: Number(form.days), ...(form.teamId ? { teamId: form.teamId } : {}) } }),
    onSuccess: () => { setForm({ ...form, email: "" }); return refresh(); },
  });
  const revoke = useMutation({ mutationFn: (id: string) => api(empty, `/v1/invites/${id}`, { method: "DELETE" }), onSuccess: refresh });
  const teamName = (id: string | null) => (id ? teams.data?.teams.find((team) => team.id === id)?.name ?? id : "No team");
  return (
    <Card title="Invite someone" description="Send the link however you like. It works once, only for that email, through your identity provider.">
      <form className="grid gap-3 sm:grid-cols-[2fr_1fr_1fr_1fr_auto]" onSubmit={(event: FormEvent) => { event.preventDefault(); create.mutate(); }}>
        <Field label="Email"><input className={inputClass} type="email" value={form.email} onChange={(event) => setForm({ ...form, email: event.target.value })} required /></Field>
        <Field label="Role"><select className={inputClass} value={form.role} onChange={(event) => setForm({ ...form, role: event.target.value })}><option value="member">Member</option>{me.role === "owner" ? <option value="admin">Admin</option> : null}</select></Field>
        <Field label="Team"><select className={inputClass} value={form.teamId} onChange={(event) => setForm({ ...form, teamId: event.target.value })}><option value="">No team</option>{teams.data?.teams.map((team) => <option key={team.id} value={team.id}>{team.name}</option>)}</select></Field>
        <Field label="Works for"><select className={inputClass} value={form.days} onChange={(event) => setForm({ ...form, days: event.target.value })}><option value="1">1 day</option><option value="7">7 days</option><option value="30">30 days</option></select></Field>
        <div className="flex items-end"><Button type="submit" disabled={create.isPending}>Make link</Button></div>
      </form>
      <ErrorText error={create.error ?? revoke.error} />
      {create.data ? (
        <div className="mt-3 flex flex-wrap items-center gap-2 rounded-lg bg-slate-100 p-3">
          <span className="min-w-0 flex-1 break-all font-mono text-xs">{create.data.link}</span>
          <Button tone="secondary" onClick={() => void navigator.clipboard.writeText(create.data.link)}>Copy</Button>
        </div>
      ) : null}
      <h3 className="mb-2 mt-5 text-sm font-medium">Waiting to be used</h3>
      {invites.data?.invites.length === 0 ? <Empty>No open invites.</Empty> : (
        <ul className="grid gap-2 text-sm">
          {invites.data?.invites.map((invite) => (
            <li key={invite.id} className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-slate-200 px-3 py-2">
              <span><span className="font-medium">{invite.email}</span> <span className="text-slate-500">· {invite.role} · {teamName(invite.teamId)} · works until {formatDate(invite.expiresAt)}</span></span>
              <Button tone="danger" onClick={() => revoke.mutate(invite.id)} disabled={revoke.isPending}>Revoke</Button>
            </li>
          ))}
        </ul>
      )}
    </Card>
  );
}
