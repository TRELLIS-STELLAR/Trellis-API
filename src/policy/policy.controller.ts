import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpException,
  HttpStatus,
  Param,
  Post,
  Query,
  Req,
  UseGuards,
} from "@nestjs/common";
import {
  ApiBearerAuth,
  ApiOperation,
  ApiParam,
  ApiQuery,
  ApiResponse,
  ApiTags,
} from "@nestjs/swagger";
import { Role, Roles } from "src/common/decorators/roles.decorator";
import { RolesGuard } from "src/common/guard/roles.guard";
import { JwtAuthGuard } from "src/core/auth/jwt.guard";
import {
  CommitPolicyChangeDto,
  RollbackPolicyChangeDto,
  SimulatePolicyChangeDto,
} from "./dto/policy-simulation.dto";
import { PolicySimulationService } from "./policy-simulation.service";
import { PolicyService } from "./policy.service";
import {
  DomainPolicyMap,
  PolicyCommitRecord,
  PolicyDomain,
  PolicySimulationMetricsSnapshot,
  PolicySimulationPreviewResult,
  RollbackConstraint,
} from "./policy.types";
import {
  AcceptOwnershipTransferDto,
  CancelOwnershipTransferDto,
  InitiateOwnershipTransferDto,
  RejectOwnershipTransferDto,
} from "./dto/ownership-transfer.dto";
import { PermissionDiffPreviewDto } from "./dto/permission-diff.dto";
import {
  OwnershipTransferRecord,
  OwnershipTransferSweepResult,
  PermissionDiffPreviewResult,
} from "./ownership-transfer.types";
import { ProblemDetailsError } from "src/common/errors/problem-details.error";

/**
 * Stable problem-details error codes for ownership transfer and permission-diff flows.
 * These codes are part of the public API contract and must not be renamed.
 */
export const POLICY_PROBLEM_CODES = {
  INVALID_TRANSFER_REQUEST: "POLICY_INVALID_TRANSFER_REQUEST",
  TRANSFER_NOT_FOUND: "POLICY_TRANSFER_NOT_FOUND",
  TRANSFER_FORBIDDEN: "POLICY_TRANSFER_FORBIDDEN",
  TRANSFER_STATE_CONFLICT: "POLICY_TRANSFER_STATE_CONFLICT",
  TRANSFER_EXPIRED: "POLICY_TRANSFER_EXPIRED",
  PERMISSION_DIFF_INVALID: "POLICY_PERMISSION_DIFF_INVALID",
  PERMISSION_DIFF_FORBIDDEN: "POLICY_PERMISSION_DIFF_FORBIDDEN",
} as const;

export type PolicyProblemCode =
  (typeof POLICY_PROBLEM_CODES)[keyof typeof POLICY_PROBLEM_CODES];

@ApiTags("Policy Simulation")
@ApiBearerAuth()
@Controller("policy/simulations")
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles(Role.MAINTAINER)
export class PolicyController {
  constructor(
    private readonly policySimulationService: PolicySimulationService,
    private readonly policyService: PolicyService,
  ) {}

