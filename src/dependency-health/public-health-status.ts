export type DependencyCriticality = "critical" | "optional";
export type DependencyState = "up" | "down";
export type PublicHealth = "ok" | "degraded" | "down";

export interface DependencyStatus {
  name: string;
  criticality: DependencyCriticality;
  state: DependencyState;
}

export interface PublicHealthStatus {
  status: PublicHealth;
  /** Names only; internal details are never exposed publicly. */
  failing: string[];
}

/** Down if any critical dependency is down, degraded if only optional ones are. */
export function computePublicHealth(deps: DependencyStatus[]): PublicHealthStatus {
  const failing = deps.filter((d) => d.state === "down");
  const criticalDown = failing.some((d) => d.criticality === "critical");
  return {
    status: criticalDown ? "down" : failing.length > 0 ? "degraded" : "ok",
    failing: failing.map((d) => d.name).sort(),
  };
}

/** HTTP status for the public endpoint: only "down" is a 503. */
export function publicHealthHttpStatus(status: PublicHealth): number {
  return status === "down" ? 503 : 200;
}
