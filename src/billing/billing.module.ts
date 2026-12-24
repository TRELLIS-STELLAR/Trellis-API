import { Module } from "@nestjs/common";
import { TypeOrmModule } from "@nestjs/typeorm";
import { BillingController } from "./billing.controller";
import { BillingService } from "./billing.service";
import { AccountPlan } from "./entities/account-plan.entity";
import { Subscription } from "./entities/subscription.entity";
import { MeteredUsage } from "./entities/metered-usage.entity";
import { BillingAuditRecord } from "./entities/billing-audit-record.entity";

@Module({
  imports: [
    TypeOrmModule.forFeature([
      AccountPlan,
      Subscription,
      MeteredUsage,
      BillingAuditRecord,
    ]),
  ],
  controllers: [BillingController],
  providers: [BillingService],
  exports: [BillingService],
})
export class BillingModule {}