import { Injectable, Optional } from "@nestjs/common";
import {
  DrillScenarioId,
  IncidentDrillScenarioReport,
  IncidentDrillSuiteReport,
} from "./incident-drill.types";
import {
  DRILL_SCENARIO_ORDER,
  INCIDENT_DRILL_SCENARIOS,
} from "./incident-drill.scenarios";
import { IncidentDrillVerifierService } from "./incident-drill-verifier.service";
import { IncidentDrillReportBuilderService } from "./incident-drill-report-builder.service";

/**
 * Orchestrates execution of individual incident drill scenarios and the full
 * deterministic verification suite.
 */
@Injectable()
export class IncidentDrillRunnerService {
  private readonly reportBuilder: IncidentDrillReportBuilderService;
  private readonly verifier: IncidentDrillVerifierService;

  constructor(
    @Optional() verifier?: IncidentDrillVerifierService,
    @Optional() reportBuilder?: IncidentDrillReportBuilderService,
  ) {
    this.reportBuilder =
      reportBuilder ?? new IncidentDrillReportBuilderService();
    this.verifier =
      verifier ?? new IncidentDrillVerifierService(this.reportBuilder);
  }

  /**
   * Executes every scenario in `DRILL_SCENARIO_ORDER` and returns an
   * aggregated suite report.
   *
   * Complexity: O(S) scenario runs over the fixed scenario catalog.
   */
  async runAllDrillScenarios(): Promise<IncidentDrillSuiteReport> {
    const start = Date.now();
    const scenarios: IncidentDrillScenarioReport[] = [];

    for (const scenarioId of DRILL_SCENARIO_ORDER) {
      scenarios.push(await this.runScenario(scenarioId));
    }

    return this.reportBuilder.buildSuiteReport(scenarios, Date.now() - start);
  }

  /**
   * Executes a single scenario end-to-end from declarative scenario config.
   *
   * Complexity: O(1) scenario dispatch + verifier/report-builder execution.
   */
  async runScenario(
    scenarioId: DrillScenarioId,
  ): Promise<IncidentDrillScenarioReport> {
    const definition = INCIDENT_DRILL_SCENARIOS[scenarioId];
    if (!definition) {
      throw new Error(`Unknown incident drill scenario: ${String(scenarioId)}`);
    }

    const startedAt = Date.now();
    const rollback = this.verifier.verifyRollbackAndContainment(
      definition.rollback,
    );
    const dataValidation = await this.verifier.verifyDataValidation(
      definition.dataValidation,
    );
    const recovery = this.verifier.verifyRecoveryWorkflow(
      definition.recoveryOperations,
    );
    const userImpact = this.reportBuilder.generateUserImpactReport({
      incidentId: definition.incidentId,
      scenarioId: definition.scenarioId,
      severity: definition.severity,
      impactedOperations: [...definition.impactedOperations],
      rawDiagnosticContext: definition.rawDiagnosticContext,
    });

    return this.reportBuilder.buildScenarioReport(
      definition,
      { rollback, dataValidation, recovery, userImpact },
      Date.now() - startedAt,
    );
  }
}
