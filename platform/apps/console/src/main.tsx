import { QueryClient, QueryClientProvider, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { StrictMode, useState } from "react";
import { createRoot } from "react-dom/client";
import { api, ApiError, empty, meSchema, type Me } from "./api";
import { Access } from "./pages/Access";
import { Audit, Knowledge, Library, People, Usage } from "./pages/Admin";
import { Home } from "./pages/Home";
import { Models } from "./pages/Models";
import { Errors } from "./pages/Errors";
import { Settings, SetupChecklist } from "./pages/Settings";
import { SignIn } from "./pages/SignIn";
import "./styles.css";

/** Each page and the permissions that open it (any one is enough; none means everyone). */
const PAGES = [
  { id: "home", label: "Home", needs: [] },
  { id: "access", label: "Access", needs: ["access", "requests"] },
  { id: "people", label: "People", needs: ["people"] },
  { id: "knowledge", label: "Knowledge", needs: ["knowledge"] },
  { id: "library", label: "Library", needs: ["library"] },
  { id: "usage", label: "Usage", needs: ["usage"] },
  { id: "models", label: "Models", needs: ["usage"] },
  { id: "audit", label: "Audit log", needs: ["audit"] },
  { id: "errors", label: "Errors", needs: ["audit"] },
  // Owners and admins only; see the filter below.
  { id: "settings", label: "Settings", needs: [] },
] as const;
type PageId = (typeof PAGES)[number]["id"];

function readPage(): PageId {
  const hash = window.location.hash.slice(1);
  return PAGES.find((page) => page.id === hash)?.id ?? "home";
}

function Shell({ me }: { me: Me }) {
  const queryClient = useQueryClient();
  const [page, setPage] = useState<PageId>(readPage);
  const visible = PAGES.filter((item) => (item.id === "settings" ? me.role !== "member" : item.needs.length === 0 || item.needs.some((permission) => me.permissions.includes(permission))));
  const signOut = useMutation({ mutationFn: () => api(empty, "/auth/logout", { method: "POST" }), onSettled: () => queryClient.invalidateQueries({ queryKey: ["me"] }) });
  const go = (id: PageId) => {
    window.location.hash = id;
    setPage(id);
  };
  const current = visible.some((item) => item.id === page) ? page : "home";
  return (
    <div className="min-h-screen">
      <header className="border-b border-slate-200 bg-white">
        <div className="mx-auto flex max-w-6xl flex-wrap items-center justify-between gap-3 px-4 py-3">
          <div className="flex flex-wrap items-center gap-1">
            <span className="mr-4 font-semibold">OfflineGPT Workspace</span>
            {visible.map((item) => (
              <button key={item.id} onClick={() => go(item.id)} className={`rounded-lg px-3 py-1.5 text-sm ${current === item.id ? "bg-slate-900 text-white" : "text-slate-600 hover:bg-slate-100"}`}>{item.label}</button>
            ))}
          </div>
          <button onClick={() => signOut.mutate()} className="text-sm text-slate-600 hover:underline">Sign out</button>
        </div>
      </header>
      <main className="mx-auto max-w-6xl px-4 py-6">
        {current === "home" && me.role !== "member" ? <div className="mb-5"><SetupChecklist go={(id) => { const target = visible.find((item) => item.id === id); if (target) go(target.id); }} /></div> : null}
        {current === "home" ? <Home me={me} /> : null}
        {current === "access" ? <Access me={me} /> : null}
        {current === "people" ? <People me={me} /> : null}
        {current === "knowledge" ? <Knowledge /> : null}
        {current === "library" ? <Library /> : null}
        {current === "usage" ? <Usage me={me} /> : null}
        {current === "models" ? <Models /> : null}
        {current === "audit" ? <Audit /> : null}
        {current === "errors" ? <Errors /> : null}
        {current === "settings" ? <Settings me={me} /> : null}
      </main>
    </div>
  );
}

function App() {
  const me = useQuery({ queryKey: ["me"], queryFn: () => api(meSchema, "/v1/me"), retry: false });
  if (me.isPending) return <p className="p-8 text-sm text-slate-500">Loading…</p>;
  if (me.error instanceof ApiError && me.error.status === 401) return <SignIn />;
  if (me.isError) return <p className="p-8 text-sm text-red-700">Couldn't reach the workspace service. Try again shortly.</p>;
  return <Shell me={me.data} />;
}

const queryClient = new QueryClient({ defaultOptions: { queries: { staleTime: 10_000, refetchOnWindowFocus: false } } });
const root = document.getElementById("root");
if (root) {
  createRoot(root).render(
    <StrictMode>
      <QueryClientProvider client={queryClient}>
        <App />
      </QueryClientProvider>
    </StrictMode>,
  );
}
