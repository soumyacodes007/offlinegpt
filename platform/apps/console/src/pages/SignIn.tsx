import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useState, type FormEvent, type ReactNode } from "react";
import { z } from "zod";
import { api } from "../api";

/**
 * The sign-in page, in the desktop app's welcome-screen style: one card, one
 * clear next step. Problems come back from the server as ?signin=<reason>&ref=<code>.
 */
const infoSchema = z.object({ organization: z.string().nullable(), helpdesk: z.string().nullable(), notice: z.string().nullable(), sso: z.enum(["oidc", "saml"]).nullable(), needsSetup: z.boolean() });
type Info = z.infer<typeof infoSchema>;
const joinSchema = z.object({ email: z.string(), name: z.string(), ref: z.string(), status: z.enum(["draft", "pending", "approved", "declined"]) });

const primary = "inline-flex h-12 items-center justify-center rounded-full bg-neutral-900 px-6 text-[15px] font-medium text-white transition hover:bg-neutral-700 disabled:opacity-50";
const secondary = "inline-flex h-12 items-center justify-center rounded-full border border-neutral-300 bg-white px-6 text-[15px] font-medium text-neutral-900 transition hover:bg-neutral-100";
const input = "h-12 w-full rounded-xl border border-neutral-300 bg-white px-4 text-[15px] outline-none focus:border-neutral-900";

const params = new URLSearchParams(window.location.search);
const startUrl = (extra: Record<string, string> = {}) => `/auth/sso/start?${new URLSearchParams({ returnTo: `/${window.location.hash}`, ...extra }).toString()}`;

type Problem = { title: string; text: string; tone: "red" | "amber"; retry?: boolean; otherAccount?: boolean };
const PROBLEMS: Record<string, Problem> = {
  inactive: { title: "Your account is turned off", text: "Your organization switched off your access to this workspace. If that's a mistake, IT can turn it back on.", tone: "red" },
  no_email: { title: "We couldn't tell who you are", text: "Your sign-in service didn't share your email address. IT needs to include the email claim for this app.", tone: "red" },
  expired: { title: "That sign-in took too long", text: "Sign-in links only last a few minutes. Start again and it should go straight through.", tone: "amber", retry: true },
  clock: { title: "A clock is wrong", text: "This server and your sign-in service disagree about the time, so the sign-in looked expired. IT should check the clock on both.", tone: "amber", retry: true },
  idp_error: { title: "Sign-in didn't finish", text: "Your sign-in service's answer couldn't be checked. Try again; if it keeps happening, give IT the code below.", tone: "red", retry: true },
  idp_down: { title: "Can't reach your sign-in service", text: "This server couldn't reach your organization's sign-in service. It may be down for a moment.", tone: "amber", retry: true },
  idp_denied: { title: "This app isn't assigned to you", text: "Your sign-in service said you can't use this workspace. Ask IT to assign it to your account.", tone: "red", otherAccount: true },
};

function Shell({ info, children, footer }: { info: Info | undefined; children: ReactNode; footer?: ReactNode }) {
  return (
    <div className="relative flex min-h-screen items-center justify-center bg-neutral-50 p-6 text-neutral-900">
      <div aria-hidden className="pointer-events-none absolute inset-0 opacity-10" style={{ backgroundImage: "radial-gradient(#171717 1px, transparent 1px)", backgroundSize: "6px 6px" }} />
      <main className="relative w-full max-w-[600px] rounded-3xl border border-neutral-200 bg-white px-8 py-10 shadow-sm sm:px-14">
        <div className="mb-10 flex items-center justify-between gap-3">
          <span className="flex items-center gap-2 text-[15px] font-semibold"><svg width="24" height="24" viewBox="0 0 24 24" aria-hidden><circle cx="12" cy="12" r="10" fill="none" stroke="currentColor" strokeWidth="3" /><circle cx="12" cy="12" r="3.5" fill="currentColor" /></svg>OfflineGPT</span>
          {info?.organization ? <span className="rounded-full border border-neutral-200 px-3 py-1 text-xs text-neutral-600">{info.organization}</span> : null}
        </div>
        {children}
        {footer ? <div className="mt-10 border-t border-neutral-100 pt-5 text-sm text-neutral-500">{footer}</div> : null}
      </main>
    </div>
  );
}

