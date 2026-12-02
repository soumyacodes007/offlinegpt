import type { Database } from "@offlinegpt-platform/db";
import type { Config } from "./config";
import type { Ocr } from "./knowledge/ocr";
import type { AuditLine } from "./syslog";
import type { WorkspaceService } from "./workspaces/service";

/** Everything a route needs from the outside world, so tests can replace it. */
export type Deps = {
  db: Database;
  config: Config;
  now: () => Date;
  fetch: (input: string | URL | Request, init?: RequestInit) => Promise<Response>;
  /** Null when the deployment runs no workspaces. */
  workspaces: WorkspaceService | null;
  /** Reads scanned PDF pages; null when OCR is off. */
  ocr: Ocr | null;
  /** Receives every stored audit event, e.g. to forward it to syslog. */
  auditSink?: (event: AuditLine) => void;
};
