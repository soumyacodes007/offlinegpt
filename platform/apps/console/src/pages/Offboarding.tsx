import { useQuery } from "@tanstack/react-query";
import { z } from "zod";
import { api } from "../api";
import { ErrorText } from "../ui";

const previewSchema = z.object({
  member: z.object({ id: z.string(), email: z.string(), name: z.string(), role: z.string(), active: z.boolean() }),
  blocked: z.string().nullable(),
  signedInSessions: z.number(),
  liveKeys: z.number(),
  workspace: z.object({ status: z.string(), filesKeptDays: z.number().nullable() }).nullable(),
  pendingRequests: z.number(),
  rulesNamingThem: z.array(z.object({ kind: z.string(), target: z.string(), effect: z.string() })),
  teams: z.array(z.string()),
});

/** What turning this person off in the directory will do. Deactivation itself happens in the identity provider. */
export function OffboardingPreview({ memberId }: { memberId: string }) {
  const preview = useQuery({ queryKey: ["offboarding", memberId], queryFn: () => api(previewSchema, `/v1/members/${encodeURIComponent(memberId)}/offboarding`) });
  if (!preview.data) return <ErrorText error={preview.error} />;
  const data = preview.data;
  const items = [
    `${data.signedInSessions} signed-in session${data.signedInSessions === 1 ? "" : "s"} end at once.`,
    `${data.liveKeys} model key${data.liveKeys === 1 ? "" : "s"} stop working.`,
    data.workspace ? `Their workspace stops. Its files are kept ${data.workspace.filesKeptDays === null ? "until you delete them" : data.workspace.filesKeptDays === 0 ? "forever" : `for ${data.workspace.filesKeptDays} days`}, then deleted.` : "They have no workspace.",
    data.pendingRequests ? `${data.pendingRequests} open access request${data.pendingRequests === 1 ? "" : "s"} can no longer be approved.` : null,
    data.teams.length ? `They stay listed in ${data.teams.join(", ")} until the directory removes them.` : null,
    data.rulesNamingThem.length ? `${data.rulesNamingThem.length} access rule${data.rulesNamingThem.length === 1 ? "" : "s"} name them (${data.rulesNamingThem.map((rule) => `${rule.effect} ${rule.kind} ${rule.target}`).join("; ")}). They stop mattering, but you may want to remove them.` : null,
  ].filter((item): item is string => item !== null);
  return (
    <div className="rounded-lg bg-slate-50 p-4 text-sm">
      <p className="mb-2 font-medium">If {data.member.name} is turned off in your directory:</p>
      {data.blocked ? <p className="mb-2 text-red-700">{data.blocked}</p> : null}
      <ul className="grid list-disc gap-1 pl-5">{items.map((item) => <li key={item}>{item}</li>)}</ul>
    </div>
  );
}
