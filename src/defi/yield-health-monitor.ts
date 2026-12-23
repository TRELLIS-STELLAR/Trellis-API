import { BadRequestException, ForbiddenException } from "../common/errors/app.exception";
import { Permission, Role, hasPermission } from "../common/guard/roles.enum";

export interface YieldPosition {
  positionId: string;
  collateralUsd: number;
  debtUsd: number;
  liquidationThreshold: number; // e.g. 0.8
}

export interface LiquidationAlert {
  positionId: string;
  healthFactor: number;
  severity: "WARNING" | "CRITICAL";
}

export class YieldPositionHealthMonitor {
  computeHealthFactor(position: YieldPosition): number {
    if (position.collateralUsd < 0 || position.debtUsd < 0) {
      throw new BadRequestException("Collateral and debt must be non-negative");
    }
    if (position.debtUsd === 0) return Number.POSITIVE_INFINITY;
    return (position.collateralUsd * position.liquidationThreshold) / position.debtUsd;
  }

  evaluateAndDispatch(
    actorRoles: Role[],
    position: YieldPosition,
    dispatch: (alert: LiquidationAlert) => void,
    options: { maxAttempts?: number; warningThreshold?: number } = {},
  ): { healthFactor: number; alert: LiquidationAlert | null; attempts: number } {
    if (!hasPermission(actorRoles, Permission.SYSTEM_ADMIN)) {
      throw new ForbiddenException("Caller lacks SYSTEM_ADMIN permission");
    }

    const healthFactor = this.computeHealthFactor(position);
    const warningThreshold = options.warningThreshold ?? 1.25;
    if (healthFactor >= warningThreshold) {
      return { healthFactor, alert: null, attempts: 0 };
    }

    const alert: LiquidationAlert = {
      positionId: position.positionId,
      healthFactor,
      severity: healthFactor <= 1.0 ? "CRITICAL" : "WARNING",
    };

    const maxAttempts = Math.max(1, options.maxAttempts ?? 1);
    let attempts = 0;
    while (attempts < maxAttempts) {
      attempts += 1;
      try {
        dispatch(alert);
        return { healthFactor, alert, attempts };
      } catch (err) {
        if (attempts >= maxAttempts) throw err;
      }
    }

    return { healthFactor, alert, attempts };
  }
}