function Heading({ title, text, dot }: { title: string; text?: ReactNode; dot?: "red" | "amber" | "green" }) {
  const dots = { red: "bg-red-500", amber: "bg-amber-500", green: "bg-emerald-500" };
  return (
    <>
      {dot ? <span className={`mb-4 block h-2.5 w-2.5 rounded-full ${dots[dot]}`} /> : null}
      <h1 className="text-[36px] font-semibold leading-[44px] tracking-[-0.03em]">{title}</h1>
      {text ? <p className="mt-3 text-[15px] leading-6 text-neutral-500">{text}</p> : null}
    </>
  );
}

/** IT contact and the reference code, on every problem screen. */
function HelpFooter({ info, reference }: { info: Info | undefined; reference: string | null }) {
  const [copied, setCopied] = useState(false);
  return (
    <div className="flex flex-wrap items-center justify-between gap-3">
      <span>{info?.helpdesk ? <>Need help? {info.helpdesk}</> : "Need help? Contact your IT team."}</span>
      {reference ? (
        <span className="flex items-center gap-2">
          <span className="font-mono text-neutral-700">{reference}</span>
          <button type="button" className="text-neutral-900 underline" onClick={() => void navigator.clipboard.writeText(reference).then(() => setCopied(true))}>{copied ? "Copied" : "Copy"}</button>
        </span>
      ) : null}
    </div>
  );
}

function AskForAccess({ info, reference }: { info: Info | undefined; reference: string | null }) {
  const request = useQuery({ queryKey: ["join-request"], queryFn: () => api(joinSchema, "/auth/join-request"), retry: false });
  const [note, setNote] = useState("");
  const send = useMutation({ mutationFn: () => api(z.object({ status: z.string() }), "/auth/join-request", { method: "POST", body: { note } }) });
  const sent = send.isSuccess || request.data?.status === "pending";
  const footer = <HelpFooter info={info} reference={reference} />;
  if (sent) return <Shell info={info} footer={footer}><Heading dot="green" title="Request sent" text="An admin will see it in the console under People. Once they let you in, sign in again here." /></Shell>;
  return (
    <Shell info={info} footer={footer}>
      <Heading dot="amber" title="You don't have access yet" text={request.data ? <><span className="font-medium text-neutral-900">{request.data.email}</span> signed in with your organization, but has no account in this workspace.</> : "You signed in with your organization, but have no account in this workspace."} />
      {request.data ? (
        <form className="mt-8 grid gap-3" onSubmit={(event: FormEvent) => { event.preventDefault(); send.mutate(); }}>
          <textarea className="min-h-24 w-full rounded-xl border border-neutral-300 px-4 py-3 text-[15px] outline-none focus:border-neutral-900" placeholder="Anything the admin should know, e.g. your team (optional)" value={note} maxLength={500} onChange={(event) => setNote(event.target.value)} />
          {send.error ? <p className="text-sm text-red-700">{send.error.message}</p> : null}
          <div className="flex flex-wrap gap-3"><button type="submit" className={primary} disabled={send.isPending}>Ask for access</button><a className={secondary} href={startUrl({ prompt: "select_account" })}>Use a different account</a></div>
        </form>
      ) : (
        <div className="mt-8 flex flex-wrap gap-3"><a className={primary} href={startUrl()}>Sign in again to ask for access</a><a className={secondary} href={startUrl({ prompt: "select_account" })}>Use a different account</a></div>
      )}
    </Shell>
  );
}

function Invite({ info, token }: { info: Info | undefined; token: string }) {
  const invite = useQuery({ queryKey: ["invite", token], queryFn: () => api(z.object({ email: z.string(), expiresAt: z.string() }), `/auth/invites/${encodeURIComponent(token)}`), retry: false });
  if (invite.isPending) return <Shell info={info}><Heading title="Checking your invite…" /></Shell>;
  if (!invite.data) return <Shell info={info} footer={<HelpFooter info={info} reference={null} />}><Heading dot="amber" title="This invite link doesn't work" text={invite.error?.message ?? "Ask whoever invited you for a new link."} /></Shell>;
  return (
    <Shell info={info}>
      <Heading title={`You're invited${info?.organization ? ` to ${info.organization}` : ""}`} text={<>Sign in with your organization account as <span className="font-medium text-neutral-900">{invite.data.email}</span>. Your workspace is set up the first time you sign in.</>} />
      <div className="mt-8"><a className={primary} href={startUrl()}>Continue with single sign-on</a></div>
    </Shell>
  );
}

