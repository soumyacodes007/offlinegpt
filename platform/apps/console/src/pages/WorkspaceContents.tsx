import { useQuery } from "@tanstack/react-query";
import { z } from "zod";
import { api } from "../api";
import { Badge, Empty, ErrorText, formatDate } from "../ui";

const contentsSchema = z.union([
  z.object({ running: z.literal(false) }),
  z.object({
    running: z.literal(true),
    sessions: z.array(z.object({ id: z.string(), title: z.string(), createdAt: z.string(), updatedAt: z.string() })),
    schedule: z.array(z.object({ id: z.string(), title: z.string(), state: z.string(), nextRunAt: z.string().nullable() })),
    files: z.array(z.object({ path: z.string(), size: z.number(), updatedAt: z.string() })),
  }),
]);

const size = (bytes: number) => (bytes < 1024 ? `${bytes} B` : bytes < 1024 * 1024 ? `${(bytes / 1024).toFixed(1)} KB` : `${(bytes / 1024 / 1024).toFixed(1)} MB`);

/** Chat titles, scheduled tasks and produced files of one running workspace. Opening this is recorded in the audit log. */
export function WorkspaceContents({ memberId, name }: { memberId: string; name: string }) {
  const contents = useQuery({ queryKey: ["workspace-contents", memberId], queryFn: () => api(contentsSchema, `/v1/workspaces/${encodeURIComponent(memberId)}/contents`) });
  if (!contents.data) return <ErrorText error={contents.error} />;
  if (!contents.data.running) return <Empty>{name}'s workspace is stopped. It shows its contents while it runs.</Empty>;
  const { sessions, schedule, files } = contents.data;
  return (
    <div className="grid gap-4 rounded-lg bg-slate-50 p-4 text-sm">
      <p className="text-xs text-slate-500">Titles and times only, never what was said. This look is in the audit log.</p>
      <section>
        <h3 className="mb-1 font-medium">Chats ({sessions.length})</h3>
        {sessions.length ? <ul className="grid gap-1">{sessions.slice(0, 20).map((session) => <li key={session.id} className="flex justify-between gap-3"><span>{session.title || "Untitled chat"}</span><span className="text-xs text-slate-500">{formatDate(session.updatedAt)}</span></li>)}</ul> : <p className="text-slate-500">No chats yet.</p>}
      </section>
      <section>
        <h3 className="mb-1 font-medium">Scheduled tasks ({schedule.length})</h3>
        {schedule.length ? <ul className="grid gap-1">{schedule.map((task) => <li key={task.id} className="flex justify-between gap-3"><span>{task.title} <Badge tone={task.state === "active" ? "green" : "slate"}>{task.state}</Badge></span><span className="text-xs text-slate-500">{task.nextRunAt ? `Next ${formatDate(task.nextRunAt)}` : "Not scheduled"}</span></li>)}</ul> : <p className="text-slate-500">No scheduled tasks.</p>}
      </section>
      <section>
        <h3 className="mb-1 font-medium">Files it made ({files.length})</h3>
        {files.length ? <ul className="grid gap-1">{files.slice(0, 20).map((file) => <li key={file.path} className="flex justify-between gap-3"><span className="font-mono text-xs">{file.path}</span><span className="text-xs text-slate-500">{size(file.size)} · {formatDate(file.updatedAt)}</span></li>)}</ul> : <p className="text-slate-500">No files yet.</p>}
      </section>
    </div>
  );
}
