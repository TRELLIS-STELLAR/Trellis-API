import { Test, TestingModule } from "@nestjs/testing";
import { PriceFeedController } from "./price-feed.controller";
import { PriceFeedService } from "./services/price-feed.service";
import { CacheService } from "src/common/cache/cache.service";
import { GetHistoricalPricesDto } from "./dto/price-feed.dto";

describe("PriceFeedController", () => {
  let controller: PriceFeedController;

  const mockPriceFeedService = {
    getCurrentPrice: jest.fn(),
    getOracleAggregation: jest.fn(),
    getHistoricalPrices: jest.fn(),
  };

  const mockCacheService = {
    get: jest.fn(),
    set: jest.fn(),
  };

  beforeEach(async () => {
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        { provide: PriceFeedService, useValue: mockPriceFeedService },
        { provide: CacheService, useValue: mockCacheService },
      ],
    }).compile();

    controller = module.get<PriceFeedController>(PriceFeedController);
  });

  it("should be defined", () => {
    expect(controller).toBeDefined();
  });

  describe("getCurrentPrice", () => {
    it("should return cached price when available", async () => {
      const cachedPrice = { price: 100, confidence: 1, stale: false, usedFallbackPrice: false };
      mockCacheService.get.mockReturnValue(cachedPrice);

      const result = await controller.getCurrentPrice("TESTNET", "BTC");
      expect(result).toEqual(cachedPrice);
      expect(mockCacheService.get).toHaveBeenCalledWith(
        "price-feed",
        "TESTNET",
        "BTC",
      );
      expect(mockPriceFeedService.getCurrentPrice).not.toHaveBeenCalled();
    });

    it("should fetch and cache price when not cached", async () => {
      const freshPrice = { price: 50000, confidence: 0.99, stale: false, usedFallbackPrice: false };
      mockCacheService.get.mockReturnValue(null);
      mockPriceFeedService.getCurrentPrice.mockResolvedValue(freshPrice);

      const result = await controller.getCurrentPrice("TESTNET", "BTC");
      expect(result).toEqual(freshPrice);
      expect(mockPriceFeedService.getCurrentPrice).toHaveBeenCalledWith("BTC", "TESTNET");
      expect(mockCacheService.set).toHaveBeenCalled();
    });

    it("should handle missing parameters gracefully", async () => {
      await expect(controller.getCurrentPrice("", "BTC")).rejects.toThrow();
    });
  });

  describe("getOracleAggregation", () => {
    it("should return oracle aggregation with default maxAgeSeconds", async () => {
      const aggregation = {
        price: 100,
        confidence: 0.95,
        stale: false,
        usedFallbackPrice: false,
        maxDeviationPercent: 1.5,
        maxAgeSeconds: 86400,
        quotes: [],
      };
      mockPriceFeedService.getOracleAggregation.mockResolvedValue(aggregation);

      const result = await controller.getOracleAggregation("MAINNET", "ETH");
      expect(result).toEqual({
        asset: "ETH",
        chain: "MAINNET",
        price: 100,
        confidence: 0.95,
        stale: false,
        usedFallbackPrice: false,
        maxDeviationPercent: 1.5,
        maxAgeSeconds: 86400,
        quotes: [],
      });
    });

    it("should respect custom maxAgeSeconds", async () => {
      const aggregation = {
        price: 100,
        confidence: 0.95,
        stale: false,
        usedFallbackPrice: false,
        maxDeviationPercent: 1.5,
        maxAgeSeconds: 86400,
        quotes: [],
      };
      mockPriceFeedService.getOracleAggregation.mockResolvedValue(aggregation);

      const result = await controller.getOracleAggregation("MAINNET", "ETH", 3600);
      expect(mockPriceFeedService.getOracleAggregation).toHaveBeenCalledWith(
        "ETH",
        "MAINNET",
        3600,
      );
    });
  });

  describe("getHistoricalPrices", () => {
    it("should return historical prices", async () => {
      const limit = 10;
      const historicalPrices = [
        { price: 95, timestamp: "2024-01-01T00:00:00.000Z" },
        { price: 97, timestamp: "2024-01-02T00:00:00.000Z" },
      ];
      mockPriceFeedService.getHistoricalPrices.mockResolvedValue(historicalPrices);

      const dto: GetHistoricalPricesDto = { limit };
      const result = await controller.getHistoricalPrices("TESTNET", "BTC", dto);

      expect(result).toEqual(historicalPrices);
      expect(mockPriceFeedService.getHistoricalPrices).toHaveBeenCalledWith(
        "BTC",
        "TESTNET",
        limit,
      );
    });

    it("should use default limit when not provided", async () => {
      mockPriceFeedService.getHistoricalPrices.mockResolvedValue([]);

      const result = await controller.getHistoricalPrices("TESTNET", "BTC");
      expect(mockPriceFeedService.getHistoricalPrices).toHaveBeenCalledWith(
        "BTC",
        "TESTNET",
        expect.any(Number),
      );
    });
  });
});