/** The first owner's account, made with the SETUP_CODE the server's log points to. Also the break-glass password sign-in. */
function PasswordForm({ info, setup }: { info: Info | undefined; setup: boolean }) {
  const queryClient = useQueryClient();
  const [form, setForm] = useState({ name: "", email: "", password: "", code: "" });
  const submit = useMutation({
    mutationFn: () => (setup ? api(z.unknown(), "/setup", { method: "POST", body: form }) : api(z.unknown(), "/auth/local", { method: "POST", body: { email: form.email, password: form.password } })),
    onSuccess: () => { window.history.replaceState(null, "", "/"); return queryClient.invalidateQueries({ queryKey: ["me"] }); },
  });
  const field = (key: keyof typeof form, label: string, type = "text", hint?: string) => (
    <label className="grid gap-1.5 text-sm font-medium text-neutral-700">{label}<input className={input} type={type} value={form[key]} onChange={(event) => setForm({ ...form, [key]: event.target.value })} required />{hint ? <span className="text-xs font-normal text-neutral-500">{hint}</span> : null}</label>
  );
  return (
    <Shell info={info}>
      <Heading title={setup ? "Set up your workspace" : "Owner sign-in"} text={setup ? "Create the owner account. Everyone else signs in with your organization's single sign-on." : "For when single sign-on is down. Only the owner's password works here."} />
      <form className="mt-8 grid gap-4" onSubmit={(event: FormEvent) => { event.preventDefault(); submit.mutate(); }}>
        {setup ? field("name", "Your name") : null}
        {field("email", "Email", "email", setup ? "Must match OWNER_EMAIL in the server settings." : undefined)}
        {field("password", "Password", "password", setup ? "At least 12 characters. Keep it somewhere safe; it is the break-glass way in." : undefined)}
        {setup ? field("code", "Setup code", "password", "The SETUP_CODE from the server settings.") : null}
        {submit.error ? <p className="text-sm text-red-700">{submit.error.message}</p> : null}
        <div><button type="submit" className={primary} disabled={submit.isPending}>{setup ? "Create owner account" : "Sign in"}</button></div>
      </form>
    </Shell>
  );
}

export function SignIn() {
  const info = useQuery({ queryKey: ["sign-in-info"], queryFn: () => api(infoSchema, "/auth/info") });
  const problem = params.get("signin");
  const reference = params.get("ref");
  const invite = params.get("invite");
  const quiet = problem !== null || invite !== null || params.has("local") || params.has("setup");
  // The approved flow: with one sign-in method and nothing to say, go straight to it.
  const autoRedirect = Boolean(info.data?.sso) && !info.data?.needsSetup && !quiet;
  useEffect(() => {
    if (autoRedirect) window.location.assign(startUrl());
  }, [autoRedirect]);

  if (info.isPending) return <Shell info={undefined}><Heading title="Loading…" /></Shell>;
  if (info.data?.needsSetup || params.has("setup")) return <PasswordForm info={info.data} setup={Boolean(info.data?.needsSetup)} />;
  if (params.has("local")) return <PasswordForm info={info.data} setup={false} />;
  if (invite) return <Invite info={info.data} token={invite} />;
  if (problem === "unknown") return <AskForAccess info={info.data} reference={reference} />;
  const known = problem ? PROBLEMS[problem] : undefined;
  if (known) {
    return (
      <Shell info={info.data} footer={<HelpFooter info={info.data} reference={reference} />}>
        <Heading dot={known.tone} title={known.title} text={known.text} />
        <div className="mt-8 flex flex-wrap gap-3">
          {known.retry ? <a className={primary} href={startUrl()}>Try again</a> : null}
          {known.otherAccount ? <a className={known.retry ? secondary : primary} href={startUrl({ prompt: "select_account" })}>Use a different account</a> : null}
        </div>
      </Shell>
    );
  }
  if (!info.data?.sso) {
    return (
      <Shell info={info.data} footer={<HelpFooter info={info.data} reference={null} />}>
        <Heading title="Single sign-on isn't set up yet" text="IT needs to connect this workspace to your organization's sign-in service before people can use it." />
      </Shell>
    );
  }
  return (
    <Shell info={info.data}>
      <Heading title={`Sign in${info.data.organization ? ` to ${info.data.organization}` : ""}`} text="Taking you to your organization's sign-in…" />
      <div className="mt-8"><a className={primary} href={startUrl()}>Continue with single sign-on</a></div>
      {info.data.notice ? <p className="mt-6 text-sm text-neutral-500">{info.data.notice}</p> : null}
    </Shell>
  );
}
