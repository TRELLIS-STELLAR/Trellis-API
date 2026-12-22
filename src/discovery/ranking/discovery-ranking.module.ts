import { Module } from "@nestjs/common";
import { PersonalizedRankingCacheService } from "./personalized-ranking-cache.service";

@Module({
  providers: [PersonalizedRankingCacheService],
  exports: [PersonalizedRankingCacheService],
})
export class DiscoveryRankingModule {}
