import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState, type FormEvent } from "react";
import { z } from "zod";
import { api, type Me } from "../api";
import { Badge, Button, Card, Empty, ErrorText, Field, formatDate, inputClass } from "../ui";

const brandingSchema = z.object({ organization: z.string().nullable(), helpdesk: z.string().nullable(), notice: z.string().nullable() });
const healthSchema = z.object({
  serverTime: z.string(),
  identityProvider: z.union([
    z.object({ method: z.literal("oidc"), ok: z.boolean(), latencyMs: z.number().nullable(), clockSkewSeconds: z.number().nullable(), error: z.string().nullable() }),
    z.object({ method: z.literal("saml"), certificateExpiresAt: z.string().nullable(), error: z.string().nullable() }),
  ]).nullable(),
  directorySync: z.object({ tokenSet: z.boolean(), lastChangeAt: z.string().nullable() }),
  refusedLastDay: z.number(),
  recentRefusals: z.array(z.object({ at: z.string(), action: z.string(), reason: z.string().nullable(), ref: z.string().nullable(), email: z.string().nullable() })),
});
const checklistSchema = z.object({ steps: z.array(z.object({ id: z.string(), title: z.string(), done: z.boolean(), hint: z.string(), page: z.string() })), done: z.number(), total: z.number() });

const DAY_MS = 24 * 60 * 60 * 1000;

function Branding({ canEdit }: { canEdit: boolean }) {
  const queryClient = useQueryClient();
  const current = useQuery({ queryKey: ["branding"], queryFn: () => api(z.object({ branding: brandingSchema }), "/v1/settings/branding") });
  const [draft, setDraft] = useState<z.infer<typeof brandingSchema> | null>(null);
  const save = useMutation({ mutationFn: (body: z.infer<typeof brandingSchema>) => api(z.unknown(), "/v1/settings/branding", { method: "PUT", body }), onSuccess: () => { setDraft(null); return queryClient.invalidateQueries({ queryKey: ["branding"] }); } });
  if (!current.data) return <ErrorText error={current.error} />;
  const form = draft ?? current.data.branding;
  const set = (key: keyof typeof form) => (event: { target: { value: string } }) => setDraft({ ...form, [key]: event.target.value || null });
  return (
    <Card title="Branding and help" description="What people see on the sign-in page and on every sign-in problem.">
      <form className="grid gap-3" onSubmit={(event: FormEvent) => { event.preventDefault(); save.mutate(form); }}>
        <Field label="Organization name"><input className={inputClass} value={form.organization ?? ""} onChange={set("organization")} disabled={!canEdit} /></Field>
        <Field label="How to reach IT" hint="E.g. “IT desk, ext. 4400”. Shown next to the reference code when sign-in fails."><input className={inputClass} value={form.helpdesk ?? ""} onChange={set("helpdesk")} disabled={!canEdit} /></Field>
        <Field label="Notice under the sign-in button" hint="Optional, e.g. an acceptable-use reminder."><textarea className={`${inputClass} h-20`} value={form.notice ?? ""} onChange={set("notice")} disabled={!canEdit} /></Field>
        {canEdit ? <div><Button type="submit" disabled={save.isPending}>Save</Button></div> : <p className="text-xs text-slate-500">Only owners change these.</p>}
        <ErrorText error={save.error} />
      </form>
    </Card>
  );
}

function Instructions({ canEdit }: { canEdit: boolean }) {
  const queryClient = useQueryClient();
  const current = useQuery({ queryKey: ["instructions"], queryFn: () => api(z.object({ text: z.string() }), "/v1/settings/instructions") });
  const [draft, setDraft] = useState<string | null>(null);
  const save = useMutation({ mutationFn: (text: string) => api(z.unknown(), "/v1/settings/instructions", { method: "PUT", body: { text } }), onSuccess: () => { setDraft(null); return queryClient.invalidateQueries({ queryKey: ["instructions"] }); } });
  if (!current.data) return <ErrorText error={current.error} />;
  const text = draft ?? current.data.text;
  return (
    <Card title="Standing instructions" description="How everyone's assistant should work, for example what to cite and what to ask before doing. Workspaces read them at the start of a task.">
      <form className="grid gap-3" onSubmit={(event: FormEvent) => { event.preventDefault(); save.mutate(text); }}>
        <textarea className={`${inputClass} h-40`} value={text} maxLength={8000} onChange={(event) => setDraft(event.target.value)} disabled={!canEdit} placeholder="Answer from company knowledge when you can and cite the document. Ask before sending anything outside the organization." />
        {canEdit ? <div className="flex items-center gap-3"><Button type="submit" disabled={save.isPending || draft === null}>Save</Button><span className="text-xs text-slate-500">{text.length.toLocaleString()} / 8,000</span></div> : null}
        <ErrorText error={save.error} />
      </form>
    </Card>
  );
}

