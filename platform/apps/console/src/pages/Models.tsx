import { useQuery } from "@tanstack/react-query";
import { z } from "zod";
import { api } from "../api";
import { Badge, Card, Empty, ErrorText, formatDate } from "../ui";

const modelSchema = z.object({
  alias: z.string(),
  displayName: z.string(),
  contextLength: z.number(),
  ok: z.boolean(),
  latencyMs: z.number().nullable(),
  error: z.string().nullable(),
  week: z.object({ calls: z.number(), failed: z.number(), tokens: z.number(), people: z.number() }),
  price: z.object({ inputPerMillion: z.number(), outputPerMillion: z.number() }).nullable(),
  currency: z.string(),
  dailyTokensPerMember: z.number().nullable(),
  rules: z.number(),
});
const screenSchema = z.object({ gateway: z.enum(["ok", "unreachable", "not_configured"]), models: z.array(modelSchema) });

const money = (value: number, currency: string) => new Intl.NumberFormat(undefined, { style: "currency", currency }).format(value);

/** The models your gateway serves and whether they answer right now. Models are set in the gateway's MODELS setting. */
export function Models() {
  const screen = useQuery({ queryKey: ["models"], queryFn: () => api(screenSchema, "/v1/models"), refetchInterval: 30_000 });
  if (!screen.data) return <ErrorText error={screen.error} />;
  const { gateway, models } = screen.data;
  return (
    <Card title="Models" description={`The models people can use, checked every 30 seconds. Last checked ${formatDate(new Date(screen.dataUpdatedAt).toISOString())}. Add or remove models in the model gateway's settings.`}>
      {gateway === "not_configured" ? <Empty>The model gateway's address isn't set for this console. Set MODEL_GATEWAY_URL on the control service.</Empty> : null}
      {gateway === "unreachable" ? <p className="text-sm"><Badge tone="red">Gateway not answering</Badge> Nobody can use a model until it is back. Check that the model-gateway service is running.</p> : null}
      {models.length ? (
        <table className="w-full text-left text-sm">
          <thead className="text-xs text-slate-500"><tr><th className="py-2">Model</th><th>Status</th><th className="text-right">Context</th><th className="text-right">Calls (7 days)</th><th className="text-right">People</th><th>Price per million</th><th>Daily limit</th><th className="text-right">Rules</th></tr></thead>
          <tbody>{models.map((model) => (
            <tr key={model.alias} className="border-t border-slate-100">
              <td className="py-2"><p className="font-medium">{model.displayName}</p><p className="font-mono text-xs text-slate-500">{model.alias}</p></td>
              <td>{model.ok ? <Badge tone="green">Answering · {model.latencyMs} ms</Badge> : <Badge tone="red">{model.error ?? "Down"}</Badge>}</td>
              <td className="text-right tabular-nums">{model.contextLength.toLocaleString()}</td>
              <td className="text-right tabular-nums">{model.week.calls.toLocaleString()}{model.week.failed ? <span className="text-red-700"> ({model.week.failed} failed)</span> : null}</td>
              <td className="text-right tabular-nums">{model.week.people}</td>
              <td className="text-xs">{model.price ? `${money(model.price.inputPerMillion, model.currency)} in · ${money(model.price.outputPerMillion, model.currency)} out` : "Not priced"}</td>
              <td className="text-xs">{model.dailyTokensPerMember ? `${model.dailyTokensPerMember.toLocaleString()} tokens/person` : "None"}</td>
              <td className="text-right tabular-nums">{model.rules}</td>
            </tr>
          ))}</tbody>
        </table>
      ) : null}
    </Card>
  );
}
