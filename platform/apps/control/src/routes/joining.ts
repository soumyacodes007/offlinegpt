import { and, asc, eq, gt, isNull } from "drizzle-orm";
import type { Context, Hono } from "hono";
import { deleteCookie, getCookie, setCookie } from "hono/cookie";
import { invites, joinRequests, members, teamMembers, teams } from "@offlinegpt-platform/db";
import { randomBytes } from "node:crypto";
import { z } from "zod";
import { audit } from "../audit";
import { newId, randomToken, sha256 } from "../crypto";
import type { Deps } from "../deps";
import { access, fail, readJson, type AppEnv } from "../http";
import type { Member } from "../sessions";
import type { SsoIdentity } from "./sso";

/** Lets a person the identity provider knows, but this workspace doesn't, ask for access without signing in again. */
const JOIN_COOKIE = "ogp_join";
const JOIN_COOKIE_MS = 30 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;

/** A code like SI-4F09A2 people can read out to the helpdesk; also stored in the audit event. */
export function referenceCode(): string {
  return `SI-${randomBytes(3).toString("hex").toUpperCase()}`;
}

/**
 * Create the member an admin invited, if there is a live invite for this email.
 * The identity provider has vouched for the email, so the email is what admits them;
 * the link only tells them where to go.
 */
export async function acceptInvite(deps: Deps, identity: SsoIdentity, method: "oidc" | "saml"): Promise<Member | null> {
  const [externalId] = identity.ids.filter(Boolean);
  if (!identity.email || !externalId) return null;
  const now = deps.now();
  const [invite] = await deps.db.select().from(invites)
    .where(and(eq(invites.email, identity.email), isNull(invites.acceptedAt), isNull(invites.revokedAt), gt(invites.expiresAt, now)))
    .orderBy(asc(invites.createdAt)).limit(1);
  if (!invite) return null;
  const id = newId("mem");
  await deps.db.transaction(async (tx) => {
    await tx.insert(members).values({ id, email: identity.email ?? invite.email, name: identity.name?.trim() || invite.email, externalId, role: invite.role, createdAt: now });
    if (invite.teamId) await tx.insert(teamMembers).values({ teamId: invite.teamId, memberId: id });
    await tx.update(invites).set({ acceptedAt: now }).where(eq(invites.id, invite.id));
  });
  await audit(deps, "system", "invite.accepted", { inviteId: invite.id, memberId: id, email: invite.email, method });
  const [member] = await deps.db.select().from(members).where(eq(members.id, id)).limit(1);
  return member ?? null;
}

/** Keep a draft request for someone just refused, and give their browser the key to send it. */
export async function draftJoinRequest(deps: Deps, c: Context, identity: SsoIdentity, ref: string): Promise<void> {
  if (!identity.email) return;
  const token = randomToken(32);
  await deps.db.insert(joinRequests).values({
    id: newId("join"),
    email: identity.email,
    name: identity.name?.trim() || identity.email,
    externalId: identity.ids.find(Boolean) ?? null,
    tokenHash: sha256(token),
    ref,
    createdAt: deps.now(),
  });
  setCookie(c, JOIN_COOKIE, token, {
    httpOnly: true,
    sameSite: "Lax",
    secure: deps.config.publicUrl.protocol === "https:",
    path: "/",
    expires: new Date(deps.now().getTime() + JOIN_COOKIE_MS),
  });
}

async function requestFromCookie(deps: Deps, c: Context) {
  const token = getCookie(c, JOIN_COOKIE);
  if (!token) return null;
  const [request] = await deps.db.select().from(joinRequests).where(eq(joinRequests.tokenHash, sha256(token))).limit(1);
  if (!request || request.createdAt.getTime() + JOIN_COOKIE_MS < deps.now().getTime()) return null;
  return request;
}

