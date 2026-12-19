import { Module } from "@nestjs/common";
import { TypeOrmModule } from "@nestjs/typeorm";
import { DisasterRecoveryValidatorService } from "./disaster-recovery-validator.service";
import { IncidentDrillReportBuilderService } from "./incident-drill-report-builder.service";
import { IncidentDrillRunnerService } from "./incident-drill-runner.service";
import { IncidentDrillService } from "./incident-drill.service";
import { IncidentDrillVerifierService } from "./incident-drill-verifier.service";
import { RollbackVerificationService } from "./rollback-verifier.service";

@Module({
  imports: [TypeOrmModule],
  providers: [
    DisasterRecoveryValidatorService,
    IncidentDrillReportBuilderService,
    IncidentDrillVerifierService,
    IncidentDrillRunnerService,
    IncidentDrillService,
    RollbackVerificationService,
  ],
  exports: [
    DisasterRecoveryValidatorService,
    IncidentDrillReportBuilderService,
    IncidentDrillVerifierService,
    IncidentDrillRunnerService,
    IncidentDrillService,
    RollbackVerificationService,
  ],
})
export class DisasterRecoveryModule {}