  @Post("preview")
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary:
      "Simulate a policy change and preview affected records/users, side effects, and rollback constraints",
    description:
      "Read-only dry-run preview before committing irreversible or high-impact changes across trading, DeFi adapters, portfolio rebalancing, auth access, or notification routing.",
  })
  @ApiResponse({
    status: 200,
    description: "Deterministic policy simulation preview report",
  })
  @ApiResponse({ status: 401, description: "Authentication required" })
  @ApiResponse({ status: 403, description: "Maintainer or Admin role required" })
  preview(
    @Body() dto: SimulatePolicyChangeDto,
    @Req() request?: any,
  ): Promise<PolicySimulationPreviewResult> {
    return this.policySimulationService.preview(dto, this.extractActor(request));
  }

  @Post("assert")
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary:
      "Assert that a proposed policy change is valid, uses a fresh snapshot, and has a matching commitToken when high-impact",
  })
  @ApiResponse({ status: 200, description: "Policy change is safe to commit" })
  @ApiResponse({
    status: 400,
    description:
      "Blocked by invalid policy configuration, stale snapshot, or missing/mismatched commitToken",
  })
  assertProceedable(
    @Body() dto: CommitPolicyChangeDto,
    @Req() request?: any,
  ): Promise<PolicySimulationPreviewResult> {
    return this.policySimulationService.assertProceedable(
      dto,
      this.extractActor(request),
    );
  }

  @Post("commit")
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary:
      "Commit a simulated policy change after verifying preview preconditions and record a rollback snapshot",
  })
  @ApiResponse({
    status: 200,
    description: "Policy change committed with rollback snapshot",
  })
  @ApiResponse({
    status: 400,
    description:
      "Blocked by validation error, stale snapshot, or missing commitToken",
  })
  commit(
    @Body() dto: CommitPolicyChangeDto,
    @Req() request?: any,
  ): Promise<{
    commit: PolicyCommitRecord;
    preview: PolicySimulationPreviewResult;
  }> {
    return this.policySimulationService.commitPolicyChange(
      dto,
      this.extractActor(request),
    );
  }

  @Post("rollback/:commitId")
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary:
      "Roll back a previously committed policy configuration and surface any manual recovery steps",
  })
  @ApiParam({ name: "commitId", description: "Commit identifier to roll back" })
  @ApiResponse({
    status: 200,
    description:
      "Policy configuration restored to previous snapshot with recovery guidance",
  })
  @ApiResponse({ status: 404, description: "Commit record not found" })
  rollback(
    @Param("commitId") commitId: string,
    @Body() dto: RollbackPolicyChangeDto,
    @Req() request?: any,
  ): {
    commit: PolicyCommitRecord;
    restoredPolicy: DomainPolicyMap[PolicyDomain];
    manualRecoveryRequired: boolean;
    recoveryConstraints: RollbackConstraint[];
  } {
    return this.policySimulationService.rollbackPolicyChange(
      commitId,
      dto.reason,
      this.extractActor(request),
    );
  }

  @Get("active")
  @ApiOperation({
    summary: "Get currently active policy configurations across all domains",
  })
  @ApiResponse({ status: 200, description: "Active domain policy map" })
  getActivePolicies(): DomainPolicyMap {
    return this.policySimulationService.getActivePolicies();
  }

  @Get("history")
  @ApiOperation({
    summary: "List committed policy changes and their rollback status",
  })
  @ApiQuery({
    name: "domain",
    required: false,
    description: "Optional policy domain filter",
  })
  @ApiResponse({ status: 200, description: "Policy commit audit history" })
  getHistory(@Query("domain") domain?: PolicyDomain): {
    data: PolicyCommitRecord[];
    count: number;
  } {
    const data = this.policySimulationService.getCommitHistory(domain);
    return { data, count: data.length };
  }

  @Get("metrics")
  @ApiOperation({
    summary: "Get observability metrics for policy simulations, commits, and rollbacks",
  })
  @ApiResponse({
    status: 200,
    description: "Policy simulation telemetry snapshot",
  })
  getMetrics(): PolicySimulationMetricsSnapshot {
    return this.policySimulationService.getMetricsSnapshot();
  }

  // ---------------------------------------------------------------------------
  // Ownership transfer lifecycle (#616)
  // ---------------------------------------------------------------------------

  @Post("ownership-transfers")
  @HttpCode(HttpStatus.CREATED)
  @ApiOperation({
    summary: "Initiate an ownership transfer request for a policy-owned resource",
    description:
      "Creates a pending ownership transfer that must be accepted by the target owner before expiry. " +
      "Returns 409 when a conflicting pending transfer already exists.",
  })
  @ApiResponse({ status: 201, description: "Ownership transfer initiated" })
  @ApiResponse({ status: 400, description: "Invalid transfer request" })
  @ApiResponse({ status: 401, description: "Authentication required" })
  @ApiResponse({ status: 403, description: "Maintainer or Admin role required" })
  @ApiResponse({ status: 409, description: "Conflicting transfer already pending" })
  initiateOwnershipTransfer(
    @Body() dto: InitiateOwnershipTransferDto,
    @Req() request?: any,
  ): Promise<OwnershipTransferRecord> {
    return this.runTransferOperation(
      () =>
        this.policyService.initiateOwnershipTransfer(
          dto,
          this.extractActor(request),
        ),
      POLICY_PROBLEM_CODES.INVALID_TRANSFER_REQUEST,
    );
  }

  @Post("ownership-transfers/:transferId/accept")
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: "Accept a pending ownership transfer",
    description:
      "Only the designated target owner may accept. Expired transfers are rejected with 409 and must be re-initiated.",
  })
  @ApiParam({ name: "transferId", description: "Ownership transfer identifier" })
  @ApiResponse({ status: 200, description: "Ownership transfer accepted" })
  @ApiResponse({ status: 403, description: "Actor is not the designated target owner" })
  @ApiResponse({ status: 404, description: "Transfer not found" })
  @ApiResponse({ status: 409, description: "Transfer expired or already resolved" })
  acceptOwnershipTransfer(
    @Param("transferId") transferId: string,
    @Body() dto: AcceptOwnershipTransferDto,
    @Req() request?: any,
  ): Promise<OwnershipTransferRecord> {
    return this.runTransferOperation(
      () =>
        this.policyService.acceptOwnershipTransfer(
          transferId,
          dto,
          this.extractActor(request),
        ),
      POLICY_PROBLEM_CODES.TRANSFER_STATE_CONFLICT,
    );
  }

  @Post("ownership-transfers/:transferId/reject")
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: "Reject a pending ownership transfer",
    description:
      "The designated target owner may reject a pending transfer. Rejection is terminal and idempotent for the same actor.",
  })
  @ApiParam({ name: "transferId", description: "Ownership transfer identifier" })
  @ApiResponse({ status: 200, description: "Ownership transfer rejected" })
  @ApiResponse({ status: 403, description: "Actor is not the designated target owner" })
  @ApiResponse({ status: 404, description: "Transfer not found" })
  @ApiResponse({ status: 409, description: "Transfer already resolved" })
  rejectOwnershipTransfer(
    @Param("transferId") transferId: string,
    @Body() dto: RejectOwnershipTransferDto,
    @Req() request?: any,
  ): Promise<OwnershipTransferRecord> {
    return this.runTransferOperation(
      () =>
        this.policyService.rejectOwnershipTransfer(
          transferId,
          dto,
          this.extractActor(request),
        ),
      POLICY_PROBLEM_CODES.TRANSFER_STATE_CONFLICT,
    );
  }

  @Post("ownership-transfers/:transferId/cancel")
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: "Cancel a pending ownership transfer",
    description:
      "The initiating owner (or an Admin) may cancel a pending transfer. Cancellation is terminal.",
  })
  @ApiParam({ name: "transferId", description: "Ownership transfer identifier" })
  @ApiResponse({ status: 200, description: "Ownership transfer cancelled" })
  @ApiResponse({ status: 403, description: "Actor is not the initiator or an Admin" })
  @ApiResponse({ status: 404, description: "Transfer not found" })
  @ApiResponse({ status: 409, description: "Transfer already resolved" })
  cancelOwnershipTransfer(
    @Param("transferId") transferId: string,
    @Body() dto: CancelOwnershipTransferDto,
    @Req() request?: any,
  ): Promise<OwnershipTransferRecord> {
    return this.runTransferOperation(
      () =>
        this.policyService.cancelOwnershipTransfer(
          transferId,
          dto,
          this.extractActor(request),
        ),
      POLICY_PROBLEM_CODES.TRANSFER_STATE_CONFLICT,
    );
  }

  @Post("ownership-transfers/expiry-sweep")
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: "Sweep expired ownership transfers",
    description:
      "Marks all pending transfers past their expiresAt as expired. Safe to retry; the sweep is idempotent.",
  })
  @ApiResponse({ status: 200, description: "Expiry sweep completed" })
  @ApiResponse({ status: 403, description: "Maintainer or Admin role required" })
  sweepExpiredOwnershipTransfers(
    @Req() request?: any,
  ): Promise<OwnershipTransferSweepResult> {
    return this.runTransferOperation(
      () =>
        this.policyService.sweepExpiredOwnershipTransfers(
          this.extractActor(request),
        ),
      POLICY_PROBLEM_CODES.TRANSFER_STATE_CONFLICT,
    );
  }

  @Get("ownership-transfers/:transferId")
  @ApiOperation({
    summary: "Get an ownership transfer record",
  })
  @ApiParam({ name: "transferId", description: "Ownership transfer identifier" })
  @ApiResponse({ status: 200, description: "Ownership transfer record" })
  @ApiResponse({ status: 404, description: "Transfer not found" })
  getOwnershipTransfer(
    @Param("transferId") transferId: string,
  ): Promise<OwnershipTransferRecord> {
    return this.runTransferOperation(
      () => this.policyService.getOwnershipTransfer(transferId),
      POLICY_PROBLEM_CODES.TRANSFER_NOT_FOUND,
    );
  }

  // ---------------------------------------------------------------------------
  // Permission-diff preview (#618)
  // ---------------------------------------------------------------------------

  @Post("permission-diff/preview")
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary:
      "Preview the permission diff a policy change would produce before mutating policy state",
    description:
      "Read-only. Returns added/removed/changed grants per principal plus a rollback plan. " +
      "Must be invoked before committing high-impact policy mutations.",
  })
  @ApiResponse({
    status: 200,
    description: "Structured permission diff with rollback plan",
  })
  @ApiResponse({ status: 400, description: "Invalid permission diff request" })
  @ApiResponse({ status: 401, description: "Authentication required" })
  @ApiResponse({ status: 403, description: "Maintainer or Admin role required" })
  previewPermissionDiff(
    @Body() dto: PermissionDiffPreviewDto,
    @Req() request?: any,
  ): Promise<PermissionDiffPreviewResult> {
    return this.runTransferOperation(
      () =>
        this.policyService.previewPermissionDiff(
          dto,
          this.extractActor(request),
        ),
      POLICY_PROBLEM_CODES.PERMISSION_DIFF_INVALID,
    );
  }

  /**
   * Normalizes service-layer failures into stable problem-details errors.
   * Preserves HttpException instances (including existing ProblemDetailsError)
   * so existing contracts are unchanged.
   */
  private async runTransferOperation<T>(
    operation: () => Promise<T> | T,
    fallbackCode: PolicyProblemCode,
  ): Promise<T> {
    try {
      return await operation();
    } catch (error) {
      if (error instanceof HttpException) {
        throw error;
      }
      const status = this.resolveProblemStatus(error);
      const code = this.resolveProblemCode(error, fallbackCode);
      throw new ProblemDetailsError({
        status,
        code,
        title: this.problemTitle(status),
        detail:
          error instanceof Error ? error.message : "Policy operation failed",
      });
    }
  }

  private resolveProblemStatus(error: unknown): number {
    const candidate = (error as { status?: number; statusCode?: number }) ?? {};
    const status = candidate.status ?? candidate.statusCode;
    if (typeof status === "number" && status >= 400 && status < 600) {
      return status;
    }
    return HttpStatus.BAD_REQUEST;
  }

  private resolveProblemCode(
    error: unknown,
    fallbackCode: PolicyProblemCode,
  ): PolicyProblemCode {
    const candidate = (error as { code?: string }) ?? {};
    if (
      typeof candidate.code === "string" &&
      Object.values(POLICY_PROBLEM_CODES).includes(
        candidate.code as PolicyProblemCode,
      )
    ) {
      return candidate.code as PolicyProblemCode;
    }
    return fallbackCode;
  }

  private problemTitle(status: number): string {
    switch (status) {
      case HttpStatus.BAD_REQUEST:
        return "Invalid policy request";
      case HttpStatus.FORBIDDEN:
        return "Policy operation forbidden";
      case HttpStatus.NOT_FOUND:
        return "Policy resource not found";
      case HttpStatus.CONFLICT:
        return "Policy state conflict";
      default:
        return "Policy operation failed";
    }
  }

  private extractActor(request?: any): string {
    const user = request?.user;
    return String(user?.id ?? user?.sub ?? user?.address ?? "maintainer");
  }
}
