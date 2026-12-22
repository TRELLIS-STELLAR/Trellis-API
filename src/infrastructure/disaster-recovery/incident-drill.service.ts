import { Injectable, Optional } from "@nestjs/common";
import {
  DataValidationGateResult,
  DrillScenarioId,
  IncidentDrillScenarioReport,
  IncidentDrillSuiteReport,
  RecoveryOperationInput,
  RecoveryVerificationResult,
  RollbackVerificationResult,
  UserImpactReport,
} from "./incident-drill.types";
import {
  DataValidationInput,
  RollbackVerificationInput,
  UserImpactReportInput,
} from "./incident-drill.scenarios";
import { IncidentDrillRunnerService } from "./incident-drill-runner.service";
import { IncidentDrillVerifierService } from "./incident-drill-verifier.service";
import { IncidentDrillReportBuilderService } from "./incident-drill-report-builder.service";

/**
 * Facade over the modular incident drill runner, verifier, and report builder
 * providers. Supports both NestJS dependency injection and standalone CLI
 * construction (`new IncidentDrillService()`).
 */
@Injectable()
export class IncidentDrillService {
  private readonly reportBuilder: IncidentDrillReportBuilderService;
  private readonly verifier: IncidentDrillVerifierService;
  private readonly runner: IncidentDrillRunnerService;

  constructor(
    @Optional() runner?: IncidentDrillRunnerService,
    @Optional() verifier?: IncidentDrillVerifierService,
    @Optional() reportBuilder?: IncidentDrillReportBuilderService,
  ) {
    this.reportBuilder =
      reportBuilder ?? new IncidentDrillReportBuilderService();
    this.verifier =
      verifier ?? new IncidentDrillVerifierService(this.reportBuilder);
    this.runner =
      runner ??
      new IncidentDrillRunnerService(this.verifier, this.reportBuilder);
  }

  /**
   * Executes the complete suite of incident drill scenarios and returns an
   * aggregated verification report.
   */
  runAllDrillScenarios(): Promise<IncidentDrillSuiteReport> {
    return this.runner.runAllDrillScenarios();
  }

  /**
   * Runs a single incident drill scenario end-to-end and verifies that all
   * containment, rollback, data validation, recovery, and user-impact checks
   * behave as expected.
   */
  runScenario(
    scenarioId: DrillScenarioId,
  ): Promise<IncidentDrillScenarioReport> {
    return this.runner.runScenario(scenarioId);
  }

  verifyRollbackAndContainment(
    params: RollbackVerificationInput,
  ): RollbackVerificationResult {
    return this.verifier.verifyRollbackAndContainment(params);
  }

  verifyDataValidation(
    params: DataValidationInput,
  ): Promise<DataValidationGateResult> {
    return this.verifier.verifyDataValidation(params);
  }

  verifyRecoveryWorkflow(
    operations: RecoveryOperationInput[],
  ): RecoveryVerificationResult {
    return this.verifier.verifyRecoveryWorkflow(operations);
  }

  generateUserImpactReport(params: UserImpactReportInput): UserImpactReport {
    return this.reportBuilder.generateUserImpactReport(params);
  }
}