const sendSchema = z.object({ note: z.string().trim().max(500).optional() });
const approveSchema = z.object({ teamId: z.string().min(1).optional() });
const inviteSchema = z.object({
  email: z.email().transform((value) => value.toLowerCase()),
  role: z.enum(["admin", "member"]).default("member"),
  teamId: z.string().min(1).optional(),
  days: z.number().int().min(1).max(30).default(7),
});

async function requireTeam(deps: Deps, teamId: string | undefined): Promise<void> {
  if (!teamId) return;
  const [team] = await deps.db.select({ id: teams.id }).from(teams).where(eq(teams.id, teamId)).limit(1);
  if (!team) fail(404, "team_not_found", "That team doesn't exist.");
}

async function requireNewEmail(deps: Deps, email: string): Promise<void> {
  const [existing] = await deps.db.select({ active: members.active }).from(members).where(eq(members.email, email)).limit(1);
  if (existing?.active) fail(409, "already_member", "This person already has an account.");
  if (existing) fail(409, "member_deactivated", "This person's account is turned off. Turn it back on in your identity provider.");
}

export function registerJoiningRoutes(app: Hono<AppEnv>, deps: Deps) {
  /** The refused person's own request, for the Ask for access screen. */
  app.get("/auth/join-request", access(deps, "public"), async (c) => {
    const request = await requestFromCookie(deps, c);
    if (!request) fail(404, "no_request", "Sign in again to ask for access.");
    return c.json({ email: request.email, name: request.name, ref: request.ref, status: request.status });
  });

  app.post("/auth/join-request", access(deps, "public"), async (c) => {
    const body = await readJson(c, sendSchema);
    const request = await requestFromCookie(deps, c);
    if (!request) fail(404, "no_request", "Sign in again to ask for access.");
    if (request.status !== "draft") return c.json({ status: request.status });
    // One open request per person: a second attempt joins the first instead of piling up.
    const [open] = await deps.db.select({ id: joinRequests.id }).from(joinRequests).where(and(eq(joinRequests.email, request.email), eq(joinRequests.status, "pending"))).limit(1);
    if (!open) {
      await deps.db.update(joinRequests).set({ status: "pending", note: body.note || null, sentAt: deps.now() }).where(eq(joinRequests.id, request.id));
      await audit(deps, "system", "join_request.sent", { requestId: request.id, email: request.email, ref: request.ref });
    }
    deleteCookie(c, JOIN_COOKIE, { path: "/" });
    return c.json({ status: "pending" });
  });

  app.get("/v1/join-requests", access(deps, { permission: "people" }), async (c) => {
    const rows = await deps.db.select({ id: joinRequests.id, email: joinRequests.email, name: joinRequests.name, note: joinRequests.note, ref: joinRequests.ref, sentAt: joinRequests.sentAt })
      .from(joinRequests).where(eq(joinRequests.status, "pending")).orderBy(asc(joinRequests.sentAt));
    return c.json({ requests: rows });
  });

  app.post("/v1/join-requests/:id/approve", access(deps, { permission: "people" }), async (c) => {
    const body = await readJson(c, approveSchema);
    const [request] = await deps.db.select().from(joinRequests).where(eq(joinRequests.id, c.req.param("id"))).limit(1);
    if (!request || request.status !== "pending") fail(404, "not_found", "No open request with that id.");
    await requireTeam(deps, body.teamId);
    await requireNewEmail(deps, request.email);
    const id = newId("mem");
    const now = deps.now();
    await deps.db.transaction(async (tx) => {
      await tx.insert(members).values({ id, email: request.email, name: request.name, externalId: request.externalId, createdAt: now });
      if (body.teamId) await tx.insert(teamMembers).values({ teamId: body.teamId, memberId: id });
      await tx.update(joinRequests).set({ status: "approved", decidedBy: c.get("member").id, decidedAt: now }).where(eq(joinRequests.id, request.id));
    });
    await audit(deps, c.get("member").id, "join_request.approved", { requestId: request.id, memberId: id, email: request.email, teamId: body.teamId ?? null });
    return c.json({ memberId: id });
  });

  app.post("/v1/join-requests/:id/decline", access(deps, { permission: "people" }), async (c) => {
    const [request] = await deps.db.select().from(joinRequests).where(eq(joinRequests.id, c.req.param("id"))).limit(1);
    if (!request || request.status !== "pending") fail(404, "not_found", "No open request with that id.");
    await deps.db.update(joinRequests).set({ status: "declined", decidedBy: c.get("member").id, decidedAt: deps.now() }).where(eq(joinRequests.id, request.id));
    await audit(deps, c.get("member").id, "join_request.declined", { requestId: request.id, email: request.email });
    return c.body(null, 204);
  });

  /** Invite someone by email; the link is shown once. Making an admin takes an owner. */
  app.post("/v1/invites", access(deps, { permission: "people" }), async (c) => {
    const body = await readJson(c, inviteSchema);
    const actor = c.get("member");
    if (body.role === "admin" && actor.role !== "owner") fail(403, "owner_only", "Only an owner can invite an admin.");
    await requireTeam(deps, body.teamId);
    await requireNewEmail(deps, body.email);
    const token = randomToken(32);
    const now = deps.now();
    const invite = { id: newId("inv"), email: body.email, role: body.role, teamId: body.teamId ?? null, createdBy: actor.id, createdAt: now, expiresAt: new Date(now.getTime() + body.days * DAY_MS) };
    await deps.db.transaction(async (tx) => {
      // A new invite replaces any earlier one for the same person.
      await tx.update(invites).set({ revokedAt: now }).where(and(eq(invites.email, body.email), isNull(invites.acceptedAt), isNull(invites.revokedAt)));
      await tx.insert(invites).values({ ...invite, tokenHash: sha256(token) });
    });
    await audit(deps, actor.id, "invite.created", { inviteId: invite.id, email: invite.email, role: invite.role, teamId: invite.teamId, expiresAt: invite.expiresAt.toISOString() });
    return c.json({ invite, link: new URL(`/?invite=${token}`, deps.config.publicUrl).toString() }, 201);
  });

  app.get("/v1/invites", access(deps, { permission: "people" }), async (c) => {
    const rows = await deps.db.select({ id: invites.id, email: invites.email, role: invites.role, teamId: invites.teamId, createdAt: invites.createdAt, expiresAt: invites.expiresAt })
      .from(invites).where(and(isNull(invites.acceptedAt), isNull(invites.revokedAt), gt(invites.expiresAt, deps.now()))).orderBy(asc(invites.createdAt));
    return c.json({ invites: rows });
  });

  app.delete("/v1/invites/:id", access(deps, { permission: "people" }), async (c) => {
    const revoked = await deps.db.update(invites).set({ revokedAt: deps.now() })
      .where(and(eq(invites.id, c.req.param("id")), isNull(invites.acceptedAt), isNull(invites.revokedAt))).returning({ email: invites.email });
    if (!revoked.length) fail(404, "not_found", "No open invite with that id.");
    await audit(deps, c.get("member").id, "invite.revoked", { inviteId: c.req.param("id"), email: revoked[0]?.email ?? null });
    return c.body(null, 204);
  });

  /** What an invite link is for, so the sign-in page can greet the person. Says nothing about spent links. */
  app.get("/auth/invites/:token", access(deps, "public"), async (c) => {
    const [invite] = await deps.db.select({ email: invites.email, expiresAt: invites.expiresAt }).from(invites)
      .where(and(eq(invites.tokenHash, sha256(c.req.param("token"))), isNull(invites.acceptedAt), isNull(invites.revokedAt), gt(invites.expiresAt, deps.now()))).limit(1);
    if (!invite) fail(404, "invite_invalid", "This invite link has expired or was already used. Ask whoever invited you for a new one.");
    return c.json({ email: invite.email, expiresAt: invite.expiresAt });
  });
}
