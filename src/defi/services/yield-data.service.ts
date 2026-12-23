import { Injectable, Logger } from "@nestjs/common";
import { InjectRepository } from "@nestjs/typeorm";
import { Repository } from "typeorm";
import { DeFiYieldStrategy } from "src/defi/entities/defi-yield-strategy.entity";
import {
  DeFiPosition,
  DeFiProtocol,
} from "src/defi/entities/defi-position.entity";
import { ProtocolRegistry } from "src/defi/protocols/protocol-registry";
import type {
  CompoundingTransaction,
  ProtocolYieldQuote,
} from "./yield-optimization.types";

/**
 * Data access layer for yield optimization: encapsulates TypeORM repository
 * persistence and protocol adapter reads (APYs, metrics, claimable rewards).
 */
@Injectable()
export class YieldDataService {
  private readonly logger = new Logger(YieldDataService.name);

  constructor(
    @InjectRepository(DeFiYieldStrategy)
    private readonly strategyRepository: Repository<DeFiYieldStrategy>,
    @InjectRepository(DeFiPosition)
    private readonly positionRepository: Repository<DeFiPosition>,
    private readonly protocolRegistry: ProtocolRegistry,
  ) {}

  async findStrategyById(
    strategyId: string,
  ): Promise<DeFiYieldStrategy | null> {
    return this.strategyRepository.findOne({
      where: { id: strategyId },
    });
  }

  async getStrategyOrThrow(strategyId: string): Promise<DeFiYieldStrategy> {
    const strategy = await this.findStrategyById(strategyId);
    if (!strategy) {
      throw new Error("Strategy not found");
    }
    return strategy;
  }

  async saveStrategy(strategy: DeFiYieldStrategy): Promise<DeFiYieldStrategy> {
    return this.strategyRepository.save(strategy);
  }

  async findStrategyPositions(): Promise<DeFiPosition[]> {
    return this.positionRepository.find({
      where: {},
    });
  }

  /**
   * Fetches raw APY and protocol metrics for each token across all registered
   * protocol adapters supporting `chain`.
   *
   * Complexity: O(T * A) adapter calls and O(T * A) space where T is token
   * count and A is registered adapter count on `chain`.
   */
  async fetchTokenYieldQuotes(
    tokens: readonly string[],
    chain: string = "ethereum",
  ): Promise<Map<string, ProtocolYieldQuote[]>> {
    const quotesByToken = new Map<string, ProtocolYieldQuote[]>();
    const chainAdapters = this.protocolRegistry
      .getAllAdapters()
      .filter((adapter) => adapter.supportedChains.includes(chain));

    for (const token of tokens) {
      const tokenQuotes: ProtocolYieldQuote[] = [];

      for (const adapter of chainAdapters) {
        try {
          const apy = await adapter.getAPY(token);
          const metrics = await adapter.getProtocolMetrics();
          tokenQuotes.push({
            protocol: adapter.name,
            token,
            apy,
            metrics,
          });
        } catch (error) {
          this.logger.warn(
            `Error fetching APY for ${adapter.name} ${token}`,
            error instanceof Error ? error.message : String(error),
          );
        }
      }

      quotesByToken.set(token, tokenQuotes);
    }

    return quotesByToken;
  }

  /**
   * Reads claimable rewards for each position through its protocol adapter.
   *
   * Complexity: O(P + R) time and O(R) space where P is position count and R
   * is total claimable reward items.
   */
  async collectClaimableRewards(positions: readonly DeFiPosition[]): Promise<{
    transactions: CompoundingTransaction[];
    totalCompounded: number;
  }> {
    const transactions: CompoundingTransaction[] = [];
    let totalCompounded = 0;

    for (const position of positions) {
      try {
        const adapter = this.protocolRegistry.getAdapter(
          position.protocol as DeFiProtocol,
        );
        const rewards = await adapter.getRewards(
          [position.contract_address],
          position.wallet_address,
        );

        for (const reward of rewards) {
          if (reward.claimable && reward.amount > 0) {
            totalCompounded += reward.valueUSD;
            transactions.push({
              protocol: position.protocol,
              token: reward.token,
              amount: reward.amount,
              value: reward.valueUSD,
            });
          }
        }
      } catch (error) {
        this.logger.warn(
          `Error compounding rewards for position ${position.id}`,
          error instanceof Error ? error.message : String(error),
        );
      }
    }

    return { transactions, totalCompounded };
  }
}
