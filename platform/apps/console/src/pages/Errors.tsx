import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { z } from "zod";
import { api } from "../api";
import { Badge, Card, Empty, ErrorText, formatDate, inputClass } from "../ui";

const errorSchema = z.object({ at: z.string(), category: z.string(), code: z.string(), message: z.string(), who: z.string().nullable(), ref: z.string().nullable() });

/** Refused sign-ins and failed model calls in one list, so the helpdesk can find a reference code fast. */
export function Errors() {
  const [days, setDays] = useState(7);
  const [find, setFind] = useState("");
  const log = useQuery({ queryKey: ["errors", days], queryFn: () => api(z.object({ errors: z.array(errorSchema) }), `/v1/errors?days=${days}`) });
  const needle = find.trim().toLowerCase();
  const shown = (log.data?.errors ?? []).filter((row) => !needle || `${row.ref ?? ""} ${row.who ?? ""} ${row.code} ${row.message}`.toLowerCase().includes(needle));
  return (
    <Card title="Errors" description="What went wrong lately. Paste a reference code (SI-…) from someone's screen to find their attempt." actions={
      <div className="flex gap-2"><input className={inputClass} placeholder="Code, person or message" value={find} onChange={(event) => setFind(event.target.value)} /><select className={inputClass} value={days} onChange={(event) => setDays(Number(event.target.value))}><option value={1}>Today</option><option value={7}>7 days</option><option value={30}>30 days</option></select></div>
    }>
      <ErrorText error={log.error} />
      {log.data && shown.length === 0 ? <Empty>{needle ? "Nothing matches." : "No errors in this period."}</Empty> : (
        <table className="w-full text-left text-sm">
          <thead className="text-xs text-slate-500"><tr><th className="py-2">When</th><th>Kind</th><th>What happened</th><th>Who</th><th>Code</th></tr></thead>
          <tbody>{shown.map((row, index) => (
            <tr key={`${row.at}-${index}`} className="border-t border-slate-100">
              <td className="py-2 text-xs">{formatDate(row.at)}</td>
              <td><Badge tone={row.category === "sign-in" ? "amber" : "red"}>{row.category}</Badge></td>
              <td>{row.message}</td>
              <td className="text-xs">{row.who ?? "—"}</td>
              <td className="font-mono text-xs">{row.ref ?? "—"}</td>
            </tr>
          ))}</tbody>
        </table>
      )}
    </Card>
  );
}