function SignInHealth() {
  const health = useQuery({ queryKey: ["sign-in-health"], queryFn: () => api(healthSchema, "/v1/settings/sign-in-health") });
  if (!health.data) return <ErrorText error={health.error} />;
  const { identityProvider: idp, directorySync, refusedLastDay, recentRefusals } = health.data;
  const certDays = idp?.method === "saml" && idp.certificateExpiresAt ? Math.floor((new Date(idp.certificateExpiresAt).getTime() - Date.now()) / DAY_MS) : null;
  return (
    <Card title="Sign-in health" description="Checked when you open this page. Reference codes match what people see on the sign-in page.">
      <ul className="grid gap-2 text-sm">
        <li className="flex flex-wrap items-center justify-between gap-2"><span>Sign-in service</span>{!idp ? <Badge tone="amber">Not set up</Badge> : idp.method === "oidc" ? (idp.ok ? <Badge tone="green">Answering · {idp.latencyMs} ms</Badge> : <Badge tone="red">{idp.error ?? "Not answering"}</Badge>) : idp.error ? <Badge tone="red">{idp.error}</Badge> : <Badge tone={certDays !== null && certDays < 30 ? "amber" : "green"}>SAML certificate valid until {formatDate(idp.certificateExpiresAt)}</Badge>}</li>
        {idp?.method === "oidc" ? <li className="flex flex-wrap items-center justify-between gap-2"><span>Clocks agree</span>{idp.clockSkewSeconds === null ? <Badge tone="slate">Couldn't tell</Badge> : Math.abs(idp.clockSkewSeconds) > 60 ? <Badge tone="red">{idp.clockSkewSeconds} s apart: sign-ins will fail</Badge> : <Badge tone="green">Within {Math.abs(idp.clockSkewSeconds)} s</Badge>}</li> : null}
        <li className="flex flex-wrap items-center justify-between gap-2"><span>Directory sync</span>{directorySync.tokenSet ? <Badge tone="green">Last change {formatDate(directorySync.lastChangeAt)}</Badge> : <Badge tone="amber">No SCIM token yet</Badge>}</li>
        <li className="flex flex-wrap items-center justify-between gap-2"><span>Refused in the last day</span><Badge tone={refusedLastDay ? "amber" : "green"}>{refusedLastDay}</Badge></li>
      </ul>
      <h3 className="mb-2 mt-5 text-sm font-medium">Latest refused sign-ins</h3>
      {recentRefusals.length === 0 ? <Empty>No refused sign-ins.</Empty> : (
        <table className="w-full text-left text-sm">
          <thead className="text-xs text-slate-500"><tr><th className="py-2">When</th><th>Who</th><th>Why</th><th>Code</th></tr></thead>
          <tbody>{recentRefusals.map((row, index) => <tr key={`${row.at}-${index}`} className="border-t border-slate-100"><td className="py-2 text-xs">{formatDate(row.at)}</td><td>{row.email ?? "—"}</td><td>{row.reason ?? row.action}</td><td className="font-mono text-xs">{row.ref ?? "—"}</td></tr>)}</tbody>
        </table>
      )}
    </Card>
  );
}

export function Settings({ me }: { me: Me }) {
  const owner = me.role === "owner";
  return (
    <div className="grid gap-5">
      <SignInHealth />
      <Branding canEdit={owner} />
      <Instructions canEdit={owner} />
    </div>
  );
}

/** For admins until everything is done: what is left before people sign in. */
export function SetupChecklist({ go }: { go: (page: string) => void }) {
  const checklist = useQuery({ queryKey: ["setup-checklist"], queryFn: () => api(checklistSchema, "/v1/setup-checklist") });
  if (!checklist.data || checklist.data.done === checklist.data.total) return null;
  return (
    <Card title={`Finish setting up · ${checklist.data.done} of ${checklist.data.total}`} description="Each step can be changed later.">
      <ol className="grid gap-2 text-sm">
        {checklist.data.steps.map((step) => (
          <li key={step.id} className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-slate-200 px-3 py-2">
            <span><span className="font-medium">{step.title}</span><span className="block text-xs text-slate-500">{step.hint}</span></span>
            {step.done ? <Badge tone="green">Done</Badge> : <Button tone="secondary" onClick={() => go(step.page)}>Open</Button>}
          </li>
        ))}
      </ol>
    </Card>
  );
}
