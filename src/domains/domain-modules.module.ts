import { Module } from "@nestjs/common";
import { AuthModule } from "../core/auth/auth.module";
import { UserModule } from "../core/user/user.module";
import { ProfileModule } from "../core/profile/profile.module";
import { InvitationModule } from "../core/invitation/invitation.module";
import { OwnershipTransferModule } from "../core/ownership/ownership-transfer.module";
import { OracleModule } from "../blockchain/oracle/oracle.module";
import { PortfolioModule } from "../investment/portfolio/portfolio.module";
import { RiskManagementModule } from "../investment/risk-management/risk-management.module";
import { DeFiModule } from "../defi/defi.module";
import { AlertsModule } from "../growth/alerts/alerts.module";
import { EmailModule } from "../email/email.module";
import { AuditModule } from "../infrastructure/audit/audit.module";
import { ApprovalIntentModule } from "../infrastructure/audit/approval-intents/approval-intent.module";
import { ExportModule } from "../infrastructure/export/export.module";
import { PaymentsModule } from "../payments/payments.module";
import { ReconciliationModule } from "../reconciliation/reconciliation.module";
import { NotificationModule } from "../notifications/notification.module";
import { SearchModule } from "../search/search.module";
import { WebhookModule } from "../infrastructure/webhooks/webhook.module";
import { FileUploadModule } from "../infrastructure/file-upload/file-upload.module";
import { WorkersModule } from "../infrastructure/workers/workers.module";
import { ImportModule } from "../infrastructure/import/import.module";
import { RetrySchedulerModule } from "../infrastructure/retry-scheduler/retry-scheduler.module";
import { PauseControlModule } from "../infrastructure/pause-control/pause-control.module";
import { MonitoringModule } from "../monitoring/monitoring.module";
import { InvariantMonitorModule } from "../monitoring/invariant-monitor/invariant-monitor.module";
import { ModuleRegistryModule } from "../modules/registry/module-registry.module";
import { SnapshotModule } from "../snapshot/snapshot.module";
import { RecoveryModule } from "../recovery/recovery.module";
import { CrossRepoModule } from "../cross-repo/cross-repo.module";
import { SnapshotExportModule } from "../snapshot/export/snapshot-export.module";

const domainModules = [
  AuthModule, UserModule, ProfileModule, InvitationModule, OwnershipTransferModule,
  OracleModule, PortfolioModule, RiskManagementModule, DeFiModule, AlertsModule,
  EmailModule, AuditModule, ApprovalIntentModule, ExportModule, PaymentsModule,
  ReconciliationModule, NotificationModule, SearchModule, WebhookModule,
  FileUploadModule, WorkersModule, ImportModule, RetrySchedulerModule,
  PauseControlModule, MonitoringModule, InvariantMonitorModule, ModuleRegistryModule,
  SnapshotModule, RecoveryModule, CrossRepoModule, SnapshotExportModule,
];

@Module({ imports: domainModules, exports: domainModules })
export class DomainModulesModule {}
